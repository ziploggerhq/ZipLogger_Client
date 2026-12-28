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

/** The workspace's look with the experience's own on top. Only colours that are colours get through. */
export function look(theme = {}, style = {}) {
  const pick = (key, fallback) => (HEX.test(style?.[key] || '') ? style[key] : HEX.test(theme?.[key] || '') ? theme[key] : fallback)
  const mode = style?.theme || theme?.theme || 'light'
  const dark = mode === 'dark' || (mode === 'auto' && globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches === true)
  const number = (v, min, max, fallback) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback)
  return {
    accent: pick('accentColor', '#2563eb'), onAccent: pick('accentTextColor', '#ffffff'),
    background: pick('background', dark ? '#1f2937' : '#ffffff'), text: pick('textColor', dark ? '#f3f4f6' : '#1f2933'),
    radius: number(style?.radius ?? theme?.radius, 0, 48, 12), width: style?.width ? number(style.width, 200, 1200, 480) : null, dark,
  }
}

const css = (l) => `:host{all:initial}*{box-sizing:border-box}
.z{--a:${l.accent};--at:${l.onAccent};--b:${l.background};--t:${l.text};--r:${l.radius}px;--line:color-mix(in srgb,var(--t) 18%,transparent);--soft:color-mix(in srgb,var(--t) 7%,transparent);
 font:15px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:var(--t);text-align:start}
.card{position:relative;background:var(--b);color:var(--t);border-radius:var(--r);box-shadow:0 10px 40px rgba(0,0,0,.25);padding:20px;overflow:auto;max-height:calc(100vh - 32px)}
h2{margin:0 24px 4px 0;font-size:19px;line-height:1.3}h3,h4,h5{margin:10px 0 4px;line-height:1.3}.sub{margin:0 0 8px;opacity:.8}.tag{display:inline-block;margin-bottom:8px;padding:2px 8px;border-radius:99px;background:var(--a);color:var(--at);font-size:12px;font-weight:600}
.md p{margin:0 0 8px}.md ul,.md ol{margin:0 0 8px;padding-inline-start:20px}.md a{color:var(--a);text-decoration:underline}.md img{max-width:100%;border-radius:6px}.md code{padding:1px 4px;border-radius:4px;background:var(--soft);font-size:.92em}
.media{display:block;width:100%;max-height:360px;object-fit:contain;margin:0 0 12px;border:0;border-radius:calc(var(--r)*.6)}.embed{aspect-ratio:16/9;height:auto}
.pic-link{display:block}
.row{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;align-items:center}.grow{flex:1}
button{font:inherit;color:inherit;cursor:pointer}button:disabled{opacity:.5;cursor:default}
.btn{padding:8px 16px;border:1px solid var(--line);border-radius:calc(var(--r)*.6);background:none;font-weight:600}.btn.p{background:var(--a);border-color:var(--a);color:var(--at)}
.x{position:absolute;top:10px;inset-inline-end:10px;width:32px;height:32px;padding:0;border:0;border-radius:8px;background:none;font-size:20px;line-height:1;opacity:.65}.x:hover{opacity:1;background:var(--soft)}
:focus-visible{outline:2px solid var(--a);outline-offset:2px}
label{display:block;margin:12px 0 4px;font-weight:600}input,textarea,select{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--b);color:var(--t);font:inherit}input[type=radio],input[type=checkbox]{width:auto;margin:0 8px 0 0;accent-color:var(--a)}
textarea{min-height:84px;resize:vertical}.opt{display:flex;align-items:center;margin:0 0 6px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;font-weight:400;cursor:pointer}
.err{margin:8px 0 0;color:${l.dark ? '#fca5a5' : '#b91c1c'}}.mut{opacity:.7;font-size:13px}.bar{height:4px;margin:0 0 14px;border-radius:9px;background:var(--soft);overflow:hidden}.bar i{display:block;height:100%;background:var(--a)}
.scale{display:flex;gap:4px}.scale button{flex:1 1 0;min-width:22px;height:38px;padding:0;border:1px solid var(--line);border-radius:8px;background:none}.scale button[aria-checked=true],.scale button[aria-pressed=true]{background:var(--a);border-color:var(--a);color:var(--at)}.ends{display:flex;justify-content:space-between;gap:12px;margin-top:4px}
@media (prefers-reduced-motion:no-preference){.in{animation:in .18s ease-out}@keyframes in{from{opacity:0;translate:0 6px}}}`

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
export function modal(s, content, { label, width, overlay = true, onEscape }) {
  const back = document.activeElement
  const d = el('dialog', { class: 'card in', 'aria-label': label || null })
  d.style.cssText = `width:calc(100% - 32px);max-width:${width || 480}px;margin:auto;border:0`
  d.append(...[content].flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false))
  if (!overlay) d.classList.add('clear')
  const show = () => { if (typeof d.showModal !== 'function') d.setAttribute('open', ''); else { d.removeAttribute('open'); d.showModal() } }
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

/** Where a card goes next to an element: the wanted side when there is room, else the one with the most. */
export function placeBeside(card, anchor, wanted, gap = 12) {
  const a = anchor.getBoundingClientRect()
  const c = card.getBoundingClientRect()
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
  card.style.left = `${Math.max(8, Math.min(x, w - c.width - 8))}px`
  card.style.top = `${Math.max(8, Math.min(y, h - c.height - 8))}px`
  return side
}

export { safeLink, safeMedia }
