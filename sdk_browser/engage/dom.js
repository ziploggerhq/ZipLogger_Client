// Building blocks of everything Engage draws. Each piece lives in a shadow root of its own, so the site's styles and
// Engage's cannot touch each other, and text is only ever set as text: nothing here parses HTML.
import { parseMarkdown, safeLink, safeMedia, videoOf } from './rules.js'

export const LAYER = 2147483000
const HEX = /^#[0-9a-f]{6}$/i

export function el(name, props = {}, ...children) {
  const n = document.createElement(name)
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') n.className = v
    else if (k === 'text') n.textContent = v
    else if (k === 'style') n.style.cssText = v   // not the attribute, which a strict Content-Security-Policy refuses
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
    else n.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) n.append(c)
  return n
}

/** The Markdown subset as DOM nodes: a text, or blocks already read from one. `onLink(href)` is told which link was pressed. */
export function markdown(text, onLink) {
  const build = (nodes) => nodes.map((n) => {
    switch (n.type) {
      case 'text': return document.createTextNode(n.text)
      case 'break': return el('br')
      case 'code': return el('code', { text: n.text })
      case 'bold': return el('strong', {}, build(n.children))
      case 'italic': return el('em', {}, build(n.children))
      case 'image': return el('img', { src: n.src, alt: n.alt || '', loading: 'lazy', referrerpolicy: 'no-referrer' })
      default: {
        const outside = !n.href.startsWith('/')
        return el('a', { href: n.href, target: outside ? '_blank' : null, rel: outside ? 'noopener noreferrer' : null, onclick: () => onLink?.(n.href) }, build(n.children))
      }
    }
  })
  return el('div', { class: 'md' }, (Array.isArray(text) ? text : parseMarkdown(text)).map((b) =>
    b.type === 'heading' ? el(`h${b.level + 2}`, {}, build(b.children))
      : b.type === 'list' ? el(b.ordered ? 'ol' : 'ul', {}, b.items.map((i) => el('li', {}, build(i))))
        : el('p', {}, build(b.children))))
}

export const image = (url, alt) => { const src = safeMedia(url); return src ? el('img', { class: 'media', src, alt: alt || '', referrerpolicy: 'no-referrer' }) : null }

/**
 * The image as a link when it has one: a real one, so it can be opened in a tab of its own or copied. A plain click goes through
 * `ctx.press` like a button's; one that the browser handles itself is only reported.
 */
export function linkedImage(url, alt, { link, newTab, name }, ctx) {
  const img = image(url, alt)
  const href = safeLink(link)
  if (!img || !href) return img
  return el('a', {
    class: 'pic-link', href, target: newTab ? '_blank' : null, rel: newTab ? 'noopener noreferrer' : null, 'aria-label': alt || name || null,
    onclick: (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) { ctx.report('click', { target: 'image' }); return }
      e.preventDefault()
      ctx.press({ type: 'link', url: link, newTab }, 'image')
    },
    onauxclick: (e) => { if (e.button === 1) ctx.report('click', { target: 'image' }) },
  }, img)
}

export function video(url, title) {
  const v = videoOf(url)
  if (!v) return null
  if (v.file) return el('video', { class: 'media', src: v.file, controls: true, playsinline: true, preload: 'metadata' })
  return el('iframe', { class: 'media embed', src: v.embed, title: title || 'Video', loading: 'lazy', allow: 'fullscreen; picture-in-picture', allowfullscreen: true,
    referrerpolicy: 'strict-origin-when-cross-origin', sandbox: 'allow-scripts allow-same-origin allow-presentation allow-popups' })
}

/** What each choice of a look can be. The first is what it is when nobody chose, or chose something this version does not know. */
export const LOOKS = {
  font: ['system', 'page', 'rounded', 'serif', 'mono'], textSize: ['normal', 'small', 'large'], align: ['start', 'center'], spacing: ['normal', 'compact', 'roomy'],
  surface: ['solid', 'glass'], shadow: ['medium', 'none', 'soft', 'strong', 'glow'], buttonShape: ['rounded', 'pill', 'square'], buttonWidth: ['auto', 'full'],
  animation: ['rise', 'fade', 'slide', 'zoom', 'pop', 'none'], imageLayout: ['inset', 'cover', 'side'], progress: ['count', 'dots', 'bar'],
  pointer: ['arrow', 'curved', 'line', 'none'], highlight: ['ring', 'pulse', 'glow', 'dashed', 'none'], highlightShape: ['auto', 'circle'],
}

