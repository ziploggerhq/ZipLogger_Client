// Actor detection (@ziplogger/browser/actor). A browser-shaped global is built BEFORE importing the
// SDK, which decides once at load whether it has a window (as in replay.test.mjs).
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const windowListeners = new Map()
const documentListeners = new Map()
const rootListeners = new Map()
const add = (map) => (name, fn) => { if (!map.has(name)) map.set(name, new Set()); map.get(name).add(fn) }
const remove = (map) => (name, fn) => map.get(name)?.delete(fn)

globalThis.window = globalThis
globalThis.window.location = { href: 'https://shop.example.com/checkout/pay?card=4111&token=abc', origin: 'https://shop.example.com', hostname: 'shop.example.com', pathname: '/checkout/pay', protocol: 'https:' }
globalThis.window.innerWidth = 1280
globalThis.window.innerHeight = 720
globalThis.window.screen = { width: 1920, height: 1080 }
globalThis.window.addEventListener = add(windowListeners)
globalThis.window.removeEventListener = remove(windowListeners)
let cookies = []
globalThis.document = {
  visibilityState: 'visible',
  addEventListener: add(documentListeners),
  removeEventListener: remove(documentListeners),
  documentElement: { addEventListener: add(rootListeners), removeEventListener: remove(rootListeners) },
  set cookie(v) { cookies.push(v) },
  get cookie() { return cookies.map((c) => c.split(';')[0]).join('; ') },
}
const store = new Map()
globalThis.sessionStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) }
globalThis.localStorage = globalThis.sessionStorage
class Element { closest() { return null } getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 } } }
class HTMLInputElement extends Element { constructor(type) { super(); this.type = type } }
globalThis.Element = Element
globalThis.HTMLInputElement = HTMLInputElement
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node-test', webdriver: false, languages: ['en'], hardwareConcurrency: 8, platform: 'Win32', maxTouchPoints: 0 }, configurable: true })

const { ZipLoggerBrowser } = await import('../index.js')
const { attachActorDetector, isExcluded, ACTOR_SDK_VERSION } = await import('../actor.js')
const { version: PACKAGE_VERSION } = JSON.parse(await import('node:fs').then((fs) => fs.promises.readFile(new URL('../package.json', import.meta.url), 'utf8')))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fire(map, type, event) {
  for (const fn of map.get(type) ?? []) fn({ type, isTrusted: true, timeStamp: performance.now(), target: null, ...event })
}

/** A fake ZipLogger: answers like /ingest/v1/actor and records what it was sent. */
function server(answers) {
  const calls = []
  let i = 0
  const fetch = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null })
    const a = typeof answers === 'function' ? answers(i++) : answers[Math.min(i++, answers.length - 1)]
    return { ok: a.status === undefined || a.status < 300, status: a.status ?? 200, json: async () => a.body }
  }
  return { fetch, calls }
}

function client() {
  return new ZipLoggerBrowser({ endpoint: 'https://app.ziplogger.ai', apiKey: 'zk_public', flushIntervalMs: 60_000 })
}

const verdict = (over = {}) => ({ classification: 'unknown', confidence: 0.5, humanScore: 0.5, dataQuality: 20, status: 'observing',
  category: null, nonce: 'n1', nextReportMs: 5, token: null, tokenExpiresAt: null, ...over })

beforeEach(() => {
  windowListeners.clear(); documentListeners.clear(); rootListeners.clear(); store.clear(); cookies = []
})

test('the detector version matches the package', () => {
  assert.equal(ACTOR_SDK_VERSION, PACKAGE_VERSION)
})

