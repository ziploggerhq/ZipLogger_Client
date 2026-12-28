// Onboarding checklists: a small button with the progress on it, and the list behind it.
import { closeButton, el, look, markdown, surface, LAYER } from './dom.js'

const CSS = `.wrap{position:fixed;z-index:${LAYER - 10};bottom:16px;right:16px;display:flex;flex-direction:column;align-items:flex-end;gap:10px;max-width:calc(100vw - 32px)}.wrap.l{right:auto;left:16px;align-items:flex-start}
.pill{display:flex;gap:10px;align-items:center;padding:10px 16px;border:0;border-radius:99px;background:var(--ab);color:var(--at);font-weight:600;box-shadow:0 6px 24px rgba(0,0,0,.25)}
.count{padding:1px 8px;border-radius:99px;background:color-mix(in srgb,var(--at) 25%,transparent);font-size:13px}.panel{width:360px;max-width:100%;max-height:min(560px,calc(100vh - 100px))}
ul.t{list-style:none;margin:12px 0 0;padding:0}ul.t li{display:flex;gap:10px;padding:10px 0;border-top:1px solid var(--line)}ul.t li.d .n{text-decoration:line-through;opacity:.6}
.box{flex:none;width:22px;height:22px;margin-top:1px;padding:0;border:2px solid var(--line);border-radius:50%;background:none;line-height:16px;font-size:13px}.d .box{background:var(--ab) border-box;border-color:var(--a);color:var(--at)}.box:disabled{opacity:1}
.n{font-weight:600}.go{padding:0;border:0;background:none;color:var(--a);font-weight:600;text-decoration:underline}`

export function progressOf(tasks, done) {
  const needed = tasks.filter((t) => !t.optional)
  const finished = needed.filter((t) => done.has(t.id)).length
  return { finished, total: needed.length, percent: needed.length ? Math.round((finished / needed.length) * 100) : 0, complete: finished === needed.length }
}

/** Returns { close, open, hide, update(tasksDone) }. The controller gives: complete(task), act(action), dismiss(), toggled(open). */
export function showChecklist(experience, ctx, { open = false, done = [] } = {}) {
  const c = experience.checklist
  const L = ctx.labels
  const l = look(ctx.theme, experience.style)
  const s = surface({ look: l, extra: CSS, name: 'checklist' })
  const left = (experience.style?.position || ctx.theme?.launcherPosition || '').endsWith('left')
  const wrap = el('div', { class: left ? 'wrap l' : 'wrap' })
  s.body.append(wrap)
  let finished = new Set(done)

  const draw = () => {
    const p = progressOf(c.tasks, finished)
    const task = (t) => {
      const isDone = finished.has(t.id)
      const manual = t.completeOn === 'manual' && !isDone
      return el('li', { class: isDone ? 'd' : '' },
        el('button', { class: 'box', type: 'button', disabled: !manual, 'aria-label': isDone ? `${t.title}: ${L.done}` : `${L.markDone}: ${t.title}`, text: isDone ? '✓' : '', onclick: () => ctx.complete(t) }),
        el('div', {}, el('div', { class: 'n', text: t.title + (t.optional ? ` (${L.optional})` : '') }), t.description && el('div', { class: 'mut', text: t.description }),
          t.action && !isDone && el('button', { type: 'button', class: 'go', text: t.action.label || L.start, onclick: () => { ctx.act(t.action); if (t.completeOn === 'action') ctx.complete(t) } })))
    }
    const panel = open && el('div', { class: 'card panel in', role: 'dialog', 'aria-label': c.title },
      closeButton(L.minimize, () => toggle(false)),
      el('h2', { text: p.complete && c.completionTitle ? c.completionTitle : c.title }),
      p.complete && c.completionBody ? markdown(c.completionBody) : c.description && el('p', { class: 'sub', text: c.description }),
      el('div', { class: 'bar', role: 'progressbar', 'aria-valuenow': p.percent, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': c.title }, el('i', { style: `width:${p.percent}%` })),
      el('ul', { class: 't' }, c.tasks.map(task)),
      c.dismissible !== false && el('div', { class: 'row' }, el('span', { class: 'grow' }), el('button', { type: 'button', class: 'btn', text: p.complete ? L.close : L.hideChecklist, onclick: () => ctx.dismiss() })))
    const pill = el('button', { type: 'button', class: 'pill', 'aria-expanded': String(open), onclick: () => toggle(!open) }, el('span', { text: c.title }), el('span', { class: 'count', text: `${p.finished}/${p.total}` }))
    wrap.replaceChildren(...[panel, pill].filter(Boolean))
  }
  const toggle = (to) => { if (open === to) return; open = to; ctx.toggled(to); draw() }
  draw()
  return { close: () => s.destroy(), open: () => toggle(true), hide: () => toggle(false), update: (ids) => { finished = new Set(ids); draw() } }
}
