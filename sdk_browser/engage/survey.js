// Surveys and NPS: one question at a time. What was answered is sent as the visitor goes on, so a survey left half-way
// still tells what it can.
import { closeButton, el, find, look, markdown, modal, surface, LAYER } from './dom.js'
import { answerProblem, askedQuestions } from './rules.js'

const CSS = `.float{position:fixed;z-index:${LAYER};width:calc(100% - 32px);bottom:16px;right:16px}.bottom_left{right:auto;left:16px}.top_right{bottom:auto;top:16px}.top_left{bottom:auto;right:auto;top:16px;left:16px}
.top{bottom:auto;top:16px;right:auto;left:50%;transform:translateX(-50%)}.bottom,.center{right:auto;left:50%;transform:translateX(-50%)}.left{right:auto;left:16px}
.wide{position:fixed;z-index:${LAYER};inset-inline:0;bottom:0;border-radius:0}.wide.top{top:0;bottom:auto;left:0;transform:none}.wide>.in2{max-width:720px;margin:auto}
.wide{border-width:var(--bw) 0 0}.wide.top{border-width:0 0 var(--bw)}.q{margin:0 24px 6px 0;margin-inline:0 24px;font-size:1.13em;font-weight:600}.thanks{text-align:center;padding:12px 0}
fieldset{border:0;margin:0;padding:0;min-width:0}
.scale.stars,.scale.faces{justify-content:center;gap:6px}.scale.stars button,.scale.faces button{flex:0 1 46px;height:46px;border:0;background:none;font-size:32px;line-height:1;transition:scale .12s,color .12s,filter .12s}
.scale.stars button{color:color-mix(in srgb,var(--t) 25%,transparent)}.scale.stars button.on{color:#f5a623}.scale.faces button{filter:grayscale(1);opacity:.65}.scale.faces button[aria-checked=true]{filter:none;opacity:1;scale:1.2}
@media (hover:hover){.scale.stars button:hover,.scale.faces button:hover{background:none;scale:1.15}.scale.faces button:hover{filter:none;opacity:1}}`

const FACES = ['😡', '🙁', '😐', '🙂', '😍']

function frame(experience, ctx, format, label) {
  const style = experience.style || {}
  const l = look(ctx.theme, style)
  const parent = format === 'inline' ? find(style.container) : null
  if (format === 'inline' && !parent) return null
  const s = surface({ look: l, extra: CSS, parent, name: experience.kind })
  const box = el('div', { class: 'in2' })
  const close = format === 'inline' ? null : closeButton(ctx.labels.close, () => ctx.leave())
  if (format === 'modal') modal(s, [box, close], { label, width: l.width || 480, cls: 'ctr', overlay: l.overlay, onEscape: () => ctx.leave() })
  else {
    const cls = format === 'inline' ? 'card flow ctr' : format === 'banner' ? `card wide ctr in ${style.position === 'top' ? 'top' : ''}` : `card float ctr in ${style.position || 'bottom_right'}`
    const card = el('div', { class: cls, role: format === 'inline' ? 'form' : 'dialog', 'aria-label': label }, box, close)
    if (format !== 'banner') card.style.maxWidth = `${l.width || (format === 'inline' ? 640 : 380)}px`
    s.body.append(card)
  }
  return { s, box, close: () => s.destroy(), host: s.host }
}

function thanks(view, ctx, title, body) {
  view.box.replaceChildren(el('div', { class: 'thanks', role: 'status' }, el('h2', { text: title || ctx.labels.thanks, style: 'margin:0 0 4px' }), body && markdown(body)))
  if (view.host.parentElement === document.body) view.s.after(4000, () => ctx.gone())
}

