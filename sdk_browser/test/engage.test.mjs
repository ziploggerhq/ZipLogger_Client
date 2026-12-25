// Engage's decisions and its outbox (engage/rules.js, engage/outbox.js). What appears on a page is checked in a real browser.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { answerProblem, askedQuestions, bubblesOf, eventMatches, mayShow, onPage, pageMatches, parseMarkdown, safeLink, safeMedia, videoOf } from '../engage/rules.js'
import { Outbox } from '../engage/outbox.js'
import { attachEngage } from '../engage.js'

test('only addresses that cannot run code are links', () => {
  for (const ok of ['/orders?id=1#x', 'https://a.example/x', 'http://a.example/', 'mailto:a@b.co']) assert.ok(safeLink(ok), ok)
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil.example', '/\\evil.example', 'https://user:pw@a.example/', 'blob:https://a/x', '', null, 5])
    assert.equal(safeLink(bad), null, String(bad))
  assert.equal(safeMedia('http://a.example/x.png'), null)
  assert.equal(safeMedia('data:image/svg+xml,<svg onload=alert(1)>'), null)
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
