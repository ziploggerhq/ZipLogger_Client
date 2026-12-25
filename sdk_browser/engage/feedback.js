// The feedback form: what kind, what, files, and a picture of the page when the visitor chooses to add one.
import { closeButton, el, look, modal, surface } from './dom.js'

const MAX_FILES = 3
const MAX_BYTES = 5 * 1024 * 1024
const ACCEPT = '.png,.jpg,.jpeg,.webp,.pdf,.txt,.log,image/png,image/jpeg,image/webp,application/pdf,text/plain'
const CSS = `dialog::backdrop{background:rgba(0,0,0,.55)}ul{list-style:none;margin:8px 0 0;padding:0}li{display:flex;gap:8px;align-items:center;font-size:13px}li button{border:0;background:none;text-decoration:underline}
.tabs{display:flex;gap:6px;flex-wrap:wrap}.tabs button{padding:6px 12px;border:1px solid var(--line);border-radius:99px;background:none}.tabs button[aria-checked=true]{background:var(--a);border-color:var(--a);color:var(--at)}`

/** One frame of what the visitor picks in the browser's own dialog; null when they cancel. */
async function capture() {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false, preferCurrentTab: true })
  try {
    const v = document.createElement('video')
    v.muted = true
    v.srcObject = stream
    await v.play()
    await new Promise((r) => setTimeout(r, 250))   // the browser's own dialog is still fading out
    const scale = Math.min(1, 1920 / (v.videoWidth || 1920))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(v.videoWidth * scale)
    canvas.height = Math.round(v.videoHeight * scale)
    canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85))
    return blob && new File([blob], 'screenshot.jpg', { type: 'image/jpeg' })
  } finally { for (const t of stream.getTracks()) t.stop() }
}

/** `ctx.submit({ type, message, email, files })` resolves to { ok, message? }. */
export function showFeedback(settings, ctx, preset = {}) {
  const L = ctx.labels
  const s = surface({ look: look(ctx.theme), extra: CSS, name: 'feedback' })
  const names = { feature: L.feedbackFeature, bug: L.feedbackBug, general: L.feedbackGeneral }
  const types = (settings.types?.length ? settings.types : ['feature', 'bug', 'general']).filter((t) => names[t])
  let type = types.includes(preset.type) ? preset.type : types[0] || 'general'
  const files = []
  const box = el('div')
  const title = settings.title || L.feedbackTitle
  const error = el('p', { class: 'err', role: 'alert' })
  const list = el('ul')
  const message = el('textarea', { 'aria-label': title, maxlength: 5000, placeholder: settings.prompt || L.feedbackPrompt })
  message.value = preset.message || ''
  const email = el('input', { type: 'email', id: 'e', maxlength: 320, autocomplete: 'email' })
  const drawFiles = () => list.replaceChildren(...files.map((f) => el('li', {}, el('span', { class: 'grow', text: f.name }), el('button', { type: 'button', text: L.remove, onclick: () => { files.splice(files.indexOf(f), 1); drawFiles() } }))))
  const add = (file) => {
    error.textContent = files.length >= MAX_FILES ? L.tooManyFiles : file.size > MAX_BYTES ? L.fileTooLarge : ''
    if (!error.textContent) { files.push(file); drawFiles() }
  }
  const picker = el('input', { type: 'file', accept: ACCEPT, multiple: true, hidden: true, onchange: () => { for (const f of picker.files) add(f); picker.value = '' } })
  const shoot = async () => {
    dialog.close?.()
    try { const shot = await capture(); if (shot) add(shot) } catch { /* the visitor said no */ }
    if (s.host.isConnected) { dialog.showModal?.(); message.focus() }
  }
  const send = el('button', { type: 'button', class: 'btn p', text: L.send, onclick: async () => {
    if (!message.value.trim()) { error.textContent = L.required; message.focus(); return }
    if (email.value && !email.checkValidity()) { error.textContent = L.invalid; email.focus(); return }
    send.disabled = true
    error.textContent = ''
    const result = await ctx.submit({ type, message: message.value.trim(), email: email.value.trim() || undefined, files })
    send.disabled = false
    if (!s.host.isConnected) return
    if (!result.ok) { error.textContent = result.message || L.tryAgain; return }
    box.replaceChildren(el('h2', { text: L.thanks }), el('p', { role: 'status', text: settings.thankYou || L.feedbackThanks }), el('div', { class: 'row' }, el('span', { class: 'grow' }), el('button', { type: 'button', class: 'btn p', text: L.close, onclick: close })))
  } })
  const tabs = types.length > 1 && el('div', { class: 'tabs row', role: 'radiogroup', 'aria-label': L.feedbackType, style: 'margin:0 0 12px' }, types.map((t) =>
    el('button', { type: 'button', role: 'radio', 'aria-checked': String(t === type), text: names[t], onclick: (e) => { type = t; for (const b of e.currentTarget.parentElement.children) b.setAttribute('aria-checked', String(b === e.currentTarget)) } })))
  const canShoot = settings.allowFiles !== false && typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  box.append(...[el('h2', { text: title }), tabs, message, settings.askEmail && el('label', { for: 'e', text: L.email }), settings.askEmail && email,
    settings.allowFiles !== false && el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn', text: L.attach, onclick: () => picker.click() }), canShoot && el('button', { type: 'button', class: 'btn', text: L.screenshot, onclick: shoot }), picker),
    list, error, el('div', { class: 'row' }, el('span', { class: 'grow' }), send)].filter(Boolean))
  function close() { s.destroy(); ctx.closed?.() }
  const dialog = modal(s, [box, closeButton(L.close, close)], { label: title, width: 460, onEscape: close })
  message.focus()
  return { close }
}
