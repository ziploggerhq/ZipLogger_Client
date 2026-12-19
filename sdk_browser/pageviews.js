/**
 * Page views (docs: Traffic): one `page_view` event when the page loads and one for every later page of a
 * single-page app (History API pushes and replacements that change the path, back/forward, and hash routes when
 * asked for), each carrying where the visitor came from.
 *
 * What is sent, and what is not:
 * - `path` and `title` of the page, and `navigation`: `load` for the page the browser opened, `spa` for a move
 *   inside the app (the server then counts it as moving between your own pages, not as an arrival).
 * - `referrer`: `document.referrer` on load; on an in-app move, the previous page's origin and path (never its
 *   query). The server strips any query from it too.
 * - The `utm_*` campaign tags of the address. Nothing else from the query string is read.
 *
 * ZipLogger works out the channel (search, social, AI assistants, email, ads, referral, direct) on the server, so
 * the rules are the same for every SDK and improve without an SDK release.
 */

const CAMPAIGN = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']

/**
 * @param {{ track: (name: string, properties?: Record<string, unknown>) => void }} client
 * @param {{ scope?: any, includeHash?: boolean }} [options]
 * @returns {() => void} stops tracking and restores the History API
 */
export function attachPageViews(client, options = {}) {
  const scope = options.scope ?? (typeof window !== 'undefined' ? window : null)
  if (!scope || !scope.location || !scope.history) return () => {}
  const includeHash = options.includeHash === true
  const schedule = typeof scope.setTimeout === 'function' ? scope.setTimeout.bind(scope) : setTimeout

  let last = null
  let previous = null
  let stopped = false

  const send = (navigation) => {
    if (stopped) return
    const loc = scope.location
    const key = loc.pathname + (includeHash ? loc.hash || '' : '')
    // A replaceState that only rewrites the query (filters, sorting) is the same page.
    if (key === last) return
    last = key
    const props = { path: loc.pathname, navigation }
    if (includeHash && loc.hash) props.hash = loc.hash
    const doc = scope.document
    if (doc && doc.title) props.title = String(doc.title).slice(0, 200)
    const referrer = navigation === 'load' ? (doc && doc.referrer) || undefined : previous || undefined
    if (referrer) props.referrer = referrer
    try {
      const params = new URLSearchParams(loc.search || '')
      for (const name of CAMPAIGN) {
        const value = params.get(name)
        if (value) props[name] = value.slice(0, 200)
      }
    } catch { /* an unreadable query has no campaign */ }
    client.track('page_view', props)
    previous = (loc.origin || '') + loc.pathname
  }
  // After the router has run: the app usually sets the new title in the same tick as the navigation.
  const later = () => schedule(() => send('spa'), 0)

  const restore = []
  for (const name of ['pushState', 'replaceState']) {
    const original = scope.history[name]
    if (typeof original !== 'function') continue
    const wrapped = function (...args) {
      const result = original.apply(this, args)
      later()
      return result
    }
    scope.history[name] = wrapped
    restore.push(() => { if (scope.history[name] === wrapped) scope.history[name] = original })
  }
  const events = includeHash ? ['popstate', 'hashchange'] : ['popstate']
  if (typeof scope.addEventListener === 'function') {
    for (const type of events) {
      scope.addEventListener(type, later)
      restore.push(() => scope.removeEventListener?.(type, later))
    }
  }

  send('load')
  return () => {
    stopped = true
    for (const undo of restore.splice(0)) undo()
  }
}
