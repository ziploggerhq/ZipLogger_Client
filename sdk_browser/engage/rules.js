// Engage's decisions that need no page: which addresses are safe, does a page or an event match, may something appear
// again, which question comes next, and a small Markdown reader. The server decides who gets what; this only decides when.

const DAY = 86_400_000

// ---- addresses ----------------------------------------------------------------------------------------------------

const clean = (url) => typeof url === 'string' && url.length > 0 && url.length <= 2048 && !/[\u0000-\u001f\u007f\\]/.test(url)
const isPath = (url) => url[0] === '/' && url[1] !== '/'
function parse(url) { try { return new URL(url) } catch { return null } }

/** An address a visitor may be sent to, or null: a path on this site, http(s) or mailto. Never javascript: or data:. */
export function safeLink(url) {
  if (!clean(url)) return null
  if (isPath(url)) return url
  const u = parse(url)
  if (!u) return null
  if (u.protocol === 'mailto:') return u.href
  return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u.href : null
}

/** An https address of an image or video file, or null. */
export function safeMedia(url) {
  const u = clean(url) ? parse(url) : null
  return u && u.protocol === 'https:' ? u.href : null
}

/** How to show a video: { file } or { embed } on the provider's cookie-less player, or null. */
export function videoOf(url) {
  const href = safeMedia(url)
  if (!href) return null
  const u = new URL(href)
  if (/\.(mp4|webm)$/i.test(u.pathname)) return { file: href }
  let id = null
  if (/^(www\.)?youtube(-nocookie)?\.com$/.test(u.hostname)) id = u.searchParams.get('v') || (/^\/(?:embed|shorts)\/([^/]+)/.exec(u.pathname) || [])[1]
  else if (u.hostname === 'youtu.be') id = u.pathname.slice(1)
  if (id) return /^[\w-]{6,20}$/.test(id) ? { embed: `https://www.youtube-nocookie.com/embed/${id}` } : null
  if (/(^|\.)vimeo\.com$/.test(u.hostname)) {
    const v = /\/(\d{5,12})(?:$|\/)/.exec(u.pathname)
    return v ? { embed: `https://player.vimeo.com/video/${v[1]}?dnt=1` } : null
  }
  return null
}

// ---- pages and events ---------------------------------------------------------------------------------------------

function glob(pattern, value) {
  // Built from escaped parts, so a pattern can only ever mean "anything" (*) or itself.
  const parts = pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`^${parts.join('.*')}$`, 'i').test(value)
}

export function pageMatches(rule, href) {
  const u = parse(href)
  if (!u || !rule || !rule.value) return false
  const whole = rule.value.includes('://')
  const value = rule.value.toLowerCase()
  const target = whole ? u.href : u.pathname + u.search
  const t = target.toLowerCase()
  switch (rule.op) {
    case 'equals': {
      const bare = (whole ? u.origin + u.pathname : u.pathname).toLowerCase()
      const trim = (s) => s.length > 1 ? s.replace(/\/$/, '') : s
      return t === value || trim(bare) === trim(value)
    }
    case 'starts_with': return t.startsWith(value)
    case 'glob': return glob(rule.value, target) || glob(rule.value, whole ? u.origin + u.pathname : u.pathname)
    default: return t.includes(value)
  }
}

/** Whether an experience's page conditions hold on this address. */
export function onPage(trigger, href) {
  const only = (trigger && trigger.pages) || []
  const except = (trigger && trigger.excludePages) || []
  return (only.length === 0 || only.some((p) => pageMatches(p, href))) && !except.some((p) => pageMatches(p, href))
}

export function propertyMatches(rule, properties) {
  const raw = properties ? properties[rule.property] : undefined
  const has = raw !== undefined && raw !== null && raw !== ''
  if (rule.op === 'exists') return has
  const have = String(raw ?? '').toLowerCase()
  const want = String(rule.value ?? '').toLowerCase()
  if (rule.op === 'neq') return have !== want
  if (!has) return false
  if (rule.op === 'contains') return have.includes(want)
  if (rule.op === 'eq') return have === want
  const [a, b] = [Number(raw), Number(rule.value)]
  if (Number.isNaN(a) || Number.isNaN(b)) return false
  return rule.op === 'gt' ? a > b : rule.op === 'gte' ? a >= b : rule.op === 'lt' ? a < b : a <= b
}

