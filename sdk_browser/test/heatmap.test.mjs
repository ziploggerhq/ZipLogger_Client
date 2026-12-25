// The rules that need no layout. What needs a real page (selectors, positions, dead clicks) is test/browser/heatmap.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ZipLoggerBrowser } from '../index.js'
import { attachHeatmap, PRIVATE_SELECTORS } from '../heatmap.js'
import { ALWAYS_BLOCK_SELECTORS, ALWAYS_MASK_SELECTORS } from '../replay.js'

/** An element just real enough: it is private when `inside` says it sits in something matching that selector. */
function element({ tag = 'button', id = '', inside = [], testId = null } = {}) {
  const el = {
    nodeType: 1, localName: tag, id, parentElement: null, previousElementSibling: null, nextElementSibling: null,
    getAttribute: name => (name === 'data-testid' ? testId : null),
    closest(selector) {
      if (selector === '((') throw new SyntaxError('bad selector')
      return inside.includes(selector) || (tag === 'button' && selector.startsWith('a,button')) ? el : null
    },
    matches: () => tag === 'button',
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 200, height: 50 }),
  }
  return el
}

function fixture(options = {}, clientOptions = {}) {
  const client = new ZipLoggerBrowser({ endpoint: 'http://localhost:9876', apiKey: 'fixture', sessionId: 'heat-session', flushIntervalMs: 60000, ...clientOptions })
  const handlers = new Map()
  const document = { visibilityState: 'visible', documentElement: { scrollWidth: 1000, clientWidth: 1000, scrollHeight: 4000, clientHeight: 800 },
    addEventListener: (n, fn) => handlers.set(n, fn), removeEventListener: n => handlers.delete(n) }
  const scope = { document, location: { pathname: '/orders/8812' }, scrollX: 0, scrollY: 1000, innerHeight: 800, setTimeout, clearTimeout }
  const heat = attachHeatmap(client, options, scope)
  const click = (target = element(), at = {}) => handlers.get('click')?.({ target, clientX: 150, clientY: 110, button: 0, detail: 1, isTrusted: true, ...at })
  const done = () => { heat.stop(); clearTimeout(client._eventTimer); client._events = [] }
  return { client, heat, handlers, scope, click, done, sent: () => client._events.map(e => e.properties) }
}
const ON = { enabled: true, hasConsent: true, sampleRate: 1 }

test('off by default, and nothing is listened to before consent and sampling', () => {
  for (const [options, state] of [[{}, 'disabled'], [{ hasConsent: true, sampleRate: 1 }, 'disabled'], [{ enabled: true, sampleRate: 1 }, 'no_consent'],
    [{ enabled: true, hasConsent: true, sampleRate: 0 }, 'not_sampled'], [{ enabled: true, hasConsent: true, sampleRate: 'all' }, 'not_sampled']]) {
    const f = fixture(options)
    assert.equal(f.heat.state, state); assert.equal(f.handlers.size, 0)
    f.done()
  }
})

test('one click is one event: position in thousandths, no text, no address', () => {
  const f = fixture(ON)
  f.click(element({ id: 'pay-now' }))
  assert.equal(f.client._events.length, 1)
  const [event] = f.client._events
  assert.equal(event.name, 'heatmap_click')
  assert.equal(event.url, undefined); assert.equal(event.page, undefined); assert.equal(event.requestId, undefined)
  assert.deepEqual(event.properties, { schema: 1, zlCollection: 'heatmap', hm_sampled: 1000, hm_route: '/orders/:id', hm_el: '#pay-now',
    hm_tag: 'button', hm_x: 150, hm_y: 278, hm_ex: 250, hm_ey: 200, hm_ew: 200, hm_eh: 13, hm_pw: 1000, hm_ph: 4000, hm_vw: 1000, hm_vh: 800 })
  f.done()
})

