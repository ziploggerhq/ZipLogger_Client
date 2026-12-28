// The two-way chat: a panel where the visitor writes and reads what the team answers. It says nothing the team did not:
// no "typing…", no "online". What people write is text; only addresses in it become links.
import { closeButton, el, look, safeLink, safeMedia, sendIcon, surface, LAYER } from './dom.js'
import { linked } from './rules.js'
import { deeper } from './message.js'

const CSS = `
.box{position:fixed;z-index:${LAYER - 10};bottom:16px;right:16px;display:flex;flex-direction:column;width:min(390px,calc(100vw - 32px));height:min(640px,calc(100vh - 32px));max-height:none;padding:0;overflow:hidden;border-radius:min(24px,calc(var(--r)*1.5));box-shadow:0 0 0 1px rgba(127,127,127,.25),0 18px 50px -8px rgba(0,0,0,.32)}.box.l{right:auto;left:16px}
.top{display:flex;align-items:center;gap:12px;flex:none;padding-block:14px;padding-inline:14px 54px;background:linear-gradient(135deg,var(--a),var(--a2));color:var(--at)}
.top div{min-width:0;flex:1}.top b,.top small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.top b{font-size:16px;line-height:1.3}.top small{font-size:13px;line-height:1.4}
.top~.x,.back{color:var(--at);opacity:.9}.top~.x{top:17px;inset-inline-end:12px}.top~.x:hover,.back:hover{background:color-mix(in srgb,var(--at) 20%,transparent)}.top :focus-visible,.top~.x:focus-visible{outline-color:var(--at)}
.back{flex:none;width:32px;height:32px;margin-inline-end:-6px;padding:0;border:0;border-radius:8px;background:none;font-size:22px;line-height:1}
.face{flex:none;display:grid;place-items:center;width:40px;height:40px;border-radius:50%;overflow:hidden;background:color-mix(in srgb,var(--at) 22%,transparent);font-weight:700;font-size:17px;line-height:1}.face img{width:100%;height:100%;object-fit:cover}
.log{display:flex;flex-direction:column;gap:4px;flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:16px}.log:focus-visible{outline-offset:-3px}
.m{max-width:84%;padding:9px 13px;border-radius:min(18px,calc(var(--r)*1.4));background:rgba(127,127,127,.15);white-space:pre-wrap;overflow-wrap:anywhere;align-self:flex-start}.m a{color:inherit;text-decoration:underline;text-underline-offset:2px}
.m.me{align-self:flex-end;background:var(--a);color:var(--at)}.m.wait{opacity:.6}
.by{margin:8px 2px 0;font-size:12px;opacity:.7}.by.me{align-self:flex-end}.day{align-self:center;margin:12px 0 4px;font-size:12px;opacity:.7}
.fail{align-self:flex-end;display:flex;gap:8px;font-size:13px}.fail button,.new{border:0;background:none;padding:0;text-decoration:underline}
.old{align-self:center;margin-bottom:8px}.foot{flex:none;padding:10px 12px 12px;border-top:1px solid var(--line)}.foot .err{margin:0 0 6px;font-size:13px}.foot .err:empty{display:none}
.write{display:flex;align-items:flex-end;gap:8px}.write textarea{flex:1;min-height:42px;max-height:140px;resize:none;padding:9px 12px;border-radius:min(20px,calc(var(--r)*1.5));overflow:auto}
.send{flex:none;width:42px;height:42px;padding:0;border:0;border-radius:50%;background:var(--a);color:var(--at)}.send svg{display:block;margin:auto}
.mail{margin:0 0 8px}.mail label{margin:0 0 4px;font-size:13px;font-weight:400}.list{display:flex;flex-direction:column;flex:1;min-height:0;overflow:auto}
.conv{display:flex;gap:10px;align-items:baseline;width:100%;padding:14px 16px;border:0;border-bottom:1px solid var(--line);background:none;text-align:start}.conv:hover{background:var(--soft)}.conv span:first-child{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.conv.un span:first-child{font-weight:700}.dot{flex:none;width:9px;height:9px;border-radius:50%;background:var(--a)}.start{flex:none;padding:12px 16px}.start .btn{width:100%}
@media (max-width:480px){.box,.box.l{inset:0;width:auto;height:auto;border-radius:0}.write textarea,.mail input{font-size:16px}}`