/** An event's name the way the server stores it, so that "Order Placed" and "order_placed" are the same event here too. */
export const eventName = (name) => String(name ?? '').trim().toLowerCase().replace(/[ \t-]/g, '_').replace(/[^a-z0-9_.:$]/g, '')
  .replace(/_+/g, '_').slice(0, 120).replace(/^_|_$/g, '')

export const eventMatches = (trigger, name, properties) =>
  trigger.type === 'event' && eventName(name) !== '' && eventName(trigger.event) === eventName(name)
  && (trigger.properties || []).every((p) => propertyMatches(p, properties))

// ---- how often ----------------------------------------------------------------------------------------------------

/**
 * May it appear (again)? The server applies the same rules before delivering it; this covers what happened since, in
 * this browser: a second tab, or a page left before the report was sent. `seen` is what this browser remembers.
 */
export function mayShow(experience, seen, sessionId, now = Date.now()) {
  const f = experience.frequency || {}
  const s = seen
  if (!s) return true
  const stops = []
  if (s.completed) stops.push(s.completed)
  if (f.stopOnDismiss !== false && s.dismissed) stops.push(s.dismissed)
  const byClick = f.stopOnClick ?? (experience.kind === 'message' || experience.kind === 'announcement')
  if (byClick && s.clicked) stops.push(s.clicked)
  if ((f.mode || 'once') === 'once' && s.last) stops.push(s.last)
  if (stops.length) return !!f.repeatAfterDays && now - Math.max(...stops) >= f.repeatAfterDays * DAY
  if (f.mode === 'session' && sessionId && s.session === sessionId) return false
  if (f.maxImpressions && Math.max(s.count || 0, experience.state?.impressions || 0) >= f.maxImpressions) return false
  return !(f.cooldownHours && s.last && now - s.last < f.cooldownHours * 3_600_000)
}

// ---- surveys ------------------------------------------------------------------------------------------------------

function holds(condition, answer) {
  const none = answer === undefined || answer === null || answer === '' || (Array.isArray(answer) && answer.length === 0)
  if (none) return condition.op === 'not_answered' || condition.op === 'neq'
  const values = (Array.isArray(answer) ? answer : [answer]).map((v) => String(v).toLowerCase())
  const want = String(condition.value ?? '').toLowerCase()
  switch (condition.op) {
    case 'answered': return true
    case 'not_answered': return false
    case 'neq': return !values.includes(want)
    case 'contains': return values.some((v) => v.includes(want))
    case 'gte': return Number(values[0]) >= Number(want)
    case 'lte': return Number(values[0]) <= Number(want)
    default: return values.includes(want)
  }
}

/** The questions that apply given the answers so far. An answer to a question that no longer applies counts as none. */
export function askedQuestions(questions, answers) {
  const kept = {}
  const asked = []
  for (const q of questions) {
    if (!(q.showIf || []).every((c) => holds(c, kept[c.questionId]))) continue
    asked.push(q)
    if (answers[q.id] !== undefined) kept[q.id] = answers[q.id]
  }
  return asked
}

/** What is wrong with an answer: 'required', 'invalid', or null. */
export function answerProblem(q, value) {
  const none = value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0)
  if (none) return q.required ? 'required' : null
  if (q.type === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value).trim()) ? null : 'invalid'
  if (q.type === 'number') {
    const n = Number(value)
    return Number.isNaN(n) || (q.min != null && n < q.min) || (q.max != null && n > q.max) ? 'invalid' : null
  }
  return null
}

// ---- text ---------------------------------------------------------------------------------------------------------

