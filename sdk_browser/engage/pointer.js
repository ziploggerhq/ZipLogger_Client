// What leads the eye from a card to the thing it is about: the arrow between them, and the light on the thing itself.
import { el, veilCss, LAYER } from './dom.js'

const NS = 'http://www.w3.org/2000/svg'
const svg = (name, props, ...children) => {
  const n = document.createElementNS(NS, name)
  for (const [k, v] of Object.entries(props)) n.setAttribute(k, v)
  n.append(...children)
  return n
}

export const POINTER_CSS = `
.dim{position:fixed;inset:0;z-index:${LAYER};pointer-events:none}
.light{position:fixed;z-index:${LAYER};pointer-events:none;--h:var(--pc,var(--a))}
.light.ring,.light.pulse{box-shadow:0 0 0 3px var(--h)}.light.dashed{outline:2.5px dashed var(--h);outline-offset:3px}
.light.glow{box-shadow:0 0 0 2px var(--h),0 0 22px 6px color-mix(in srgb,var(--h) 75%,transparent),0 0 60px 14px color-mix(in srgb,var(--h) 45%,transparent)}
.glide,.glide+.light{transition:all .32s cubic-bezier(.3,.8,.3,1)}
.caret{position:absolute;width:26px;height:12px;overflow:visible;pointer-events:none;filter:drop-shadow(0 -1px 1px rgba(0,0,0,.08))}
.draw{position:fixed;inset:0;width:100%;height:100%;z-index:${LAYER + 1};pointer-events:none;overflow:visible;color:var(--pc,var(--a));filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))}
.draw path{fill:none;stroke:currentColor;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}.draw circle{fill:currentColor}.draw.line path{stroke-width:2}
@media (prefers-reduced-motion:no-preference){.light.pulse::after{content:'';position:absolute;inset:0;border-radius:inherit;box-shadow:0 0 0 3px var(--h);animation:beat 1.6s ease-out infinite}
.light.pulse.round::after{border-radius:50%}@keyframes beat{from{box-shadow:0 0 0 3px var(--h);opacity:.9}to{box-shadow:0 0 0 20px var(--h);opacity:0}}
.draw .shaft{stroke-dasharray:1;animation:trace .5s .12s ease-out both}@keyframes trace{from{stroke-dashoffset:1}}.draw .tip{animation:show .15s .5s both}@keyframes show{from{opacity:0}}}`

/** How far a card stays from what it points at. */
export const GAP = { arrow: 15, curved: 78, line: 52, none: 10 }

const between = (v, min, max) => Math.max(min, Math.min(max, v))

/** The lit part of the page for an element: `radius` is its own corner. A circle goes round all of it. */
export function lit(r, { highlightPadding: pad, highlightShape: shape }, radius = 0) {
  if (shape === 'circle') {
    const half = Math.hypot(r.width, r.height) / 2 + pad
    const [x, y] = [r.left + r.width / 2, r.top + r.height / 2]
    return { left: x - half, top: y - half, right: x + half, bottom: y + half, width: half * 2, height: half * 2, radius: half }
  }
  const [width, height] = [r.width + pad * 2, r.height + pad * 2]
  return { left: r.left - pad, top: r.top - pad, right: r.right + pad, bottom: r.bottom + pad, width, height, radius: Math.min(radius ? radius + pad : 8, width / 2, height / 2) }
}

/** Everything in a window of this size but the lit part, as a path (one that is much larger is not cut out of a blur). Always the same commands, so the browser can move from one to the next. */
export function around({ left: x, top: y, width: w, height: h, radius: r }, width, height) {
  const n = (v) => Math.round(v * 10) / 10
  const arc = (dx, dy) => `a${n(r)} ${n(r)} 0 0 1 ${n(dx)} ${n(dy)}`
  return `M0 0H${width}V${height}H0ZM${n(x + r)} ${n(y)}h${n(w - 2 * r)}${arc(r, r)}v${n(h - 2 * r)}${arc(-r, r)}h${n(2 * r - w)}${arc(-r, -r)}v${n(2 * r - h)}${arc(r, -r)}Z`
}

