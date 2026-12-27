// The browser SDK's panel as a screen of an app. The app has everything and says what there is with ZipLoggerChatView.state();
// this page draws it and tells the app what the user did. It has no network, no storage, and knows no key and no secret.
import { showChat } from '../../sdk_browser/engage/chat.js'
import { look } from '../../sdk_browser/engage/dom.js'
import { ENGAGE_LABELS } from '../../sdk_browser/engage.js'

const ANSWER_MS = 1_500
const OLDER_MS = 20_000      // as long as the app waits for ZipLogger

const object = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const rows = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : [])
/** Also "he_IL", as Android and iOS write it. What is no language would leave every date empty. */
const languageOf = (v) => { try { return Intl.getCanonicalLocales(String(v || '').replace(/_/g, '-'))[0] || '' } catch { return '' } }
const texts = (v) => Object.fromEntries(Object.entries(object(v)).filter(([, t]) => typeof t === 'string'))

/**
 * What chat.js asks of a store, answered from the last state. The app answers a moment later, and the panel draws at once: where the
 * user went is shown before the app says so, and a state that was on its way meanwhile does not bring them back.
 */
export class Store {
  constructor({ post, changed = () => {}, later = (ms, fn) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t) }) {
    Object.assign(this, { post, changed, later, cancel })
    this.take({})
  }

  take(state) {
    const s = object(state)
    const next = {
      theme: object(s.theme), chat: object(s.chat), labels: { ...ENGAGE_LABELS, ...texts(s.labels) }, dir: s.dir === 'rtl' ? 'rtl' : 'ltr', language: languageOf(s.language),
      current: s.current || null, list: rows(s.list), messages: rows(s.messages), more: !!s.more, wantsEmail: !!s.wantsEmail,
      draft: typeof s.draft === 'string' ? s.draft : '', draftVersion: s.draftVersion, openVersion: s.openVersion,
      listing: typeof s.listing === 'boolean' ? s.listing : undefined,
    }
    if (this.going && this.going.id !== next.current) {
      this.held = next
      const { current, messages, more, wantsEmail } = this.state
      this.state = { ...next, current, messages, more, wantsEmail }
      return
    }
    this.arrive()
    const before = this.state
    this.state = next
    if (before && (before.current !== next.current || before.more !== next.more || before.messages[0]?.id !== next.messages[0]?.id)) this.loaded?.()
  }

  go(id) {
    this.arrive()
    this.loaded?.()
    this.state = { ...this.state, current: id, messages: [], more: false }
    this.going = { id, timer: this.later(ANSWER_MS, () => { const { held } = this; this.arrive(); if (held) { this.state = held; this.changed() } }) }
  }
  arrive() { if (this.going) this.cancel(this.going.timer); this.going = null; this.held = null }

  current() { return this.state.current }
  list() { return this.state.list }
  messages() { return this.state.messages }
  more() { return this.state.more }
  wantsEmail() { return this.state.wantsEmail }

  open(id) { if (id !== this.state.current) this.go(id); this.post({ type: 'open', id }) }
  begin() { this.go(null); this.post({ type: 'begin' }) }
  send(text, email) { this.arrive(); this.post({ type: 'send', text, email }) }
  again(id) { this.post({ type: 'again', id }) }
  /** Until they are here. When the app could not get them it has nothing to say, and the button works again after a while. */
  older() {
    return new Promise((done) => {
      const timer = this.later(OLDER_MS, () => this.loaded?.())
      this.loaded = () => { this.loaded = null; this.cancel(timer); done() }
      this.post({ type: 'older' })
    })
  }
}

/** #rrggbb and an opacity, for web views without color-mix() (Chromium before 111, Safari before 16.2). */
export const faint = (hex, opacity) => `rgba(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(',')},${opacity})`

