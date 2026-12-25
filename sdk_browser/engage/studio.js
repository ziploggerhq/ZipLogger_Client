// What the ZipLogger dashboard can do on a page its user opened from it: point at an element, and show a draft in place.
// It runs only when the page was opened with ?zl_engage=1, and only listens to the dashboard that opened it.
import { el, surface, LAYER } from './dom.js'

const PARAM = 'zl_engage'
const KEY = 'zl_eng_studio'

/** Was this page opened from the dashboard? Remembered for the tab, so it survives moving between pages. */
export function studioRequested(scope = window) {
  try {
    const url = new URL(scope.location.href)
    if (url.searchParams.get(PARAM) === '1') {
      scope.sessionStorage.setItem(KEY, '1')
      url.searchParams.delete(PARAM)
      scope.history.replaceState(scope.history.state, '', url.href)
      return true
    }
    return scope.sessionStorage.getItem(KEY) === '1' && !!scope.opener
  } catch { return false }
}

const esc = (v) => CSS.escape(v)
const unique = (selector) => { try { return document.querySelectorAll(selector).length === 1 } catch { return false } }
/** Ids and classes that a build tool or framework makes up change with the next release. */
const made = (v) => /\d{3,}|^(css|sc|jsx|ember|radix|react|headlessui|mui|:r)|__\w{5,}$|^[a-z]{0,3}[A-Z0-9][A-Za-z0-9]{5,}$/.test(v) || v.length > 40

/** The shortest selector that means only this element and is likely to keep doing so. */
export function selectorFor(node) {
  for (const a of ['data-zl', 'data-testid', 'data-test', 'data-cy', 'data-qa', 'data-tour']) {
    const v = node.getAttribute(a)
    if (v && unique(`[${a}="${esc(v)}"]`)) return `[${a}="${esc(v)}"]`
  }
  if (node.id && !made(node.id) && unique(`#${esc(node.id)}`)) return `#${esc(node.id)}`
  const tag = node.tagName.toLowerCase()
  for (const a of ['name', 'aria-label', 'href', 'placeholder']) {
    const v = node.getAttribute(a)
    if (v && v.length < 80 && unique(`${tag}[${a}="${esc(v)}"]`)) return `${tag}[${a}="${esc(v)}"]`
  }
  const classes = [...node.classList].filter((c) => !made(c))
  for (const c of classes) if (unique(`${tag}.${esc(c)}`)) return `${tag}.${esc(c)}`
  // A path from the nearest thing that can be named.
  const own = `${tag}${classes.length ? `.${esc(classes[0])}` : ''}`
  const parent = node.parentElement
  if (!parent || node === document.body) return tag
  const same = [...parent.children].filter((c) => c.tagName === node.tagName)
  const part = same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : own
  return `${parent === document.body ? 'body' : selectorFor(parent)} > ${part}`
}

/** `ctx`: origins (allowed dashboards), preview(experience, theme) → handle, labels. Returns a function that ends it. */
export function startStudio(ctx) {
  const opener = window.opener
  if (!opener) return () => {}
  let origin = null
  let picking = null
  let shown = null
  const tell = (message) => { for (const o of origin ? [origin] : ctx.origins) { try { opener.postMessage({ source: 'ziplogger-engage', ...message }, o) } catch { /* not that origin */ } } }

  const pick = () => {
    picking?.()
    const s = surface({ look: { accent: '#2563eb', onAccent: '#ffffff', background: '#ffffff', text: '#1f2933', radius: 8 }, name: 'studio',
      extra: `.o{position:fixed;z-index:${LAYER + 5};pointer-events:none;border:2px solid var(--a);background:color-mix(in srgb,var(--a) 15%,transparent)}.h{position:fixed;z-index:${LAYER + 6};left:50%;top:12px;transform:translateX(-50%);padding:8px 14px;border-radius:99px;background:#111827;color:#fff;font-size:13px;pointer-events:none}` })
    const outline = el('div', { class: 'o' })
    s.body.append(outline, el('div', { class: 'h', text: ctx.labels.pick }))
    let over = null
    const at = (e) => { const n = e.composedPath()[0]; return n instanceof Element && !n.closest('ziplogger-engage') ? n : null }
    s.on(document, 'mousemove', (e) => {
      over = at(e)
      if (!over) return
      const r = over.getBoundingClientRect()
      outline.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`
    }, true)
    const stop = (e) => { e.preventDefault(); e.stopImmediatePropagation() }
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup']) s.on(document, type, stop, true)
    s.on(document, 'click', (e) => {
      stop(e)
      const n = at(e)
      if (!n) return
      tell({ type: 'picked', selector: selectorFor(n), text: (n.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60), url: location.href })
      picking()
    }, true)
    s.on(document, 'keydown', (e) => { if (e.key === 'Escape') { stop(e); tell({ type: 'pick_cancelled' }); picking() } }, true)
    picking = () => { s.destroy(); picking = null }
  }

  const onMessage = (e) => {
    if (e.source !== opener || !ctx.origins.includes(e.origin) || e.data?.source !== 'ziplogger-dashboard') return
    origin = e.origin
    if (e.data.type === 'pick') { shown?.close(); shown = null; pick() }
    else if (e.data.type === 'preview') { shown?.close(); shown = ctx.preview(e.data.experience, e.data.theme); tell({ type: 'previewed', ok: !!shown }) }
    else if (e.data.type === 'clear') { shown?.close(); shown = null; picking?.() }
  }
  window.addEventListener('message', onMessage)
  tell({ type: 'ready', url: location.href })
  return () => { window.removeEventListener('message', onMessage); picking?.(); shown?.close() }
}
