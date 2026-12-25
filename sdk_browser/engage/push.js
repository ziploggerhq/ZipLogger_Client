// Web push: permission (only ever asked for in answer to a click), the subscription, and keeping ZipLogger's copy of it current.
const STORE = 'zl_eng_push'
const RESEND_MS = 7 * 86_400_000

const bytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
const b64 = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export const pushSupported = () => typeof window !== 'undefined' && window.isSecureContext === true && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

/** `ctx`: publicKey, serviceWorker, scope, who (the identity it is registered for), post(path, body) → { ok }, storage. */
export class PushClient {
  constructor(ctx) { this.ctx = ctx }

  async _registration(create) {
    const { serviceWorker = '/ziplogger-sw.js', scope } = this.ctx
    const file = new URL(serviceWorker, location.href)
    const area = scope ? new URL(scope, location.href) : new URL('.', file)
    const have = (await navigator.serviceWorker.getRegistration(area.href)) || null
    if (!create) return have
    const worker = have && (have.active || have.waiting || have.installing)
    // There is one worker for an area: ours would replace the one that makes the site work offline.
    if (!this.ctx.serviceWorker && have?.scope === area.href && worker && new URL(worker.scriptURL).pathname !== file.pathname)
      throw new Error(`This site already has a service worker (${worker.scriptURL}). Add importScripts('/ziplogger-sw.js') to it and pass its address to attachEngage as serviceWorker.`)
    const registration = await navigator.serviceWorker.register(file.href, scope ? { scope } : undefined)
    if (!registration.active) await new Promise((resolve, reject) => {
      const w = registration.installing || registration.waiting
      const look = () => { if (registration.active || w?.state === 'activated') resolve(); else if (!w || w.state === 'redundant') reject(new Error('The service worker could not start.')) }
      w?.addEventListener('statechange', look)
      look()
    })
    return registration
  }

  /** Resolves to { status: 'subscribed' | 'denied' | 'dismissed' | 'unsupported' | 'needs_click' | 'not_configured' | 'failed', error? }. */
  async request() {
    if (!pushSupported()) return { status: 'unsupported' }
    if (!this.ctx.publicKey) return { status: 'not_configured' }
    if (Notification.permission === 'denied') return { status: 'denied' }
    if (Notification.permission === 'default') {
      if (navigator.userActivation && !navigator.userActivation.isActive) return { status: 'needs_click' }
      const answer = await Notification.requestPermission()
      if (answer !== 'granted') return { status: answer === 'denied' ? 'denied' : 'dismissed' }
    }
    try {
      const registration = await this._registration(true)
      const sub = await this._subscribe(registration)
      const r = await this._send(sub)
      return r.ok ? { status: 'subscribed' } : { status: 'failed', error: r.message || 'ZipLogger did not accept the subscription.' }
    } catch (e) { return { status: 'failed', error: String(e?.message || e) } }
  }

  async _subscribe(registration) {
    const key = bytes(this.ctx.publicKey)
    const have = await registration.pushManager.getSubscription()
    if (have) {
      // A subscription made for another key (the workspace replaced its keys) can never receive anything from this one.
      if (!have.options?.applicationServerKey || b64(have.options.applicationServerKey) === b64(key)) return have
      await have.unsubscribe()
    }
    return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  }

  async _send(sub) {
    const json = sub.toJSON()
    const r = await this.ctx.post('/engage/v1/push/subscriptions', { endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth, language: navigator.language })
    if (r.ok) this._remember({ endpoint: json.endpoint, who: this.ctx.who, at: Date.now() })
    return r
  }

  _remember(v) { try { if (v) this.ctx.storage?.setItem(STORE, JSON.stringify(v)); else this.ctx.storage?.removeItem(STORE) } catch { /* storage off */ } }
  _remembered() { try { return JSON.parse(this.ctx.storage?.getItem(STORE) || 'null') } catch { return null } }

  /** For a visitor who already said yes: registers again when the address, the person or a week has changed. Never asks anything. */
  async keepCurrent() {
    if (!pushSupported() || !this.ctx.publicKey || Notification.permission !== 'granted') return
    const known = this._remembered()
    if (!known) return
    const registration = await this._registration(false)
    if (!registration) return
    const sub = await this._subscribe(registration)
    if (sub.endpoint !== known.endpoint || known.who !== this.ctx.who || Date.now() - known.at > RESEND_MS) await this._send(sub)
  }

  async status() {
    if (!pushSupported()) return 'unsupported'
    if (Notification.permission === 'denied') return 'denied'
    const sub = Notification.permission === 'granted' ? await (await this._registration(false))?.pushManager.getSubscription() : null
    return sub && this._remembered() ? 'subscribed' : 'not_subscribed'
  }

  async unsubscribe() {
    if (!pushSupported()) return { status: 'unsupported' }
    const sub = await (await this._registration(false))?.pushManager.getSubscription()
    if (sub) {
      await this.ctx.post('/engage/v1/push/unsubscribe', { endpoint: sub.endpoint })
      await sub.unsubscribe()
    }
    this._remember(null)
    return { status: 'unsubscribed' }
  }
}