/**
 * `ctx.store` is what engage.js knows: current(), list(), messages(), more(), open(id), older(), begin(), send(text, email), again(id), and it calls `draw()`.
 * `chat` is the workspace's: title, greeting, replyTime, teamName, avatarUrl, askEmail.
 */
export function showChat(ctx) {
  const { labels: L, store } = ctx
  const chat = () => ctx.chat() || {}
  const l = look(ctx.theme)
  const s = surface({ look: l, extra: CSS, name: 'chat' })
  const language = document.documentElement.lang || undefined
  const back = document.activeElement
  const time = (at, options) => { try { return new Date(at).toLocaleString(language, options) } catch { return '' } }
  const day = (at) => time(at, { weekday: 'short', month: 'short', day: 'numeric' })

  const face = () => {
    const box = el('span', { class: 'face', 'aria-hidden': 'true' })
    const letter = () => box.replaceChildren([...(chat().teamName || chat().title || L.chat)][0].toUpperCase())
    const src = safeMedia(chat().avatarUrl)
    if (src) box.append(el('img', { src, alt: '', referrerpolicy: 'no-referrer', onerror: letter })); else letter()
    return box
  }
  const text = (t) => linked(t).map((p) => (p.href && safeLink(p.href) ? el('a', { href: p.href, target: '_blank', rel: 'noopener noreferrer nofollow', text: p.text }) : p.text))

  const name = () => chat().title || chat().teamName || L.chat
  const title = el('b')
  const sub = el('small')
  // The browser itself turns this sign round where people read from right to left.
  const backButton = el('button', { type: 'button', class: 'back', 'aria-label': L.conversations, onclick: () => { listing = true; draw(); panel.focus() } }, '‹')
  const log = el('div', { class: 'log', role: 'log', 'aria-label': L.conversation, tabindex: 0 })
  const list = el('div', { class: 'list' })
  const error = el('p', { class: 'err', role: 'alert' })
  const field = el('textarea', { rows: 1, maxlength: 5000, 'aria-label': L.writeMessage, placeholder: L.writeMessage })
  const address = el('input', { type: 'email', id: 'e', maxlength: 320, autocomplete: 'email', placeholder: 'name@example.com' })
  const mail = el('div', { class: 'mail' }, el('label', { for: 'e', text: L.chatEmail }), address)
  const grow = () => { field.style.height = 'auto'; field.style.height = `${Math.min(140, field.scrollHeight + 2)}px` }
  const send = () => {
    const value = field.value.trim()
    if (!value) { field.focus(); return }
    if (!mail.hidden && address.value && !address.checkValidity()) { error.textContent = L.invalid; address.focus(); return }
    error.textContent = ''
    field.value = ''
    ctx.keepDraft('')
    grow()
    store.send(value, mail.hidden ? undefined : address.value.trim() || undefined)
    log.scrollTop = log.scrollHeight
    field.focus()
  }
  field.addEventListener('input', () => { grow(); ctx.keepDraft(field.value) })
  // Enter also ends a word in Japanese, Chinese and Korean input; that one is not "send".
  field.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send() } })
  const foot = el('div', { class: 'foot' }, mail, error, el('div', { class: 'write' }, field, el('button', { type: 'button', class: 'send', 'aria-label': L.send, onclick: send }, sendIcon())))
  const start = el('div', { class: 'start' }, el('button', { type: 'button', class: 'btn p', text: L.newConversation, onclick: () => { store.begin(); listing = false; draw(); field.focus() } }))

  let listing = !store.current() && store.list().length > 0
  let shown = ''
  let first            // the oldest message that is drawn
  let listed = ''

  /** Drawn again only when something in it changed: whoever is on one of its buttons stays there. */
  const conversations = () => {
    const rows = store.list()
    const state = JSON.stringify(rows.map((c) => [c.id, !!c.unread, c.preview, c.lastMessageAt]))
    if (state === listed) return
    listed = state
    const on = s.root.activeElement?.dataset.id
    list.replaceChildren(...rows.map((c) => conversation(c)))
    if (on) [...list.children].find((b) => b.dataset.id === on)?.focus()
  }
  const conversation = (c) =>
    el('button', { 'data-id': c.id, type: 'button', class: c.unread ? 'conv un' : 'conv', onclick: () => { listing = false; store.open(c.id); draw(); field.focus() } },
      el('span', { text: c.preview || L.conversation }), c.unread > 0 && el('span', { class: 'dot', title: L.unread }), el('span', { class: 'mut', text: c.lastMessageAt ? day(c.lastMessageAt) : '' }))

  /** Adds what is new and touches nothing else, so a screen reader reads only the new message, and a selection stays. */
  const thread = () => {
    const key = store.current() || ''
    const messages = store.messages()
    const rows = []
    if (store.more()) rows.push(['older', () => el('button', { type: 'button', class: 'btn old', text: L.older, onclick: (e) => { const b = e.currentTarget; b.disabled = true; void Promise.resolve(store.older()).finally(() => { b.disabled = false }) } })])
    else if (chat().greeting) rows.push(['hi', () => el('div', { class: 'm' }, text(chat().greeting))])
    let before = null
    for (const m of messages) {
      if (m.at && (!before?.at || day(before.at) !== day(m.at))) rows.push([`d${day(m.at)}`, () => el('div', { class: 'day', text: day(m.at) })])
      const who = m.from === 'visitor' ? L.you : m.name || chat().teamName || L.team
      const at = m.at && time(m.at, { hour: 'numeric', minute: '2-digit' })      // nothing when the page's language is no language
      if (!before || before.from !== m.from || before.name !== m.name || new Date(m.at) - new Date(before.at) > 600_000)
        rows.push([`b${m.id}`, () => el('div', { class: m.from === 'visitor' ? 'by me' : 'by' }, el('bdi', { text: who }), at && ' · ', at && el('bdi', { text: at }))])
      rows.push([`m${m.id}${m.state || ''}`, () => el('div', { class: `m${m.from === 'visitor' ? ' me' : ''}${m.state ? ' wait' : ''}`, dir: 'auto' }, text(m.text))])
      if (m.state === 'failed') rows.push([`f${m.id}`, () => el('div', { class: 'fail', role: 'alert' }, el('span', { class: 'err', style: 'margin:0', text: L.notSent }), el('button', { type: 'button', text: L.retry, onclick: () => store.again(m.id) }))])
      before = m
    }
    const bottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60
    const fromEnd = log.scrollHeight - log.scrollTop
    const older = shown === key && first !== undefined && messages[0]?.id !== first
    if (shown !== key) log.replaceChildren()
    const have = new Map([...log.children].map((n) => [n.dataset.k, n]))
    const wanted = new Set(rows.map(([k]) => k))
    for (const [k, n] of have) if (!wanted.has(k)) n.remove()
    let at = log.firstChild
    for (const [k, make] of rows) {
      let n = have.get(k)
      if (!n) { n = make(); n.dataset.k = k; log.insertBefore(n, at) } else if (n === at) at = at.nextSibling; else log.insertBefore(n, at)
    }
    if (shown !== key || (bottom && !older)) log.scrollTop = log.scrollHeight
    else if (older) log.scrollTop = log.scrollHeight - fromEnd
    shown = key
    first = messages[0]?.id
  }

  function draw() {
    if (!s.host.isConnected) return
    if (!store.list().length) listing = false
    title.textContent = listing ? L.conversations : name()
    sub.textContent = listing ? '' : chat().replyTime || ''
    sub.hidden = !sub.textContent
    backButton.hidden = listing || !store.list().length
    for (const [node, on] of [[log, !listing], [foot, !listing], [list, listing], [start, listing]]) node.style.display = on ? '' : 'none'
    if (listing) { conversations(); return }
    mail.hidden = !store.wantsEmail()
    thread()
  }

  const top = el('div', { class: 'top' }, backButton, face(), el('div', {}, title, sub))
  const close = () => { s.destroy(); if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true }); ctx.closed() }
  const left = (ctx.theme?.launcherPosition || '').endsWith('left')
  const panel = el('div', { class: `card box in ${left ? 'l' : ''}`, role: 'dialog', 'aria-label': name(), tabindex: -1 }, top, closeButton(L.close, close), log, list, foot, start)
  panel.style.setProperty('--a2', l.accentTo || deeper(l.accent, l.onAccent))
  s.body.append(panel)
  s.on(document, 'keydown', (e) => { if (e.key === 'Escape') close() })
  s.whenBack(() => { log.scrollTop = log.scrollHeight })
  field.value = ctx.draft() || ''
  draw()
  grow()
  log.scrollTop = log.scrollHeight
  if (ctx.quiet) { /* it was open on the last page: whoever is reading this one is not interrupted */ } else if (listing) panel.focus(); else field.focus({ preventScroll: true })
  return { close, draw, seeing: () => !listing && store.current(), host: s.host }
}
