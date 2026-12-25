/** Small pure helpers more than one optional entry needs, so none of them has to load another. */

/** Ids in a path become ':id', so one endpoint is one row however many orders, users or files it serves. */
const ID_SEGMENT = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,}|[A-Za-z0-9_-]{24,})$/i
export function templatePath(path) {
  const clean = String(path || '/').split(/[?#]/)[0]
  return clean.split('/').map(s => (s && ID_SEGMENT.test(s) ? ':id' : s)).join('/').slice(0, 300) || '/'
}

/** A number in [0, 1) that is the same for the same id everywhere: per-session sampling. */
export function fraction(id) {
  let h = 2166136261
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619)
  h ^= h >>> 16; h = Math.imul(h, 0x21f0aaad)
  h ^= h >>> 15; h = Math.imul(h, 0x735a2d97)
  h ^= h >>> 15
  return (h >>> 0) / 4294967296
}
