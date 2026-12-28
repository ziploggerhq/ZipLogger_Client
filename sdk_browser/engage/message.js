// Messages and announcements: banner, modal, slide-in, chat, tooltip and content placed inside the page.
import { bubblesOf } from './rules.js'
import { pointAt, POINTER_CSS } from './pointer.js'
import { closeButton, el, find, image, linkedImage, look, markdown, modal, placeBeside, safeMedia, surface, video, visible, LAYER } from './dom.js'

const CSS = `
.banner{position:fixed;inset-inline:0;z-index:${LAYER};border-radius:0;padding:12px 56px 12px 20px;display:flex;gap:16px;align-items:center;justify-content:center;flex-wrap:wrap;box-shadow:0 2px 16px rgba(0,0,0,.18)}
.banner.top{top:0}.banner.bottom{bottom:0}.banner h2{font-size:16px;margin:0}.banner .sub,.banner .md p{margin:0}.banner .row{margin:0}.banner .media{width:auto;max-height:48px;margin:0}
.float{position:fixed;z-index:${LAYER};width:calc(100% - 32px)}
.top_left{top:16px;left:16px}.top_right{top:16px;right:16px}.bottom_left{bottom:16px;left:16px}.bottom_right{bottom:16px;right:16px}
.top{top:16px;left:50%;transform:translateX(-50%)}.bottom{bottom:16px;left:50%;transform:translateX(-50%)}.left{left:16px;top:50%;transform:translateY(-50%)}.right{right:16px;top:50%;transform:translateY(-50%)}
.center{left:50%;top:50%;transform:translate(-50%,-50%)}.banner.top,.banner.bottom{left:0;transform:none}
.banner,.banner.top,.banner.bottom{border-width:0}.banner.top{border-bottom-width:var(--bw)}.banner.bottom{border-top-width:var(--bw)}
.tip{position:fixed;z-index:${LAYER + 1};width:max-content;max-width:min(var(--w),calc(100vw - 16px))}.tip>.card{max-width:100%}
.card.only{padding:0;overflow:hidden}.only .media{margin:0;max-height:none;border-radius:0}.flow.only{border:0}.flow.only .media{height:auto}
.banner.only .media{max-width:100%;max-height:160px}.only .x{background:rgba(17,24,39,.6);color:#fff;opacity:1}.only .x:hover{background:rgba(17,24,39,.85)}.only .pic-link:focus-visible{outline-offset:-3px}`

