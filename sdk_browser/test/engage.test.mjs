// Engage's decisions and its outbox (engage/rules.js, engage/outbox.js). What appears on a page is checked in a real browser.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { answerProblem, askedQuestions, bubblesOf, eventMatches, linked, mayShow, onPage, pageMatches, parseMarkdown, safeLink, safeMedia, videoOf } from '../engage/rules.js'
import { Conversations } from '../engage/conversations.js'
import { Outbox } from '../engage/outbox.js'
import { attachEngage } from '../engage.js'

test('only addresses that cannot run code are links', () => {
  for (const ok of ['/orders?id=1#x', 'https://a.example/x', 'http://a.example/', 'mailto:a@b.co']) assert.ok(safeLink(ok), ok)
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil.example', '/\\evil.example', 'https://user:pw@a.example/', 'blob:https://a/x', '', null, 5])
    assert.equal(safeLink(bad), null, String(bad))
  assert.equal(safeMedia('http://a.example/x.png'), null)
  assert.equal(safeMedia('data:image/svg+xml,<svg onload=alert(1)>'), null)
})

test('no file has a lookbehind: Safari before 16.4 refuses the whole file, and the bundle of the site with it', () => {
  const root = new URL('../', import.meta.url)
  const files = readdirSync(root, { recursive: true }).map((f) => f.replaceAll('\\', '/')).filter((f) => f.endsWith('.js') && !f.includes('node_modules/'))
  assert.ok(files.includes('engage/rules.js'))
  for (const f of files) assert.doesNotMatch(readFileSync(new URL(f, root), 'utf8'), /\(\?<[=!]/, f)
  // And before 15.4 it has neither of these.
  for (const f of files) assert.doesNotMatch(readFileSync(new URL(f, root), 'utf8'), /\.(at\(-|findLast)/, f)
})

test('what stands before *these* and _these_ stays', () => {
  const flat = (text) => parseMarkdown(text)[0].children.map((c) => (c.type === 'italic' ? `<${c.children[0].text}>` : c.text)).join('|')
  assert.equal(flat('an *a* (_b_) *c*, _d_'), 'an |<a>| (|<b>|) |<c>|, |<d>')
  assert.equal(flat('*a* x_b_ y*c*'), '<a>| x_b_ y*c*')
})

test('videos: files, and only the known players with a clean id', () => {
  assert.deepEqual(videoOf('https://cdn.example/v.mp4'), { file: 'https://cdn.example/v.mp4' })
  assert.equal(videoOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ').embed, 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ')
  assert.equal(videoOf('https://youtu.be/dQw4w9WgXcQ').embed, 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ')
  assert.equal(videoOf('https://vimeo.com/123456789').embed, 'https://player.vimeo.com/video/123456789?dnt=1')
  assert.equal(videoOf('https://www.youtube.com/watch?v=%22onload%3D'), null)
  assert.equal(videoOf('https://evil.example/watch?v=dQw4w9WgXcQ'), null)
  assert.equal(videoOf('https://notvimeo.com/123456789'), null)
})

test('markdown is a tree of known things; HTML in it is text', () => {
  const all = JSON.stringify(parseMarkdown('# Hi **there**\n\nA [link](https://a.example) and `code`\nsecond line\n\n- one\n- *two*\n\n1. first'))
  for (const part of ['"heading"', '"bold"', '"link"', '"code"', '"break"', '"italic"', '"ordered":true']) assert.ok(all.includes(part), part)
  assert.deepEqual(parseMarkdown('<img src=x onerror=alert(1)>'), [{ type: 'paragraph', children: [{ type: 'text', text: '<img src=x onerror=alert(1)>' }] }])
  assert.deepEqual(parseMarkdown('[x](javascript:alert(1))')[0].children[0], { type: 'text', text: 'x' })
  assert.deepEqual(parseMarkdown('snake_case_name and 2*3*4')[0].children, [{ type: 'text', text: 'snake_case_name and 2*3*4' }])
  // Nothing in it takes forever.
  const started = Date.now()
  parseMarkdown('*_`['.repeat(1200)); parseMarkdown('**'.repeat(2500)); parseMarkdown('[a](' .repeat(1200))
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`)
})

test('page conditions', () => {
  const at = 'https://app.example/orders/42?tab=a'
  assert.ok(pageMatches({ op: 'starts_with', value: '/orders' }, at))
  assert.ok(pageMatches({ op: 'equals', value: '/orders/42' }, at))
  assert.ok(!pageMatches({ op: 'equals', value: '/orders' }, at))
  assert.ok(pageMatches({ op: 'glob', value: '/orders/*' }, at))
  assert.ok(pageMatches({ op: 'glob', value: 'https://*.example/orders/*' }, at))
  assert.ok(!pageMatches({ op: 'glob', value: '/a.b' }, 'https://app.example/aXb'))
  assert.ok(onPage(undefined, at))
  assert.ok(!onPage({ pages: [{ op: 'contains', value: 'orders' }], excludePages: [{ op: 'contains', value: 'tab=a' }] }, at))
})

test('event conditions', () => {
  const t = { type: 'event', event: 'Checkout_Started', properties: [{ property: 'total', op: 'gte', value: '100' }, { property: 'plan', op: 'neq', value: 'pro' }] }
  assert.ok(eventMatches(t, 'checkout_started', { total: 120 }))
  assert.ok(!eventMatches(t, 'checkout_started', { total: 99 }))
  assert.ok(!eventMatches(t, 'checkout_started', { total: 120, plan: 'Pro' }))
  assert.ok(!eventMatches(t, 'checkout_started', {}))
  assert.ok(!eventMatches(t, 'signup', { total: 120 }))
  // The dashboard has names the way the server stores them; sites write them as they like.
  assert.ok(eventMatches(t, ' Checkout  Started', { total: 120 }))
  assert.ok(eventMatches({ type: 'event', event: 'Checkout-Started' }, 'checkout_started'))
  assert.ok(!eventMatches({ type: 'event', event: 'הזמנה' }, '!'))
})

test('how often something may appear, as the server counts it', () => {
  const now = 1_800_000_000_000
  const hour = 3_600_000
  const m = (frequency, kind = 'message') => ({ kind, frequency })
  assert.ok(mayShow(m(), undefined, 's', now))
  assert.ok(!mayShow(m(), { count: 1, last: now - hour }, 's', now), 'once is the default')
  assert.ok(!mayShow(m({ mode: 'session' }), { count: 1, last: now, session: 's' }, 's', now))
  assert.ok(mayShow(m({ mode: 'session' }), { count: 1, last: now, session: 'r' }, 's', now))
  assert.ok(!mayShow(m({ mode: 'always' }), { count: 1, last: now, dismissed: now }, 's', now), 'closing it stops it')
  assert.ok(mayShow(m({ mode: 'always', stopOnDismiss: false }), { count: 1, last: now, dismissed: now }, 's', now))
  assert.ok(!mayShow(m({ mode: 'always' }), { count: 1, last: now, clicked: now }, 's', now))
  assert.ok(mayShow(m({ mode: 'always' }, 'survey'), { count: 1, last: now, clicked: now }, 's', now), 'a click only stops messages')
  assert.ok(!mayShow(m({ mode: 'always', maxImpressions: 3 }), { count: 3, last: now }, 's', now))
  assert.ok(!mayShow(m({ mode: 'always', cooldownHours: 24 }), { count: 1, last: now - 23 * hour }, 's', now))
  assert.ok(mayShow(m({ mode: 'always', cooldownHours: 24 }), { count: 1, last: now - 25 * hour }, 's', now))
  assert.ok(!mayShow(m({ mode: 'once', repeatAfterDays: 90 }, 'nps'), { last: now - 89 * 24 * hour }, 's', now))
  assert.ok(mayShow(m({ mode: 'once', repeatAfterDays: 90 }, 'nps'), { last: now - 90 * 24 * hour }, 's', now))
})

test('survey questions follow the answers, and an answer to a hidden question does not count', () => {
  const qs = [{ id: 'a' }, { id: 'b', showIf: [{ questionId: 'a', op: 'eq', value: 'Yes' }] }, { id: 'c', showIf: [{ questionId: 'b', op: 'answered' }] }, { id: 'd', showIf: [{ questionId: 'a', op: 'neq', value: 'yes' }] }]
  assert.deepEqual(askedQuestions(qs, {}).map((q) => q.id), ['a', 'd'])
  assert.deepEqual(askedQuestions(qs, { a: 'yes', b: 'x' }).map((q) => q.id), ['a', 'b', 'c'])
  assert.deepEqual(askedQuestions(qs, { a: 'no', b: 'x' }).map((q) => q.id), ['a', 'd'])
  assert.equal(answerProblem({ type: 'short_text', required: true }, '  '), 'required')
  assert.equal(answerProblem({ type: 'number', min: 1, max: 5 }, '9'), 'invalid')
  assert.equal(answerProblem({ type: 'email' }, 'nobody'), 'invalid')
  assert.equal(answerProblem({ type: 'email' }, ''), null)
})

const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) } }
const event = (id, who = { anonymousId: 'a' }) => ({ id, kind: 'event', who, body: { id } })

test('the outbox keeps what could not be delivered, across pages, and drops what never will be', async () => {
  const storage = memory()
  let answer = { ok: false, status: 503, retryAfterMs: 60_000 }
  const sent = []
  const dropped = []
  const make = () => new Outbox({ storage, delayMs: 60_000, send: async (path, body) => { sent.push([path, body]); return answer }, onDropped: (i) => dropped.push(i.id) })
  let o = make()
  o.add(event('e1')); o.add(event('e2')); o.add(event('e3', { anonymousId: 'b' }))
  await o.flush()
  assert.equal(o.size, 3)
  o.close()
  o = make()                                                    // the next page
  assert.equal(o.size, 3)
  answer = { ok: true, status: 202 }
  sent.length = 0
  await o.flush()
  assert.equal(o.size, 0)
  assert.deepEqual(sent.map(([, b]) => b.events.map((e) => e.id)), [['e1', 'e2'], ['e3']], 'one visitor per request')
  answer = { ok: false, status: 400 }
  o.add(event('bad'))
  await o.flush()
  assert.deepEqual(dropped, ['bad'])
  assert.equal(o.size, 0)
  o.close()
})

test('an answer given while the previous one is being sent is not lost', async () => {
  const storage = memory()
  const sent = []
  let o
  const response = (n) => ({ id: 'r1', kind: 'response', who: {}, body: { answers: { n } } })
  o = new Outbox({ storage, delayMs: 60_000, send: async (_p, body) => { sent.push(body.answers.n); if (body.answers.n === 1) o.add(response(2)); return { ok: true, status: 200 } } })
  o.add(response(1))
  await o.flush()
  assert.deepEqual(sent, [1, 2])
  assert.equal(o.size, 0)
  o.close()
})

test('a full storage loses nothing on this page, and is used again when there is room', async () => {
  const storage = memory()
  const put = storage.setItem.bind(storage)
  let full = false
  storage.setItem = (k, v) => { if (full) throw new Error('QuotaExceededError'); put(k, v) }
  const sent = []
  const o = new Outbox({ storage, delayMs: 60_000, send: async (_p, b) => { sent.push(...b.events.map((e) => e.id)); return { ok: true, status: 202 } } })
  o.add(event('e1'))
  full = true
  o.add(event('e2')); o.add(event('e3'))
  assert.equal(o.size, 3)
  await o.flush()
  assert.deepEqual(sent, ['e1', 'e2', 'e3'])
  assert.equal(o.size, 0)
  full = false
  o.add(event('e4'))
  assert.equal(JSON.parse(storage.getItem('zl_eng_q')).length, 1)
  o.close()
})

test('on a server Engage does nothing, and answers', async () => {
  const engage = attachEngage({ _apiKey: 'k', _detach: [] })
  assert.equal(await engage.messaging.show('x'), false)
  assert.equal((await engage.push.requestPermission()).status, 'unsupported')
  assert.equal(engage.changelog.unread(), 0)
  engage.setUser({ traits: { a: 1 } }); engage.on('ready', () => {})(); engage.close()
})

test('a chat has one bubble for each paragraph; a heading stays with its text and a list with its introduction', () => {
  const shape = (text) => bubblesOf(text).map((b) => b.map((x) => x.type).join('+'))
  assert.deepEqual(shape('Hi\n\nThere\nyou'), ['paragraph', 'paragraph'])
  assert.deepEqual(shape('New:\n- one\n- two\n\n## How\nLike this\n\nBye'), ['paragraph+list', 'heading+paragraph', 'paragraph'])
  assert.deepEqual(shape('- alone'), ['list'])
  assert.deepEqual(shape('## One\n## Two\n- x'), ['heading+heading+list'])
  assert.deepEqual(shape(''), [])
  assert.deepEqual(shape(undefined), [])
})

test('what people write: only http addresses become links, without the full stop after them', () => {
  assert.deepEqual(linked('See https://a.example/x?y=1. Or (http://b.example)!'), [{ text: 'See ' }, { text: 'https://a.example/x?y=1', href: 'https://a.example/x?y=1' }, { text: '. Or (' }, { text: 'http://b.example', href: 'http://b.example' }, { text: ')!' }].map((p) => (p.href ? { ...p, href: safeLink(p.text) } : p)))
  for (const plain of ['javascript:alert(1)', '<a href="x">y</a>', 'data:text/html,x', '', 'https://']) assert.ok(linked(plain).every((p) => !p.href), plain)
  assert.equal(linked('שלום https://a.example ולהתראות').map((p) => p.text).join(''), 'שלום https://a.example ולהתראות')
})

// ---- the chat's store ---------------------------------------------------------------------------------------------------

/** A browser with a server that answers what `handle` says. Time only passes when the test says so. */
function chat(handle, { user = null, verified = false, local = memory(), session = memory(), open = true } = {}) {
  const calls = []
  const timers = []
  let n = 0
  const env = { user, verified, open, awake: true, now: Date.parse('2026-12-26T10:00:00Z') }
  const c = new Conversations({
    local, session, newId: () => `id-${String(++n).padStart(4, '0')}-abcdefghijkl`, now: () => env.now,
    post: async (path, body) => { calls.push({ path: path.split('/').at(-1), ...body }); return handle(path.split('/').at(-1), body, calls) },
    who: () => ({ key: env.user, verified: env.verified }), screen: () => ({ open: env.open, seeing: env.open && c.current(), awake: env.awake }),
    arrived: (x) => { env.arrived = x.id }, later: (ms, fn) => { timers.push({ ms, fn }); return timers.length }, cancel: (i) => { if (i) timers[i - 1] = null },
  })
  const settle = () => new Promise((r) => setImmediate(() => setImmediate(() => setImmediate(r))))
  /** Runs what waits, and says how long it would have waited. */
  const pass = async () => { const waiting = timers.splice(0, timers.length, ...timers.map(() => null)).filter(Boolean); for (const t of waiting) t.fn(); await settle(); return waiting.map((t) => t.ms) }
  return { c, calls, env, local, session, settle, pass, waiting: () => timers.filter(Boolean).map((t) => t.ms) }
}
const row = (id, more = {}) => ({ id, status: 'open', unread: 0, lastFrom: 'visitor', preview: 'x', lastMessageAt: '2026-12-26T09:59:00Z', ...more })
const ok = (data) => ({ ok: true, status: 200, data })
const saved = (b, n = 1) => ok({ conversation: row(b.conversation), message: { n, id: b.id, from: 'visitor', text: b.message, at: '2026-12-26T10:00:00Z' } })

test('a visitor who never wrote costs no request; the first message makes the secret and starts the conversation', async () => {
  let n = 0
  const x = chat((path, b) => (path === 'messages' ? saved(b, ++n) : path === 'conversations' ? ok({ conversations: [] }) : ok({ conversation: row(b.conversation), messages: [], more: false })))
  x.c.soon(0); await x.pass()
  assert.deepEqual([x.calls, x.waiting()], [[], []])
  void x.c.send('one'); void x.c.send('two', 'a@b.co')
  assert.deepEqual(x.c.messages().map((m) => [m.text, m.state]), [['one', 'sending'], ['two', 'sending']])
  await x.settle(); await x.settle()
  const sent = x.calls.filter((c) => c.path === 'messages')
  assert.deepEqual(sent.map((c) => [c.message, c.start]), [['one', true], ['two', false]])
  assert.equal(new Set(sent.map((c) => c.token)).size, 1)
  assert.match(sent[0].token, /^[a-z0-9]{32,128}$/i)
  assert.deepEqual(x.c.messages().map((m) => [m.text, m.state]), [['one', undefined], ['two', undefined]])
})

test('a message is tried again with the same id, then waits for the visitor; what follows it does not overtake it', async () => {
  let up = false
  const x = chat((path, b) => (path !== 'messages' ? ok({ conversations: [] }) : up ? saved(b, b.message === 'one' ? 1 : 2) : { ok: false, status: 0 }))
  void x.c.send('one'); void x.c.send('two')
  await x.settle(); await x.pass(); await x.pass()
  assert.deepEqual(x.c.messages().map((m) => m.state), ['failed', 'failed'])
  assert.deepEqual([...new Set(x.calls.map((c) => c.message))], ['one'])
  assert.equal(new Set(x.calls.map((c) => c.id)).size, 1)
  up = true
  for (const m of x.c.messages()) void x.c.again(m.id)
  await x.settle(); await x.settle()
  assert.deepEqual(x.c.messages().map((m) => [m.text, m.state]), [['one', undefined], ['two', undefined]])
})

test('written just before the page was left: the next page sends it, once', async () => {
  const first = chat(() => new Promise(() => {}))
  void first.c.send('bye')
  const next = chat((path, b) => (path === 'messages' ? saved(b) : ok({ conversations: [] })), { local: first.local, session: first.session })
  assert.deepEqual(next.c.messages().map((m) => m.text), ['bye'])
  await next.c.flush()
  assert.deepEqual([next.calls[0].id, next.calls[0].token], [first.calls[0].id, first.calls[0].token])
  // For somebody else on the same tab it is not there.
  const dana = chat(() => new Promise(() => {}), { user: 'dana' })
  void dana.c.send('mine')
  for (const user of ['gil', null]) assert.deepEqual(chat(() => ok({}), { session: dana.session, user }).c.messages(), [])
})

test('what was not sent before signing in belongs to who signed in, and to nobody after them', () => {
  const first = chat(() => new Promise(() => {}))
  void first.c.send('bye')
  const next = (user) => chat(() => new Promise(() => {}), { local: first.local, session: first.session, user }).c
  const as = (user) => next(user).messages().map((m) => m.text)
  // The visitor who has a name now is the same one, also when nothing was answered since.
  assert.deepEqual(as('dana'), ['bye'])
  for (const user of ['gil', null]) assert.deepEqual([as(user), next(user).secret(false)], [[], null])
  assert.deepEqual([as('dana'), next('dana').secret(false).token], [['bye'], first.calls[0].token])
})

test('a deleted conversation: what is written next starts another one', async () => {
  const x = chat((path, b) => (path === 'messages' ? (b.start ? saved(b) : { ok: false, status: 404 }) : ok({ conversations: [] })))
  x.c.rows = [row('old-one')]; x.c.at = 'old-one'; x.c.secret(true)
  await x.c.send('Hello?')
  const [before, after] = x.calls.filter((c) => c.path === 'messages')
  assert.deepEqual([before.conversation, before.start, after.start], ['old-one', false, true])
  assert.notEqual(after.conversation, 'old-one')
  assert.equal(x.c.current(), after.conversation)
  assert.deepEqual(x.c.list().map((c) => c.id), [after.conversation])
})

test('each person has their own secret, and what was written before signing in comes along', async () => {
  const x = chat((path, b) => (path === 'messages' ? saved(b) : ok({ conversations: [] })))
  await x.c.send('hi')
  const anonymous = x.calls[0].token
  x.env.user = 'dana'; x.c.reset()
  assert.deepEqual(x.c.secret(false), { token: anonymous, earlier: undefined })
  // Somebody else on this browser starts with nothing.
  x.env.user = 'gil'; x.c.reset()
  assert.equal(x.c.secret(false), null)
  // Dana wrote again before signing in: her secret stays, the other is handed over once.
  x.env.user = null; x.c.reset()
  await x.c.send('me again')
  const second = x.calls.at(-1).token
  assert.notEqual(second, anonymous)
  x.env.user = 'dana'; x.c.reset()
  await x.c.look()
  assert.deepEqual([x.calls.at(-1).token, x.calls.at(-1).earlier], [anonymous, second])
  assert.deepEqual(x.c.secret(false), { token: anonymous, earlier: undefined })
})

test('how often it looks: seconds while it is read, seldom when closed, never in the background, and less after a failure', async () => {
  let status = 200
  const x = chat((path, b) => (status !== 200 ? { ok: false, status } : path === 'conversations' ? ok({ conversations: [row('c1')] }) : ok({ conversation: row('c1'), messages: b.after ? [] : [{ n: 1, id: 'm1', from: 'visitor', text: 'x' }], more: false })))
  x.c.secret(true); x.c.at = 'c1'
  await x.c.look()
  assert.deepEqual(x.waiting(), [4000])
  await x.pass()
  assert.deepEqual(x.calls.map((c) => c.path), ['conversations', 'thread', 'thread'])
  assert.deepEqual(x.calls.map((c) => c.after), [undefined, undefined, 1])
  x.env.open = false; await x.pass(); assert.deepEqual(x.waiting(), [30_000])
  x.env.now += 5 * 3_600_000; await x.pass(); assert.deepEqual(x.waiting(), [120_000])
  x.env.now += 30 * 86_400_000; await x.pass(); assert.deepEqual(x.waiting(), [])
  x.env.open = true
  status = 503; await x.c.look(); assert.deepEqual(x.waiting(), [5000]); await x.pass(); assert.deepEqual(x.waiting(), [10_000])
  status = 403; await x.pass(); assert.deepEqual(x.waiting(), [900_000])
  status = 200; x.env.awake = false; await x.pass(); assert.deepEqual(x.waiting(), [])
})

test('an answer is told once: from the list while the panel is closed, from the thread while it is open', async () => {
  let unread = 0
  const messages = [{ n: 1, id: 'm1', from: 'visitor', text: 'x' }]
  const x = chat((path, b) => (path === 'conversations' ? ok({ conversations: [row('c1', { unread })] }) : ok({ conversation: row('c1'), messages: messages.filter((m) => m.n > (b.after || 0)), more: false })))
  x.c.secret(true); x.c.at = 'c1'; x.env.open = false
  await x.c.look(); assert.equal(x.env.arrived, undefined)
  unread = 1; await x.c.look(); assert.equal(x.env.arrived, 'c1'); assert.equal(x.c.unread(), 1)
  x.env.arrived = undefined; await x.c.look(); assert.equal(x.env.arrived, undefined)
  messages.push({ n: 3, id: 'm3', from: 'team', text: 'y' })
  x.env.open = true; await x.c.look()
  assert.equal(x.c.unread(), 0); assert.equal(x.env.arrived, undefined)
  unread = 0
  messages.push({ n: 4, id: 'm4', from: 'team', text: 'z' }); await x.c.look()
  assert.equal(x.env.arrived, 'c1')
  assert.deepEqual(x.c.messages().map((m) => m.n), [1, 3, 4])
})

test('both sides write at once: an answer saved just before the visitor\'s message is still fetched', async () => {
  const messages = [{ n: 1, id: 'm1', from: 'visitor', text: 'x' }]
  const x = chat((path, b) => {
    if (path === 'conversations') return ok({ conversations: [row('c1')] })
    if (path === 'thread') return ok({ conversation: row('c1'), messages: messages.filter((m) => m.n > (b.after || 0)), more: false })
    messages.push({ n: 3, id: b.id, from: 'visitor', text: b.message })
    return ok({ conversation: row('c1', { unread: 1 }), message: messages.at(-1) })
  })
  x.c.secret(true); x.c.at = 'c1'
  await x.c.look()
  messages.push({ n: 2, id: 'm2', from: 'team', text: 'y' })
  await x.c.send('me too')
  assert.equal(x.env.arrived, 'c1')
  await x.c.look()
  assert.deepEqual(x.c.messages().map((m) => m.n), [1, 2, 3])
})

test('a message whose answer is late is shown once when the thread has it, and not sent again', async () => {
  const there = []
  let id, lose
  const x = chat((path, b) => {
    if (path === 'conversations') return ok({ conversations: [row(id)] })
    if (path === 'thread') return ok({ conversation: row(id), messages: there.filter((m) => m.n > (b.after || 0)), more: false })
    id = b.conversation
    there.push({ n: there.length + 1, id: b.id, from: 'visitor', text: b.message })
    return b.message === 'two' ? new Promise((r) => { lose = () => r({ ok: false, status: 0 }) }) : ok({ conversation: row(id), message: there.at(-1) })
  })
  const shown = () => x.c.messages().map((m) => [m.text, m.state])
  void x.c.send('one'); void x.c.send('two'); await x.settle()
  assert.deepEqual(shown(), [['one', undefined], ['two', 'sending']])
  await x.c.look()
  assert.deepEqual(shown(), [['one', undefined], ['two', undefined]])
  assert.doesNotMatch(x.session.getItem('zl_eng_chat_tab'), /two/)
  // Nor does it hold back what is written next.
  void x.c.send('three')
  lose(); await x.settle()
  assert.deepEqual(shown(), [['one', undefined], ['two', undefined], ['three', undefined]])
  assert.deepEqual(x.calls.filter((c) => c.path === 'messages').map((c) => c.message), ['one', 'two', 'three'])
})

test('somebody signs in while a request is on its way: looking goes on, and what they had not sent goes out', async () => {
  let free
  const x = chat((path, b) => (path === 'messages' ? saved(b) : path === 'conversations' && !free ? new Promise((r) => { free = () => r(ok({ conversations: [] })) }) : ok({ conversations: [] })))
  x.c.secret(true)
  const first = x.c.look()
  x.env.user = 'dana'; x.c.reset(); x.c.soon(300); await x.pass()
  free(); await first
  assert.deepEqual(x.waiting(), [0])
  await x.pass()
  assert.equal(x.waiting().length, 1)

  const stuck = chat(() => new Promise(() => {}))
  void stuck.c.send('bye')
  const next = chat((path, b) => (path === 'messages' ? saved(b) : ok({ conversations: [] })), { local: stuck.local, session: memory() })
  next.c.session = stuck.session; next.env.user = 'dana'; next.c.reset()
  await next.c.flush()
  assert.deepEqual(next.c.messages().map((m) => [m.text, m.state]), [['bye', undefined]])
})

test('a list that was on its way when a conversation started does not take it away', async () => {
  let free
  const x = chat((path, b) => (path === 'messages' ? saved(b) : new Promise((r) => { free = () => r(ok({ conversations: [] })) })))
  x.c.secret(true)
  const look = x.c.look()
  await x.c.send('new here')
  free(); await look
  assert.deepEqual(x.c.messages().map((m) => m.text), ['new here'])
  assert.ok(x.c.current())
})

test('an answer that breaks off is an answer that did not come', async () => {
  let broken = true
  const x = chat((path, b) => (broken ? { ok: true, status: 200, data: null } : path === 'messages' ? saved(b) : ok({ conversations: [] })))
  x.c.secret(true)
  await x.c.look()
  assert.deepEqual([x.c.looking, x.waiting()], [false, [5000]])
  void x.c.send('one'); await x.settle(); await x.pass(); await x.pass()
  assert.deepEqual(x.c.messages().map((m) => m.state), ['failed'])
  broken = false; void x.c.again(x.c.messages()[0].id); await x.settle()
  assert.deepEqual(x.c.messages().map((m) => m.state), [undefined])
})