/** What is different from the panel in a site: it is the screen. Controls are 48 pixels, and nothing is under a notch or a keyboard. */
// A phone lying down has little left above its keyboard: the box to write in keeps its place, the email scrolls, and
// the header goes where it does not fit (it needs 52 pixels, and more with larger letters). Android paints what is beside the
// header by the same numbers: WebPanel.kt.
// iOS zooms the page to a field with letters below 16 pixels, counted after the text size: there the smaller ones are made up for.
const screenCss = (l, size) => `
.z{--line:${faint(l.text, 0.18)};--soft:${faint(l.text, 0.07)};-webkit-text-size-adjust:${size}%;text-size-adjust:${size}%;-webkit-tap-highlight-color:transparent}
.box,.box.l{inset:0;width:auto;height:auto;border-radius:0;box-shadow:none;animation:none}
.top,.log,.foot,.list,.start{border-left:env(safe-area-inset-left,0px) solid transparent;border-right:env(safe-area-inset-right,0px) solid transparent}
.top{padding-top:calc(10px + env(safe-area-inset-top,0px));padding-bottom:10px;padding-inline-end:60px;min-height:48px;box-sizing:content-box;background-origin:border-box}
.top~.x{top:calc(10px + env(safe-area-inset-top,0px));inset-inline-end:6px;margin-left:env(safe-area-inset-left,0px);margin-right:env(safe-area-inset-right,0px)}
.top~.x,.back{width:48px;height:48px;font-size:26px}.back{margin-inline:-10px}
.top~.x:hover,.back:hover{background:none}.top~.x:active,.back:active{background:${faint(l.onAccent, 0.2)}}.face{background:${faint(l.onAccent, 0.22)}}
.top b,.top small,.conv span:first-child{unicode-bidi:plaintext;text-align:-webkit-match-parent;text-align:match-parent}
.m{max-width:min(84%,640px)}.m:not([dir]),textarea{unicode-bidi:plaintext}.m a{-webkit-touch-callout:none;-webkit-user-drag:none}
.write textarea,.mail input{min-height:48px;font-size:${size < 100 ? Math.ceil(1600 / size) : 16}px}.write textarea{padding-block:11px}.send{width:48px;height:48px}::placeholder{color:inherit;opacity:.65}
.btn{min-height:48px}.fail{align-items:center}.fail button{min-width:48px;min-height:48px}.btn:active,.send:active,.conv:active{opacity:.7}
.foot{border-top:0;box-shadow:0 -1px 0 var(--line);padding-bottom:calc(12px + env(safe-area-inset-bottom,0px))}.start{padding-bottom:calc(12px + env(safe-area-inset-bottom,0px))}.kb .foot,.kb .start{padding-bottom:12px}
@media (max-height:360px){.log{flex-basis:0}.foot{display:flex;flex-direction:column;flex:0 1 auto;min-height:0}.foot .err{flex:none}.mail{flex:0 1000 auto;min-height:20px;overflow:auto}.write{flex:0 1 auto;min-height:48px}.mail:focus-within{flex-shrink:1}.mail:focus-within~.write{flex-shrink:1000}.write textarea{max-height:min(140px,100%)}}
@media (max-height:${Math.max(240, Math.round(size * 2.4))}px){.top{padding-top:calc(2px + env(safe-area-inset-top,0px));padding-bottom:2px}.top~.x{top:calc(2px + env(safe-area-inset-top,0px))}.log{padding-block:0}.foot{padding-block:6px}.foot .err{margin-bottom:2px}.mail{margin-bottom:4px}.mail:focus-within~.write textarea{padding-block:var(--tight)}}
@media (max-height:${Math.max(160, Math.round(size * 1.6))}px){.box{padding-top:env(safe-area-inset-top,0px)}.top,.top~.x{display:none}}`

function restyle(root, css) {
  // A constructed sheet is stronger than a style element: this one goes where the panel's own went.
  if (root.adoptedStyleSheets?.length) {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(css)
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]
    return
  }
  const style = document.createElement('style')
  style.textContent = css
  root.append(style)
}

/** The text size chosen in iOS, in percent. Android's web view does this by itself (WebSettings.textZoom). */
function textSize() {
  if (!globalThis.CSS?.supports?.('font', '-apple-system-body')) return 100
  const probe = document.createElement('span')
  probe.style.font = '-apple-system-body'
  document.body.append(probe)
  const size = parseFloat(getComputedStyle(probe).fontSize)
  probe.remove()
  return size > 0 ? Math.round(Math.min(3, Math.max(0.8, size / 17)) * 100) : 100
}

function tell(message) {
  const text = JSON.stringify(message)
  const android = globalThis.ZipLoggerNative
  const ios = globalThis.webkit?.messageHandlers?.ziplogger
  if (android) { if (android.post) android.post(text); else android.postMessage(text) }
  else if (ios) ios.postMessage(text)
  else console.error('This page belongs in an app with the ZipLogger SDK.')
}

