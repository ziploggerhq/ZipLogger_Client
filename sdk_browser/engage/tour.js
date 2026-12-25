// Product tours: a card beside each element, across pages and through content that comes and goes.
import { el, find, image, look, markdown, placeBeside, surface, visible, LAYER, closeButton } from './dom.js'
import { eventName } from './rules.js'

const CSS = `.hole{position:fixed;z-index:${LAYER};pointer-events:none;border-radius:8px;box-shadow:0 0 0 3px var(--a),0 0 0 200vmax rgba(0,0,0,.5);transition:all .15s}
.veil{position:fixed;inset:0;z-index:${LAYER};background:rgba(0,0,0,.5)}.step{position:fixed;z-index:${LAYER + 1};width:max-content;max-width:min(var(--w),calc(100vw - 16px))}
.mid{left:50%;top:50%;transform:translate(-50%,-50%)}`

const LEAVING_MS = 10000

/** The next step to show after `from` going `by` (+1 or -1), or null at the end. */
export const stepAfter = (steps, from, by) => { const i = from + by; return i >= 0 && i < steps.length ? i : null }

/**
 * Runs a tour. The controller gives: report(action, extra), save(index), done(), goTo(url) → true when the page is being
 * left, isOn(url), track(event), and calls `event(name)` and `navigated()` here.
 */
export function showTour(experience, ctx, startAt = 0) {
  const tour = experience.tour
  const steps = tour.steps
  const l = look(ctx.theme, experience.style)
  const L = ctx.labels
  const s = surface({ look: l, extra: CSS, name: 'tour' })
  let index = -1
  let shown = null        // { anchor, card, hole, reported }
  let waiting = null      // { since }
  let sentTo = -1         // the step whose page the tour already went to once
  let leavingSince = 0    // the next page was asked for: nothing is drawn on this one while the browser fetches it
  let over = false

  const clear = () => { shown?.off?.(); shown = null; s.body.replaceChildren() }
  const end = (action) => {
    if (over) return
    over = true
    if (action) ctx.report(action, { step: Math.max(0, index), target: steps[index]?.id })
    s.destroy()
    ctx.done(action)
  }
  const move = (by) => {
    const next = stepAfter(steps, index, by)
    if (next === null) { if (by > 0) end('complete'); return }
    go(next)
  }

  function go(i) {
    if (over) return
    clear()
    leavingSince = 0
    index = i
    ctx.save(i)
    const step = steps[i]
    // A step's page is opened once. If the site sends the visitor elsewhere (a login page, say), the step waits there.
    if (step.url && !ctx.isOn(step.url) && sentTo !== i) {
      sentTo = i
      if (ctx.goTo(step.url)) { leavingSince = Date.now(); return }
    }
    waiting = { since: Date.now() }
    tick()
  }

  function missing() {
    const step = steps[index]
    ctx.report('error', { step: index, target: `element_missing:${step.id}` })
    if (step.ifMissing === 'stop') end(null)
    else if (stepAfter(steps, index, 1) === null) end(shownAny ? 'complete' : null)
    else move(1)
  }
  let shownAny = false

  function tick() {
    if (over || index < 0) return
    if (leavingSince) {
      if (Date.now() - leavingSince < LEAVING_MS) return
      leavingSince = 0   // the page was not left after all (the site asked, and the visitor stayed)
      waiting = { since: Date.now() }
    }
    const step = steps[index]
    if (!step.selector) { if (!shown) draw(null); return }
    const anchor = shown && visible(shown.anchor) ? shown.anchor : find(step.selector)
    if (!visible(anchor)) {
      if (shown) { clear(); waiting = { since: Date.now() } }
      else if (Date.now() - waiting.since > (step.waitSeconds ?? 10) * 1000) missing()
      return
    }
    if (!shown || shown.anchor !== anchor) { clear(); draw(anchor) }
    const r = anchor.getBoundingClientRect()
    shown.hole.style.cssText = `left:${r.left - 6}px;top:${r.top - 6}px;width:${r.width + 12}px;height:${r.height + 12}px`
    placeBeside(shown.card, anchor, step.placement, 18)
  }

  function draw(anchor) {
    const step = steps[index]
    const isLast = stepAfter(steps, index, 1) === null
    const byButton = !step.advanceOn || step.advanceOn === 'button'
    const card = el('div', { class: `card step in ${anchor ? '' : 'mid'}`, role: 'dialog', 'aria-label': step.title || L.tour, tabindex: -1 },
      image(step.imageUrl, step.title), step.title && el('h2', { text: step.title }), step.body && markdown(step.body, (href) => ctx.report('click', { step: index, target: href })),
      el('div', { class: 'row' },
        tour.showProgress !== false && steps.length > 1 && el('span', { class: 'mut', text: `${index + 1} / ${steps.length}` }), el('span', { class: 'grow' }),
        tour.allowBack !== false && index > 0 && el('button', { type: 'button', class: 'btn', text: L.back, onclick: () => move(-1) }),
        byButton && el('button', { type: 'button', class: 'btn p', text: step.nextLabel || (isLast ? L.done : L.next), onclick: () => move(1) })),
      tour.allowSkip !== false && closeButton(L.skipTour, () => end('abandon')))
    card.style.setProperty('--w', `${l.width || 340}px`)
    const hole = anchor ? el('div', { class: 'hole' }) : el('div', { class: 'veil' })
    s.body.append(hole, card)
    if (anchor) {
      const r = anchor.getBoundingClientRect()
      if (r.top < 0 || r.bottom > window.innerHeight) anchor.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    }
    let off = null
    if (anchor && step.advanceOn === 'element_click') {
      const here = index
      // Saved before the click does its work, as the click may leave the page.
      const click = () => { const next = stepAfter(steps, here, 1); if (next === null) end('complete'); else { ctx.save(next); setTimeout(() => { if (index === here) go(next) }, 0) } }
      anchor.addEventListener('click', click, { capture: true, once: true })
      off = () => anchor.removeEventListener('click', click, { capture: true })
    }
    shown = { anchor, card, hole, off }
    if (!shownAny && startAt === 0 && index === 0) { ctx.report('impression'); ctx.report('start') }
    shownAny = true
    if (sentStep !== index) { sentStep = index; ctx.report('step', { step: index, target: step.id }); if (step.onShowEvent) ctx.track(step.onShowEvent) }
    if (!anchor || byButton) card.focus({ preventScroll: true })
  }
  let sentStep = -1

  s.every(150, tick)
  s.on(window, 'scroll', tick, { capture: true, passive: true })
  s.on(window, 'resize', tick)
  s.on(document, 'keydown', (e) => { if (e.key === 'Escape' && shown && tour.allowSkip !== false) end('abandon') })
  go(Math.min(Math.max(0, startAt), steps.length - 1))
  return {
    close: () => { if (!over) { over = true; clear(); s.destroy() } },
    next: () => move(1), previous: () => move(-1), skip: () => end('abandon'),
    event: (name) => { const st = steps[index]; if (shown && st?.advanceOn === 'event' && eventName(st.event) === eventName(name)) move(1) },
    get step() { return index },
  }
}
