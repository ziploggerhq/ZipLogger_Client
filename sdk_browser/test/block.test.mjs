// The Bot Protection popup's logic (actor/block.js). The popup itself is checked in a real browser.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const store = new Map()
globalThis.sessionStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) }
globalThis.window = globalThis
const visited = []
const at = (href) => { globalThis.location = { href, assign: (u) => visited.push(u) } }
globalThis.history = { state: null, replaceState: (_s, _t, u) => { globalThis.location.href = u } }

const { blockOf, claimsOf, takeReturn, leaveToVerify, watchRequests } = await import('../actor/block.js')

const NOW = 1_800_000_000_000
const token = (claims) => `h.${Buffer.from(JSON.stringify({ sid: 'vfy_1', exp: NOW / 1000 + 900, ...claims })).toString('base64url')}.s`
const SITE = 'zbs_0123456789abcdef01234567'

beforeEach(() => { store.clear(); visited.length = 0; at('https://shop.example.com/cart?x=1#pay') })

test('only Bot Protection answers count as a block', () => {
  assert.deepEqual(blockOf(403, { error: 'automated_traffic_blocked' }), { code: 'automated_traffic_blocked', site: null })
  assert.deepEqual(blockOf(401, { error: 'bot_verification_required', verifyUrl: `https://app.ziplogger.ai/verify?site=${SITE}&return=x` }),
    { code: 'bot_verification_required', site: SITE })
  assert.equal(blockOf(403, { error: 'forbidden' }), null)
  assert.equal(blockOf(401, 'automated_traffic_blocked'), null)
  assert.equal(blockOf(500, { error: 'automated_traffic_blocked' }), null)
})

test('leaving and coming back: new session, clean address with its hash, and the token', () => {
  store.set('zl_sess', 'sess_old'); store.set('zl_bv', 'old')
  leaveToVerify(`https://app.ziplogger.ai/verify?site=${SITE}`, NOW)
  const u = new URL(visited[0])
  assert.equal(u.searchParams.get('return'), 'https://shop.example.com/cart?x=1')
  assert.equal(store.has('zl_sess'), false)
  assert.equal(store.has('zl_bv'), false)

  const t = token({ cls: 'human' })
  at(`https://shop.example.com/cart?x=1&__zlbv=${t}`)
  assert.deepEqual(takeReturn(NOW + 20_000), { token: t, expiresAt: NOW / 1000 + 900, session: 'vfy_1' })
  assert.equal(location.href, 'https://shop.example.com/cart?x=1#pay')
})

test('a token nobody here asked for, or one that is not human or has expired, is dropped from the address and ignored', () => {
  at(`https://shop.example.com/?__zlbv=${token({ cls: 'human' })}`)
  assert.equal(takeReturn(NOW), null)
  assert.equal(location.href, 'https://shop.example.com/')
  for (const claims of [{ cls: 'bot' }, { cls: 'human', exp: NOW / 1000 - 1 }]) {
    at('https://shop.example.com/'); leaveToVerify('https://app.ziplogger.ai/verify?site=x', NOW)
    at(`https://shop.example.com/?__zlbv=${token(claims)}`)
    assert.equal(takeReturn(NOW), null)
  }
  at('https://shop.example.com/'); leaveToVerify('https://app.ziplogger.ai/verify?site=x', NOW)
  at(`https://shop.example.com/?__zlbv=${token({ cls: 'human', exp: NOW / 1000 + 9e5 })}`)
  assert.equal(takeReturn(NOW + 31 * 60_000), null, 'asked too long ago')
})

test('garbage is not a token', () => { assert.equal(claimsOf('x'), null); assert.equal(claimsOf(null), null) })

test('a refused fetch is reported and the caller still reads its answer; stopping restores fetch', async () => {
  const original = async () => new Response(JSON.stringify({ error: 'automated_traffic_blocked' }), { status: 403, headers: { 'content-type': 'application/json' } })
  globalThis.fetch = original
  const seen = []
  const stop = watchRequests((b) => seen.push(b))
  const res = await fetch('/api/pay', { method: 'post' })
  assert.deepEqual(await res.json(), { error: 'automated_traffic_blocked' })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(seen, [{ code: 'automated_traffic_blocked', site: null, method: 'POST' }])
  stop()
  assert.equal(globalThis.fetch, original)
})