export function mount() {
  let view = null
  let drawn = ''               // what the panel was made with; when it changes, it is made again
  let version                  // of the draft
  let said                     // the last "seeing"
  let at = null                // the conversation, and
  let opened                   // how often the app opened one, when it was drawn last
  let filling = false          // the app put the words in the box, not the user
  let atEnd = true
  const store = new Store({ post: tell, changed: () => refresh() })
  const $ = (selector) => view.host.shadowRoot.querySelector(selector)

  const seeing = () => { const now = view.seeing(); if (now !== said) { said = now; tell({ type: 'seeing', id: now }) } }

  /** Puts words in the box, which takes the height they need. The app is not told what it knows. */
  const fill = (text) => {
    const field = $('textarea')
    if (field.value !== text) field.value = text
    filling = true
    field.dispatchEvent(new Event('input'))
    filling = false
  }

  /** Where the app leaves the keyboard over the page (iOS), the panel ends above it. */
  const fit = () => {
    const seen = globalThis.visualViewport
    if (!view || !seen || Math.abs(seen.scale - 1) > 0.01) return
    const covered = document.documentElement.clientHeight - seen.height - seen.offsetTop
    const keyboard = covered > 80
    const panel = $('.box')
    panel.classList.toggle('kb', keyboard)
    panel.style.top = keyboard ? `${seen.offsetTop}px` : ''
    panel.style.bottom = keyboard ? `${covered}px` : ''
  }

  /** `listing`: begin with the list (true), or with the thread, also when no conversation is open (false). Without it the panel decides. */
  const make = (theme, labels, listing) => {
    const was = view && { text: $('textarea').value, email: $('input').value, focused: view.host.shadowRoot.activeElement?.localName }
    if (view) { const old = view; view = null; old.close() }
    const l = look(theme)
    document.documentElement.style.colorScheme = l.dark ? 'dark' : 'light'
    document.body.style.background = l.background
    // Where no conversation is open the panel begins with the list, if it knows of one.
    const { list } = store.state
    if (listing === false) store.state = { ...store.state, list: [] }
    // Quiet: the keyboard comes when somebody wants to write.
    view = showChat({ theme, labels, store, chat: () => store.state.chat, draft: () => (was ? was.text : store.state.draft), keepDraft: (text) => { if (!filling) tell({ type: 'draft', text }) }, quiet: true, closed: () => {} })
    if (listing === false) { store.state = { ...store.state, list }; view.draw() }
    restyle(view.host.shadowRoot, screenCss(l, textSize()))
    // While the email is written over a keyboard, the box has 48 pixels: a line of large letters gets the room around it too.
    $('textarea').style.setProperty('--tight', `${Math.min(11, Math.max(0, (46 - parseFloat(getComputedStyle($('textarea')).lineHeight)) / 2)) || 0}px`)
    fill($('textarea').value)      // measured before these styles were there
    if (listing) $('.back').click()
    if (was) {
      $('input').value = was.email
      if (was.focused === 'textarea' || was.focused === 'input') $(was.focused).focus({ preventScroll: true })
    }
    const log = $('.log')
    const end = () => { log.scrollTop = log.scrollHeight }
    log.addEventListener('scroll', () => { atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60 }, { passive: true })
    // The keyboard makes it smaller: the last message stays above the box.
    new ResizeObserver(() => { if (atEnd) end() }).observe(log)
    atEnd = true
    end()
    view.host.addEventListener('click', (e) => {
      // Whoever opens a conversation wants to read it first: no keyboard over it.
      if (e.composedPath().some((n) => n.classList?.contains('conv'))) $('.log').focus({ preventScroll: true })
      seeing()
    })
    fit()
  }

  const refresh = () => {
    const { theme, labels, dir, language, chat, draft, draftVersion, openVersion, current } = store.state
    document.documentElement.dir = dir
    if (language) document.documentElement.lang = language; else document.documentElement.removeAttribute('lang')
    const wanted = JSON.stringify([theme, labels, dir, language, chat.avatarUrl, chat.teamName, chat.title, textSize(), dark.matches])
    const first = !view
    const listing = !first && view.seeing() === false
    // The app opened something (a notification, a prepared message) over the list. Only a new panel leaves the list without a tap.
    const leave = listing && ((!!current && current !== at) || openVersion !== opened)
    if (wanted !== drawn || leave) { make(theme, labels, first ? store.state.listing : listing && !leave); drawn = wanted } else view.draw()
    at = current
    opened = openVersion
    if (!first && draftVersion !== version) fill(draft)
    version = draftVersion
    seeing()
  }

  // An app that keeps this page for the next time hears again what is seen.
  const close = () => { said = undefined; tell({ type: 'close' }) }
  // Before the panel's own: the app takes this screen away, and until then it stays as it is.
  addEventListener('click', (e) => {
    const path = e.composedPath()
    const link = path.find((n) => n.localName === 'a')
    if (link) { e.preventDefault(); if (/^https?:/i.test(link.href)) tell({ type: 'link', url: link.href }) }
    else if (path.some((n) => n.classList?.contains('x'))) { e.stopImmediatePropagation(); close() }
  }, true)
  addEventListener('auxclick', (e) => { if (e.composedPath().some((n) => n.localName === 'a')) e.preventDefault() }, true)
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.isComposing) { e.stopImmediatePropagation(); close() } }, true)
  const dark = matchMedia('(prefers-color-scheme: dark)')
  dark.addEventListener('change', () => { if (view) refresh() })
  for (const type of ['resize', 'scroll']) globalThis.visualViewport?.addEventListener(type, fit)
  document.addEventListener('visibilitychange', () => { if (view && document.visibilityState === 'visible') refresh() })

  globalThis.ZipLoggerChatView = {
    /** All there is, as an object or as JSON. */
    state(json) { store.take(typeof json === 'string' ? JSON.parse(json) : json); refresh(); return true },
    /** For the back button of the device: from a conversation to the list (true), or there is nothing to go back to (false). */
    back() {
      if (!view || view.seeing() === false || !store.list().length) return false
      $('.back').click()
      return true
    },
  }
  tell({ type: 'ready' })
}