/**
 * The line from a card to what it is about, for the side of it the card is on: `{ from, bend, to }`, or null when there is no room for one.
 * It leaves the card a little to the side, which is what gives the curve something to turn.
 */
export function reach(card, target, side, curved) {
  const upright = side === 'top' || side === 'bottom'
  const [near, far] = upright ? [side === 'bottom' ? card.top : card.bottom, side === 'bottom' ? target.bottom : target.top] : [side === 'right' ? card.left : card.right, side === 'right' ? target.right : target.left]
  const way = side === 'bottom' || side === 'right' ? 1 : -1      // from the target to the card
  if ((near - far) * way < 26) return null
  const [start, end, a, b] = upright ? [card.left, card.right, target.left, target.right] : [card.top, card.bottom, target.top, target.bottom]
  // On the part of the target that is over the card, when only a part of it is.
  const middle = between((a + b) / 2, Math.min(start + 16, b), Math.max(end - 16, a))
  const on = [middle, far + way * 7]
  if (!curved) { const p = between(middle, start + 16, end - 16); return at(upright, [p, near], null, [middle, far]) }
  const lean = (start + end) / 2 >= middle ? 1 : -1
  let off = between(middle + lean * 46, start + 22, end - 22)
  if (Math.abs(off - middle) < 20) off = between(middle - lean * 46, start + 22, end - 22)
  const leaves = [off, near - way * 5]
  return at(upright, leaves, [off + (off - middle) * 0.12, on[1] + (leaves[1] - on[1]) * 0.22], on)
}
const at = (upright, ...points) => { const [from, bend, to] = points.map((p) => p && (upright ? { x: p[0], y: p[1] } : { x: p[1], y: p[0] })); return { from, bend, to } }

/** The colour a card has at a point of its edge: a gradient runs from its top left to its bottom right. */
const colourAt = (l, x, y, box) => (l.backgroundTo ? `color-mix(in srgb,${l.backgroundTo} ${Math.round(between((x + y) / (box.width + box.height), 0, 1) * 100)}%,${l.background})` : l.background)

/** The small arrow that is part of the card's edge. `holder` is what the card fills, and moves with it. */
function caret(holder, l) {
  const fill = svg('path', { d: 'M0 13C6 13 9 .8 13 .8S20 13 26 13Z' })
  const edge = svg('path', { d: 'M0 12C6 12 9 .8 13 .8S20 12 26 12', fill: 'none' })
  const node = svg('svg', { class: 'caret', viewBox: '0 0 26 12', 'aria-hidden': 'true' }, fill, edge)
  holder.append(node)
  return (target, { side, box }) => {
    const upright = side === 'top' || side === 'bottom'
    const [size, start, a, b] = upright ? [box.width, box.left, target.left, target.right] : [box.height, box.top, target.top, target.bottom]
    const margin = Math.min(size / 2, 15 + l.radius * 0.8)
    const along = between((Math.max(a, start) + Math.min(b, start + size)) / 2 - start, margin, size - margin)
    // Over the card already, or somewhere beside it: an arrow would point at nothing.
    const apart = { top: target.top - box.bottom, bottom: box.top - target.bottom, left: target.left - box.right, right: box.left - target.right }[side]
    node.style.display = apart < 4 || b < start || a > start + size ? 'none' : ''
    const out = 6 - l.borderWidth
    const [x, y, turn] = { bottom: [along, -out, 0], top: [along, box.height + out, 180], left: [box.width + out, along, 90], right: [-out, along, -90] }[side]
    node.style.left = `${x - 13}px`
    node.style.top = `${y - 6}px`
    node.style.transform = `rotate(${turn}deg)`
    const colour = colourAt(l, between(x, 0, box.width), between(y, 0, box.height), box)
    fill.style.fill = l.surface === 'glass' ? `color-mix(in srgb,${colour} 74%,transparent)` : colour
    edge.style.cssText = l.borderWidth ? `stroke:var(--bc);stroke-width:${l.borderWidth}` : 'stroke:none'
    return [x, y]
  }
}

