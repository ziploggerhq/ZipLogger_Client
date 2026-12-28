// How Engage looks: what a workspace and one experience together mean, and where the light and the arrow go. In a real browser: tools/engage-e2e/sdk.mjs of the service.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LOOKS, look } from '../engage/dom.js'
import { GAP, around, lit, reach } from '../engage/pointer.js'

test('nothing chosen looks as it always did, and a name nobody knows is the default', () => {
  const l = look({}, {})
  for (const [k, known] of Object.entries(LOOKS)) assert.equal(l[k], known[0], k)
  for (const k of Object.keys(LOOKS)) assert.equal(look({}, { [k]: 'url(evil)' })[k], LOOKS[k][0], k)
  assert.equal(look(undefined, undefined).pointer, 'arrow')
  for (const p of LOOKS.pointer) assert.ok(GAP[p] > 0, p)
})

test('one experience goes over the workspace, and an own colour does not end in the gradient of the workspace', () => {
  const theme = { accentColor: '#111111', accentTo: '#222222', background: '#fafafa', backgroundTo: '#eeeeee', pointer: 'curved', radius: 20 }
  assert.deepEqual([look(theme, {}).accentTo, look(theme, {}).pointer, look(theme, {}).radius], ['#222222', 'curved', 20])
  const own = look(theme, { accentColor: '#333333', pointer: 'line', radius: 0 })
  assert.equal(own.accent, '#333333')
  assert.ok(!own.accentTo)
  assert.equal(own.backgroundTo, '#eeeeee')
  assert.deepEqual([own.pointer, own.radius], ['line', 0])
})

test('only colours become colours, and numbers stay in their range', () => {
  const l = look({}, { accentColor: 'red;}body{display:none', background: 'url(https://evil.example)', overlayColor: 'expression(1)', overlayOpacity: 900, borderWidth: 99, highlightPadding: -5 })
  assert.doesNotMatch(JSON.stringify(l), /evil|display|expression/)
  assert.ok(l.overlayOpacity <= 95 && l.borderWidth <= 8 && l.highlightPadding >= 0, JSON.stringify(l))
})

const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height })

test('the light is a little larger than the element and follows its corners; a circle goes round all of it', () => {
  const z = lit(rect(100, 50, 80, 30), { highlightPadding: 6, highlightShape: 'auto' }, 4)
  assert.deepEqual([z.left, z.top, z.width, z.height, z.radius], [94, 44, 92, 42, 10])
  assert.equal(lit(rect(0, 0, 40, 40), { highlightPadding: 0 }, 99).radius, 20)   // a round button stays round
  const c = lit(rect(100, 50, 80, 30), { highlightPadding: 0, highlightShape: 'circle' })
  assert.ok(Math.abs(c.radius - Math.hypot(40, 15)) < 1e-9 && c.width === c.height && c.left + c.radius === 140)
  assert.equal(around(z, 800, 600).replace(/[-\d.]+/g, '#'), around(c, 300, 200).replace(/[-\d.]+/g, '#'))   // or the browser cannot move between them
  assert.match(around(z, 800, 600), /^M0 0H800V600H0Z/)
})

test('an arrow goes from the card to the element on each side, and is not drawn without room', () => {
  const target = rect(400, 300, 100, 40)
  const cards = { bottom: rect(300, 420, 300, 150), top: rect(300, 70, 300, 150), right: rect(580, 240, 300, 150), left: rect(20, 240, 300, 150) }
  for (const curved of [false, true]) for (const [side, card] of Object.entries(cards)) {
    const { from, bend, to } = reach(card, target, side, curved)
    const upright = side === 'top' || side === 'bottom'
    const near = { bottom: target.bottom, top: target.top, right: target.right, left: target.left }[side]
    assert.ok(Math.abs((upright ? to.y : to.x) - near) <= 8, `${side} ends at the element`)
    assert.ok(upright ? to.x >= 400 && to.x <= 500 : to.y >= 300 && to.y <= 340, `${side} ends beside it`)
    assert.ok(upright ? from.x >= card.left && from.x <= card.right : from.y >= card.top && from.y <= card.bottom, `${side} starts at the card`)
    assert.equal(!!bend, curved)
    if (curved) assert.ok(Math.abs(upright ? from.x - to.x : from.y - to.y) >= 20, `${side} has something to turn`)
  }
  assert.equal(reach(rect(300, 350, 300, 150), target, 'bottom', true), null)
})
