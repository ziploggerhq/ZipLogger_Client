import { test } from 'node:test'
import assert from 'node:assert/strict'
import { faint, Store } from '../bridge.js'

function make() {
  const t = { said: [], timers: [], changed: 0 }
  t.store = new Store({ post: (m) => t.said.push(m), changed: () => t.changed++, later: (ms, fn) => { const timer = { ms, fn }; t.timers.push(timer); return timer }, cancel: (x) => { t.timers = t.timers.filter((y) => y !== x) } })
  t.pass = () => { for (const x of t.timers.splice(0)) x.fn() }
  return t
}
const m = (id, from = 'team') => ({ id, from, text: id })
const list = [{ id: 'a', unread: 0 }, { id: 'b', unread: 1 }]

test('a state with holes in it is still a state', () => {
  const { store } = make()
  for (const odd of [undefined, null, [], 'x', { list: null, messages: {}, theme: null, chat: 'x', labels: { send: null, close: 'Fermer' }, draft: 5, language: 'not a language' }]) store.take(odd)
  assert.deepEqual([store.list(), store.messages(), store.current(), store.more(), store.wantsEmail()], [[], [], null, false, false])
  assert.deepEqual([store.state.labels.close, store.state.labels.send, store.state.draft, store.state.dir, store.state.language], ['Fermer', 'Send', '', 'ltr', ''])
  store.take({ language: 'he_IL', dir: 'rtl' })
  assert.deepEqual([store.state.language, store.state.dir], ['he-IL', 'rtl'])
  assert.deepEqual([undefined, null, 'x', 0, true, false].map((listing) => { store.take({ listing }); return store.state.listing }), [undefined, undefined, undefined, undefined, true, false])
})

test('a conversation that was opened is shown at once, and an answer from before does not bring the old one back', () => {
  const t = make()
  t.store.take({ current: 'a', list, messages: [m('1')], more: true })
  t.store.open('b')
  assert.deepEqual(t.said, [{ type: 'open', id: 'b' }])
  assert.deepEqual([t.store.current(), t.store.messages(), t.store.more()], ['b', [], false])
  t.store.take({ current: 'a', list: list.slice(1), messages: [m('1')] })
  assert.deepEqual([t.store.current(), t.store.messages(), t.store.list().length], ['b', [], 1])
  t.store.take({ current: 'b', list, messages: [m('2')] })
  assert.equal(t.store.messages()[0].id, '2')
  assert.equal(t.timers.length, 0)
  t.store.take({ current: 'a', list, messages: [m('1')] })
  assert.equal(t.store.current(), 'a', 'later the app may go where it wants')
})

test('when the app stays where it was, so does the page', () => {
  const t = make()
  t.store.take({ current: 'a', list, messages: [m('1')] })
  t.store.open('b')
  t.store.take({ current: 'a', list, messages: [m('1'), m('2')] })
  t.pass()
  assert.deepEqual([t.store.current(), t.store.messages().length, t.changed], ['a', 2, 1])
})

test('a new conversation gets its id from the app with the first message', () => {
  const t = make()
  t.store.take({ current: 'a', list, messages: [m('1')] })
  t.store.begin()
  assert.deepEqual([t.store.current(), t.store.messages()], [null, []])
  t.store.send('Hello', undefined)
  t.store.take({ current: 'new', list, messages: [m('x', 'visitor')] })
  assert.equal(t.store.current(), 'new')
  assert.deepEqual(JSON.parse(JSON.stringify(t.said)), [{ type: 'begin' }, { type: 'send', text: 'Hello' }])
})

test('earlier messages: done when they are here, or when nothing came', async () => {
  const t = make()
  t.store.take({ current: 'a', messages: [m('5')], more: true })
  let done = 0
  const first = t.store.older().then(() => done++)
  t.store.take({ current: 'a', messages: [m('5'), m('6')], more: true })
  await Promise.resolve()
  assert.equal(done, 0, 'a new message is not an earlier one')
  t.store.take({ current: 'a', messages: [m('4'), m('5'), m('6')], more: true })
  await first
  assert.deepEqual([done, t.timers.length], [1, 0])
  const second = t.store.older()
  t.pass()
  await second
  const third = t.store.older()
  t.store.open('b')
  await third
  assert.deepEqual(t.said.map((x) => x.type), ['older', 'older', 'older', 'open'])
})

test('a colour with an opacity', () => assert.equal(faint('#0a141e', 0.18), 'rgba(10,20,30,0.18)'))
