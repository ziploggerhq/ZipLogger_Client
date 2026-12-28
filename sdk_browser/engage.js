/**
 * ZipLogger Engage for @ziplogger/browser: the messages, tours, checklists, surveys, NPS, announcements, changelog,
 * feedback form, chat and push notifications that are set up in ZipLogger → Engage.
 *
 *   import { ZipLoggerBrowser } from '@ziplogger/browser'
 *   import { attachEngage } from '@ziplogger/browser/engage'
 *
 *   const zl = new ZipLoggerBrowser({ endpoint, apiKey })   // the public ingest key
 *   const engage = attachEngage(zl)
 *   zl.identify('user_1', { plan: 'pro' })                  // properties are attributes audiences can use
 *
 * ZipLogger decides who gets what; this file decides when, on the page, and loads the code that draws each kind only
 * when there is one to draw. Nothing it does waits on the page or throws into it: when ZipLogger cannot be reached, the
 * site simply has no messages.
 */
import { Outbox } from './engage/outbox.js'
import { eventMatches, eventName, mayShow, onPage, pageMatches, safeLink } from './engage/rules.js'

const HAS_WINDOW = typeof window !== 'undefined' && typeof document !== 'undefined'
const SEEN = 'zl_eng_seen'
const TOUR = 'zl_eng_tour'
const TRAITS = 'zl_eng_traits'
const PANELS = 'zl_eng_open'
const CHAT = 'zl_eng_chat_open'
const TOUR_KEPT_MS = 30 * 60_000
const RECENT_EVENT_MS = 15_000

export const ENGAGE_LABELS = {
  close: 'Close', message: 'Message', survey: 'Survey', tour: 'Tour', next: 'Next', back: 'Back', done: 'Done', submit: 'Submit', send: 'Send', start: 'Start',
  skipTour: 'End the tour', required: 'Please fill this in.', invalid: 'Please check this answer.', yes: 'Yes', no: 'No', choose: 'Choose…', thanks: 'Thank you!',
  npsQuestion: 'How likely are you to recommend us to a friend or colleague?', npsLow: 'Not at all likely', npsHigh: 'Extremely likely', npsReason: 'What is the main reason for your score?',
  optional: 'optional', markDone: 'Mark as done', minimize: 'Minimize', hideChecklist: "Don't show this again",
  feedback: 'Feedback', feedbackTitle: 'Send feedback', feedbackPrompt: 'What would you like to tell us?', feedbackType: 'Kind of feedback', feedbackFeature: 'Idea', feedbackBug: 'Problem',
  feedbackGeneral: 'Other', feedbackThanks: 'Your feedback was sent.', email: 'Email', attach: 'Attach files', screenshot: 'Take a screenshot', remove: 'Remove',
  tooManyFiles: 'You can attach 3 files.', fileTooLarge: 'A file can be at most 5 MB.', tryAgain: 'That did not work. Please try again.', retry: 'Try again',
  announcements: "What's new", changelog: 'Changelog', noNews: 'Nothing new right now.', noPosts: 'No posts yet.', unread: 'New', removeItem: 'Remove', loading: 'Loading…', more: 'Show more', allPosts: 'See all updates',
  chat: 'Chat', conversation: 'Conversation', conversations: 'Conversations', newConversation: 'New conversation', writeMessage: 'Write a message…', you: 'You', team: 'Support', older: 'Earlier messages',
  notSent: 'Not sent.', chatEmail: 'Your email, in case you leave before we answer (optional)',
  pick: 'Click the element you want. Escape cancels.',
}

const uuid = () => (globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID()
  : [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''))

/** A short fingerprint, so a changed attribute can be noticed without keeping its value in the browser. */
function fingerprint(value) {
  let h = 2166136261
  for (const c of String(value)) h = Math.imul(h ^ c.codePointAt(0), 16777619)
  return (h >>> 0).toString(36)
}

function json(storage, key, fallback) { try { return JSON.parse(storage?.getItem(key) || 'null') ?? fallback } catch { return fallback } }
function keep(storage, key, value) { try { if (value === null) storage?.removeItem(key); else storage?.setItem(key, JSON.stringify(value)) } catch { /* storage off or full: this page still remembers */ } }
const storageOf = (name) => { try { return globalThis[name] } catch { return undefined } }

class Engage {
  constructor(client, options) {
    this.client = client
    this.options = options
    this.labels = { ...ENGAGE_LABELS, ...options.labels }
    this.base = String(options.endpoint || client._url.replace(/\/ingest\/v1\/logs$/i, '')).replace(/\/+$/, '')
    this.local = storageOf('localStorage')
    this.session = storageOf('sessionStorage')
    this.config = null             // the latest answer
    this.live = new Map()          // what this visitor may get, by id
    this.open = new Map()          // what is on screen: slot → { exp, view, auto }
    this.queue = []
    this.fired = new Map()         // experience → the page, event or change it already appeared for
    this.timers = new Set()
    this.waits = new Set()
    this.events = []
    this.sequence = 0
    this.page = 0
    this.listeners = new Map()
    this.traits = { ...options.traits }
    this.account = { id: options.accountId, hash: options.accountHash, traits: options.accountTraits }
    this.hash = options.userHash
    this.seen = json(this.local, SEEN, {})
    this.changed = new Map()
    this.undo = []
    this.generation = 0
    this.failures = 0
    this.stopped = false
    this.outbox = new Outbox({ storage: this.local, send: (path, body, keepalive) => this.post(path, body, { keepalive }),
      onDropped: (item, status) => this.emit('error', { code: 'rejected', status, id: item.body?.experienceId }) })
  }