/** The workspace's look with the experience's own on top. Only colours that are colours, and choices that exist, get through. */
export function look(theme, style) {
  theme = theme || {}
  style = style || {}
  const hex = (from, key) => (HEX.test(from[key] || '') ? from[key] : null)
  const pick = (key, fallback) => hex(style, key) ?? hex(theme, key) ?? fallback
  // The second colour of a gradient belongs to the first: an experience with a colour of its own does not run into the workspace's.
  const end = (first, second) => hex(style, second) ?? (hex(style, first) ? null : hex(theme, second))
  const mode = style.theme || theme.theme || 'light'
  const dark = mode === 'dark' || (mode === 'auto' && globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches === true)
  const number = (v, min, max, fallback) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback)
  const l = {
    accent: pick('accentColor', '#2563eb'), accentTo: end('accentColor', 'accentTo'), onAccent: pick('accentTextColor', '#ffffff'),
    background: pick('background', dark ? '#1f2937' : '#ffffff'), backgroundTo: end('background', 'backgroundTo'), text: pick('textColor', dark ? '#f3f4f6' : '#1f2933'),
    border: pick('borderColor', null), borderWidth: number(style.borderWidth ?? theme.borderWidth, 0, 8, 0),
    radius: number(style.radius ?? theme.radius, 0, 48, 12), width: style.width ? number(style.width, 200, 1200, 480) : null, dark,
    pointerColor: pick('pointerColor', null), highlightPadding: number(style.highlightPadding ?? theme.highlightPadding, 0, 40, 6),
    overlay: (style.overlay ?? theme.overlay) !== false, overlayColor: pick('overlayColor', '#000000'),
    overlayOpacity: number(style.overlayOpacity ?? theme.overlayOpacity, 0, 95, 55), overlayBlur: (style.overlayBlur ?? theme.overlayBlur) === true,
  }
  for (const [key, known] of Object.entries(LOOKS)) l[key] = [style[key], theme[key]].find((v) => known.includes(v)) ?? known[0]
  return l
}

const FONTS = {
  system: "system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  rounded: "ui-rounded,'SF Pro Rounded',Nunito,Quicksand,'Arial Rounded MT Bold','Segoe UI',system-ui,sans-serif",
  serif: "ui-serif,'Iowan Old Style',Charter,Georgia,Cambria,'Times New Roman',serif",
  mono: "ui-monospace,'Cascadia Code',Menlo,Consolas,monospace",
}
const SHADOWS = {
  none: '0 0 0 1px var(--line)', soft: '0 1px 2px rgba(0,0,0,.06),0 8px 24px rgba(0,0,0,.1)', medium: '0 2px 6px rgba(0,0,0,.1),0 12px 40px rgba(0,0,0,.22)',
  strong: '0 4px 12px rgba(0,0,0,.18),0 30px 80px -10px rgba(0,0,0,.5)', glow: '0 0 0 1px color-mix(in srgb,var(--a) 35%,transparent),0 10px 50px color-mix(in srgb,var(--a) 50%,transparent)',
}
// `translate` and `scale` are properties of their own, so an entrance does not disturb the `transform` that centres a card.
const ENTRANCES = {
  rise: ['.18s ease-out', 'opacity:0;translate:0 6px'], fade: ['.25s ease-out', 'opacity:0'], slide: ['.38s cubic-bezier(.2,.9,.3,1)', 'opacity:0;translate:var(--sx,0) var(--sy,40px)'],
  zoom: ['.24s cubic-bezier(.2,.9,.3,1)', 'opacity:0;scale:.88'], pop: ['.42s cubic-bezier(.3,1.7,.5,1)', 'opacity:0;scale:.7'],
}
/** The colour over the page behind a card. */
export const veil = (l) => `rgba(${[1, 3, 5].map((i) => parseInt(l.overlayColor.slice(i, i + 2), 16)).join()},${l.overlayOpacity / 100})`
const BLUR = '-webkit-backdrop-filter:blur(5px);backdrop-filter:blur(5px)'
export const veilCss = (l) => `background:${veil(l)};${l.overlayBlur ? BLUR : ''}`