test('whatever replay masks or blocks, always and by option, is not recorded', () => {
  // replay's "[data-ziplogger-mask] *" is the inside of a masked element, which closest() already covers.
  for (const s of [...ALWAYS_MASK_SELECTORS.filter(s => !s.endsWith(' *')), ...ALWAYS_BLOCK_SELECTORS]) assert.ok(PRIVATE_SELECTORS.includes(s), s)
  const f = fixture({ ...ON, ignoreSelector: '.pad' }, { sessionReplay: { maskSelector: '.salary', blockSelector: '.chat' } })
  for (const s of [...PRIVATE_SELECTORS, '.pad', '.salary', '.chat']) f.click(element({ inside: [s] }))
  assert.equal(f.client._events.length, 0)
  f.click(); assert.equal(f.client._events.length, 1)
  f.done()
})

test('a privacy selector that cannot be read records nothing rather than everything', () => {
  const f = fixture({ ...ON, ignoreSelector: '((' })
  f.click(); assert.equal(f.client._events.length, 0)
  f.done()
})

test('withdrawing consent drops what was queued and stops listening', () => {
  const f = fixture(ON)
  f.client.track('signup'); f.click()
  f.heat.setConsent(false)
  assert.deepEqual(f.client._events.map(e => e.name), ['signup'])
  assert.equal(f.handlers.size, 0)
  f.heat.setConsent(true); f.click(); assert.equal(f.client._events.length, 2)
  f.done()
})

test('scripted clicks, other buttons and key presses have no place on a heatmap', () => {
  const f = fixture(ON)
  f.click(element(), { isTrusted: false }); f.click(element(), { button: 2 }); f.click(element(), { detail: 0, clientX: 0, clientY: 0 })
  assert.equal(f.client._events.length, 0)
  f.done()
})

test('the third quick click in one place is a rage click, and a page has a cap', () => {
  const f = fixture({ ...ON, maxClicksPerPage: 5 })
  const button = element()
  for (let i = 0; i < 3; i++) f.click(button)
  assert.deepEqual(f.sent().map(p => p.hm_rage), [undefined, undefined, 1])
  f.click(button); f.click(button, { clientX: 290 }); f.click(button)
  assert.equal(f.sent().length, 5)                       // the cap
  f.scope.location.pathname = '/cart'
  f.click(button); assert.equal(f.sent().at(-1).hm_route, '/cart')   // a new page has its own
  f.done()
})

test('made-up ids are not used, and getRoute names the page', () => {
  const f = fixture({ ...ON, getRoute: () => '/orders/:order?tab=1' })
  f.click(element({ id: 'radix-3' })); f.click(element({ id: 'user-839201' })); f.click(element({ testId: 'buy' }))
  assert.deepEqual(f.sent().map(p => p.hm_el), ['button', 'button', '[data-testid="buy"]'])
  assert.equal(f.sent()[0].hm_route, '/orders/:order')
  f.done()
})

test('the core entry does not load it', () => {
  for (const file of ['index.js', 'pageviews.js', 'replay.js', 'react.js'])
    assert.ok(!/heatmap|shared\.js/.test(readFileSync(new URL('../' + file, import.meta.url), 'utf8')), file)
})

test('everything the entries import is in the published package', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const ships = file => pkg.files.some(f => f === file || (f.endsWith('/') && file.startsWith(f)))
  for (const target of Object.values(pkg.exports)) {
    // A plain path is a file to copy, not to import (the service worker), so it has no types.
    const { types, default: entry } = typeof target === 'string' ? { default: target } : target
    if (typeof target !== 'string') assert.ok(ships(types.slice(2)), types)
    assert.ok(ships(entry.slice(2)), entry)
    for (const [, file] of readFileSync(new URL('../' + entry, import.meta.url), 'utf8').matchAll(/^(?:import|export)[^'"]*from '\.\/([^']+)'/gm)) assert.ok(ships(file), `${entry} imports ${file}`)
  }
})
