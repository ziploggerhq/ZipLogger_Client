// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/collector.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// DomEventCollector: turns browser events into LabRecords (records.js) and hands them on.
//
// Privacy: no key, no typed text, no input value and no element content is read. Keys become a
// category (char, backspace, ...), input becomes inputType + the LENGTH of InputEvent.data, and
// password fields are skipped entirely. Coordinates stay in the page: the analyzers aggregate them
// and nothing is sent anywhere.
//
// Listeners are passive and capture-phase on window, so the test area's own handlers cannot hide
// events from the lab and the lab cannot slow the page down.

const INTERACTIVE = 'a,button,input,select,textarea,label,summary,[role=button],[role=link],[role=menuitem],[role=tab],[data-lab-target],[tabindex]'

/** @param {KeyboardEvent} e */
export function keyCategory(e) {
  const k = e.key || ''
  if (k === 'Backspace' || k === 'Delete') return 'backspace'
  if (k === 'Enter') return 'enter'
  if (k === 'Tab') return 'tab'
  if (k.startsWith('Arrow') || k === 'Home' || k === 'End' || k === 'PageUp' || k === 'PageDown') return 'nav'
  if (k === 'Shift' || k === 'Control' || k === 'Alt' || k === 'Meta' || k === 'CapsLock') return 'modifier'
  if (k.length === 1) return e.ctrlKey || e.metaKey ? 'shortcut' : 'char'
  return 'other'
}

/** @param {EventTarget|null} t */
function isPassword(t) {
  return t instanceof HTMLInputElement && t.type === 'password'
}

/** @param {EventTarget|null} t @returns {import('./records.js').TargetBox|undefined} */
function targetBox(t) {
  if (!(t instanceof Element)) return undefined
  // Only something meant to be clicked has a centre worth aiming for; a press on a background has none.
  const el = t.closest(INTERACTIVE)
  if (!el) return undefined
  const r = el.getBoundingClientRect()
  // A box as large as the viewport is a background, not a target: no centre to measure against.
  if (r.width < 4 || r.height < 4 || r.width * r.height > window.innerWidth * window.innerHeight * 0.5) return undefined
  return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width, h: r.height }
}

export class DomEventCollector {
  /**
   * @param {(r: import('./records.js').LabRecord) => void} onRecord
   * @param {{ ignoreSelector?: string }} [options] presses, keys and input inside matching elements
   *        (the lab's own controls) are not collected; pointer movement over them still is.
   */
  constructor(onRecord, options = {}) {
    this.onRecord = onRecord
    this.ignoreSelector = options.ignoreSelector ?? '[data-lab-ignore]'
    /** @type {[EventTarget, string, EventListener, AddEventListenerOptions][]} */
    this.bound = []
    this.coalescedSupported = typeof PointerEvent !== 'undefined' && 'getCoalescedEvents' in PointerEvent.prototype
  }

  /** @param {Event} e */
  ignored(e) {
    const t = e.target
    return t instanceof Element && !!t.closest(this.ignoreSelector)
  }

  /** @param {Event} e @param {Partial<import('./records.js').LabRecord>} fields */
  emit(e, fields) {
    this.onRecord({ type: e.type, t: e.timeStamp, trusted: e.isTrusted, hidden: document.visibilityState === 'hidden', ...fields })
  }

  start() {
    if (this.bound.length) return
    const opts = { capture: true, passive: true }
    const on = (/** @type {EventTarget} */ target, /** @type {string} */ type, /** @type {(e: any) => void} */ fn, o = opts) => {
      target.addEventListener(type, fn, o)
      this.bound.push([target, type, fn, o])
    }

    on(window, 'pointermove', (/** @type {PointerEvent} */ e) => {
      // Coalesced samples are the moves the browser merged into this event: up to the device's
      // real rate instead of one per frame. Script-created events have none.
      const list = this.coalescedSupported && e.isTrusted ? e.getCoalescedEvents() : []
      // `frame` (on the event's last sample) says how many samples this one event carried: hardware
      // batches several reports per frame, injected moves arrive one by one.
      const frame = this.coalescedSupported && e.isTrusted ? Math.max(1, list.length) : undefined
      if (list.length > 1) {
        list.forEach((c, i) => this.onRecord({ type: 'pointermove', t: c.timeStamp, trusted: e.isTrusted, pointerType: e.pointerType, x: c.clientX, y: c.clientY, coalesced: true,
          frame: i === list.length - 1 ? frame : undefined }))
      } else this.emit(e, { pointerType: e.pointerType, x: e.clientX, y: e.clientY, frame })
    })
    for (const type of ['pointerdown', 'pointerup']) {
      on(window, type, (/** @type {PointerEvent} */ e) => {
        if (this.ignored(e)) return
        this.emit(e, { pointerType: e.pointerType, x: e.clientX, y: e.clientY, target: type === 'pointerdown' ? targetBox(e.target) : undefined })
      })
    }
    for (const type of ['pointerenter', 'pointerleave', 'pointercancel']) {
      // Enter/leave do not bubble; on the document element they mark the pointer entering and
      // leaving the page.
      on(document.documentElement, type, (/** @type {PointerEvent} */ e) => {
        if (type !== 'pointercancel' && e.target !== document.documentElement) return
        this.emit(e, { pointerType: e.pointerType, x: e.clientX, y: e.clientY })
      })
    }
    for (const type of ['click', 'dblclick', 'contextmenu']) {
      on(window, type, (/** @type {MouseEvent} */ e) => {
        if (this.ignored(e)) return
        this.emit(e, { x: e.clientX, y: e.clientY, pointerType: /** @type {any} */ (e).pointerType || undefined })
      })
    }
    for (const type of ['keydown', 'keyup']) {
      on(window, type, (/** @type {KeyboardEvent} */ e) => {
        if (this.ignored(e) || isPassword(e.target)) return
        this.emit(e, { key: keyCategory(e) })
      })
    }
    on(window, 'input', (/** @type {InputEvent} */ e) => {
      if (this.ignored(e) || isPassword(e.target)) return
      this.emit(e, { inputType: e.inputType || '', dataLength: typeof e.data === 'string' ? e.data.length : -1 })
    })
    on(window, 'paste', (/** @type {ClipboardEvent} */ e) => {
      if (this.ignored(e) || isPassword(e.target)) return
      this.emit(e, {})
    })
    on(window, 'wheel', (/** @type {WheelEvent} */ e) => {
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1
      this.emit(e, { dy: e.deltaY * unit, dx: e.deltaX * unit, deltaMode: e.deltaMode, x: e.clientX, y: e.clientY })
    })
    on(window, 'scroll', (/** @type {Event} */ e) => {
      const t = e.target
      const y = t instanceof Element ? t.scrollTop : window.scrollY
      this.emit(e, { scrollY: y })
    })
    on(window, 'focus', (/** @type {FocusEvent} */ e) => { if (e.target === window) this.emit(e, {}) }, { passive: true, capture: false })
    on(window, 'blur', (/** @type {FocusEvent} */ e) => { if (e.target === window) this.emit(e, {}) }, { passive: true, capture: false })
    on(document, 'visibilitychange', (/** @type {Event} */ e) => this.emit(e, {}))
  }

  stop() {
    for (const [target, type, fn, o] of this.bound) target.removeEventListener(type, fn, o)
    this.bound = []
  }
}