function drawn(parent, l) {
  const shaft = svg('path', { class: 'shaft', pathLength: 1 })
  const tip = l.pointer === 'line' ? svg('circle', { class: 'tip', r: 5 }) : svg('path', { class: 'tip', d: 'M-11 -8L0 0L-11 8' })
  const node = svg('svg', { class: `draw ${l.pointer}`, 'aria-hidden': 'true' }, shaft, tip)
  parent.append(node)
  return (target, { side, box }) => {
    const p = reach(box, target, side, l.pointer === 'curved')
    node.style.display = p ? '' : 'none'
    if (!p) return
    shaft.setAttribute('d', `M${p.from.x} ${p.from.y}${p.bend ? `Q${p.bend.x} ${p.bend.y} ` : 'L'}${p.to.x} ${p.to.y}`)
    const angle = p.bend ? Math.atan2(p.to.y - p.bend.y, p.to.x - p.bend.x) * 180 / Math.PI : 0
    tip.setAttribute('transform', `translate(${p.to.x} ${p.to.y}) rotate(${angle})`)
  }
}

const rootRadius = (node, r) => {
  const v = getComputedStyle(node).borderTopLeftRadius || ''
  return v.includes('%') ? parseFloat(v) / 100 * Math.min(r.width, r.height) : parseFloat(v) || 0
}

/**
 * The light and the arrow for one card. `parent` gets the parts, `holder` is the positioned box around `card`. `dim`: darken the rest of the page.
 * `from`: the lit part of the step before, to move from. Returns place(anchor, wanted), to call whenever something may have moved; it answers the lit part.
 */
export function pointAt({ parent, holder, look: l, dim, highlight, place, from }) {
  const shade = dim && el('div', { class: 'dim', style: veilCss(l) })
  const light = highlight !== 'none' && el('div', { class: `light ${highlight} ${l.highlightShape === 'circle' ? 'round' : ''}` })
  parent.prepend(...[shade, light].filter(Boolean))
  if (l.pointerColor) parent.style.setProperty('--pc', l.pointerColor)
  else if (dim && (l.pointer === 'curved' || l.pointer === 'line')) parent.style.setProperty('--pc', '#ffffff')   // on a darkened page the accent may not be seen
  else parent.style.removeProperty('--pc')
  const show = (z) => {
    if (shade) shade.style.clipPath = `path(evenodd,"${around(z, window.innerWidth, window.innerHeight)}")`
    if (light) { for (const k of ['left', 'top', 'width', 'height']) light.style[k] = `${z[k]}px`; light.style.borderRadius = `${z.radius}px` }
  }
  if (from) { show(from); void holder.offsetWidth; shade?.classList.add('glide'); light && (light.style.transition = 'all .32s cubic-bezier(.3,.8,.3,1)') }
  const settled = Date.now() + (from ? 360 : 0)
  let pointer = l.pointer
  let draw = null
  let last = ''
  return (anchor, wanted) => {
    const r = anchor.getBoundingClientRect()
    const z = lit(r, light || shade ? l : { highlightPadding: 0 }, rootRadius(anchor, r))
    const key = [z.left, z.top, z.width, z.height, z.radius, holder.offsetWidth, holder.offsetHeight, window.innerWidth, window.innerHeight, wanted].join()
    if (light && light.style.transition && Date.now() > settled) { light.style.transition = ''; shade?.classList.remove('glide') }
    if (key === last) return z
    last = key
    show(z)
    const edge = { ring: 3, pulse: 3, dashed: 6, glow: 4 }[light ? highlight : ''] || 0
    let where = place(z, wanted, GAP[pointer] + edge)
    // A drawn arrow needs room. Without it the small one does.
    if (!where.fits && (pointer === 'curved' || pointer === 'line') && !draw) { pointer = 'arrow'; where = place(z, wanted, GAP.arrow + edge) }
    if (!draw && pointer !== 'none') { draw = pointer === 'arrow' ? caret(holder, l) : drawn(parent, l) }
    const spot = draw?.(z, where)
    if (spot) holder.style.transformOrigin = `${spot[0]}px ${spot[1]}px`
    return z
  }
}