test('reports aggregates only: no keys, text, input values, coordinates or query string', async () => {
  const zl = server([{ body: verdict() }])
  const d = attachActorDetector(client(), { fetch: zl.fetch, firstReportMs: 5, minReportMs: 5 })
  for (let k = 0; k < 30; k++) fire(windowListeners, 'pointermove', { pointerType: 'mouse', clientX: 123.456 + k, clientY: 654.321 + k * 2 })
  fire(windowListeners, 'keydown', { key: 's' })
  fire(windowListeners, 'input', { inputType: 'insertText', data: 'SuperSecret!' })
  fire(windowListeners, 'keydown', { key: 'p', target: new HTMLInputElement('password') })
  await sleep(40)
  d.stop()
  assert.ok(zl.calls.length >= 1)
  const call = zl.calls[0]
  assert.equal(call.url, 'https://app.ziplogger.ai/ingest/v1/actor')
  assert.equal(call.init.headers['X-Api-Key'], 'zk_public')
  assert.equal(call.init.credentials, 'omit')
  const raw = call.init.body
  assert.doesNotMatch(raw, /SuperSecret/)
  assert.doesNotMatch(raw, /123\.456|654\.321/)
  assert.doesNotMatch(raw, /card=|4111|token=abc/)
  assert.equal(call.body.url, 'https://shop.example.com/checkout/pay')
  assert.equal(call.body.sessionId, client().identity.sessionId)
  assert.equal(call.body.counts.moves, 30)
  assert.equal(call.body.counts.keyboard, 1, 'the password-field key is not counted')
  assert.ok(Array.isArray(call.body.features) && call.body.features.length > 20)
  for (const f of call.body.features) assert.deepEqual(Object.keys(f).sort(), ['available', 'key', 'reason', 'samples', 'scoreValue', 'value'])
  assert.equal(call.body.environment.webdriver, false)
  assert.equal(call.body.sdk, `browser/${PACKAGE_VERSION}`)
})

test('each report presents the nonce the previous answer handed out', async () => {
  const zl = server((i) => ({ body: verdict({ nonce: `n${i + 1}` }) }))
  const d = attachActorDetector(client(), { fetch: zl.fetch, firstReportMs: 2, minReportMs: 2 })
  await sleep(60)
  d.stop()
  assert.ok(zl.calls.length >= 3)
  assert.equal(zl.calls[0].body.nonce, null)
  assert.equal(zl.calls[1].body.nonce, 'n1')
  assert.equal(zl.calls[2].body.nonce, 'n2')
  assert.deepEqual(zl.calls.map((c) => c.body.sequence), zl.calls.map((_, i) => i))
})

test('a verified person with a token gets a cookie and request headers; verdict listeners fire once per change', async () => {
  const exp = Math.floor(Date.now() / 1000) + 600
  const zl = server([{ body: verdict() }, { body: verdict({ classification: 'human', confidence: 0.96, humanScore: 0.96, status: 'verified', token: 'tok.en.sig', tokenExpiresAt: exp, nextReportMs: 60000 }) }])
  const seen = []
  const zlc = client()
  const d = attachActorDetector(zlc, { fetch: zl.fetch, firstReportMs: 2, minReportMs: 2, onVerdict: (v) => seen.push(v.status) })
  await sleep(40)
  assert.equal(d.verdict().classification, 'human')
  assert.equal(d.token(), 'tok.en.sig')
  assert.deepEqual(d.headers(), { 'X-ZipLogger-Verification': 'tok.en.sig', 'X-ZipLogger-Session': zlc.identity.sessionId })
  const cookie = cookies.at(-1)
  assert.match(cookie, /^__zl_bv=tok\.en\.sig; Path=\/; Max-Age=\d+; SameSite=Lax; Secure$/)
  assert.deepEqual(seen, ['observing', 'verified'])
  d.stop()
})

// The cookie belongs to the browser, a session to one tab. On ziplogger.dev (2026-12-15) an open tab that was still
// unknown replaced the token of a tab ZipLogger had just decided was a bot, and the bot was let in again.
const signed = (cls, sid, expiresIn = 600) =>
  'h.' + Buffer.from(JSON.stringify({ cls, sid, exp: Math.floor(Date.now() / 1000) + expiresIn })).toString('base64url') + '.s'

async function tabGetsToken(cookie, classification, sidOf = () => 'this_tab') {
  const zlc = client()
  cookies = cookie ? ['__zl_bv=' + encodeURIComponent(cookie(zlc.identity.sessionId))] : []
  const before = cookies.length
  const token = signed(classification, sidOf(zlc))
  const zl = server([{ body: verdict({ classification, status: classification === 'unknown' ? 'inconclusive' : 'verified', token,
    tokenExpiresAt: Math.floor(Date.now() / 1000) + 600, nextReportMs: 60000 }) }])
  const d = attachActorDetector(zlc, { fetch: zl.fetch, firstReportMs: 2, minReportMs: 2 })
  await sleep(30)
  const result = { wrote: cookies.length > before, own: d.token() === token }
  d.stop()
  return result
}

