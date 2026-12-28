// The panel with announcements and the changelog, and the buttons that open it and the feedback form.
import { chatIcon, closeButton, el, image, look, markdown, surface, video, LAYER } from './dom.js'
import { messageContent } from './message.js'

const PANEL = `.panel{position:fixed;z-index:${LAYER};top:0;bottom:0;right:0;width:400px;max-width:100vw;max-height:none;border-width:0;border-radius:0}.panel.l{right:auto;left:0}
.tabs{display:flex;gap:16px;margin:0 32px 12px 0;border-bottom:1px solid var(--line)}.tabs button{padding:8px 0;border:0;border-bottom:3px solid transparent;background:none;font-weight:600}.tabs button[aria-selected=true]{border-color:var(--a)}
article{padding:16px 0;border-bottom:1px solid var(--line)}article h2{margin:0 0 2px}.new{display:inline-block;width:9px;height:9px;margin-inline-end:6px;border-radius:50%;background:var(--a)}
.item{display:block;width:100%;padding:14px 0;border:0;border-bottom:1px solid var(--line);background:none;text-align:start}.item b{display:block}`
const LAUNCH = `.l{position:fixed;z-index:${LAYER - 20};bottom:16px;right:16px;display:flex;gap:10px}.l.left{right:auto;left:16px}.l.up{bottom:76px}
.l button{position:relative;height:44px;min-width:44px;padding:0 14px;border:0;border-radius:99px;background:var(--ab);color:var(--at);font-weight:600;box-shadow:0 6px 20px rgba(0,0,0,.25)}
.l button.round{display:grid;place-items:center;width:52px;height:52px;padding:0}.l{align-items:flex-end}
.badge{position:absolute;top:-4px;inset-inline-end:-4px;min-width:20px;padding:0 5px;border-radius:99px;background:#dc2626;color:#fff;font-size:12px;line-height:20px;text-align:center}`

const day = (iso, language) => { try { return new Date(iso).toLocaleDateString(language, { year: 'numeric', month: 'short', day: 'numeric' }) } catch { return '' } }

/** `ctx`: items(), open(item) (marks it read), press, dismiss(item), changelog (null = none) with load(page), closed(). */
export function showCenter(ctx, tab = 'announcements') {
  const L = ctx.labels
  const s = surface({ look: look(ctx.theme), extra: PANEL, name: 'center' })
  const body = el('div')
  const language = document.documentElement.lang || undefined
  const back = document.activeElement
  let current = 0       // what is on screen; an answer that comes late is for something else

  const announcements = () => {
    const items = ctx.items()
    if (!items.length) { body.replaceChildren(el('p', { class: 'mut', text: L.noNews })); return }
    body.replaceChildren(...items.map((i) => el('button', { type: 'button', class: 'item', onclick: () => one(i) },
      el('b', {}, !i.state?.read && el('span', { class: 'new', title: L.unread }), i.message.title || i.message.subtitle || L.message),
      el('span', { class: 'mut', text: [i.message.versionLabel, day(i.publishedAt, language)].filter(Boolean).join(' · ') }))))
  }
  const one = (i) => {
    ctx.open(i)
    body.replaceChildren(el('button', { type: 'button', class: 'btn', text: L.back, onclick: announcements }), el('article', {}, messageContent(i.message, ctx.forItem(i))),
      ...(i.message.dismissible === false ? [] : [el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn', text: L.removeItem, onclick: () => { ctx.dismiss(i); announcements() } }))]))
  }
  const changelog = async (page = 1) => {
    const mine = ++current
    if (page === 1) body.replaceChildren(el('p', { class: 'mut', text: L.loading }))
    const r = await ctx.changelog.load(page)
    if (mine !== current || !s.host.isConnected) return
    if (!r) { body.replaceChildren(el('p', { class: 'err', role: 'alert', text: L.tryAgain }), el('button', { type: 'button', class: 'btn', text: L.retry, onclick: () => changelog(1) })); return }
    const { posts, total, pageSize } = r.list
    const nodes = posts.map((p) => el('article', {}, el('div', { class: 'mut' }, p.read === false && el('span', { class: 'new', title: L.unread }), [day(p.publishedAt, language), p.category].filter(Boolean).join(' · ')),
      el('h2', { text: p.title }), image(p.imageUrl, p.title), video(p.videoUrl, p.title), markdown(p.body)))
    if (page === 1) body.replaceChildren(...(nodes.length ? nodes : [el('p', { class: 'mut', text: L.noPosts })])); else body.append(...nodes)
    if (page * pageSize < total) { const more = el('button', { type: 'button', class: 'btn', text: L.more, onclick: () => { more.remove(); void changelog(page + 1) } }); body.append(more) }
    else if (r.url) body.append(el('p', { class: 'row' }, el('a', { href: r.url, target: '_blank', rel: 'noopener', text: L.allPosts })))
  }
  const tabs = [['announcements', L.announcements], ctx.changelog && ['changelog', ctx.changelog.title || L.changelog]].filter(Boolean)
  const bar = el('div', { class: 'tabs', role: 'tablist' })
  const select = (id) => {
    current++
    tab = id
    bar.replaceChildren(...tabs.map(([t, name]) => el('button', { type: 'button', role: 'tab', 'aria-selected': String(t === tab), text: name, onclick: () => select(t) })))
    if (id === 'changelog') void changelog(); else announcements()
  }
  const close = () => { s.destroy(); if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true }); ctx.closed() }
  const left = (ctx.theme?.launcherPosition || '').endsWith('left')
  const panel = el('div', { class: `card panel in ${left ? 'l' : ''}`, role: 'dialog', 'aria-label': L.announcements, tabindex: -1 }, closeButton(L.close, close), bar, body)
  s.body.append(panel)
  s.on(document, 'keydown', (e) => { if (e.key === 'Escape') close() })
  select(ctx.changelog && tab === 'changelog' ? 'changelog' : 'announcements')
  panel.focus()
  return { close }
}

/** The always-visible buttons. `buttons`: [{ label, badge, onclick, chat }]; the chat's is a picture. */
export function showLaunchers(ctx, buttons, raised) {
  const s = surface({ look: look(ctx.theme), extra: LAUNCH, name: 'launcher' })
  const left = (ctx.theme?.launcherPosition || '').endsWith('left')
  s.body.append(el('div', { class: `l ${left ? 'left' : ''} ${raised ? 'up' : ''}` }, buttons.map((b) =>
    el('button', { type: 'button', class: b.chat && 'round', title: b.chat && b.label, onclick: b.onclick, 'aria-label': b.badge ? `${b.label} (${b.badge})` : b.label }, b.chat ? chatIcon() : b.label, b.badge > 0 && el('span', { class: 'badge', text: b.badge > 99 ? '99+' : String(b.badge) })))))
  return { close: () => s.destroy() }
}