/**
 * Reads the Markdown subset authors can use into a tree of plain objects: paragraphs, headings, lists, bold, italic,
 * code, links and https images. There is no HTML in it: a "<" is a "<".
 */
export function parseMarkdown(text) {
  const blocks = []
  let list = null
  let paragraph = null
  const end = () => { list = null; paragraph = null }
  for (const line of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    const heading = /^(#{1,3})\s+(.+)$/.exec(line)
    const item = /^\s*(?:([-*])|(\d{1,3})[.)])\s+(.+)$/.exec(line)
    if (!line.trim()) end()
    else if (heading) { end(); blocks.push({ type: 'heading', level: heading[1].length, children: inline(heading[2]) }) }
    else if (item) {
      const ordered = !!item[2]
      if (!list || list.ordered !== ordered) { end(); list = { type: 'list', ordered, items: [] }; blocks.push(list) }
      list.items.push(inline(item[3]))
    } else {
      if (!paragraph) { end(); paragraph = { type: 'paragraph', children: [] }; blocks.push(paragraph) }
      if (paragraph.children.length) paragraph.children.push({ type: 'break' })
      paragraph.children.push(...inline(line))
    }
  }
  return blocks
}

/** The blocks as chat bubbles: every paragraph is one. A heading goes with what follows it, a list with what comes before it. */
export function bubblesOf(text) {
  const out = []
  let last = null
  for (const block of parseMarkdown(text)) {
    if (out.length && (block.type === 'list' || last === 'heading')) out[out.length - 1].push(block); else out.push([block])
    last = block.type
  }
  return out
}

// The character before *these* and _these_ is part of the match: Safari before 16.4 cannot read a lookbehind, nor any file with one.
const INLINE = /`([^`]+)`|!\[([^\]]*)\]\(\s*([^)\s]+)\s*\)|\[([^\]]+)\]\(\s*([^)\s]+)\s*\)|\*\*(.+?)\*\*|(^|[^\w*])\*([^*\s](?:[^*]*[^*\s])?)\*(?!\w)|(^|\W)_([^_\s](?:[^_]*[^_\s])?)_(?!\w)/

function inline(text, depth = 0) {
  const out = []
  let rest = text
  while (rest) {
    const m = depth < 4 ? INLINE.exec(rest) : null
    if (!m) { out.push({ type: 'text', text: rest }); break }
    const before = rest.slice(0, m.index) + (m[7] || m[9] || '')
    if (before) out.push({ type: 'text', text: before })
    if (m[1] !== undefined) out.push({ type: 'code', text: m[1] })
    else if (m[3] !== undefined) {
      const src = safeMedia(m[3])
      out.push(src ? { type: 'image', src, alt: m[2] } : { type: 'text', text: m[2] })
    } else if (m[5] !== undefined) {
      const href = safeLink(m[5])
      out.push(href ? { type: 'link', href, children: inline(m[4], depth + 1) } : { type: 'text', text: m[4] })
    } else if (m[6] !== undefined) out.push({ type: 'bold', children: inline(m[6], depth + 1) })
    else out.push({ type: 'italic', children: inline(m[8] ?? m[10], depth + 1) })
    rest = rest.slice(m.index + m[0].length)
  }
  return out
}

/** Plain text with the addresses in it as links: [{ text, href? }]. For what people write, where nothing else is markup. */
export function linked(text) {
  const parts = []
  let at = 0
  for (const m of String(text ?? '').matchAll(/https?:\/\/[^\s<>"]{3,2000}/gi)) {
    // The full stop after an address ends the sentence, and a bracket closes what was opened before it.
    let url = m[0].replace(/[.,;:!?'*]+$/, '')
    if (url.endsWith(')') && !url.includes('(')) url = url.replace(/[).,;:!?]+$/, '')
    const href = safeLink(url)
    if (!href) continue
    if (m.index > at) parts.push({ text: text.slice(at, m.index) })
    parts.push({ text: url, href })
    at = m.index + url.length
  }
  if (at < String(text ?? '').length) parts.push({ text: String(text).slice(at) })
  return parts
}