// Every size follows the corner radius of the look, so a site with square corners gets a square chat.
const CHAT = `
.card.chat{display:flex;flex-direction:column;padding:0;overflow:hidden;max-height:min(620px,calc(100vh - 32px));border-radius:min(28px,calc(var(--r)*1.6));box-shadow:0 0 0 1px rgba(127,127,127,.25),0 18px 50px -8px rgba(0,0,0,.32)}
.who{display:flex;align-items:center;gap:12px;flex:none;padding-block:14px;padding-inline:16px 56px;background:linear-gradient(135deg,var(--a),var(--a2));color:var(--at)}
.who div *{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.who b{font-size:16px;line-height:1.3}.who div span{font-size:13px;line-height:1.4}.who div{min-width:0}
.who~.x{top:17px;inset-inline-end:14px;color:var(--at);opacity:.9}.who~.x:hover{background:color-mix(in srgb,var(--at) 20%,transparent)}.who~.x:focus-visible{outline-color:var(--at)}
.face{flex:none;display:grid;place-items:center;width:40px;height:40px;border-radius:50%;overflow:hidden;background:var(--a);color:var(--at);font-weight:700;font-size:17px;line-height:1}.face img{width:100%;height:100%;object-fit:cover}
.who .face{background:color-mix(in srgb,var(--at) 22%,transparent);box-shadow:0 0 0 2px color-mix(in srgb,var(--at) 45%,transparent)}
.said{display:flex;flex-direction:column;gap:6px;flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:18px 16px 4px}.said:last-of-type{padding-bottom:18px}.said:focus-visible{outline-offset:-3px}
.line{display:flex;align-items:flex-end;gap:8px;max-width:94%}.line>.face,.line>.gap{flex:none;width:28px;height:28px;font-size:13px}
.bub{min-width:0;padding:10px 14px;border-radius:min(20px,calc(var(--r)*1.5));background:rgba(127,127,127,.15);overflow-wrap:anywhere}
.line:not(:last-child) .bub{border-end-start-radius:min(6px,var(--r))}.line:not(:first-child) .bub{border-start-start-radius:min(6px,var(--r))}.line:last-child .bub{border-end-start-radius:min(4px,var(--r))}
.bub h2{margin:0 0 2px;font-size:16px}.bub .sub{margin:0}.bub .sub+.md{margin-top:6px}.bub .md>:first-child{margin-top:0}.bub .md>:last-child{margin-bottom:0}.bub .tag{margin-bottom:6px}.bub .md a{color:var(--t);text-decoration-color:var(--a);text-decoration-thickness:2px;text-underline-offset:2px}
.bub.pic{flex:1;padding:0;overflow:hidden}.bub.pic .media{margin:0;border-radius:0}.bub.pic img.media{height:auto;max-height:none}
.ans{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;flex:none;max-height:calc(50vh - 16px);overflow:auto;padding:12px 16px 16px}
.ans .btn{padding:9px 18px;border:1.5px solid var(--a);border-radius:min(99px,calc(var(--r)*9));color:var(--t);overflow-wrap:anywhere}.ans .btn.p{color:var(--at)}
.say .err:empty{display:none}.say{display:flex;flex-wrap:wrap;align-items:flex-end;gap:8px;flex:none;padding:0 16px 16px}.said+.say{padding-top:12px}.say textarea{flex:1;min-height:42px;max-height:120px;resize:none;padding:9px 12px;border-radius:min(20px,calc(var(--r)*1.5))}
@media (hover:hover){.ans .btn:hover{background:color-mix(in srgb,var(--a) 12%,transparent)}.ans .btn.p:hover{background:var(--a2);border-color:var(--a2)}}
@media (prefers-reduced-motion:no-preference){.chat.in{animation-duration:.26s}.line,.ans{animation:in .28s ease-out both}}`

/** The second colour of the header: the accent moved away from its text, so what is written on it stays as readable. Both are #rrggbb. */
export function deeper(accent, on) {
  const [a, o] = [accent, on].map((c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)))
  const light = ([r, g, b]) => r * 0.299 + g * 0.587 + b * 0.114
  const to = light(o) > light(a) ? 0 : 255
  return `rgb(${a.map((v) => Math.round(v * 0.78 + to * 0.22))})`
}

/** A message as somebody writing to the visitor: who it is, bubbles, and the buttons as answers. */
function chat(m, ctx, label) {
  const name = m.sender?.name?.trim()
  const face = () => {
    const box = el('span', { class: 'face', 'aria-hidden': 'true' })
    const letter = () => box.replaceChildren(name ? [...name][0].toUpperCase() : '•')
    const src = safeMedia(m.sender?.avatarUrl)
    if (src) box.append(el('img', { src, alt: '', referrerpolicy: 'no-referrer', onerror: letter })); else letter()
    return box
  }
  const [first, ...rest] = m.body ? bubblesOf(m.body) : []
  const text = (blocks) => blocks && markdown(blocks, (href) => ctx.report('click', { target: href }))
  const said = [
    (m.versionLabel || m.title || m.subtitle || first) && el('div', { class: 'bub' }, m.versionLabel && el('span', { class: 'tag', text: m.versionLabel }),
      m.title && el('h2', { text: m.title }), m.subtitle && el('p', { class: 'sub', text: m.subtitle }), text(first)),
    ...rest.map((blocks) => el('div', { class: 'bub' }, text(blocks))),
    ...[picture(m, ctx), video(m.videoUrl, m.title)].map((n) => n && el('div', { class: 'bub pic' }, n)),
  ].filter(Boolean)
  const later = (i) => `animation-delay:${Math.min(i, 6) * 0.16 + 0.12}s`
  const answers = [[m.primary, 'primary'], [m.secondary, 'secondary']].filter(([a]) => a)
  return [
    el('div', { class: 'who' }, face(), el('div', {}, el('b', { text: name || label }), m.sender?.role && el('span', { text: m.sender.role }))),
    el('div', { class: 'said' }, said.map((b, i) => el('div', { class: 'line', style: later(i) }, i === said.length - 1 ? face() : el('span', { class: 'gap' }), b))),
    answers.length > 0 && el('div', { class: 'ans', style: later(said.length) }, answers.map(([a, which]) =>
      el('button', { type: 'button', class: which === 'primary' ? 'btn p' : 'btn', text: a.label, onclick: () => ctx.press(a, which) }))),
    m.reply && ctx.reply && writeBack(ctx),
  ]
}

