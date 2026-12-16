// What a visitor sees when Bot Protection refuses a request made from inside a page (fetch or XMLHttpRequest):
// a popup that says so, with a button to ZipLogger's verification page. A blocked page load already gets the block
// page from the site's server; a request has only a status code and {"error": "..."}.
//
// Nothing here decides anything. The site's server checks the signed token on every request, whatever this file does.

export const BLOCKED = 'automated_traffic_blocked'
export const CHALLENGED = 'bot_verification_required'
export const RETURN_PARAM = '__zlbv'
const PENDING_KEY = 'zl_verify'
const HANDOVER_KEY = 'zl_bvh'
const SESSION_KEYS = ['zl_sess', 'zl_bv']
const PENDING_FOR_MS = 30 * 60 * 1000

export const DEFAULT_POPUP = {
  enabled: true,
  title: 'Only a person can do this',
  message: 'The last actions in this browser looked automated, so this one was blocked.\n'
    + 'If an AI assistant or an extension is using this page, turn it off and verify that you are a person.',
  verifyLabel: "Verify I'm a person",
  closeLabel: 'Close',
}

const FONTS = {
  serif: "Georgia, 'Times New Roman', serif",
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  rounded: "ui-rounded, 'SF Pro Rounded', 'Nunito', system-ui, sans-serif",
  system: "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
}

/** The claims of a token, unverified: good for choosing what to show, never for trusting. */
export function claimsOf(token) {
  try {
    const part = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const c = JSON.parse(atob(part))
    return c && typeof c === 'object' ? c : null
  } catch { return null }
}

/** { code, site } when an answer is a Bot Protection refusal, else null. */
export function blockOf(status, body) {
  if ((status !== 401 && status !== 403) || !body || typeof body !== 'object') return null
  if (body.error !== BLOCKED && body.error !== CHALLENGED) return null
  let site = null
  try { site = new URL(body.verifyUrl).searchParams.get('site') } catch { /* a block names no address */ }
  return { code: body.error, site }
}

/**
 * Back from the verification page: takes the token out of the address bar. It is kept only when this tab asked for a
 * verification and the token says "human", so a link with somebody else's token in it changes nothing.
 * Returns { token, expiresAt, session } or null.
 */
export function takeReturn(now = Date.now()) {
  let url
  try { url = new URL(location.href) } catch { return null }
  const token = url.searchParams.get(RETURN_PARAM)
  if (token === null) return null
  let pending = null
  try {
    pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null')
    sessionStorage.removeItem(PENDING_KEY)
  } catch { /* storage off: nothing was asked for that we know of */ }
  url.searchParams.delete(RETURN_PARAM)
  const asked = pending && now - pending.at < PENDING_FOR_MS
  if (asked && pending.hash) url.hash = pending.hash
  try { history.replaceState(history.state, '', url.href) } catch { /* the address stays as it is */ }
  const c = claimsOf(token)
  if (!asked || !c || c.cls !== 'human' || !(c.exp * 1000 > now)) return null
  return { token, expiresAt: Number(c.exp), session: String(c.sid || '') }
}

export function saveHandover(h) {
  try { if (h) sessionStorage.setItem(HANDOVER_KEY, JSON.stringify(h)); else sessionStorage.removeItem(HANDOVER_KEY) } catch { /* storage off */ }
}
export function loadHandover() {
  try { return JSON.parse(sessionStorage.getItem(HANDOVER_KEY) || 'null') } catch { return null }
}

/** Leaves for the verification page. The next page view is a new session, so the old verdict does not come back with it. */
export function leaveToVerify(verifyUrl, now = Date.now()) {
  const url = new URL(verifyUrl)
  const back = new URL(location.href)
  const hash = back.hash
  back.hash = ''
  back.searchParams.delete(RETURN_PARAM)
  url.searchParams.set('return', back.href)
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ at: now, hash }))
    for (const k of SESSION_KEYS) sessionStorage.removeItem(k)
  } catch { /* storage off: the server still redirects back with the token */ }
  location.assign(url.href)
}

/**
 * Calls `onBlock({ code, site, method })` for every refused fetch and XMLHttpRequest. The caller of the request gets its
 * answer untouched. Returns a function that stops watching.
 */
