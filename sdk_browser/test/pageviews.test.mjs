import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attachPageViews } from '../pageviews.js'

/** A window with just what page views use: location, history, document, listeners and a manual timer queue. */
function fakeWindow(href, { referrer = '', title = 'Home' } = {}) {
  const listeners = {}
  const timers = []
  const scope = {
    location: null,
    document: { referrer, title },
    history: {
      pushState(_s, _t, url) { scope.location = loc(new URL(url, scope.location.href).href) },
      replaceState(_s, _t, url) { scope.location = loc(new URL(url, scope.location.href).href) },
    },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn) },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] ?? []).filter(f => f !== fn) },
    setTimeout(fn) { timers.push(fn) },
    fire(type) { for (const fn of listeners[type] ?? []) fn() },
    tick() { for (const fn of timers.splice(0)) fn() },
    listeners,
  }
  const loc = (h) => { const u = new URL(h); return { href: u.href, origin: u.origin, pathname: u.pathname, search: u.search, hash: u.hash } }
  scope.location = loc(href)
  return scope
}

function recorder() {
  const events = []
  return { events, track: (name, properties) => events.push({ name, ...properties }) }
}

test('the page the browser opened is a page view with its referrer, title and campaign tags only', () => {
  const w = fakeWindow('https://shop.test/sale?utm_source=newsletter&utm_campaign=winter&token=secret', { referrer: 'https://www.google.com/', title: 'Sale' })
  const client = recorder()
  attachPageViews(client, { scope: w })
  assert.deepEqual(client.events, [{ name: 'page_view', path: '/sale', navigation: 'load', title: 'Sale',
    referrer: 'https://www.google.com/', utm_source: 'newsletter', utm_campaign: 'winter' }])
})

test('moves inside a single-page app are page views from the previous page, after the router has run', () => {
  const w = fakeWindow('https://shop.test/', { referrer: '' })
  const client = recorder()
  attachPageViews(client, { scope: w })
  w.history.pushState({}, '', '/pricing?plan=pro')
  assert.equal(client.events.length, 1, 'sent on the next tick, not inside pushState')
  w.document.title = 'Pricing'
  w.tick()
  assert.deepEqual(client.events[1], { name: 'page_view', path: '/pricing', navigation: 'spa', title: 'Pricing', referrer: 'https://shop.test/' })
  // Rewriting only the query is the same page; back is a new one.
  w.history.replaceState({}, '', '/pricing?plan=team'); w.tick()
  assert.equal(client.events.length, 2)
  w.location = { ...w.location, pathname: '/', href: 'https://shop.test/', search: '' }
  w.fire('popstate'); w.tick()
  assert.equal(client.events.length, 3)
  assert.equal(client.events[2].referrer, 'https://shop.test/pricing')
})

test('hash routes count only when asked for', () => {
  const w = fakeWindow('https://app.test/#/inbox')
  const client = recorder()
  attachPageViews(client, { scope: w, includeHash: true })
  w.location = { ...w.location, hash: '#/settings', href: 'https://app.test/#/settings' }
  w.fire('hashchange'); w.tick()
  assert.deepEqual(client.events.map(e => e.hash), ['#/inbox', '#/settings'])

  const plain = fakeWindow('https://app.test/#/inbox')
  const other = recorder()
  attachPageViews(other, { scope: plain })
  assert.equal(plain.listeners.hashchange, undefined)
})

test('stopping restores the History API and sends nothing more', () => {
  const w = fakeWindow('https://shop.test/')
  const original = w.history.pushState
  const client = recorder()
  const stop = attachPageViews(client, { scope: w })
  assert.notEqual(w.history.pushState, original)
  stop()
  assert.equal(w.history.pushState, original)
  w.fire('popstate'); w.tick()
  assert.equal(client.events.length, 1)
})

test('without a window it does nothing', () => {
  const client = recorder()
  const stop = attachPageViews(client, { scope: {} })
  stop()
  assert.equal(client.events.length, 0)
})