/** The visitor's own words, for a workspace that has the chat: sending them opens it. */
function writeBack(ctx) {
  const field = el('textarea', { rows: 1, maxlength: 5000, 'aria-label': ctx.labels.writeMessage, placeholder: ctx.labels.writeMessage })
  const error = el('p', { class: 'err', role: 'alert', style: 'flex-basis:100%;margin:0' })
  let busy = false
  const send = async () => {
    const text = field.value.trim()
    if (busy) return
    if (!text) { field.focus(); return }
    error.textContent = ''
    // It stays here until the chat has it.
    busy = true
    const kept = await ctx.reply(text) === false
    busy = false
    if (kept) { error.textContent = ctx.labels.tryAgain; field.focus() }
  }
  field.addEventListener('input', () => { field.style.height = 'auto'; field.style.height = `${Math.min(120, field.scrollHeight + 2)}px` })
  field.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send() } })
  return el('div', { class: 'say' }, field, el('button', { type: 'button', class: 'btn p', text: ctx.labels.send, onclick: send }), error)
}

const picture = (m, ctx) => linkedImage(m.imageUrl, m.imageAlt, { link: m.imageLink, newTab: m.imageNewTab, name: m.title }, ctx)

/** A designed banner: nothing but its image, which then gets the whole place without a frame around it. */
const onlyImage = (m) => !!safeMedia(m.imageUrl) && !(m.title || m.subtitle || m.body || m.videoUrl || m.versionLabel || m.primary || m.secondary)

/** The inside of a message; also what the notification center shows when one is opened. `layout`: where the image goes (inset | cover | side). */
export function messageContent(m, ctx, layout = 'inset') {
  const button = (a, primary) => a && el('button', { type: 'button', class: primary ? 'btn p' : 'btn', text: a.label, onclick: () => ctx.press(a, primary ? 'primary' : 'secondary') })
  const pic = picture(m, ctx)
  const head = layout !== 'inset' && pic
  if (head && layout === 'cover') pic.classList.add('hero')
  const rest = [
    m.versionLabel && el('span', { class: 'tag', text: m.versionLabel }),
    !head && pic, video(m.videoUrl, m.title),
    (m.title || m.subtitle || m.body) && el('div', { class: 'txt' },
      m.title && el('h2', { text: m.title }), m.subtitle && el('p', { class: 'sub', text: m.subtitle }), m.body && markdown(m.body, (href) => ctx.report('click', { target: href }))),
    (m.primary || m.secondary) && el('div', { class: 'row' }, button(m.primary, true), button(m.secondary, false)),
  ]
  return !head ? rest : layout === 'side' ? [el('div', { class: 'split' }, el('div', { class: 'pic' }, pic), el('div', { class: 'in3' }, rest))] : [pic, ...rest]
}