const css = (l) => {
  const k = { small: 0.9, normal: 1, large: 1.13 }[l.textSize]
  const glass = l.surface === 'glass'
  const paint = (c) => (glass ? `color-mix(in srgb,${c} 74%,transparent)` : c)
  const [entrance, from] = ENTRANCES[l.animation] || []
  return `:host{all:initial}*{box-sizing:border-box}
.z{--a:${l.accent};--ab:${l.accentTo ? `linear-gradient(135deg,${l.accent},${l.accentTo})` : l.accent};--at:${l.onAccent};--b:${l.background};--bg:${l.backgroundTo ? `linear-gradient(135deg,${paint(l.background)},${paint(l.backgroundTo)})` : paint(l.background)};
 --t:${l.text};--r:${l.radius}px;--br:${{ rounded: `${l.radius * 0.6}px`, pill: '99px', square: '0px' }[l.buttonShape]};--p:${{ compact: 14, normal: 20, roomy: 30 }[l.spacing]}px;
 --line:color-mix(in srgb,var(--t) 18%,transparent);--soft:color-mix(in srgb,var(--t) 7%,transparent);--bw:${l.borderWidth}px;--bc:${l.border || 'var(--line)'};
 font:${15 * k}px/1.5 ${FONTS[l.font] || FONTS.system};color:var(--t);text-align:start}
.card{position:relative;background:var(--bg);color:var(--t);border:var(--bw) solid var(--bc);border-radius:var(--r);box-shadow:${SHADOWS[l.shadow]};padding:var(--p);overflow:auto;max-height:calc(100vh - 32px);${glass ? '-webkit-backdrop-filter:blur(18px) saturate(1.6);backdrop-filter:blur(18px) saturate(1.6)' : ''}}
.card:focus{outline:none}.flow{border:max(1px,var(--bw)) solid var(--bc);box-shadow:none;max-height:none}
h2{margin:0 24px 4px 0;margin-inline:0 24px;font-size:${19 * k}px;line-height:1.3}h3,h4,h5{margin:10px 0 4px;line-height:1.3}.sub{margin:0 0 8px;opacity:.8}.tag{display:inline-block;margin-bottom:8px;padding:2px 10px;border-radius:99px;background:var(--ab);color:var(--at);font-size:12px;font-weight:600}
.md p{margin:0 0 8px}.md ul,.md ol{margin:0 0 8px;padding-inline-start:20px}.md a{color:var(--a);text-decoration:underline}.md img{max-width:100%;border-radius:6px}.md code{padding:1px 4px;border-radius:4px;background:var(--soft);font-size:.92em}
.media{display:block;width:100%;max-height:360px;object-fit:contain;margin:0 0 12px;border:0;border-radius:calc(var(--r)*.6)}.embed{aspect-ratio:16/9;height:auto}
.hero{width:calc(100% + var(--p)*2);max-width:none;max-height:min(300px,42vh);margin:calc(var(--p)*-1) calc(var(--p)*-1) 16px;border-radius:0;object-fit:cover}
.split{display:flex;margin:calc(var(--p)*-1);min-height:300px}.split>.pic{position:relative;flex:0 0 44%}.split>.pic img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}.split>.in3{flex:1;min-width:0;padding:calc(var(--p)*1.3) var(--p);align-self:center}
@media(max-width:560px){.split{display:block}.split>.pic{height:min(190px,34vh)}.split>.in3{padding:var(--p)}}
.row{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;align-items:center}.grow{flex:1}
button{font:inherit;color:inherit;cursor:pointer}button:disabled{opacity:.5;cursor:default}
.btn{padding:8px 16px;border:1px solid var(--line);border-radius:var(--br);background:none;font-weight:600}.btn.p{background:var(--ab) border-box;border-color:${l.accentTo ? 'transparent' : 'var(--a)'};color:var(--at)}
.x{position:absolute;top:10px;inset-inline-end:10px;width:32px;height:32px;padding:0;border:0;border-radius:8px;background:none;font-size:20px;line-height:1;opacity:.65}.x:hover{opacity:1;background:var(--soft)}
.hero~.x,.hero~.x:hover{border-radius:50%;background:rgba(0,0,0,.55);color:#fff;opacity:1}@media(max-width:560px){.split~.x,.split~.x:hover{border-radius:50%;background:rgba(0,0,0,.55);color:#fff;opacity:1}}
:focus-visible{outline:2px solid var(--a);outline-offset:2px}
label{display:block;margin:12px 0 4px;font-weight:600}input,textarea,select{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--b);color:var(--t);font:inherit}input[type=radio],input[type=checkbox]{width:auto;margin:0;margin-inline-end:8px;accent-color:var(--a)}
textarea{min-height:84px;resize:vertical}.opt{display:flex;align-items:center;margin:0 0 6px;padding:8px 10px;border:1px solid var(--line);border-radius:min(8px,var(--r));font-weight:400;cursor:pointer}
.opt:has(:checked){border-color:var(--a);background:color-mix(in srgb,var(--a) 12%,transparent)}
.err{margin:8px 0 0;color:${l.dark ? '#fca5a5' : '#b91c1c'}}.mut{opacity:.7;font-size:.87em}.bar{height:4px;margin:0 0 14px;border-radius:9px;background:var(--soft);overflow:hidden}.bar i{display:block;height:100%;border-radius:9px;background:var(--ab)}
.scale{display:flex;gap:4px}.scale button{flex:1 1 0;min-width:22px;height:38px;padding:0;border:1px solid var(--line);border-radius:min(8px,var(--r));background:none}.scale button[aria-checked=true],.scale button[aria-pressed=true]{background:var(--ab) border-box;border-color:var(--a);color:var(--at)}.ends{display:flex;justify-content:space-between;gap:12px;margin-top:4px}
dialog::backdrop{${veilCss(l)}}dialog.clear::backdrop{background:none;-webkit-backdrop-filter:none;backdrop-filter:none}
${l.align === 'center' ? '.ctr{text-align:center}.ctr :is(h2,.q){margin-inline:24px}.ctr .md :is(ul,ol),.ctr :is(label,.opt){text-align:start}.ctr .row{justify-content:center}' : ''}
${l.buttonWidth === 'full' ? '.ctr .row .btn{flex:1 1 40%}' : ''}
@media (hover:hover){.btn,.scale button,.opt{transition:background-color .15s,border-color .15s,filter .15s}.btn:not(.p):hover,.scale button:not([aria-checked=true]):hover{background:var(--soft)}.btn.p:hover{filter:brightness(1.08)}.opt:hover{border-color:var(--a)}}
@keyframes in{from{opacity:0;translate:0 6px}}
@media (prefers-reduced-motion:no-preference){${entrance ? `.in{animation:enter ${entrance} both}@keyframes enter{from{${from}}}dialog.in::backdrop{animation:dim .2s ease-out}@keyframes dim{from{opacity:0}}` : ''}
.top,.top_left,.top_right{--sy:-40px}.left,.right,.top_left,.top_right,.bottom_left,.bottom_right{--sx:60px;--sy:0}.left,.top_left,.bottom_left{--sx:-60px}}`
}