/** Buttons 'from'..'to' of which one is chosen, usable with the arrow keys. `style`: numbers, or stars or faces that stand for them. */
function scale(from, to, value, label, onPick, style = 'numbers') {
  const sign = { stars: () => '★', faces: (i) => FACES[Math.round((i - from) / (to - from) * 4)] }[style]
  const buttons = []
  for (let i = from; i <= to; i++) {
    buttons.push(el('button', { type: 'button', role: 'radio', 'aria-checked': String(value === i), 'data-value': i, tabindex: value === i || (value === undefined && i === from) ? 0 : -1, class: value >= i ? 'on' : null, 'aria-label': sign ? `${i} / ${to}` : null, text: sign ? sign(i) : String(i), onclick: () => pick(i) }))
  }
  const pick = (i) => {
    for (const b of buttons) { const on = Number(b.dataset.value) === i; b.setAttribute('aria-checked', String(on)); b.classList.toggle('on', Number(b.dataset.value) <= i); b.tabIndex = on ? 0 : -1 }
    onPick(i)
  }
  return el('div', { class: `scale ${sign ? style : ''}`, role: 'radiogroup', 'aria-label': label, onkeydown: (e) => {
    const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key]
    if (!step) return
    e.preventDefault()
    const at = buttons.findIndex((b) => b.tabIndex === 0)
    const next = buttons[Math.min(buttons.length - 1, Math.max(0, at + step))]
    for (const b of buttons) b.tabIndex = b === next ? 0 : -1
    next.focus()
  } }, buttons)
}
const ends = (low, high) => (low || high) && el('div', { class: 'ends mut' }, el('span', { text: low || '' }), el('span', { text: high || '' }))

function field(q, value, set, submit) {
  const text = (props) => el(q.type === 'long_text' ? 'textarea' : 'input', { 'aria-label': q.title, maxlength: q.type === 'short_text' ? 500 : 5000, ...props, oninput: (e) => set(e.target.value) })
  switch (q.type) {
    case 'single': case 'yes_no': case 'multiple': {
      const many = q.type === 'multiple'
      const options = q.type === 'yes_no' ? [['yes', submit.labels.yes], ['no', submit.labels.no]] : (q.options || []).map((o) => [o, o])
      const chosen = new Set(many ? value || [] : value === undefined ? [] : [value])
      return el('fieldset', { 'aria-label': q.title }, options.map(([v, label]) => {
        const input = el('input', { type: many ? 'checkbox' : 'radio', name: `zl-${q.id}`, onchange: () => {
          if (!many) chosen.clear()
          if (input.checked) chosen.add(v); else chosen.delete(v)
          set(many ? [...chosen] : [...chosen][0])
        } })
        input.checked = chosen.has(v)
        return el('label', { class: 'opt' }, input, el('span', { text: label }))
      }))
    }
    case 'dropdown': {
      const s = el('select', { 'aria-label': q.title, onchange: (e) => set(e.target.value || undefined) },
        el('option', { value: '', text: submit.labels.choose }), (q.options || []).map((o) => el('option', { value: o, text: o })))
      s.value = value ?? ''
      return s
    }
    case 'rating': return el('div', {}, scale(1, q.max || 5, value, q.title, set, q.look), ends(q.minLabel, q.maxLabel))
    default: {
      const input = text({ type: q.type === 'number' ? 'number' : q.type === 'email' ? 'email' : 'text', min: q.min, max: q.max, step: q.type === 'number' ? 'any' : null })
      input.value = value ?? ''
      if (q.type !== 'long_text') input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit() } })
      return input
    }
  }
}

/** Answers in the form the server takes: numbers as numbers, nothing for what was left open. */
export function cleanAnswers(questions, answers) {
  const out = {}
  for (const q of askedQuestions(questions, answers)) {
    const v = answers[q.id]
    if (v === undefined || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length)) continue
    out[q.id] = q.type === 'number' ? Number(v) : typeof v === 'string' ? v.trim() : v
  }
  return out
}