  start() {
    const c = this.client
    const watch = (type, a, b) => this.guard(() => { if (type === 'track') this.tracked(a, b); else this.identityChanged(a) })
    c._watchers.add(watch)
    this.undo.push(() => c._watchers.delete(watch))
    this.who = c.identity.userId
    this.noteTraits(this.traits)
    this.watchPage()
    const on = (target, type, fn, o) => { target.addEventListener(type, fn, o); this.undo.push(() => target.removeEventListener(type, fn, o)) }
    on(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') void this.outbox.flush(true)
      else { this.outbox.schedule(0); if (this.stale) this.askSoon(0); this.talk?.soon(0) }
    })
    on(window, 'pagehide', () => void this.outbox.flush(true))
    on(window, 'online', () => { this.outbox.schedule(0); if (!this.config || this.stale) this.askSoon(0) })
    let scrolling = false
    on(window, 'scroll', () => {
      if (scrolling) return
      scrolling = true
      requestAnimationFrame(() => { scrolling = false; this.guard(() => { if (this.scrolled()) this.evaluate() }) })
    }, { passive: true, capture: true })
    this.newPage()
    // Something the last page did not manage to send.
    if (this.outbox.size) this.outbox.schedule(0)
    this.guard(async () => { if (this.studioWanted()) await this.studio() })
    this.askSoon(0)
  }

  /** Runs Engage's own code so that nothing it does wrong can reach the site. */
  guard(fn, exp) {
    const failed = (e) => {
      if (exp && !this.preview) this.report(exp, 'error', { target: String(e?.message || e).slice(0, 180) })
      this.emit('error', { code: 'internal', message: String(e?.message || e), id: exp?.id })
    }
    try { const r = fn(); return r && typeof r.catch === 'function' ? r.catch(failed) : r } catch (e) { failed(e) }
  }

  emit(type, detail) { for (const fn of [...(this.listeners.get(type) || []), ...(this.listeners.get('*') || [])]) { try { fn(detail, type) } catch (e) { setTimeout(() => { throw e }) } } }
  after(ms, fn) { const t = setTimeout(() => { this.timers.delete(t); this.guard(fn) }, ms); this.timers.add(t); return t }

  // ---- talking to ZipLogger ---------------------------------------------------------------------------------------

  caller() {
    const { userId, anonymousId, sessionId } = this.client.identity
    return { anonymousId: anonymousId || undefined, userId: userId || undefined, userHash: userId ? this.hash : undefined, sessionId: sessionId || undefined, platform: 'web',
      appVersion: this.options.appVersion || this.client._release, url: location.href.slice(0, 2000) }
  }

  async post(path, body, { keepalive = false, form } = {}) {
    try {
      const r = await fetch(this.base + path, { method: 'POST', headers: { 'X-Api-Key': this.client._apiKey, ...(form ? {} : { 'Content-Type': 'application/json' }) }, body: form || JSON.stringify(body), keepalive })
      const wait = Number(r.headers.get('retry-after'))
      const data = await r.json().catch(() => null)
      return { ok: r.ok, status: r.status, data, message: r.ok ? undefined : data?.error, retryAfterMs: wait > 0 ? wait * 1000 : undefined }
    } catch { return { ok: false, status: 0 } }
  }

  askSoon(ms, fresh = false) {
    this.freshNext ||= fresh
    clearTimeout(this.askTimer)
    this.askTimer = setTimeout(() => this.guard(() => this.ask()), ms)
  }

  request(extra) {
    return this.post('/engage/v1/bootstrap', { ...this.caller(), language: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      traits: Object.keys(this.traits).length ? this.traits : undefined, accountId: this.account.id, accountHash: this.account.hash, accountTraits: this.account.traits, ...extra })
  }

  async ask() {
    if (this.stopped) return
    if (this.asking) { this.askAgain = true; return this.asking }
    this.asking = this.askOnce().finally(() => { this.asking = null; if (this.askAgain) { this.askAgain = false; this.askSoon(0) } })
    return this.asking
  }

  async askOnce() {
    const generation = this.generation
    const fresh = this.freshNext
    this.freshNext = false
    // What was just seen or done comes first, or the answer would not know about it yet.
    if (this.outbox.size) await this.outbox.flush()
    const r = await this.request(fresh ? { fresh: true } : undefined)
    if (this.stopped || generation !== this.generation) return        // somebody else signed in meanwhile
    clearTimeout(this.ttl)
    if (!r.ok) {
      this.failures++
      const wait = r.status === 401 || r.status === 400 || r.status === 403 ? 900_000 : Math.max(r.retryAfterMs || 0, Math.min(300_000, 5_000 * 2 ** (this.failures - 1)))
      this.emit('error', { code: 'unreachable', status: r.status, message: r.message })
      this.ttl = setTimeout(() => this.askSoon(0), wait)
      return
    }
    this.failures = 0
    this.stale = false
    const d = r.data || {}
    if (d.identity?.refused && !this.refusalTold) {
      this.refusalTold = true
      console.warn('ZipLogger Engage: this workspace only accepts signed user ids, and the signature is missing or wrong. The visitor is treated as anonymous. See setUser({ userHash }).')
    }
    if (d.identity?.accountRefused && !d.identity.refused && !this.accountTold) {
      this.accountTold = true
      console.warn('ZipLogger Engage: the account id was not accepted, because its signature is missing or wrong. See setUser({ accountHash }).')
    }
    this.ttl = setTimeout(() => { if (document.visibilityState === 'hidden') this.stale = true; else this.askSoon(0) }, (d.incomplete ? 30 : Math.max(30, d.ttlSeconds || 300)) * 1000)
    await this.apply(d)
  }

  async apply(d) {
    // Also the first answer for somebody who signed in after the page had loaded: their tour may still be waiting.
    const first = !this.config || this.answered !== this.me()
    this.answered = this.me()
    this.config = d
    if (!d.enabled) { this.live.clear(); this.queue = []; this.closeAll(); this.syncChat(); this.launchers(); this.ready(false); return }
    const refresh = new Set((d.refreshEvents || []).map(eventName))
    this.refreshOn = refresh
    this.live = new Map((d.experiences || []).map((e) => [e.id, e]))
    this.queue = this.queue.filter((q) => this.live.has(q.exp.id))
    this.syncChecklist()
    this.pageTasks()
    this.syncChat(first)
    this.launchers()
    if (first) await this.resumeTour()
    this.ready(true)
    this.evaluate()
    if (d.push) this.guard(async () => {
      if ('Notification' in window && Notification.permission === 'granted' && json(this.local, 'zl_eng_push', null)) await (await this.pushClient()).keepCurrent()
    })
  }

  ready(enabled) { if (this.isReady !== enabled) { this.isReady = enabled; this.emit('ready', { enabled }) } }

  // ---- what this browser remembers ----------------------------------------------------------------------------------

  me() { const { userId, anonymousId } = this.client.identity; return userId ? `u:${userId}` : `a:${anonymousId}` }

  remembered(id) { return this.seen[fingerprint(this.me())]?.[id] }

  remember(id, change) {
    // Another tab may have written since.
    const all = json(this.local, SEEN, this.seen)
    const mine = (all[fingerprint(this.me())] ??= {})
    mine[id] = { ...mine[id], ...change(mine[id] || {}), at: Date.now() }
    const ids = Object.keys(mine)
    if (ids.length > 200) delete mine[ids.reduce((a, b) => (mine[a].at < mine[b].at ? a : b))]
    const people = Object.keys(all)
    if (people.length > 10) delete all[people.find((p) => p !== fingerprint(this.me()))]
    this.seen = all
    keep(this.local, SEEN, all)
  }

  report(exp, action, extra) {
    const id = uuid()
    const now = Date.now()
    const sessionId = this.client.identity.sessionId
    this.outbox.add({ id, kind: 'event', who: this.caller(), body: { id, experienceId: exp.id, version: exp.version, action, at: now, ...extra } })
    if (action === 'impression') this.remember(exp.id, (s) => {
      // After it stopped and the time to repeat it has passed, counting starts over, as it does on the server.
      const over = s.last && !mayShow({ ...exp, frequency: { ...exp.frequency, repeatAfterDays: undefined } }, s, null, now) && exp.frequency?.repeatAfterDays
      return over ? { count: 1, last: now, session: sessionId, dismissed: undefined, clicked: undefined, completed: undefined } : { count: (s.count || 0) + 1, last: now, session: sessionId }
    })
    else if (action === 'dismiss' || action === 'abandon') this.remember(exp.id, () => ({ dismissed: now }))
    else if (action === 'click') this.remember(exp.id, () => ({ clicked: now }))
    else if (action === 'complete') this.remember(exp.id, () => ({ completed: now }))
    this.emit(action, { id: exp.id, kind: exp.kind, ...extra })
  }

  // ---- when -------------------------------------------------------------------------------------------------------

  watchPage() {
    const changed = () => setTimeout(() => this.guard(() => this.moved()), 0)
    for (const name of ['pushState', 'replaceState']) {
      const original = history[name]
      const wrapped = function (...args) { const r = original.apply(this, args); changed(); return r }
      history[name] = wrapped
      this.undo.push(() => { if (history[name] === wrapped) history[name] = original })
    }
    for (const type of ['popstate', 'hashchange']) { window.addEventListener(type, changed); this.undo.push(() => window.removeEventListener(type, changed)) }
    this.href = location.href
  }

  pageKey() { return location.pathname + (/^#!?\//.test(location.hash) ? location.hash : '') }

  moved() {
    if (this.stopped || location.href === this.href) return
    this.href = location.href
    if (this.pageKey() !== this.key) this.newPage()
    for (const [slot, o] of [...this.open]) if (o.auto && o.exp.kind !== 'tour' && !onPage(o.exp.trigger, location.href)) this.release(slot)
    this.syncChecklist()
    this.pageTasks()
    if (this.config?.refreshOnNavigation) this.askSoon(50)
    this.evaluate()
  }

  newPage() {
    this.key = this.pageKey()
    this.page++
    this.arrived = Date.now()
    this.depth = 0
    for (const w of this.waits) w.stop()
    this.waits.clear()
    this.queue = this.queue.filter((q) => {
      if (!onPage(q.exp.trigger, location.href)) return false
      // It waits for room in an element of the last page. On this one it has to be looked for again.
      if (!this.slotOf(q.exp).startsWith('inline')) return true
      this.fired.delete(q.exp.id)
      return false
    })
    this.scrolled()
  }

  scrolled() {
    const root = document.scrollingElement || document.documentElement
    const depth = Math.min(100, Math.round(((root.scrollTop + window.innerHeight) / Math.max(1, root.scrollHeight)) * 100))
    if (depth <= this.depth) return false
    this.depth = depth
    return true
  }

  tracked(name, properties) {
    this.events = [...this.events.filter((e) => Date.now() - e.at < RECENT_EVENT_MS), { name, properties, at: Date.now(), n: ++this.sequence }].slice(-50)
    this.tour()?.view.event(name)
    this.evaluate()
    // Somebody may now belong to an audience, or have finished a task. The second look is for a store that is slow to show it.
    if (this.refreshOn?.has(eventName(name))) {
      void this.client.flush()
      this.askSoon(1200, true)
      clearTimeout(this.second)
      this.second = setTimeout(() => this.askSoon(0, true), 7000)
    }
  }

  noteTraits(traits) {
    if (!traits) return
    const known = json(this.session, TRAITS, {})
    for (const [k, v] of Object.entries(traits)) {
      const print = fingerprint(v)
      if (known[k] === print) continue
      this.changed.set(k, { value: v, before: known[k] !== undefined, n: ++this.sequence })
      known[k] = print
    }
    keep(this.session, TRAITS, known)
  }

  /** What makes it appear now, as a token that is different for every page, event and change; null when nothing does. */
  reason(exp) {
    const t = exp.trigger || { type: 'page_view' }
    const page = `p${this.page}`
    switch (t.type) {
      case 'page_view': case 'delay': return page
      case 'session_start': return this.remembered(exp.id)?.session === this.client.identity.sessionId ? null : 'session'
      case 'scroll': return this.depth >= t.scrollPercent ? page : null
      case 'identified': return this.client.identity.userId ? page : null
      case 'event': {
        // The newest one. Not findLast: Safari before 15.4 has none.
        const e = [...this.events].reverse().find((x) => Date.now() - x.at < RECENT_EVENT_MS && eventMatches(t, x.name, x.properties))
        return e ? `e${e.n}` : null
      }
      case 'attribute': {
        const c = this.changed.get(t.attribute)
        const wanted = t.value !== undefined && t.value !== ''
        // The first value of a visit only counts as a change when a particular value is waited for.
        return c && (wanted ? String(c.value).toLowerCase() === String(t.value).toLowerCase() : c.before) ? `a${c.n}` : null
      }
      case 'onboarding': return this.progress(t.checklistId).percent >= t.progressPercent ? page : null
      default: return null
    }
  }

  evaluate() {
    if (this.stopped || !this.config?.enabled || this.paused) return
    for (const exp of [...this.live.values()].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100))) {
      if (!exp.autoShow || exp.kind === 'checklist' || this.shown(exp.id) || !onPage(exp.trigger, location.href)) continue
      if (exp.endsAt && Date.parse(exp.endsAt) <= Date.now()) continue
      const why = this.reason(exp)
      if (!why || this.fired.get(exp.id) === why || !mayShow(exp, this.remembered(exp.id), this.client.identity.sessionId)) continue
      this.fired.set(exp.id, why)
      const page = this.page
      const wait = this.delay(exp)
      const go = () => {
        const current = this.live.get(exp.id)
        // Left the page while waiting: it starts over on the next one.
        if (!current || (page !== this.page && !onPage(current.trigger, location.href))) { if (page !== this.page) this.fired.delete(exp.id); return }
        this.enqueue(current)
      }
      if (wait) this.after(wait, go); else go()
    }
    if (!this.checklist) this.syncChecklist()
  }

  delay(exp) {
    const { type = 'page_view', delaySeconds = 0 } = exp.trigger || {}
    const here = type === 'delay' || type === 'page_view' ? Date.now() - this.arrived : 0
    return Math.max(0, delaySeconds * 1000 - here)
  }

  // ---- showing ----------------------------------------------------------------------------------------------------

  slotOf(exp) {
    const format = (exp.message || exp.survey || exp.nps || {}).format
    // A named placement shows one thing at a time; what goes into an element of its own is on its own.
    if (format === 'inline') return `inline:${exp.style?.placementId || exp.id}`
    return format === 'banner' ? 'banner' : 'main'
  }
  shown(id) { return [...this.open.values()].some((o) => o.exp.id === id) || this.queue.some((q) => q.exp.id === id) }
  tour() { const o = this.open.get('main'); return o?.exp.kind === 'tour' && o.view ? o : null }

  /** One request for everybody who waits: browsers answer several for a file still on its way in any order, and the first in line goes first. */
  dom() {
    if (!this.domModule) this.domModule = import('./engage/dom.js').catch((e) => { this.domModule = null; throw e })
    return this.domModule
  }

  enqueue(exp) {
    if (this.shown(exp.id)) return
    const spot = exp.message?.format === 'tooltip' ? exp.message.selector : this.slotOf(exp).startsWith('inline') ? exp.style?.container : null
    const add = () => { this.queue.push({ exp }); this.queue.sort((a, b) => (a.exp.priority ?? 100) - (b.exp.priority ?? 100)); this.pump() }
    if (!spot) { add(); return }
    // Its place on the page may not be there yet. Nothing else waits for it.
    this.guard(async () => {
      const { waitFor, there, visible } = await this.dom()
      const page = this.page
      const w = waitFor(spot, 15_000, exp.message?.format === 'tooltip' ? visible : there)
      this.waits.add(w)
      const found = await w.promise
      this.waits.delete(w)
      if (page !== this.page) { this.fired.delete(exp.id); this.evaluate(); return }
      if (found && this.live.has(exp.id) && !this.shown(exp.id)) add()
    }, exp)
  }

  pump() {
    if (this.paused) return
    for (const q of [...this.queue]) {
      const slot = this.slotOf(q.exp)
      if (this.open.has(slot)) continue
      this.queue.splice(this.queue.indexOf(q), 1)
      // Also seen in another tab since it was queued.
      this.seen = json(this.local, SEEN, this.seen)
      if (!mayShow(q.exp, this.remembered(q.exp.id), this.client.identity.sessionId)) continue
      void this.render(q.exp, { auto: true })
    }
  }

  release(slot, gap = 1200) {
    const o = this.open.get(slot)
    if (!o) return
    this.open.delete(slot)
    try { o.view?.close() } catch (e) { this.emit('error', { code: 'internal', message: String(e) }) }
    o.stopWatching?.()
    this.emit('closed', { id: o.exp.id, kind: o.exp.kind })
    // Room for the next one, but not in the same breath.
    this.after(gap, () => this.pump())
  }

  closeAll() { for (const slot of [...this.open.keys()]) this.release(slot); this.launcher?.close(); this.launcher = null; this.launcherState = null; this.center?.close(); this.center = null; this.chatPanel?.close() }

  /** Draws it. Resolves to true when it is on screen. */
  async render(exp, { auto = false, startAt = 0, resumed = false, preview = false } = {}) {
    const slot = this.slotOf(exp)
    const o = { exp, auto, view: null }
    this.open.set(slot, o)
    const mine = () => this.open.get(slot) === o
    let shown = false
    await this.guard(async () => {
      const module = exp.kind === 'tour' ? await import('./engage/tour.js') : exp.kind === 'survey' || exp.kind === 'nps' ? await import('./engage/survey.js') : await import('./engage/message.js')
      if (!mine() || this.stopped) return
      const report = preview ? () => {} : (action, extra) => this.report(exp, action, extra)
      const close = () => { if (mine()) this.release(slot) }
      const ctx = {
        theme: this.config?.theme || {}, labels: this.labels, report,
        dismiss: () => { report('dismiss'); close() },
        gone: close,
        press: (action, which) => {
          report(action.type === 'dismiss' ? 'dismiss' : 'click', { target: which })
          if (!slot.startsWith('inline') || action.type === 'dismiss') close()
          if (!preview) this.act(action, exp)
        },
        // An answer in the visitor's own words, where the workspace has the chat. In the dashboard's preview it goes nowhere.
        reply: preview ? close : this.config?.chat && (async (text) => {
          const talk = await this.guard(() => this.chatStore())
          if (!talk) return false
          report('click', { target: 'reply' })
          talk.begin(exp.id)
          this.say(talk, text)
          close()
          void this.openChat()
          return true
        }),
      }
      if (exp.kind === 'tour') {
        o.view = module.showTour(exp, { ...ctx, ...this.tourContext(exp, preview), done: (action) => { if (!preview) keep(this.session, TOUR, null); close(); if (action === 'complete') this.evaluate() } }, startAt)
      } else if (exp.kind === 'survey' || exp.kind === 'nps') {
        const responseId = uuid()
        ctx.respond = preview ? () => {} : (answers, completed) => {
          this.outbox.add({ id: responseId, kind: 'response', who: this.caller(), body: { id: responseId, experienceId: exp.id, version: exp.version, answers, completed } })
          if (completed) this.remember(exp.id, () => ({ completed: Date.now() }))
          this.emit('response', { id: exp.id, kind: exp.kind, answers, completed })
        }
        o.view = exp.kind === 'survey' ? module.showSurvey(exp, ctx) : module.showNps(exp, ctx)
      } else o.view = module.showMessage(exp, ctx)
      if (!o.view) { if (mine()) this.open.delete(slot); return }       // its place on the page went away
      if (!mine()) { o.view.close(); return }
      shown = true
      if (exp.kind !== 'tour' && !resumed) { if (slot.startsWith('inline') && !preview) this.whenSeen(o, () => report('impression')); else report('impression') }
      if (slot.startsWith('inline')) this.watchInline(slot, o)
      this.preload(exp)
    }, preview ? undefined : exp)
    if (!shown && mine() && !o.view) this.open.delete(slot)
    return shown
  }

  /** Content in the page counts as seen when half of it is in view. */
  whenSeen(o, fn) {
    if (typeof IntersectionObserver !== 'function') { fn(); return }
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { io.disconnect(); this.guard(fn, o.exp) } }, { threshold: 0.5 })
    io.observe(o.view.host.shadowRoot.querySelector('.card') || o.view.host)
    o.stopWatching = () => io.disconnect()
  }

  /** A framework that draws its page again throws our element away with the rest; then it is put back. */
  watchInline(slot, o) {
    const timer = setInterval(() => {
      if (this.open.get(slot) !== o) { clearInterval(timer); return }
      if (o.view.host.isConnected) return
      clearInterval(timer)
      this.release(slot)
      if (this.live.has(o.exp.id) && onPage(o.exp.trigger, location.href)) this.guard(async () => {
        const { waitFor, there } = await this.dom()
        // Its place stays taken meanwhile, or the next one in line would get it.
        const held = { exp: o.exp, auto: o.auto, view: null }
        if (this.open.has(slot)) return
        this.open.set(slot, held)
        const w = waitFor(o.exp.style?.container, 15_000, there)
        this.waits.add(w)
        const found = await w.promise
        this.waits.delete(w)
        if (this.open.get(slot) !== held) return
        this.open.delete(slot)
        if (found) await this.render(o.exp, { auto: o.auto, resumed: true })
        else { this.pump(); this.evaluate() }
      }, o.exp)
    }, 500)
    this.undo.push(() => clearInterval(timer))
  }

  /** The permission question must follow the click at once, so its code has to be here already. */
  preload(exp) {
    const actions = [exp.message?.primary, exp.message?.secondary, ...(exp.checklist?.tasks || []).map((t) => t.action)]
    if (actions.some((a) => a?.type === 'push_permission')) void import('./engage/push.js').catch(() => {})
    if (this.config?.chat && (exp.message?.reply || actions.some((a) => a?.type === 'chat'))) void import('./engage/chat.js').catch(() => {})
  }

  act(action, exp) {
    switch (action.type) {
      case 'link': this.go(action.url, action.newTab); break
      case 'tour': case 'survey': case 'checklist': void this.showById(action.experienceId); break
      case 'event':
        this.client.track(action.event, { experienceId: exp.id })
        this.raise(action.event, exp)
        break
      case 'changelog': void this.openCenter('changelog'); break
      case 'feedback': void this.openFeedback(); break
      case 'chat': void this.openChat({ experienceId: exp.id }); break
      case 'push_permission': void this.guard(async () => this.emit('push', await (await this.pushClient()).request())); break
      default: break
    }
  }

  raise(event, exp) { document.dispatchEvent(new CustomEvent('ziplogger:engage', { detail: { event, experienceId: exp.id, kind: exp.kind } })) }

  /** Returns true when this page is being left. */
  go(url, newTab) {
    const href = safeLink(url)
    if (!href) return false
    if (newTab) { window.open(href, '_blank', 'noopener'); return false }
    const target = new URL(href, location.href)
    if (typeof this.options.navigate === 'function' && target.origin === location.origin) { this.options.navigate(target.pathname + target.search + target.hash); return false }
    void this.outbox.flush(true)
    location.assign(href)
    return target.protocol !== 'mailto:' && (target.origin + target.pathname + target.search) !== (location.origin + location.pathname + location.search)
  }

  // ---- tours ------------------------------------------------------------------------------------------------------

  tourContext(exp, preview) {
    return {
      save: (step) => { if (!preview) keep(this.session, TOUR, { id: exp.id, stepId: exp.tour.steps[step].id, at: Date.now(), who: this.me() }) },
      isOn: (url) => { const u = new URL(url, location.href); return u.origin === location.origin && u.pathname.replace(/\/$/, '') === location.pathname.replace(/\/$/, '') && (!u.search || u.search === location.search) && (!u.hash || u.hash === location.hash) },
      goTo: (url) => (preview ? false : this.go(url)),
      track: (event) => { if (!preview) this.client.track(event, { experienceId: exp.id }); this.raise(event, exp) },
    }
  }

  /** A tour that was under way when the last page was left goes on, if it is still running. */
  async resumeTour() {
    const was = json(this.session, TOUR, null)
    if (!was) return
    // On a new page the site may say who is signed in only after a request of its own. Until then the tour waits.
    if (was.who?.startsWith('u:') && !this.client.identity.userId && Date.now() - was.at <= TOUR_KEPT_MS) return
    if (was.who !== this.me() || Date.now() - was.at > TOUR_KEPT_MS) { keep(this.session, TOUR, null); return }
    const exp = await this.fetchOne(was.id)
    const at = exp?.tour?.steps.findIndex((s) => s.id === was.stepId) ?? -1
    if (at < 0) { keep(this.session, TOUR, null); return }
    if (!this.open.has('main')) await this.render(exp, { startAt: at, resumed: true })
  }

  async fetchOne(id) {
    const generation = this.generation
    const r = await this.request({ experienceId: id })
    return r.ok && generation === this.generation ? (r.data?.experiences || []).find((e) => e.id === id) || null : null
  }

  /** Because the site asked for it: however often it was shown before. Resolves to whether it appeared. */
  async showById(id, kind) {
    if (this.stopped || !id) return false
    const exp = this.live.get(id) || await this.guard(() => this.fetchOne(id))
    if (!exp || (kind && !kind.includes(exp.kind))) return false
    if (exp.kind === 'checklist') return this.showChecklist(exp, true)
    const slot = this.slotOf(exp)
    if (this.open.has(slot)) this.release(slot)
    this.queue = this.queue.filter((q) => q.exp.id !== id)
    return this.render(exp)
  }

  // ---- checklists -------------------------------------------------------------------------------------------------

  tasksDone(exp) { return new Set([...(exp.state?.tasksDone || []), ...(this.doneHere?.get(exp.id) || [])]) }

  progress(id) {
    const exp = this.live.get(id) || (this.checklist?.exp.id === id ? this.checklist.exp : null)
    if (!exp?.checklist) return { finished: 0, total: 0, percent: 0, complete: false }
    const done = this.tasksDone(exp)
    const needed = exp.checklist.tasks.filter((t) => !t.optional)
    const finished = needed.filter((t) => done.has(t.id)).length
    return { finished, total: needed.length, percent: needed.length ? Math.round((finished / needed.length) * 100) : 0, complete: finished === needed.length }
  }

  syncChecklist() {
    const lists = [...this.live.values()].filter((e) => e.kind === 'checklist')
    const c = this.checklist
    if (c) {
      const now = this.live.get(c.exp.id)
      if (!now && !c.byName) { c.view.close(); this.checklist = null; this.launchers() }
      else {
        if (now) c.exp = now
        const was = c.complete
        c.complete = this.progress(c.exp.id).complete
        c.view.update(this.tasksDone(c.exp))
        if (!was && c.complete) { c.view.open(); this.emit('complete', { id: c.exp.id, kind: 'checklist' }) }
        if (c.byName || onPage(c.exp.trigger, location.href)) return
        c.view.close(); this.checklist = null; this.launchers()
      }
    }
    if (this.paused) return
    // Once it has appeared it stays until it is done or closed, whatever made it appear the first time.
    const begun = (e) => this.remembered(e.id)?.last || e.state?.lastShownAt
    const next = lists.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100)).find((e) => e.autoShow && !this.remembered(e.id)?.dismissed && onPage(e.trigger, location.href) && (begun(e) || this.reason(e)))
    if (!next) return
    const wait = begun(next) ? 0 : this.delay(next)
    if (!wait) { void this.showChecklist(next, false); return }
    const why = this.reason(next)
    if (this.fired.get(next.id) === why) return
    this.fired.set(next.id, why)
    this.after(wait, () => {
      const now = this.live.get(next.id)
      if (now && !this.checklist && !this.paused && onPage(now.trigger, location.href)) void this.showChecklist(now, false)
      else this.fired.delete(next.id)
    })
  }

  async showChecklist(exp, byName) {
    if (this.checklist?.exp.id === exp.id) { this.checklist.view.open(); return true }
    if (this.loadingChecklist) return false
    this.loadingChecklist = true
    let shown = false
    await this.guard(async () => {
      const { showChecklist } = await import('./engage/checklist.js')
      if (this.stopped || (!byName && !this.live.has(exp.id))) return
      this.checklist?.view.close()
      const panels = json(this.session, PANELS, {})
      const fresh = this.remembered(exp.id)?.session !== this.client.identity.sessionId
      const c = this.checklist = { exp, byName, complete: this.progress(exp.id).complete, view: null }
      c.view = showChecklist(exp, {
        theme: this.config?.theme || {}, labels: this.labels, act: (a) => { this.report(c.exp, 'click', { target: a.label || a.type }); this.act(a, c.exp) },
        complete: (t) => this.completeTask(c.exp, t.id),
        dismiss: () => { this.report(c.exp, 'dismiss'); c.view.close(); this.checklist = null; this.launchers() },
        toggled: (open) => { keep(this.session, PANELS, { ...json(this.session, PANELS, {}), [exp.id]: open }); if (open) this.report(c.exp, 'open') },
      }, { open: byName || (panels[exp.id] ?? !!exp.checklist.startOpen), done: [...this.tasksDone(exp)] })
      if (fresh) this.report(exp, 'impression')
      this.preload(exp)
      this.launchers()
      shown = true
    }, exp)
    this.loadingChecklist = false
    return shown
  }

  completeTask(exp, taskId) {
    const task = exp.checklist?.tasks.find((t) => t.id === taskId)
    if (!task || this.tasksDone(exp).has(taskId)) return false
    this.doneHere ??= new Map()
    this.doneHere.set(exp.id, [...(this.doneHere.get(exp.id) || []), taskId])
    this.report(exp, 'task_complete', { taskId })
    this.syncChecklist()
    this.evaluate()
    // ZipLogger marks the whole list complete when it is asked next.
    if (this.progress(exp.id).complete) this.askSoon(300)
    return true
  }

  pageTasks() {
    for (const exp of this.live.values()) {
      if (exp.kind !== 'checklist') continue
      for (const t of exp.checklist.tasks) if (t.completeOn === 'page' && t.page && !this.tasksDone(exp).has(t.id) && pageMatches(t.page, location.href)) this.completeTask(exp, t.id)
    }
  }

  // ---- feedback, news, push -----------------------------------------------------------------------------------------

  async submitFeedback({ type = 'general', message, email, files = [], metadata } = {}) {
    const body = { ...this.caller(), id: uuid(), type, message, email,
      metadata: { title: document.title.slice(0, 200), viewport: `${innerWidth}×${innerHeight}`, screen: `${screen.width}×${screen.height}`, pixelRatio: devicePixelRatio, language: navigator.language, ...metadata } }
    const send = () => {
      if (!files.length) return this.post('/engage/v1/feedback', body)
      const form = new FormData()
      form.append('feedback', JSON.stringify(body))
      for (const f of files) form.append('files', f, f.name || 'file')
      return this.post('/engage/v1/feedback', null, { form })
    }
    let r = await send()
    // The same id, so an answer that got lost does not become a second message.
    if (!r.ok && (r.status === 0 || r.status >= 500)) { await new Promise((done) => setTimeout(done, 1500)); r = await send() }
    if (r.ok) this.emit('feedback', { id: body.id, type })
    return { ok: r.ok, id: r.ok ? body.id : undefined, message: r.message }
  }

  async openFeedback(preset) {
    if (!this.config?.feedback || this.feedbackForm) return false
    return !!(await this.guard(async () => {
      const { showFeedback } = await import('./engage/feedback.js')
      this.feedbackForm = showFeedback({ ...this.config.feedback, askEmail: this.config.feedback.askEmail && !this.client.identity.userId }, { theme: this.config.theme || {}, labels: this.labels, closed: () => { this.feedbackForm = null },
        submit: (f) => this.submitFeedback({ ...f, metadata: preset?.metadata }) }, preset)
      return true
    }))
  }

  centerItems() { return [...this.live.values()].filter((e) => e.inCenter && !this.remembered(e.id)?.removed).sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)) }
  unread() { return this.centerItems().filter((i) => !i.state?.read).length + (this.config?.changelog?.unread || 0) }

  async openCenter(tab) {
    if (!this.config?.enabled) return false
    if (this.center) return true
    return !!(await this.guard(async () => {
      const { showCenter } = await import('./engage/center.js')
      const forItem = (i) => ({ report: (a, x) => this.report(i, a, x), press: (a, which) => {
        this.report(i, a.type === 'dismiss' ? 'read' : 'click', { target: which })
        if (a.type !== 'dismiss') { this.center?.close(); this.act(a, i) }
      } })
      this.center = showCenter({
        theme: this.config.theme || {}, labels: this.labels, items: () => this.centerItems(), forItem,
        open: (i) => { this.report(i, 'open'); if (!i.state?.read) { i.state = { ...i.state, read: true }; this.report(i, 'read'); this.launchers() } },
        dismiss: (i) => { this.report(i, 'dismiss'); this.remember(i.id, () => ({ removed: true })); this.launchers() },
        changelog: this.config.changelog ? { title: this.config.changelog.branding?.title, load: async (page) => {
          const r = await this.post(`/engage/v1/changelog?page=${page}`, this.caller())
          if (!r.ok) return null
          if (page === 1 && this.config.changelog?.unread) { const read = await this.post('/engage/v1/changelog/read', this.caller()); if (read.ok && this.config.changelog) { this.config.changelog.unread = 0; this.launchers() } }
          return r.data
        } } : null,
        closed: () => { this.center = null },
      }, tab === 'changelog' ? 'changelog' : 'announcements')
      return true
    }))
  }

  // ---- the chat -----------------------------------------------------------------------------------------------------

  /** Follows what the workspace has switched on, and brings back what was open on the page before. */
  syncChat(first) {
    const verified = !!this.config?.identity?.verified
    const proven = verified && !this.wasVerified
    this.wasVerified = verified
    if (!this.config?.enabled || !this.config.chat) { this.talk?.stop(); this.talk = null; this.chatPanel?.close(); return }
    // Whoever is proven to be somebody now may have conversations from another device.
    if (this.talk) { this.chatPanel?.draw(); if (this.talk.unsent.some((m) => m.state === 'sending')) void this.talk.flush(); if (first || proven) this.talk.soon(0); return }
    this.guard(async () => {
      const talk = await this.chatStore()
      if (!talk) return
      if (talk.unsent.length) void talk.flush()
      if (json(this.session, CHAT, false) && innerWidth > 480) await this.openChat({ quiet: true }); else talk.soon(0)
    })
  }

  async chatStore() {
    const { Conversations } = await import('./engage/conversations.js')
    if (this.stopped || !this.config?.enabled || !this.config.chat) return null
    return (this.talk ??= new Conversations({
      local: this.local, session: this.session, newId: uuid,
      post: (path, body) => this.post(path, { ...this.caller(), ...body }),
      who: () => ({ key: this.client.identity.userId ? fingerprint(this.client.identity.userId) : null, verified: !!this.config?.identity?.verified }),
      screen: () => ({ open: !!this.chatPanel, seeing: this.chatPanel?.seeing(), awake: document.visibilityState !== 'hidden' }),
      changed: () => { this.chatPanel?.draw(); this.launchers() },
      arrived: (c) => this.emit('chat_message', { conversation: c.id, unread: c.unread }),
    }))
  }

  say(talk, text, email) { void talk.send(text, email); this.emit('chat_sent', { conversation: talk.current() }) }

  /** `message` is put in the box. `experienceId`: the message being answered, in a conversation of its own. */
  async openChat({ message, experienceId, quiet } = {}) {
    if (!this.config?.enabled || !this.config.chat) return false
    return !!(await this.guard(async () => {
      const [{ showChat }, talk] = await Promise.all([import('./engage/chat.js'), this.chatStore()])
      if (!talk) return false
      if (experienceId) talk.begin(experienceId)
      else if (!talk.current() && talk.list().length === 1) talk.open(talk.list()[0].id)
      if (message) { talk.draft = String(message); this.chatPanel?.close() }
      if (!this.chatPanel) {
        this.center?.close()
        this.chatPanel = showChat({
          theme: this.config.theme || {}, labels: this.labels, chat: () => this.config?.chat, quiet,
          draft: () => talk.draft, keepDraft: (t) => { talk.draft = t; talk.keep() },
          store: { current: () => talk.current(), list: () => talk.list(), messages: () => talk.messages(), more: () => talk.more(), open: (id) => talk.open(id), older: () => talk.older(), begin: () => talk.begin(),
            send: (text, email) => this.say(talk, text, email), again: (id) => void talk.again(id),
            // Asked once, of somebody the site has not named, with their first message.
            wantsEmail: () => !!this.config?.chat?.askEmail && !this.client.identity.userId && !talk.messages().length },
          closed: () => { this.chatPanel = null; if (!this.stopped) keep(this.session, CHAT, null); this.talk?.soon(1000) },
        })
        keep(this.session, CHAT, true)
      } else this.chatPanel.draw()
      talk.soon(0)
      return true
    }))
  }

  launchers() {
    const t = this.config?.theme || {}
    const news = this.config?.enabled && t.notificationLauncher && (this.config.changelog || this.centerItems().length > 0)
    const feedback = this.config?.enabled && t.feedbackLauncher && this.config.feedback
    const chat = this.config?.enabled && this.config.chat?.launcher
    const waiting = chat ? this.talk?.unread() || 0 : 0
    const state = JSON.stringify([!!news, !!feedback, news ? this.unread() : 0, t, !!this.checklist, !!chat, waiting])
    if (state === this.launcherState) return
    this.launcherState = state
    this.guard(async () => {
      if (!news && !feedback && !chat) { this.launcher?.close(); this.launcher = null; return }
      const { showLaunchers } = await import('./engage/center.js')
      if (this.launcherState !== state || this.stopped) return
      this.launcher?.close()
      this.launcher = showLaunchers({ theme: t }, [news && { label: this.labels.announcements, badge: this.unread(), onclick: () => void this.openCenter() },
        feedback && { label: this.labels.feedback, onclick: () => void this.openFeedback() },
        chat && { chat: true, label: this.config.chat.title || this.labels.chat, badge: waiting, onclick: () => void this.openChat() }].filter(Boolean), !!this.checklist)
    })
  }

  async pushClient() {
    const { PushClient } = await import('./engage/push.js')
    return new PushClient({ publicKey: this.config?.push?.publicKey, serviceWorker: this.options.serviceWorker, scope: this.options.serviceWorkerScope, who: fingerprint(this.me()), storage: this.local,
      post: (path, body) => this.post(path, { ...this.caller(), ...body }) })
  }

  // ---- identity ---------------------------------------------------------------------------------------------------

  identityChanged(properties) {
    const { userId } = this.client.identity
    const other = this.who && this.who !== userId      // somebody else, not an anonymous visitor who signed in
    const same = (this.who || null) === (userId || null)
    this.who = userId
    if (!other && userId) {
      const tour = json(this.session, TOUR, null)
      if (tour?.who === `a:${this.client.identity.anonymousId}`) keep(this.session, TOUR, { ...tour, who: this.me() })
      // The visitor who just signed in is the one who saw things before: what they closed stays closed.
      const before = this.seen[fingerprint(`a:${this.client.identity.anonymousId}`)]
      if (before) { this.seen[fingerprint(this.me())] = { ...before, ...this.seen[fingerprint(this.me())] }; keep(this.local, SEEN, this.seen) }
    }
    if (other) {
      this.traits = {}
      this.account = {}
      this.hash = undefined
      keep(this.session, TRAITS, null)
      keep(this.session, TOUR, null)
      this.changed.clear()
      this.live.clear()
      this.queue = []
      this.fired.clear()
      this.doneHere = null
      this.closeAll()
      this.checklist?.view?.close()
      this.checklist = null
    }
    if (this.talk && !same) {
      this.talk.reset()
      this.chatPanel?.draw()
      this.launchers()
      this.talk.soon(300)
    }
    this.generation++
    if (properties) { this.traits = { ...this.traits, ...properties }; this.noteTraits(properties) }
    this.askSoon(50)
  }

  setUser({ userHash, traits, accountId, accountHash, accountTraits } = {}) {
    if (userHash !== undefined) this.hash = userHash || undefined
    if (accountId !== undefined) this.account = { id: accountId || undefined, hash: accountHash, traits: accountTraits }
    else if (accountTraits) this.account.traits = { ...this.account.traits, ...accountTraits }
    if (traits) { this.traits = { ...this.traits, ...traits }; this.noteTraits(traits) }
    this.generation++
    this.askSoon(50)
    this.evaluate()
  }

  // ---- the dashboard's picker and preview ---------------------------------------------------------------------------

  studioWanted() {
    if (this.options.preview === false) return false
    return new URL(location.href).searchParams.has('zl_engage') || (this.session?.getItem('zl_eng_studio') === '1' && !!window.opener)
  }

  async studio() {
    const { startStudio, studioRequested } = await import('./engage/studio.js')
    if (!studioRequested()) return
    this.paused = true                         // only what the dashboard sends appears
    const r = await this.request()
    if (!r.ok || !r.data?.dashboardOrigins || this.stopped) return
    this.undo.push(startStudio({ origins: r.data.dashboardOrigins, labels: this.labels, preview: (experience, theme) => {
      const exp = { id: 'preview', version: 0, state: {}, ...experience }
      const before = this.config
      this.config = { ...before, theme: theme || before?.theme }
      this.closeAll()
      if (exp.kind === 'checklist') {
        let view = null
        void this.guard(async () => { view = (await import('./engage/checklist.js')).showChecklist(exp, { theme: this.config.theme || {}, labels: this.labels, act() {}, complete() {}, dismiss: () => view.close(), toggled() {} }, { open: true }) })
        return { close: () => view?.close() }
      }
      void this.render(exp, { preview: true })
      return { close: () => this.release(this.slotOf(exp), 0) }
    } }))
  }

  close() {
    if (this.stopped) return
    this.closeAll()
    this.stopped = true
    this.checklist?.view?.close()
    this.feedbackForm?.close()
    this.talk?.stop()
    for (const w of this.waits) w.stop()
    for (const t of this.timers) clearTimeout(t)
    for (const t of [this.askTimer, this.ttl, this.second]) clearTimeout(t)
    for (const u of this.undo.splice(0)) u()
    void this.outbox.flush(true)
    this.outbox.close()
    this.listeners.clear()
  }
}