for (const cls of ['bot', 'human']) {
  test(`an undecided tab leaves another tab's ${cls} token in the cookie, and keeps its own for its API calls`, async () => {
    assert.deepEqual(await tabGetsToken(() => signed(cls, 'other_tab'), 'unknown'), { wrote: false, own: true })
  })
}

test('an undecided tab writes the cookie when nothing decided is in it', async () => {
  const wrote = { wrote: true, own: true }
  assert.deepEqual(await tabGetsToken(null, 'unknown'), wrote, 'no cookie')
  assert.deepEqual(await tabGetsToken(() => signed('unknown', 'other_tab'), 'unknown'), wrote, 'another undecided tab')
  assert.deepEqual(await tabGetsToken(() => signed('bot', 'other_tab', -5), 'unknown'), wrote, 'expired')
  assert.deepEqual(await tabGetsToken((own) => signed('human', own), 'unknown'), wrote, 'its own verdict, which lapsed')
  assert.deepEqual(await tabGetsToken(() => 'not a token', 'unknown'), wrote, 'unreadable')
})

test('a decided tab always writes the cookie', async () => {
  assert.equal((await tabGetsToken(() => signed('human', 'other_tab'), 'bot')).wrote, true)
  assert.equal((await tabGetsToken(() => signed('bot', 'other_tab'), 'human')).wrote, true)
})

test('a refused key stops reporting', async () => {
  const zl = server([{ status: 401, body: {} }])
  attachActorDetector(client(), { fetch: zl.fetch, firstReportMs: 2, minReportMs: 2 })
  await sleep(40)
  assert.equal(zl.calls.length, 1)
})

test('a decided session without protection stops measuring', async () => {
  const zl = server([{ body: verdict({ classification: 'human', status: 'verified', nextReportMs: 2 }) }])
  attachActorDetector(client(), { fetch: zl.fetch, firstReportMs: 2, minReportMs: 2 })
  await sleep(40)
  assert.equal(zl.calls.length, 1)
  assert.equal(windowListeners.get('pointermove')?.size ?? 0, 0, 'collector listeners removed')
})

test('leaving the page sends a final report with keepalive', async () => {
  const zl = server([{ body: verdict({ nextReportMs: 60000 }) }])
  const d = attachActorDetector(client(), { fetch: zl.fetch, firstReportMs: 60000 })
  for (const fn of windowListeners.get('pagehide') ?? []) fn({})
  await sleep(10)
  d.stop()
  const final = zl.calls.find((c) => c.body.final)
  assert.ok(final)
  assert.equal(final.init.keepalive, true)
})

test('excluded paths are never measured', async () => {
  const zl = server([{ body: verdict() }])
  const d = attachActorDetector(client(), { fetch: zl.fetch, firstReportMs: 2, excludePaths: ['/checkout'] })
  await sleep(20)
  assert.equal(zl.calls.length, 0)
  assert.equal(d.verdict(), null)
  d.stop() // a detector that never started stops cleanly
  assert.equal(isExcluded('/wp-admin/x', [/^\/wp-admin/]), true)
  assert.equal(isExcluded('/shop', ['/checkout', /^\/cart/]), false)
})

test('logs carry actorSessionId only while the detector is attached', async () => {
  const sent = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => { if (String(url).endsWith('/logs')) sent.push(init.body); return { ok: true, status: 200, json: async () => verdict({ nextReportMs: 60000 }) } }
  try {
    const zlc = client()
    zlc.log({ severity: 'info', message: 'before' })
    await zlc.flush()
    const d = attachActorDetector(zlc, { firstReportMs: 60000 })
    zlc.log({ severity: 'info', message: 'after' })
    await zlc.flush()
    d.stop()
    const lines = sent.join('\n').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    assert.equal(lines.find((l) => l.message === 'before').fields.actorSessionId, undefined)
    assert.equal(lines.find((l) => l.message === 'after').fields.actorSessionId, zlc.identity.sessionId)
  } finally {
    globalThis.fetch = realFetch
  }
})