/** Shows it and returns { close() }, or null when there is no place for it. `ctx.dismiss()` is called when the visitor closes it. */
export function showMessage(experience, ctx) {
  const m = experience.message
  const style = experience.style || {}
  const l = look(ctx.theme, style)
  // Beside the text there is only room in the wide formats. A banner and a chat have a place of their own for an image.
  const wide = m.format === 'modal' || m.format === 'inline'
  const layout = m.format === 'banner' ? 'inset' : l.imageLayout === 'side' && !wide ? 'cover' : l.imageLayout
  const width = l.width || (layout === 'side' && safeMedia(m.imageUrl) ? 680 : m.format === 'tooltip' ? 300 : m.format === 'slidein' ? 360 : m.format === 'chat' ? 380 : 480)
  const canClose = m.dismissible !== false
  const parent = m.format === 'inline' ? find(style.container) : null
  const anchor = m.format === 'tooltip' ? find(m.selector) : null
  if (m.format === 'inline' && !parent) return null
  if (m.format === 'tooltip' && !visible(anchor)) return null

  const s = surface({ look: l, extra: CSS + ({ chat: CHAT, tooltip: POINTER_CSS }[m.format] || ''), parent, name: experience.kind })
  const x = canClose ? closeButton(ctx.labels.close, () => ctx.dismiss()) : null
  const label = m.title || m.subtitle || m.imageAlt || ctx.labels.message
  const only = (m.format === 'inline' || m.format === 'banner') && onlyImage(m) ? ' only' : ''
  const content = [m.format === 'chat' ? chat(m, ctx, ctx.labels.message) : messageContent(m, ctx, only ? 'inset' : layout), x]

  if (m.format === 'modal') {
    modal(s, content.flat(), { label, width, cls: 'ctr', overlay: l.overlay, onEscape: () => { if (canClose) ctx.dismiss() } })
  } else if (m.format === 'inline') {
    const card = el('section', { class: `card flow ctr${only}`, 'aria-label': label }, content)
    if (l.width) card.style.maxWidth = `${width}px`
    s.body.append(card)
  } else if (m.format === 'tooltip') {
    const card = el('div', { class: 'tip in' }, el('div', { class: 'card ctr', role: 'dialog', 'aria-label': label }, content))
    card.style.setProperty('--w', `${width}px`)
    s.body.append(card)
    // The page stays as it is around a tooltip, unless this one was given a light of its own: the workspace's is for tours.
    const own = style.highlight ? l.highlight : 'none'
    const point = pointAt({ parent: s.body, holder: card, look: l, dim: style.overlay === true, highlight: own, place: (z, wanted, gap) => placeBeside(card, z, wanted, gap) })
    let gone = 0
    const place = () => {
      const a = visible(anchor) ? anchor : find(m.selector)
      if (visible(a)) { gone = 0; s.body.style.visibility = ''; point(a, m.placement) }
      else { s.body.style.visibility = 'hidden'; if (++gone > 10) ctx.gone() }   // the element left the page: the tooltip goes too, silently
    }
    place()
    s.every(200, place)
    s.on(window, 'scroll', place, { capture: true, passive: true })
    s.on(window, 'resize', place)
    if (canClose) s.on(document, 'keydown', (e) => { if (e.key === 'Escape') ctx.dismiss() })
  } else {
    const banner = m.format === 'banner'
    const place = banner ? (style.position === 'bottom' ? 'bottom' : 'top') : style.position || 'bottom_right'
    const card = el('div', { class: `card in ${banner ? 'banner' : m.format === 'chat' ? 'float chat' : 'float ctr'} ${place}${only}`, role: banner ? 'region' : 'dialog', 'aria-label': label }, content)
    if (!banner) card.style.maxWidth = `${width}px`
    if (m.format === 'chat') card.style.setProperty('--a2', l.accentTo || deeper(l.accent, l.onAccent))
    s.body.append(card)
    // A page that replaces its body puts the card back, which would play its entrance again.
    s.whenBack(() => { for (const a of card.getAnimations?.({ subtree: true }) ?? []) a.finish() })
  }
  // Not while somebody is writing an answer in it.
  const writing = () => [...s.root.querySelectorAll('textarea')].some((t) => t.value.trim())
  if (m.autoCloseSeconds) s.after(m.autoCloseSeconds * 1000, () => { if (!writing()) ctx.gone() })
  return { close: () => s.destroy(), host: s.host }
}
