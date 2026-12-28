// Product tours: a card beside each element, across pages and through content that comes and goes.
import { el, find, image, look, markdown, placeBeside, surface, veilCss, visible, LAYER, closeButton } from './dom.js'
import { pointAt, POINTER_CSS } from './pointer.js'
import { eventName } from './rules.js'

const CSS = `${POINTER_CSS}
.veil{position:fixed;inset:0;z-index:${LAYER}}.step{position:fixed;z-index:${LAYER + 1};width:max-content;max-width:min(var(--w),calc(100vw - 16px))}.step>.card{max-width:100%}
.mid{left:50%;top:50%;transform:translate(-50%,-50%)}
.dots{display:flex;align-items:center;gap:5px}.dots i{width:7px;height:7px;border-radius:9px;background:var(--t);opacity:.22;transition:width .2s}.dots i.on{width:20px;background:var(--ab);opacity:1}
.card>.bar{margin:calc(var(--p)*-1) calc(var(--p)*-1) var(--p);border-radius:0}`

/** How far the visitor is. More dots than fit on a line say nothing: then it is a number again. */
function progress(kind, index, count) {
  const text = `${index + 1} / ${count}`
  if (kind !== 'dots' || count > 12) return el('span', { class: 'mut', text })
  return el('span', { class: 'dots', role: 'img', 'aria-label': text }, Array.from({ length: count }, (_, i) => el('i', { class: i === index ? 'on' : '' })))
}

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
  let shown = null        // { anchor, card, place, off }
  let lit = null          // the part of the page the step before had lit, while the next one takes over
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
    const before = shown?.lit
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
    lit = before
    tick()
    lit = null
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
    shown.lit = shown.place(anchor, step.placement)
  }

  function draw(anchor) {
    const step = steps[index]
    const isLast = stepAfter(steps, index, 1) === null
    const byButton = !step.advanceOn || step.advanceOn === 'button'
    const picture = image(step.imageUrl, step.title)
    if (picture && l.imageLayout !== 'inset') picture.classList.add('hero')
    const showProgress = tour.showProgress !== false && steps.length > 1
    const bar = showProgress && l.progress === 'bar'
    const card = el('div', { class: 'card ctr', role: 'dialog', 'aria-label': step.title || L.tour, tabindex: -1 },
      bar && el('div', { class: 'bar', role: 'img', 'aria-label': `${index + 1} / ${steps.length}` }, el('i', { style: `width:${Math.round((index + 1) / steps.length * 100)}%` })),
      picture, step.title && el('h2', { text: step.title }), step.body && markdown(step.body, (href) => ctx.report('click', { step: index, target: href })),
      el('div', { class: 'row' },
        showProgress && !bar && progress(l.progress, index, steps.length), l.align !== 'center' && el('span', { class: 'grow' }),
        tour.allowBack !== false && index > 0 && el('button', { type: 'button', class: 'btn', text: L.back, onclick: () => move(-1) }),
        byButton && el('button', { type: 'button', class: 'btn p', text: step.nextLabel || (isLast ? L.done : L.next), onclick: () => move(1) })),
      tour.allowSkip !== false && closeButton(L.skipTour, () => end('abandon')))
    const holder = el('div', { class: `step in ${anchor ? '' : 'mid'}` }, card)
    holder.style.setProperty('--w', `${l.width || 340}px`)
    if (!anchor && l.overlay) s.body.append(el('div', { class: 'veil', style: veilCss(l) }))
    s.body.append(holder)
    const place = anchor && pointAt({ parent: s.body, holder, look: l, dim: l.overlay, highlight: l.highlight, from: lit, place: (z, wanted, gap) => placeBeside(holder, z, wanted, gap) })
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
    shown = { anchor, card, place, off }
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
