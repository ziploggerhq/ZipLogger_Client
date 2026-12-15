/**
 * Actor detection for @ziplogger/browser: tells ZipLogger whether this browser session is a person,
 * a bot or not yet known, from how the visitor behaves (pointer dynamics, timing, clicks, keys as
 * categories). Every event, log and replay of the session is then labelled with the verdict.
 *
 *   import { ZipLoggerBrowser } from '@ziplogger/browser'
 *   import { attachActorDetector } from '@ziplogger/browser/actor'
 *
 *   const zl = new ZipLoggerBrowser({ endpoint, apiKey })   // the public ingest key
 *   const detector = attachActorDetector(zl)
 *   detector.onVerdict((v) => console.log(v.classification, v.confidence))
 *
 * When Bot Protection is on for the site, ZipLogger also returns a short-lived signed token for a
 * verified person. The detector keeps it in a first-party cookie (and offers it as a header for API
 * calls), and your server middleware checks it. The page never decides anything: the server scores
 * the measurements itself and ignores any score or "actor type" a page claims.
 *
 * Privacy: no typed text, no key values, no input values, no password-field events, no coordinates
 * and no query strings leave the page; only aggregated measurements do. Mark any region with
 * data-zl-no-track to keep presses and keys inside it out of the measurements altogether.
 */
import { BehaviorSession } from './actor/session.js'
import { DomEventCollector } from './actor/collector.js'
import { buildReport, pageUrl } from './actor/report.js'

export const ACTOR_SDK_VERSION = '0.10.2'

const HAS_WINDOW = typeof window !== 'undefined' && typeof document !== 'undefined'
const TOKEN_KEY = 'zl_bv'
const DEFAULTS = {
  enabled: true,
  /** First report this long after start: it starts the server's clock, so it goes early. Then the server says when the next is due. */
  firstReportMs: 500,
  minReportMs: 2000,
  maxReportMs: 60000,
  /** Stop measuring after this long on one page if nothing has been decided. */
  maxObserveMs: 5 * 60 * 1000,
  /** Keep the token in a first-party cookie for page navigations (the middleware reads it). */
  cookie: true,
  cookieName: '__zl_bv',
  /** Paths (string prefixes or RegExps) where the detector does not run. */
  excludePaths: [],
  /** Presses, keys and input inside matching elements are not measured. */
  ignoreSelector: '[data-zl-no-track],[data-lab-ignore]',
}

/**
 * @param {import('./index').ZipLoggerBrowser} client
 * @param {Partial<typeof DEFAULTS> & { endpoint?: string, fetch?: typeof fetch, onVerdict?: (v: any) => void }} [options]
 */
