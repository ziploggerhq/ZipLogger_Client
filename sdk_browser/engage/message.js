// Messages and announcements: banner, modal, slide-in, tooltip and content placed inside the page.
import { closeButton, el, find, image, look, markdown, modal, placeBeside, surface, video, visible, LAYER } from './dom.js'

const CSS = `
.banner{position:fixed;inset-inline:0;z-index:${LAYER};border-radius:0;padding:12px 56px 12px 20px;display:flex;gap:16px;align-items:center;justify-content:center;flex-wrap:wrap;box-shadow:0 2px 16px rgba(0,0,0,.18)}
.banner.top{top:0}.banner.bottom{bottom:0}.banner h2{font-size:16px;margin:0}.banner .sub,.banner .md p{margin:0}.banner .row{margin:0}.banner .media{width:auto;max-height:48px;margin:0}
.float{position:fixed;z-index:${LAYER};width:calc(100% - 32px)}
.top_left{top:16px;left:16px}.top_right{top:16px;right:16px}.bottom_left{bottom:16px;left:16px}.bottom_right{bottom:16px;right:16px}
.top{top:16px;left:50%;transform:translateX(-50%)}.bottom{bottom:16px;left:50%;transform:translateX(-50%)}.left{left:16px;top:50%;transform:translateY(-50%)}.right{right:16px;top:50%;transform:translateY(-50%)}
.center{left:50%;top:50%;transform:translate(-50%,-50%)}.banner.top,.banner.bottom{left:0;transform:none}
.tip{position:fixed;z-index:${LAYER};width:max-content;max-width:min(var(--w),calc(100vw - 16px))}
.flow{box-shadow:none;border:1px solid var(--line);max-height:none}
dialog::backdrop{background:rgba(0,0,0,.55)}dialog.clear::backdrop{background:transparent}`

/** The inside of a message; also what the notification center shows when one is opened. */
export function messageContent(m, ctx) {
  const button = (a, primary) => a && el('button', { type: 'button', class: primary ? 'btn p' : 'btn', text: a.label, onclick: () => ctx.press(a, primary ? 'primary' : 'secondary') })
  return [
    m.versionLabel && el('span', { class: 'tag', text: m.versionLabel }),
    image(m.imageUrl, m.imageAlt), video(m.videoUrl, m.title),
    (m.title || m.subtitle || m.body) && el('div', { class: 'txt' },
      m.title && el('h2', { text: m.title }), m.subtitle && el('p', { class: 'sub', text: m.subtitle }), m.body && markdown(m.body, (href) => ctx.report('click', { target: href }))),
    (m.primary || m.secondary) && el('div', { class: 'row' }, button(m.primary, true), button(m.secondary, false)),
  ]
}

/** Shows it and returns { close() }, or null when there is no place for it. `ctx.dismiss()` is called when the visitor closes it. */
export function showMessage(experience, ctx) {
  const m = experience.message
  const style = experience.style || {}
  const l = look(ctx.theme, style)
  const width = l.width || (m.format === 'tooltip' ? 300 : m.format === 'slidein' ? 360 : 480)
  const canClose = m.dismissible !== false
  const parent = m.format === 'inline' ? find(style.container) : null
  const anchor = m.format === 'tooltip' ? find(m.selector) : null
  if (m.format === 'inline' && !parent) return null
  if (m.format === 'tooltip' && !visible(anchor)) return null

  const s = surface({ look: l, extra: CSS, parent, name: experience.kind })
  const x = canClose ? closeButton(ctx.labels.close, () => ctx.dismiss()) : null
  const content = [messageContent(m, ctx), x]
  const label = m.title || m.subtitle || ctx.labels.message

  if (m.format === 'modal') {
    modal(s, content.flat(), { label, width, overlay: style.overlay !== false, onEscape: () => { if (canClose) ctx.dismiss() } })
  } else if (m.format === 'inline') {
    const card = el('section', { class: 'card flow', 'aria-label': label }, content)
    if (l.width) card.style.maxWidth = `${width}px`
    s.body.append(card)
  } else if (m.format === 'tooltip') {
    const card = el('div', { class: 'card tip in', role: 'dialog', 'aria-label': label }, content)
    card.style.setProperty('--w', `${width}px`)
    s.body.append(card)
    let gone = 0
    const place = () => {
      const a = visible(anchor) ? anchor : find(m.selector)
      if (visible(a)) { gone = 0; card.style.visibility = ''; placeBeside(card, a, m.placement) }
      else { card.style.visibility = 'hidden'; if (++gone > 10) ctx.gone() }   // the element left the page: the tooltip goes too, silently
    }
    place()
    s.every(200, place)
    s.on(window, 'scroll', place, { capture: true, passive: true })
    s.on(window, 'resize', place)
    if (canClose) s.on(document, 'keydown', (e) => { if (e.key === 'Escape') ctx.dismiss() })
  } else {
    const banner = m.format === 'banner'
    const place = banner ? (style.position === 'bottom' ? 'bottom' : 'top') : style.position || 'bottom_right'
    const card = el('div', { class: `card in ${banner ? 'banner' : 'float'} ${place}`, role: banner ? 'region' : 'dialog', 'aria-label': label }, content)
    if (!banner) card.style.maxWidth = `${width}px`
    s.body.append(card)
  }
  if (m.autoCloseSeconds) s.after(m.autoCloseSeconds * 1000, () => ctx.gone())
  return { close: () => s.destroy(), host: s.host }
}
