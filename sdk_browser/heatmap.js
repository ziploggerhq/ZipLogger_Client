/**
 * Click heatmaps (docs: heatmaps): where people click on each page, as `heatmap_click` product events.
 *
 *   import { attachHeatmap } from '@ziplogger/browser/heatmap'
 *   const heatmap = attachHeatmap(zl, { enabled: true, hasConsent: true, sampleRate: 0.25 })
 *
 * A separate entry: an app that does not import it does not carry it. Nothing is listened to until it is enabled, the
 * visitor has consented and the session is in the sample.
 *
 * What a click sends: the page's path with ids replaced (`/orders/:id`), which element it was (its tag and place in the
 * page, or its id / data-testid when that looks like a name), where on the element and on the page, and the sizes of the
 * page and the window. Never the element's text, value, label, link or any other attribute.
 *
 * A click is not recorded at all inside anything session replay would mask or leave out: `data-ziplogger-ignore`,
 * `data-ziplogger-mask`, password and card fields, the client's own `maskSelector` / `blockSelector`, and
 * `data-zl-no-track`. A position alone gives away what was typed on an on-screen keypad.
 */
import { fraction, templatePath } from './shared.js'

const controllers = new WeakMap()

/** The same list replay.js masks and blocks, whatever the options say; test/heatmap.test.mjs holds the two together. */
export const PRIVATE_SELECTORS = [
  '[data-ziplogger-ignore]', '[data-zl-no-track]', '[data-ziplogger-mask]', 'input[type="password"]',
  'input[autocomplete="current-password"]', 'input[autocomplete="new-password"]', 'input[autocomplete="one-time-code"]',
  'input[autocomplete="cc-number"]', 'input[autocomplete="cc-csc"]', 'input[autocomplete="cc-exp"]',
  'input[autocomplete="cc-exp-month"]', 'input[autocomplete="cc-exp-year"]', 'input[autocomplete="cc-name"]',
]

const RAGE_CLICKS = 3, RAGE_MS = 1000, RAGE_PX = 40, DEAD_MS = 1000
const MAX_DEPTH = 8

/** An id or test id that reads like a name somebody wrote, not one a framework or a database made up. */
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,59}$/
const GENERATED = /\d{3,}|[0-9a-f]{8,}|^(?:radix|headlessui|mui|react-aria|react-select|ember|ext-gen)/i
const isName = v => typeof v === 'string' && NAME.test(v) && !GENERATED.test(v)

const tagOf = el => { const t = String(el.localName || '').toLowerCase(); return /^[a-z][a-z0-9-]{0,40}$/.test(t) ? t : '*' }

/**
 * Where an element is, in a form that is the same for every visitor and can be found again in a replay of the page:
 * from the nearest ancestor with a proper id or data-testid, down by tag and position. No classes (build tools rename
 * them), no text, no other attribute.
 */
export function elementSelector(el, doc = el?.ownerDocument) {
  const parts = []
  for (let node = el; node && node.nodeType === 1 && parts.length < MAX_DEPTH; node = node.parentElement) {
    const tag = tagOf(node)
    if (node === doc?.body || node === doc?.documentElement) { parts.unshift(tag); break }
    const testId = node.getAttribute?.('data-testid')
    if (isName(testId)) { parts.unshift(`[data-testid="${testId}"]`); break }
    if (isName(node.id)) { parts.unshift(`#${node.id}`); break }
    let nth = 1, only = true
    for (let s = node.previousElementSibling; s; s = s.previousElementSibling) if (s.localName === node.localName) { nth++; only = false }
    for (let s = node.nextElementSibling; only && s; s = s.nextElementSibling) if (s.localName === node.localName) only = false
    parts.unshift(only || tag === '*' ? tag : `${tag}:nth-of-type(${nth})`)
  }
  // Too long for an index: the outermost parts go first, so what is left is still a selector.
  while (parts.length > 1 && parts.join('>').length > 250) parts.shift()
  return parts.join('>').slice(0, 250)
}

/** The control a click was meant for: the icon inside a button is the button. */
const CONTROL = 'a,button,summary,label,select,input,textarea,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="switch"]'
/** Controls that do something this page cannot see (a new tab, a download, the browser's own picker): never "dead". */
const SILENT = 'a[target],a[download],a[href^="mailto:"],a[href^="tel:"],select,input,textarea,label,[contenteditable],[disabled],[aria-disabled="true"]'

const permille = (part, whole) => (whole > 0 ? Math.max(0, Math.min(1000, Math.round((part / whole) * 1000))) : 0)

/**
 * @param {import('./index').ZipLoggerBrowser} client
 * @param {import('./heatmap').HeatmapOptions} [options]
 * @returns {import('./heatmap').HeatmapController}
 */
