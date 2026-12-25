// What Engage has to tell the server, kept until the server has it: in localStorage, so it survives the page being left
// and the network being away. The server recognises ids it already has, so sending something twice is harmless.

const KEY = 'zl_eng_q'
const MAX_ITEMS = 200
const MAX_AGE = 7 * 86_400_000
const BATCH = 50

export class Outbox {
  /** @param {{ send: (path: string, body: any, keepalive: boolean) => Promise<{ ok: boolean, status: number, retryAfterMs?: number }>, storage?: any, onDropped?: (item: any, status: number) => void }} o */
  constructor({ send, storage, onDropped, delayMs = 1500 }) {
    this._send = send
    this._storage = storage
    this._onDropped = onDropped
    this._delay = delayMs
    this._memory = []
    this._timer = null
    this._sending = null
    this._failures = 0
    this._closed = false
    this._full = false
  }

  _read() {
    try {
      if (this._full) return this._memory
      const raw = this._storage?.getItem(KEY)
      if (raw === undefined) return this._memory
      const items = JSON.parse(raw || '[]')
      const oldest = Date.now() - MAX_AGE
      return Array.isArray(items) ? items.filter((i) => i && i.at > oldest) : []
    } catch { return this._memory }
  }

  _write(items) {
    this._memory = items
    try {
      if (!this._storage) return
      if (items.length) this._storage.setItem(KEY, JSON.stringify(items))
      else this._storage.removeItem(KEY)
      this._full = false
    } catch { this._full = true /* or blocked: memory has it for this page */ }
  }

  get size() { return this._read().length }

  /** Keep `item` ({ id, kind: 'event' | 'response', who, body }) until it is delivered. A later response replaces an earlier one with its id. */
  add(item) {
    const items = this._read().filter((i) => i.id !== item.id)
    items.push({ ...item, at: Date.now(), rev: Math.random() })
    this._write(items.slice(-MAX_ITEMS))
    this.schedule(item.kind === 'response' ? 0 : this._delay)
  }

  schedule(delay) {
    if (this._closed) return
    if (this._timer !== null) {
      if (delay >= this._due - Date.now()) return
      clearTimeout(this._timer)
    }
    this._due = Date.now() + delay
    this._timer = setTimeout(() => { this._timer = null; void this.flush() }, delay)
    this._timer?.unref?.()
  }

  /** Sends everything. With `keepalive` (the page is being left) one attempt is made for what there is; the rest stays for the next page. */
  flush(keepalive = false) {
    if (keepalive) return this._drain(true)
    this._sending ??= this._drain(false).finally(() => { this._sending = null })
    return this._sending
  }

  async _drain(keepalive) {
    for (;;) {
      const items = this._read()
      if (items.length === 0) { this._failures = 0; return }
      const first = items[0]
      const who = JSON.stringify(first.who)
      const batch = first.kind === 'event' ? items.filter((i) => i.kind === 'event' && JSON.stringify(i.who) === who).slice(0, BATCH) : [first]
      const [path, body] = first.kind === 'event'
        ? ['/engage/v1/events', { ...first.who, events: batch.map((i) => i.body) }]
        : ['/engage/v1/responses', { ...first.who, ...first.body }]
      let result
      try { result = await this._send(path, body, keepalive) } catch { result = { ok: false, status: 0 } }
      const again = !result.ok && (result.status === 0 || result.status === 408 || result.status === 429 || result.status >= 500)
      if (again) {
        this._failures++
        if (!keepalive) this.schedule(Math.min(Math.max(result.retryAfterMs ?? 0, 2000 * 2 ** Math.min(this._failures, 7)), 300_000))
        return
      }
      // Read again: another tab, or this page, may have added to it meanwhile.
      const done = new Map(batch.map((i) => [i.id, i.rev]))
      this._write(this._read().filter((i) => done.get(i.id) !== i.rev))
      if (!result.ok) for (const i of batch) this._onDropped?.(i, result.status)
      this._failures = 0
      if (keepalive) return
    }
  }

  close() {
    this._closed = true
    if (this._timer !== null) clearTimeout(this._timer)
    this._timer = null
  }
}
