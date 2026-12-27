// A stand-in for ZipLogger that speaks what the chat needs of docs/engage/API_REFERENCE.md, for the tests of the sample app.
//   node server.mjs [port]        15960, which the emulator reaches as 10.0.2.2:15960
// It keeps everything in memory. `/_test/…` is the other side of it: what the team answers, what is broken, and what was asked.
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

export const SECRET = 'only-for-these-tests'
export const sign = (userId) => createHmac('sha256', SECRET).update(userId).digest('hex')

const fresh = () => ({
  mode: 'ok',                       // ok | offline (hangs up) | 503
  push: true, enabled: true, theme: {}, delayMs: 0,
  chat: { title: 'Acme Support', teamName: 'Acme', greeting: 'Hi! How can we help?', replyTime: 'We answer within a day', askEmail: false },
  conversations: new Map(), devices: new Map(), calls: [],
})

export function start(port = 15960) {
  let s = fresh()
  const view = (c) => {
    const last = c.messages.at(-1)
    return { id: c.id, status: 'open', unread: c.messages.filter((m) => m.from === 'team' && m.n > c.seen).length, lastFrom: last?.from, preview: last?.text.slice(0, 120) || '', lastMessageAt: last?.at }
  }
  const add = (c, from, text, more = {}) => { const m = { n: (c.messages.at(-1)?.n || 0) + 1, id: `t-${c.id.slice(0, 8)}-${c.messages.length}`, from, text, at: new Date().toISOString(), ...more }; c.messages.push(m); return m }
  const refuse = (status, code, headers) => ({ status, body: { error: code, code }, headers })

  function chat(what, b) {
    if (!s.enabled || !s.chat) return refuse(403, 'module_disabled')
    if (!/^[a-zA-Z0-9-]{32,128}$/.test(b.token || '')) return refuse(400, 'invalid_token')
    const verified = !!b.userId && b.userHash === sign(b.userId)
    const mine = (c) => (c.token === b.token && (!c.userId || c.userId === b.userId)) || (verified && c.verified && c.userId === b.userId)
    if (b.earlier && b.userId) for (const c of s.conversations.values()) if (c.token === b.earlier && !c.userId) Object.assign(c, { token: b.token, userId: b.userId, verified })
    if (what === 'conversations') return { body: { conversations: [...s.conversations.values()].filter(mine).map(view).sort((x, y) => Date.parse(y.lastMessageAt) - Date.parse(x.lastMessageAt)).slice(0, 20) } }
    let c = s.conversations.get(b.conversation)
    if (c && !mine(c)) c = undefined
    if (what === 'thread') {
      if (!c) return refuse(404, 'unknown_conversation')
      const all = c.messages
      const page = b.after !== undefined ? all.filter((m) => m.n > b.after).slice(0, 50) : (b.before !== undefined ? all.filter((m) => m.n < b.before) : all).slice(-50)
      if (b.read && page.length) c.seen = Math.max(c.seen, page.at(-1).n)
      return { body: { conversation: view(c), messages: page, more: page.length > 0 && (b.after !== undefined ? page.at(-1).n < all.at(-1).n : page[0].n > 1) } }
    }
    if (typeof b.message !== 'string' || !b.message.trim()) return refuse(400, 'empty')
    if (b.message.length > 5000) return refuse(400, 'too_long')
    if (!c) {
      if (!b.start || s.conversations.has(b.conversation)) return refuse(404, 'unknown_conversation')
      c = { id: b.conversation, token: b.token, userId: b.userId, verified, email: b.email, seen: 0, messages: [] }
      s.conversations.set(c.id, c)
    }
    if (b.userId && !c.userId) Object.assign(c, { userId: b.userId, verified })
    const m = c.messages.find((x) => x.id === b.id) || add(c, 'visitor', b.message, { id: b.id })
    return { body: { conversation: view(c), message: m } }
  }

  function engage(path, b) {
    if (path === 'bootstrap') {
      const verified = !!b.userId && b.userHash === sign(b.userId)
      return { body: { enabled: s.enabled, ttlSeconds: 300, identity: { userId: b.userId, verified }, modules: ['chat'], experiences: [], theme: s.theme, ...(s.chat ? { chat: s.chat } : {}) } }
    }
    if (path === 'push/subscriptions') { if (!s.push) return refuse(403, 'module_disabled'); s.devices.set(b.endpoint, { userId: b.userId ?? null, chatToken: b.chatToken ?? null, language: b.language }); return { body: { status: 'active' } } }
    if (path === 'push/unsubscribe') { s.devices.delete(b.endpoint); return { body: { status: 'unsubscribed' } } }
    const [, what] = /^chat\/(conversations|thread|messages)$/.exec(path) || []
    return what ? chat(what, b) : refuse(404, 'not_found')
  }

  const latest = () => [...s.conversations.values()].at(-1)
  const test = {
    reset: (b) => { s = { ...fresh(), ...b, chat: b.chat === null ? null : { ...fresh().chat, ...b.chat } }; return {} },
    set: (b) => { Object.assign(s, { ...b, chat: b.chat === null ? null : { ...s.chat, ...b.chat } }); return {} },
    answer: (b) => add(b.conversation ? s.conversations.get(b.conversation) : latest(), 'team', b.text, b.name ? { name: b.name } : {}),
    delete: (b) => { s.conversations.delete(b.conversation); return {} },
    /** A long history: `count` messages, one a minute, both sides. */
    fill: (b) => {
      const c = b.conversation ? s.conversations.get(b.conversation) : latest()
      const from = Date.now() - b.count * 60_000
      c.messages = Array.from({ length: b.count }, (_, i) => ({ n: i + 1, id: `f-${i + 1}`, from: i % 3 ? 'team' : 'visitor', text: `Message number ${i + 1}${i % 7 ? '' : '. This one is longer, so that not every line is as high as the one before it, and it goes on for a while.'}`, at: new Date(from + i * 60_000).toISOString() }))
      c.seen = b.count
      return {}
    },
    state: () => ({ calls: s.calls, devices: [...s.devices].map(([endpoint, d]) => ({ endpoint, ...d })), conversations: [...s.conversations.values()] }),
  }

  const server = createServer((req, res) => {
    const say = (status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)) }
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let b
      try { b = JSON.parse(Buffer.concat(chunks).toString() || '{}') } catch { say(400, { code: 'invalid_body' }); return }
      const url = new URL(req.url, 'http://x')
      if (url.pathname.startsWith('/_test/')) { const f = test[url.pathname.slice(7)]; if (!f) say(404, {}); else say(200, f(b), { Connection: 'close' }); return }
      if (s.mode === 'offline') { req.socket.destroy(); return }
      const path = url.pathname.replace('/engage/v1/', '')
      const r = s.mode === '503' ? refuse(503, 'try_again') : req.headers['x-api-key'] !== 'zk_sample' ? refuse(401, 'invalid_key') : engage(path, b)
      s.calls.push({ at: Date.now(), path, status: r.status || 200, body: b, agent: req.headers['user-agent'] })
      setTimeout(() => say(r.status || 200, r.body, r.headers), s.delayMs)
    })
  })
  return new Promise((done) => server.listen(port, '127.0.0.1', () => done(server)))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) { const port = Number(process.argv[2]) || 15960; await start(port); console.log(`http://127.0.0.1:${port}`) }