/**
 * A shadow root on the page with Engage's styles in it. `destroy()` removes it and everything registered with `on()`.
 * @param {{ look: any, extra?: string, parent?: Element, name: string }} o
 */
export function surface({ look: l, extra = '', parent, name }) {
  const host = document.createElement('ziplogger-engage')
  host.dataset.part = name
  const root = host.attachShadow({ mode: 'open' })
  try {
    // A constructed sheet works under a strict Content-Security-Policy, where a <style> element would be refused.
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(css(l) + extra)
    root.adoptedStyleSheets = [sheet]
  } catch { root.append(el('style', { text: css(l) + extra })) }
  const body = el('div', { class: 'z', dir: document.documentElement.dir || null })
  // Set as a value, never as part of the sheet: it is the page's own text.
  if (l.font === 'page' && document.body) body.style.fontFamily = getComputedStyle(document.body).fontFamily
  root.append(body)
  ;(parent || document.body || document.documentElement).append(host)
  const undo = []
  // Seen from the page, a key pressed in here was pressed on this element and not in a field: its shortcuts would answer it.
  for (const type of ['keydown', 'keypress', 'keyup']) body.addEventListener(type, (e) => { if (e.key !== 'Escape') e.stopPropagation() })
  const back = []
  if (!parent) {
    // Some sites replace the whole body when they change page (Turbo, view transitions), and what was drawn went with it.
    const watch = new MutationObserver(() => { if (!host.isConnected && document.body) { document.body.append(host); for (const fn of back) fn() } })
    watch.observe(document.documentElement, { childList: true })
    undo.push(() => watch.disconnect())
  }
  return {
    host, root, body,
    whenBack(fn) { back.push(fn) },
    on(target, type, fn, options) { target.addEventListener(type, fn, options); undo.push(() => target.removeEventListener(type, fn, options)) },
    every(ms, fn) { const t = setInterval(fn, ms); undo.push(() => clearInterval(t)) },
    after(ms, fn) { const t = setTimeout(fn, ms); undo.push(() => clearTimeout(t)) },
    cleanup(fn) { undo.push(fn) },
    destroy() { for (const u of undo.splice(0)) { try { u() } catch { /* the rest still has to go */ } } host.remove() },
  }
}

export const closeButton = (label, onclick) => el('button', { class: 'x', type: 'button', 'aria-label': label, onclick }, '×')