export function showSurvey(experience, ctx) {
  const survey = experience.survey
  const answers = {}
  const L = ctx.labels
  let index = 0
  let finished = false
  const view = frame(experience, { ...ctx, leave: () => (finished ? ctx.gone() : ctx.dismiss()) }, survey.format || 'modal', survey.title || L.survey)
  if (!view) return null

  const draw = (focus) => {
    const asked = askedQuestions(survey.questions, answers)
    index = Math.min(index, asked.length - 1)
    const q = asked[index]
    const error = el('p', { class: 'err', role: 'alert' })
    const next = () => {
      const problem = answerProblem(q, answers[q.id])
      if (problem) { error.textContent = L[problem]; return }
      const rest = askedQuestions(survey.questions, answers)
      if (rest.findIndex((r) => r.id === q.id) < rest.length - 1) {
        index++
        ctx.respond(cleanAnswers(survey.questions, answers), false)
        draw(true)
      } else {
        finished = true
        ctx.respond(cleanAnswers(survey.questions, answers), true)
        thanks(view, ctx, survey.thankYouTitle, survey.thankYouBody)
      }
    }
    next.labels = L
    const last = () => { const a = askedQuestions(survey.questions, answers); return a.findIndex((r) => r.id === q.id) >= a.length - 1 }
    const forward = el('button', { type: 'button', class: 'btn p', onclick: next, text: last() ? survey.submitLabel || L.submit : L.next })
    const input = field(q, answers[q.id], (v) => {
      if (v === undefined || v === '') delete answers[q.id]; else answers[q.id] = v
      error.textContent = ''
      forward.textContent = last() ? survey.submitLabel || L.submit : L.next   // an answer can add or remove questions
    }, next)
    const bar = asked.length > 1 && el('div', { class: 'bar', role: 'progressbar', 'aria-valuenow': index + 1, 'aria-valuemin': 1, 'aria-valuemax': asked.length }, el('i', { style: `width:${Math.round(((index + 1) / asked.length) * 100)}%` }))
    view.box.replaceChildren(...[
      index === 0 && survey.title && el('h2', { text: survey.title }), index === 0 && survey.description && markdown(survey.description), bar,
      el('p', { class: 'q', text: q.title + (q.required ? ' *' : '') }), q.description && el('p', { class: 'sub', text: q.description }), input, error,
      el('div', { class: 'row' }, index > 0 && el('button', { type: 'button', class: 'btn', text: L.back, onclick: () => { index--; draw(true) } }), el('span', { class: 'grow' }), forward),
    ].filter(Boolean))
    if (focus) view.box.querySelector('input,textarea,select,[tabindex="0"]')?.focus()
  }
  draw(false)
  return view
}

export function showNps(experience, ctx) {
  const n = experience.nps || {}
  const L = ctx.labels
  let score
  let reason = ''
  let finished = false
  const send = (completed) => ctx.respond({ score, ...(reason.trim() ? { reason: reason.trim() } : {}) }, completed)
  // A score without a reason is a whole answer: closing the second question keeps it.
  const leave = () => { if (finished) ctx.gone(); else if (score === undefined) ctx.dismiss(); else { send(true); ctx.gone() } }
  const question = n.question || L.npsQuestion
  const view = frame(experience, { ...ctx, leave }, n.format || 'slidein', question)
  if (!view) return null
  const followUp = () => {
    const ask = (score >= 9 ? n.promoterFollowUp : score >= 7 ? n.passiveFollowUp : n.detractorFollowUp) || L.npsReason
    const input = el('textarea', { 'aria-label': ask, maxlength: 5000, oninput: (e) => { reason = e.target.value } })
    view.box.replaceChildren(el('p', { class: 'q', text: ask }), input, el('div', { class: 'row' }, el('span', { class: 'mut grow', text: `${score}/10` }),
      el('button', { type: 'button', class: 'btn p', text: L.submit, onclick: () => { finished = true; send(true); thanks(view, ctx, n.thankYouTitle, n.thankYouBody) } })))
    input.focus()
  }
  view.box.append(el('p', { class: 'q', text: question }), scale(0, 10, undefined, question, (v) => { score = v; send(false); followUp() }), ends(n.lowLabel || L.npsLow, n.highLabel || L.npsHigh))
  return view
}