export function attachActorDetector(client, options = {}) {
  const opts = { ...DEFAULTS, ...options }
  const listeners = new Set()
  if (typeof opts.onVerdict === 'function') listeners.add(opts.onVerdict)
  const state = { verdict: null, token: null, tokenExpiresAt: 0, nonce: null, sequence: 0, timer: null, stopped: false, startedAt: 0, sending: false }
  // Declared before anything can return early: stop() may run on a detector that never started.
  let session
  let collector
  let onHide = null
  let onVisibility = null
  const api = {
    /** The latest verdict ({ classification, confidence, humanScore, status, category, dataQuality }) or null. */
    verdict: () => state.verdict,
    /** The current verification token, or null (none issued, or expired). */
    token: () => (state.token && state.tokenExpiresAt * 1000 > Date.now() ? state.token : null),
    /** Headers to add to your own API calls so server middleware can check them. */
    headers: () => {
      const h = {}
      const t = api.token()
      if (t) h['X-ZipLogger-Verification'] = t
      const sid = client?.identity?.sessionId
      if (sid) h['X-ZipLogger-Session'] = sid
      return h
    },
    onVerdict: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    stop: () => stop(false),
  }
  if (!HAS_WINDOW || !opts.enabled || !client) return api
  if (isExcluded(location.pathname, opts.excludePaths)) return api

  const ctx = client.identity || {}
  const base = String(opts.endpoint || client._url || '').replace(/\/ingest\/v1\/logs$/i, '').replace(/\/+$/, '')
  const url = base + '/ingest/v1/actor'
  const apiKey = client._apiKey
  const doFetch = opts.fetch || (typeof fetch === 'function' ? fetch.bind(globalThis) : null)
  if (!doFetch || !apiKey || !ctx.sessionId) return api

  restoreToken()
  try {
    session = new BehaviorSession({ mode: 'live' })
    collector = new DomEventCollector((r) => { try { session.process(r) } catch { /* never reach the page */ } }, { ignoreSelector: opts.ignoreSelector })
    collector.start()
  } catch (e) {
    warnOnce('actor detection could not start: ' + (e && e.message))
    return api
  }
  state.startedAt = Date.now()
  schedule(opts.firstReportMs, 0)

  onHide = () => { if (!state.stopped) void send(true) }
  window.addEventListener('pagehide', onHide)
  onVisibility = () => { if (document.visibilityState === 'hidden') onHide() }
  document.addEventListener('visibilitychange', onVisibility)

  function schedule(ms, least = opts.minReportMs) {
    clearTimeout(state.timer)
    if (state.stopped) return
    state.timer = setTimeout(() => { void send(false) }, Math.min(opts.maxReportMs, Math.max(least, ms)))
  }

  async function send(final) {
    if (state.sending && !final) return
    state.sending = true
    try {
      const snap = session.snapshot()
      const body = buildReport(snap, {
        sessionId: client.identity.sessionId, anonymousId: client.identity.anonymousId ?? null,
        sequence: state.sequence++, final, nonce: state.nonce, url: pageUrl(), sdk: opts.sdk || 'browser/' + ACTOR_SDK_VERSION, platform: opts.platform || 'web',
      })
      const res = await doFetch(url, {
        method: 'POST', keepalive: final, credentials: 'omit',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        // 4xx: the key or the report is refused; retrying the same thing will not help.
        if (res.status >= 400 && res.status < 500 && res.status !== 429) { stop(true); return }
        schedule(15000)
        return
      }
      const r = await res.json()
      state.nonce = r.nonce || null
      const verdict = { classification: r.classification, confidence: r.confidence, humanScore: r.humanScore, status: r.status,
        category: r.category ?? null, dataQuality: r.dataQuality }
      const changed = !state.verdict || state.verdict.classification !== verdict.classification || state.verdict.status !== verdict.status
      state.verdict = verdict
      if (r.token) setToken(r.token, r.tokenExpiresAt, verdict.classification)
      if (changed) for (const fn of listeners) { try { fn(verdict) } catch { /* listener errors stay theirs */ } }
      if (final) return
      const decided = verdict.status === 'verified' || verdict.status === 'declared'
      const tokenDue = state.token && state.tokenExpiresAt ? (state.tokenExpiresAt * 1000 - Date.now()) * 0.8 : null
      if (decided && !r.token) { stop(true); return }
      if (Date.now() - state.startedAt > opts.maxObserveMs && !state.token) { stop(true); return }
      // A verified visitor with a token reports again shortly before it expires, to renew it.
      schedule(decided && tokenDue ? Math.max(opts.minReportMs, tokenDue) : r.nextReportMs || 10000)
    } catch {
      if (!final) schedule(15000)
    } finally {
      state.sending = false
    }
  }

  function setToken(token, expiresAt, classification) {
    state.token = token
    state.tokenExpiresAt = Number(expiresAt) || 0
    try { sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ t: token, e: state.tokenExpiresAt })) } catch { /* storage off */ }
    // The cookie is the whole browser's, a session is one tab's: a tab that knows nothing yet must not erase what
    // another tab was decided to be. Without this, a second open tab lets a detected bot back in (and a person out).
    if (opts.cookie && !(classification === 'unknown' && decidedElsewhere())) {
      const maxAge = Math.max(1, Math.floor(state.tokenExpiresAt - Date.now() / 1000))
      const secure = location.protocol === 'https:' ? '; Secure' : ''
      document.cookie = `${opts.cookieName}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`
    }
  }

  /** Whether the cookie holds another session's unexpired human or bot token. Read only to choose; the server verifies it. */
  function decidedElsewhere() {
    try {
      const prefix = opts.cookieName + '='
      const saved = document.cookie.split('; ').find((c) => c.startsWith(prefix))
      if (!saved) return false
      const payload = decodeURIComponent(saved.slice(prefix.length)).split('.')[1]
      const c = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
      return (c.cls === 'human' || c.cls === 'bot') && c.sid !== client.identity.sessionId && c.exp * 1000 > Date.now()
    } catch { return false }
  }

  function restoreToken() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(TOKEN_KEY) || 'null')
      if (saved && saved.t && saved.e * 1000 > Date.now()) { state.token = saved.t; state.tokenExpiresAt = saved.e }
    } catch { /* storage off */ }
  }

  function stop(keepListening) {
    state.stopped = true
    clearTimeout(state.timer)
    try { collector?.stop() } catch { /* already stopped */ }
    if (onHide && HAS_WINDOW) window.removeEventListener('pagehide', onHide)
    if (onVisibility && HAS_WINDOW) document.removeEventListener('visibilitychange', onVisibility)
    if (!keepListening) listeners.clear()
  }

  client._actorDetector = api
  return api
}

/** @param {string} path @param {(string|RegExp)[]} rules */
export function isExcluded(path, rules) {
  for (const r of rules || []) {
    if (r instanceof RegExp ? r.test(path) : typeof r === 'string' && r && path.startsWith(r)) return true
  }
  return false
}

let warned = false
function warnOnce(message) {
  if (warned || typeof console === 'undefined') return
  warned = true
  console.warn('ZipLogger: ' + message)
}
