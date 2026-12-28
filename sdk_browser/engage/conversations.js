// What the chat knows and says to ZipLogger, without anything on the screen: the conversations of this visitor, what is
// still being sent, and when to look for answers. The panel is chat.js.
//
// A conversation is read back with a secret this browser made, never with a user id: that is only what a page claims.
const TOKENS = 'zl_eng_chat'
const TAB = 'zl_eng_chat_tab'
const KEPT_USERS = 5
const DAY = 86_400_000
const RETRY_MS = [2_000, 6_000]

const read = (storage, key) => { try { return JSON.parse(storage?.getItem(key) || 'null') || {} } catch { return {} } }
const write = (storage, key, value) => { try { storage?.setItem(key, JSON.stringify(value)); return true } catch { return false } }

// By its place: Safari before 15.4 cannot count from the end.
const newestOf = (messages) => messages?.[messages.length - 1]?.n

export class Conversations {
  /**
   * @param {object} o
   * @param {(path: string, body: object) => Promise<{ ok: boolean, status: number, data?: any, retryAfterMs?: number }>} o.post
   * @param {() => { key: string | null, verified: boolean }} o.who a short name for the signed-in user, null when nobody is
   * @param {() => { open: boolean, seeing: string | null | false, awake: boolean }} o.screen whether the panel is open, which conversation is in it, and whether the page is in view
   */
  constructor({ local, session, post, who, screen, newId, changed = () => {}, arrived = () => {}, now = Date.now, later = (ms, fn) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t) }) {
    Object.assign(this, { local, session, post, who, screen, newId, changed, arrived, now, later, cancel })
    this.memory = {}
    this.failures = 0
    this.delivered = 0
    this.reset()
  }

  /** Whoever is there now has other conversations. */
  reset() {
    this.generation = (this.generation || 0) + 1
    this.cancel(this.timer)
    this.rows = []
    this.threads = new Map()
    this.listed = false
    this.sending = null
    const mine = read(this.session, TAB)
    // Also the visitor who had no name until now: what they have open, and are writing, stays.
    const same = mine.who === this.who().key || mine.who === null
    this.at = same ? mine.at || null : null
    this.draft = same ? mine.draft || '' : ''
    // Written just before the page was left. It has its id already, so sending it again is not a second message.
    this.unsent = same ? (mine.unsent || []).map((m) => ({ ...m, state: 'sending', tries: 0 })) : []
    // From now on it is theirs, before anything is sent: whoever comes after them on this tab does not get it.
    if (mine.who === null && this.who().key) { this.secret(false); this.keep() }
  }

  keep() { write(this.session, TAB, { who: this.who().key, at: this.at, draft: this.draft, unsent: this.unsent }) }

  // ---- the secret ---------------------------------------------------------------------------------------------------

  tokens() { return { ...this.memory, ...read(this.local, TOKENS) } }
  saveTokens(all) {
    const names = Object.keys(all).filter((k) => k !== '')
    while (names.length > KEPT_USERS) delete all[names.shift()]
    this.memory = all
    write(this.local, TOKENS, all)
  }

  /** The secret of whoever is there, made when it is needed. What was written before signing in comes along (`earlier`). */
  secret(make) {
    const all = this.tokens()
    const key = this.who().key || ''
    if (!all[key] && key && all['']) { all[key] = all['']; delete all['']; this.saveTokens(all) }
    if (!all[key]) {
      if (!make) return null
      all[key] = (this.newId() + this.newId()).replace(/[^a-z0-9]/gi, '')
      this.saveTokens(all)
    }
    return { token: all[key], earlier: key && all[''] ? all[''] : undefined }
  }

  /** Whether there can be anything to read: a visitor who never wrote costs no request. */
  known() { return !!this.secret(false) || this.who().verified }

  async ask(path, body) {
    const secret = this.secret(true)
    const r = await this.post(`/engage/v1/chat/${path}`, { ...body, ...secret })
    // The connection went away in the middle of the answer.
    if (r.ok && !r.data) return { ok: false, status: 0 }
    if (r.ok && secret.earlier) { const all = this.tokens(); if (all[''] === secret.earlier) { delete all['']; this.saveTokens(all) } }
    return r
  }

  // ---- what the panel shows -------------------------------------------------------------------------------------------

  list() { return this.rows }
  unread() { return this.rows.reduce((n, c) => n + (c.unread || 0), 0) }
  current() { return this.at }
  more() { return !!this.threads.get(this.at)?.more }
  messages() { return [...(this.threads.get(this.at)?.messages || []), ...this.unsent.filter((m) => m.conversation === this.at).map((m) => ({ id: m.id, from: 'visitor', text: m.text, at: m.at, state: m.state }))] }

  open(id) { this.at = id; this.keep(); this.soon(0) }
  /** A new one. ZipLogger hears of it with the first message. */
  begin(experienceId) { this.at = null; this.about = experienceId; this.keep(); this.changed() }

  send(text, email, experienceId = this.about) {
    if (!this.at) this.at = this.newId()
    const fresh = !this.rows.some((c) => c.id === this.at) && !this.unsent.some((m) => m.conversation === this.at)
    this.unsent.push({ id: this.newId(), conversation: this.at, text, email, experienceId: fresh ? experienceId : undefined, at: new Date(this.now()).toISOString(), state: 'sending', tries: 0 })
    this.about = undefined
    this.draft = ''
    this.keep()
    this.changed()
    return this.flush()
  }

  again(id) {
    const m = this.unsent.find((x) => x.id === id)
    if (!m) return undefined
    Object.assign(m, { state: 'sending', tries: 0 })
    this.changed()
    return this.flush()
  }

  /** One after the other, so they arrive in the order they were written. */
  flush() {
    if (!this.sending) {
      const mine = this.deliver(this.generation).finally(() => {
        if (this.sending !== mine) return      // somebody else is there now, with their own
        this.sending = null
        if (this.unsent.some((m) => m.state === 'sending')) void this.flush()
      })
      this.sending = mine
    }
    return this.sending
  }

  async deliver(generation) {
    for (;;) {
      const m = this.unsent.find((x) => x.state === 'sending')
      if (!m) return
      const start = !this.rows.some((c) => c.id === m.conversation)
      const r = await this.ask('messages', { conversation: m.conversation, start, id: m.id, message: m.text, email: m.email, experienceId: start ? m.experienceId : undefined })
      if (generation !== this.generation) return
      if (r.ok) {
        this.delivered++
        this.unsent = this.unsent.filter((x) => x !== m)
        this.note(r.data.conversation)
        // Of a new one, the first page is read as a whole: the campaign it answers stands before it.
        if (this.threads.has(m.conversation)) this.merge(m.conversation, [r.data.message])
        else this.threads.set(m.conversation, { messages: [r.data.message], more: false })
        this.failures = 0
        this.keep()
        this.changed()
        this.soon(500)
        continue
      }
      // Its answer was lost, and a look at the thread found it there.
      if (!this.unsent.includes(m)) continue
      // Deleted by the team, or full: what the visitor wrote starts a new one.
      if ((r.status === 404 || r.status === 409) && !m.moved) {
        const [old, next] = [m.conversation, this.newId()]
        for (const x of this.unsent) if (x.conversation === old) Object.assign(x, { conversation: next, moved: true })
        if (r.status === 404) this.forget(old)
        if (this.at === old || this.at === null) this.at = next
        this.keep()
        this.changed()
        continue
      }
      const passing = r.status === 0 || r.status >= 500 || (r.status === 429 && r.retryAfterMs <= 10_000)
      if (passing && m.tries < RETRY_MS.length) {
        await new Promise((done) => this.later(Math.max(RETRY_MS[m.tries++], r.retryAfterMs || 0), done))
        if (generation !== this.generation) return
        continue
      }
      // The ones after it would arrive without it: they wait for the visitor too.
      for (const x of this.unsent) if (x.conversation === m.conversation) x.state = 'failed'
      this.keep()
      this.changed()
    }
  }

  // ---- looking for answers ----------------------------------------------------------------------------------------------

  note(c) {
    const had = this.rows.find((x) => x.id === c.id)
    this.rows = [c, ...this.rows.filter((x) => x.id !== c.id)].sort((a, b) => Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt))
    if (had && c.unread > (had.unread || 0)) this.arrived(c)
  }

  forget(id) { this.rows = this.rows.filter((c) => c.id !== id); this.threads.delete(id); if (this.at === id) { this.at = null; this.keep() } }

  merge(id, messages) {
    const t = this.threads.get(id) || { messages: [], more: false }
    const have = new Set(t.messages.map((m) => m.id))
    const fresh = messages.filter((m) => !have.has(m.id))
    // Its own answer is late or lost, but there it is: not shown twice, and not sent again on the next page.
    const there = new Set(messages.map((m) => m.id))
    if (this.unsent.some((m) => there.has(m.id))) { this.unsent = this.unsent.filter((m) => !there.has(m.id)); this.keep() }
    if (fresh.length) t.messages = [...t.messages, ...fresh].sort((a, b) => a.n - b.n)
    this.threads.set(id, t)
    return fresh
  }

  soon(ms) { this.cancel(this.timer); this.timer = this.later(ms, () => void this.look()) }

  /** How long until the next look; null = not before something happens. */
  pause() {
    const { open, awake } = this.screen()
    if (!awake || !this.known()) return null
    if (this.failures) return Math.min(300_000, 5_000 * 2 ** (this.failures - 1))
    if (open) return this.at ? 4_000 : 10_000
    const last = this.rows.length ? this.now() - Date.parse(this.rows[0].lastMessageAt) : Infinity
    return last < DAY / 24 ? 30_000 : last < 14 * DAY ? 120_000 : null
  }

  async look() {
    if (this.looking) { this.lookAgain = true; return }
    this.looking = true
    const generation = this.generation
    let r = { ok: false, status: 0 }
    try { r = await this.once(generation) } finally { this.looking = false }
    if (this.stopped) return
    // Somebody else is there now, and this answer was not for them.
    if (generation !== this.generation) { this.lookAgain = false; this.soon(0); return }
    this.failures = r.ok ? 0 : this.failures + 1
    const wait = this.lookAgain ? 0 : this.pause()
    this.lookAgain = false
    if (wait === null) return
    // Refused for good (switched off, a key that ended): not every few seconds.
    this.soon(r.ok ? wait : Math.max(wait, r.retryAfterMs || 0, r.status >= 400 && r.status < 500 && r.status !== 429 ? 900_000 : 0))
  }

  async once(generation) {
    let r = { ok: true }
    if (this.known() && this.screen().awake) {
      const { open, seeing } = this.screen()
      // The list while the panel is closed, and now and then for the other conversations; the thread while it is read.
      if (!open || !seeing || !this.listed || this.now() - this.listedAt > 30_000) r = await this.lookAtList(generation)
      if (r.ok && generation === this.generation && open && seeing && this.rows.some((c) => c.id === seeing)) r = await this.lookAtThread(seeing, generation)
    }
    return r
  }

  async lookAtList(generation) {
    const { delivered } = this
    const r = await this.ask('conversations', {})
    if (!r.ok || generation !== this.generation) return r
    // Something was sent meanwhile, and a conversation it started may be missing here.
    if (delivered !== this.delivered) { this.lookAgain = true; return r }
    const before = new Map(this.rows.map((c) => [c.id, c.unread]))
    this.rows = r.data.conversations
    for (const c of this.rows) if ((this.listed || before.has(c.id)) && c.unread > (before.get(c.id) || 0)) this.arrived(c)
    this.listed = true
    this.listedAt = this.now()
    if (this.at && !this.rows.some((c) => c.id === this.at) && !this.unsent.some((m) => m.conversation === this.at)) this.forget(this.at)
    this.changed()
    return r
  }

  async lookAtThread(id, generation, before) {
    const t = this.threads.get(id)
    // Up to where nothing is missing. Not the last message: the visitor's own may have come after an answer nobody fetched yet.
    const whole = t?.read === undefined
    const after = before || whole ? undefined : t.read
    const r = await this.ask('thread', { conversation: id, after, before, read: !before })
    if (generation !== this.generation) return r
    if (r.status === 404) { this.forget(id); this.changed(); return { ok: true } }
    if (!r.ok) return r
    const unread = this.rows.find((c) => c.id === id)?.unread || 0
    const newest = t?.read ?? newestOf(t?.messages)
    const fresh = this.merge(id, r.data.messages)
    const now = this.threads.get(id)
    if (!before) now.read = Math.max(now.read || 0, newestOf(r.data.messages) || 0)
    if (before || whole) now.more = r.data.more
    this.rows = this.rows.map((c) => (c.id === id ? r.data.conversation : c))
    // What the list called unread was told of already; what was there before this page opened is not news.
    if (t && !before && !unread && fresh.some((m) => m.from === 'team' && m.n > newest)) this.arrived(r.data.conversation)
    if (fresh.length || unread) this.changed()
    // More than one page arrived since.
    return after !== undefined && r.data.more ? this.lookAtThread(id, generation) : r
  }

  async older() {
    const first = this.threads.get(this.at)?.messages[0]?.n
    if (first) await this.lookAtThread(this.at, this.generation, first)
    this.changed()
  }

  stop() { this.stopped = true; this.generation++; this.cancel(this.timer) }
}