/** What there is without a page (server-side rendering): the same functions, doing nothing. */
function surfaceOf(e) {
  const no = async () => false
  const show = (kinds) => (e ? async (id) => (id ? e.showById(id, kinds) : e.showFirst(kinds)) : no)
  return {
    messaging: { show: show(['message', 'announcement']), list: () => (e ? [...e.live.values()].filter((x) => x.kind === 'message').map((x) => x.id) : []) },
    tours: {
      start: show(['tour']),
      next: () => e?.tour()?.view.next(), previous: () => e?.tour()?.view.previous(), stop: () => e?.tour()?.view.skip(),
      restart: async () => { const t = e?.tour(); return t ? e.showById(t.exp.id, ['tour']) : false },
      isActive: () => !!e?.tour(),
    },
    onboarding: {
      show: show(['checklist']), hide: () => e?.checklist?.view.hide(),
      completeTask: (taskId, checklistId) => { const x = checklistId ? e?.live.get(checklistId) : e?.checklist?.exp; return x ? e.completeTask(x, taskId) : false },
      progress: (id) => (e ? e.progress(id || e.checklist?.exp.id) : { finished: 0, total: 0, percent: 0, complete: false }),
    },
    surveys: { show: show(['survey']) },
    nps: { show: show(['nps']) },
    feedback: { open: async (preset) => (e ? e.openFeedback(preset) : false), submit: async (f) => (e ? e.submitFeedback(f) : { ok: false }) },
    announcements: { open: async () => (e ? e.openCenter('announcements') : false), unread: () => (e ? e.centerItems().filter((i) => !i.state?.read).length : 0) },
    changelog: { open: async () => (e?.config?.changelog ? e.openCenter('changelog') : false), unread: () => e?.config?.changelog?.unread || 0 },
    chat: {
      open: async (preset) => (e ? e.openChat({ message: preset?.message }) : false), close: () => e?.chatPanel?.close(), isOpen: () => !!e?.chatPanel, unread: () => e?.talk?.unread() || 0,
    },
    push: {
      requestPermission: async () => (e ? (await e.pushClient()).request() : { status: 'unsupported' }),
      unsubscribe: async () => (e ? (await e.pushClient()).unsubscribe() : { status: 'unsupported' }),
      status: async () => (e ? (await e.pushClient()).status() : 'unsupported'),
    },
    setUser: (u) => e?.setUser(u),
    refresh: () => { e?.askSoon(0, true) },
    pause: () => { if (e) e.paused = true },
    resume: () => { if (e) { e.paused = false; e.pump(); e.evaluate() } },
    on: (type, fn) => {
      if (!e) return () => {}
      if (!e.listeners.has(type)) e.listeners.set(type, new Set())
      e.listeners.get(type).add(fn)
      return () => e.listeners.get(type)?.delete(fn)
    },
    close: () => e?.close(),
  }
}

Engage.prototype.showFirst = async function (kinds) {
  const exp = [...this.live.values()].filter((x) => kinds.includes(x.kind)).sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100))[0]
  return exp ? this.showById(exp.id, kinds) : false
}

/**
 * Adds Engage to a client. Calling it again, or for a second client with the same key, returns the one that is running.
 * @param {import('./index').ZipLoggerBrowser} client
 * @param {import('./engage').EngageOptions} [options]
 * @returns {import('./engage').EngageClient}
 */
export function attachEngage(client, options = {}) {
  if (client.engage) return client.engage
  if (!HAS_WINDOW) return surfaceOf(null)
  const running = (window.__ziploggerEngage ??= new Map())
  if (running.has(client._apiKey)) return (client.engage = running.get(client._apiKey))
  const e = new Engage(client, options)
  const api = surfaceOf(e)
  const close = api.close
  api.close = () => { close(); running.delete(client._apiKey); if (client.engage === api) client.engage = undefined }
  client.engage = api
  running.set(client._apiKey, api)
  client._detach.push(api.close)
  const begin = () => e.guard(() => e.start())
  if (document.body) begin(); else document.addEventListener('DOMContentLoaded', begin, { once: true })
  return api
}