/** Puts a dialog on top of the page. The browser itself keeps focus inside and gives it back; Escape calls `onEscape`. */
export function modal(s, content, { label, width, overlay = true, cls = '', onEscape }) {
  const back = document.activeElement
  const d = el('dialog', { class: `card in ${cls}`, 'aria-label': label || null, tabindex: -1 })
  d.style.cssText = `width:calc(100% - 32px);max-width:${width || 480}px;margin:auto`
  d.append(...[content].flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false))
  if (!overlay) d.classList.add('clear')
  const show = () => { if (typeof d.showModal !== 'function') d.setAttribute('open', ''); else { d.removeAttribute('open'); d.showModal() } d.focus({ preventScroll: true }) }   // itself, not its first button: nothing is pressed by a key meant for the page
  s.on(d, 'cancel', (e) => { e.preventDefault(); onEscape?.() })
  // Pressed twice, Escape closes a dialog whatever `cancel` said, so it does not get that far. Where the browser closes it all the
  // same (the back gesture of a phone), what may not be closed comes back.
  s.on(d, 'keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); onEscape?.() } })
  s.on(d, 'close', () => { onEscape?.(); if (d.isConnected) show() })
  s.body.append(d)
  show()
  s.whenBack(show)
  s.cleanup(() => { try { d.close?.() } catch { /* already closed */ } if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true }) })
  return d
}

const drawing = (d) => () => {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: 22, height: 22, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', d)
  svg.append(path)
  return svg
}
export const chatIcon = drawing('M21 12a8 8 0 0 1-8 8H4l2-3.5A8 8 0 1 1 21 12Z')
export const sendIcon = drawing('M12 19V5M5 12l7-7 7 7')

export function find(selector, scope = document) {
  if (!selector) return null
  try { return scope.querySelector(selector) } catch { return null }   // a selector the browser does not understand finds nothing
}

export function visible(node) {
  if (!node || !node.isConnected) return false
  const r = node.getBoundingClientRect()
  return r.width > 0 && r.height > 0 && getComputedStyle(node).visibility !== 'hidden'
}

/** Resolves with the element once it is there and can be seen (or just there, for `usable = there`), or null after `ms`. `stop()` gives up. */
export const there = (node) => !!node && node.isConnected
export function waitFor(selector, ms, usable = visible) {
  let stop = () => {}
  const promise = new Promise((resolve) => {
    const have = find(selector)
    if (usable(have)) { resolve(have); return }
    let timer = null
    let poll = null
    let observer = null
    const finish = (node) => { observer?.disconnect(); clearTimeout(timer); clearInterval(poll); resolve(node) }
    const look2 = () => { const n = find(selector); if (usable(n)) finish(n) }
    stop = () => finish(null)
    if (ms <= 0) { finish(null); return }
    observer = new MutationObserver(look2)
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'id'] })
    poll = setInterval(look2, 300)   // sizes also change without a mutation
    timer = setTimeout(() => finish(null), ms)
  })
  return { promise, stop: () => stop() }
}

/**
 * Where a card goes next to a place on the page (a rectangle): the wanted side when there is room, else the one with the most.
 * Measured without the card's entrance, which is still moving it.
 */
export function placeBeside(card, a, wanted, gap = 12) {
  const c = { width: card.offsetWidth, height: card.offsetHeight }
  const [w, h] = [window.innerWidth, window.innerHeight]
  const room = { top: a.top, bottom: h - a.bottom, left: a.left, right: w - a.right }
  const need = (side) => (side === 'top' || side === 'bottom' ? c.height : c.width) + gap + 8
  let side = wanted && room[wanted] >= need(wanted) ? wanted : null
  if (!side) side = ['bottom', 'top', 'right', 'left'].find((s) => room[s] >= need(s)) || Object.keys(room).sort((x, y) => room[y] - room[x])[0]
  let [x, y] = [a.left + a.width / 2 - c.width / 2, a.top + a.height / 2 - c.height / 2]
  if (side === 'top') y = a.top - c.height - gap
  if (side === 'bottom') y = a.bottom + gap
  if (side === 'left') x = a.left - c.width - gap
  if (side === 'right') x = a.right + gap
  x = Math.max(8, Math.min(x, w - c.width - 8))
  y = Math.max(8, Math.min(y, h - c.height - 8))
  card.style.left = `${x}px`
  card.style.top = `${y}px`
  return { side, fits: room[side] >= need(side), box: { left: x, top: y, right: x + c.width, bottom: y + c.height, ...c } }
}

export { safeLink, safeMedia }