export function watchRequests(onBlock) {
  let stopped = false
  const report = (status, body, method) => {
    if (stopped) return
    const b = blockOf(status, body)
    if (b) { try { onBlock({ ...b, method: String(method || 'GET').toUpperCase() }) } catch { /* never reach the page */ } }
  }

  const originalFetch = window.fetch
  let wrapped = null
  if (typeof originalFetch === 'function') {
    wrapped = function (input, init) {
      const p = originalFetch.call(this === undefined ? window : this, input, init)
      if (stopped) return p
      return p.then((res) => {
        try {
          if ((res.status === 401 || res.status === 403) && /json/i.test(res.headers.get('content-type') || '')) {
            const method = init?.method || (input && typeof input === 'object' && 'method' in input ? input.method : 'GET')
            res.clone().json().then((body) => report(res.status, body, method)).catch(() => {})
          }
        } catch { /* an answer we cannot read is the page's business */ }
        return res
      })
    }
    window.fetch = wrapped
  }

  const proto = typeof XMLHttpRequest === 'function' ? XMLHttpRequest.prototype : null
  const originalOpen = proto?.open
  let wrappedOpen = null
  if (proto && typeof originalOpen === 'function') {
    wrappedOpen = function (method, ...rest) {
      if (!stopped) {
        this.addEventListener('load', () => {
          if (this.status !== 401 && this.status !== 403) return
          try {
            const type = this.responseType
            report(this.status, type === 'json' ? this.response : type === '' || type === 'text' ? JSON.parse(this.responseText) : null, method)
          } catch { /* not JSON */ }
        }, { once: true })
      }
      return originalOpen.call(this, method, ...rest)
    }
    proto.open = wrappedOpen
  }

  return () => {
    stopped = true
    // Someone may have wrapped ours since; then it stays, and only passes through.
    if (wrapped && window.fetch === wrapped) window.fetch = originalFetch
    if (wrappedOpen && proto.open === wrappedOpen) proto.open = originalOpen
  }
}

const color = (v, fallback) => (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v || '') ? v : fallback)
const https = (v) => { try { return new URL(v).protocol === 'https:' ? v : null } catch { return null } }

/** Shows the popup. `design` is the site's, from Bot Protection → Block page; anything missing has a default. */
export function showPopup({ popup, design = {}, verify, onClose }) {
  const t = { ...DEFAULT_POPUP, ...popup }
  const host = document.createElement('ziplogger-bot-popup')
  const root = host.attachShadow({ mode: 'open' })
  const el = (name, className, text) => {
    const n = document.createElement(name)
    if (className) n.className = className
    if (text !== undefined) n.textContent = text
    return n
  }
  const accent = color(design.accentColor, '#2563eb')
  const text = color(design.textColor, '#1f2933')
  const left = design.layout === 'left'
  const css = `:host{all:initial}*{box-sizing:border-box}
dialog{width:calc(100% - 32px);max-width:460px;max-height:calc(100% - 32px);overflow:auto;margin:auto;padding:28px;border:0;border-radius:14px;
 background:${color(design.cardBackground, '#ffffff')};color:${text};font:16px/1.5 ${FONTS[design.font] || FONTS.system};
 text-align:${left ? 'start' : 'center'};box-shadow:0 12px 48px rgba(0,0,0,.35)}
dialog::backdrop{background:rgba(0,0,0,.6)}
img{display:inline-block;max-height:48px;max-width:200px;margin-bottom:16px}
h2{margin:0 0 10px;font-size:21px;line-height:1.25}p{margin:0 0 8px}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:22px;justify-content:${left ? 'flex-start' : 'center'}}
button{padding:10px 18px;border:2px solid ${accent};border-radius:8px;background:none;color:${text};font:inherit;font-weight:600;cursor:pointer}
button.primary{background:${accent};color:#fff}button:focus-visible{outline:3px solid ${text};outline-offset:2px}`
  try {
    // A constructed sheet works under a strict Content-Security-Policy, where a <style> element would be refused.
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(css)
    root.adoptedStyleSheets = [sheet]
  } catch {
    root.append(el('style', '', css))
  }

  const dialog = el('dialog')
  dialog.setAttribute('role', 'alertdialog')
  dialog.setAttribute('aria-labelledby', 't')
  dialog.setAttribute('aria-describedby', 'm')
  dialog.dir = 'auto'
  if (https(design.logoUrl)) {
    const img = el('img')
    img.src = design.logoUrl
    img.alt = ''
    img.referrerPolicy = 'no-referrer'
    dialog.append(img)
  }
  const title = el('h2', '', t.title)
  title.id = 't'
  const message = el('div')
  message.id = 'm'
  for (const line of String(t.message).split('\n')) if (line.trim()) message.append(el('p', '', line.trim()))
  const actions = el('div', 'actions')
  let open = true
  const close = () => {
    if (!open) return
    open = false
    host.remove()
    onClose?.()
  }
  if (verify) {
    const b = el('button', 'primary', t.verifyLabel)
    b.type = 'button'
    b.addEventListener('click', verify)
    actions.append(b)
  }
  const c = el('button', '', t.closeLabel)
  c.type = 'button'
  c.addEventListener('click', close)
  actions.append(c)
  dialog.append(title, message, actions)
  dialog.addEventListener('close', close)
  root.append(dialog)
  ;(document.body || document.documentElement).append(host)
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
  return close
}