export function attachHeatmap(client, options = {}, scope = globalThis) {
  if (controllers.has(client)) return controllers.get(client)
  const rate = options.sampleRate === undefined ? 0.25
    : Number.isFinite(options.sampleRate) ? Math.max(0, Math.min(1, options.sampleRate)) : 0
  const sampled = fraction(client.identity.sessionId ?? '') < rate
  const limit = Number.isInteger(options.maxClicksPerPage) ? Math.max(1, Math.min(200, options.maxClicksPerPage)) : 30
  let consent = options.hasConsent === true, stopped = false, listening = null, sent = 0, page = null, pageSent = 0
  let clicks = [], waiting = null
  const allowed = () => options.enabled === true && consent && sampled && !stopped

  const doc = scope.document
  // Asked one at a time: a selector the app mistyped must not switch the others off. One that cannot be read counts as
  // a match: when it is not known what is private, nothing is recorded.
  const replay = client._replayOptions ?? {}
  const own = [replay.maskSelector, replay.blockSelector, options.ignoreSelector].filter(s => typeof s === 'string' && s.trim())
  const isPrivate = el => {
    try { return [...PRIVATE_SELECTORS, ...own].some(s => el.closest(s) !== null) } catch { return true }
  }
  // maskAllText hides words, and no words are read here, so it changes nothing.

  const route = () => {
    try { const r = options.getRoute?.(); if (typeof r === 'string' && r) return r.split(/[?#]/)[0].slice(0, 200) || '/' } catch { /* fall through */ }
    return templatePath(scope.location?.pathname).slice(0, 200)
  }
  /** Sends the click that was waiting to see whether anything would happen. */
  const settle = (dead) => {
    if (!waiting) return
    const { properties, timer, observer, undo } = waiting
    waiting = null
    scope.clearTimeout(timer); observer?.disconnect(); undo()
    const { at, ...rest } = properties
    if (dead) rest.hm_dead = 1
    if (allowed()) emit(rest, at)
  }
  const emit = (properties, timestamp) => {
    client.track('heatmap_click', properties, { requestId: null, includePageContext: false, timestamp })
    if (doc.visibilityState === 'hidden') void client.flush(true)
  }

  const onClick = (e) => {
    settle(false)
    // A key press on a focused button is a click without a place.
    if (!allowed() || e.isTrusted === false || e.button > 0 || (e.detail === 0 && e.clientX === 0 && e.clientY === 0)) return
    const hit = e.target?.nodeType === 1 ? e.target : e.target?.parentElement
    if (!hit?.closest || isPrivate(hit)) return
    const at = route()
    if (at !== page) { page = at; pageSent = 0; clicks = [] }
    if (pageSent >= limit) return

    const el = hit.closest(CONTROL) ?? hit
    const box = el.getBoundingClientRect(), root = doc.documentElement
    const width = Math.max(root.scrollWidth, root.clientWidth), height = Math.max(root.scrollHeight, root.clientHeight)
    const now = Date.now()
    clicks = clicks.filter(c => now - c.at <= RAGE_MS && c.el === el && Math.hypot(c.x - e.clientX, c.y - e.clientY) <= RAGE_PX)
    clicks.push({ el, at: now, x: e.clientX, y: e.clientY })
    const rage = clicks.length >= RAGE_CLICKS
    if (rage) clicks = []

    // Named hm_*, because properties share one namespace with the app's own events: a plain `x` could already be a word
    // there. Whole numbers only (thousandths of the page and of the element), because a store that met "0" first would
    // cut a fraction down to one.
    const properties = {
      schema: 1, zlCollection: 'heatmap', hm_sampled: Math.max(1, Math.round(rate * 1000)), hm_route: at, hm_el: elementSelector(el, doc), hm_tag: tagOf(el),
      hm_x: permille(e.clientX + (scope.scrollX || 0), width), hm_y: permille(e.clientY + (scope.scrollY || 0), height),
      hm_ex: permille(e.clientX - box.left, box.width), hm_ey: permille(e.clientY - box.top, box.height),
      hm_ew: permille(box.width, width), hm_eh: permille(box.height, height),
      hm_pw: Math.round(width), hm_ph: Math.round(height), hm_vw: Math.round(root.clientWidth), hm_vh: Math.round(scope.innerHeight || root.clientHeight),
    }
    if (rage) properties.hm_rage = 1
    pageSent++; sent++
    const timestamp = new Date(now).toISOString()
    if (options.deadClicks === true && !rage && el.matches(CONTROL) && !el.matches(SILENT) && scope.MutationObserver) wait(properties, timestamp)
    else emit(properties, timestamp)
  }

  /** Holds a click on a control for a second. Any sign of life in the page settles it as an ordinary click. */
  const wait = (properties, at) => {
    const alive = () => settle(false)
    const observer = new scope.MutationObserver(alive)
    observer.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
    const signs = [[scope, 'popstate'], [scope, 'hashchange'], [scope, 'pagehide'], [scope, 'blur'], [doc, 'scroll'], [doc, 'focusin'], [doc, 'submit']]
    for (const [target, type] of signs) target.addEventListener?.(type, alive, true)
    // The client's own fetch instrumentation says when a request starts.
    const previous = client._rumActivity
    const activity = () => { previous?.(); alive() }
    client._rumActivity = activity
    waiting = {
      properties: { ...properties, at }, observer, timer: scope.setTimeout(() => settle(true), DEAD_MS),
      undo: () => {
        for (const [target, type] of signs) target.removeEventListener?.(type, alive, true)
        if (client._rumActivity === activity) client._rumActivity = previous
      },
    }
  }

  const start = () => {
    if (listening || !allowed() || !doc?.addEventListener) return
    // Capture: a handler that stops the event does not hide the click.
    doc.addEventListener('click', onClick, true)
    listening = () => doc.removeEventListener('click', onClick, true)
  }
  const controller = {
    setConsent(value) {
      consent = value === true
      if (!consent) {
        settle(false); clicks = []
        listening?.(); listening = null
        client._events = client._events.filter(e => e.properties?.zlCollection !== 'heatmap')
      }
      start()
    },
    stop() { settle(false); stopped = true; listening?.(); listening = null },
    get state() { return stopped ? 'stopped' : options.enabled !== true ? 'disabled' : !consent ? 'no_consent' : !sampled ? 'not_sampled' : 'collecting' },
    get recorded() { return sent },
  }
  controllers.set(client, controller)
  client._detach.push(() => controller.stop())
  start()
  return controller
}
