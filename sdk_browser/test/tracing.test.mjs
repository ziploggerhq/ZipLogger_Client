// Event ↔ request correlation through instrumentFetch().
//
// instrumentFetch() only does anything when a `window` exists, and the SDK decides that once at
// module load, so this file builds a minimal browser-like global BEFORE importing the SDK — which
// is also why it is a separate file from client.test.mjs (same module cache, different globals).
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

const listeners = new Map()
globalThis.window = globalThis
globalThis.window.location = { href: 'http://127.0.0.1/app', origin: 'http://127.0.0.1', hostname: '127.0.0.1', pathname: '/app' }
globalThis.window.addEventListener = (name, fn) => listeners.set(name, fn)
globalThis.window.removeEventListener = (name) => listeners.delete(name)
globalThis.document = { addEventListener: () => {}, visibilityState: 'visible' }
// Node ≥ 21 ships a getter-only `navigator`; redefine rather than assign.
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node-test' }, configurable: true })

const { ZipLoggerBrowser } = await import('../index.js')

// Failed answers the API gives, by path: what instrumentFetch may read the server's message from.
const FAILURES = {
  '/api/not-configured': { status: 503, type: 'application/json; charset=utf-8', body: JSON.stringify({ message: 'The research service is not configured on this server.' }) },
  '/api/problem': { status: 400, type: 'application/problem+json', body: JSON.stringify({ type: 'about:blank', title: 'Bad Request', detail: 'Name is required' }) },
  '/api/title-only': { status: 400, type: 'application/problem+json', body: JSON.stringify({ title: 'One or more validation errors occurred.', errors: { Name: ['Required'] } }) },
  '/api/fastapi': { status: 422, type: 'application/json', body: JSON.stringify({ detail: [{ loc: ['body', 'name'], msg: 'field required' }, { msg: 'too short' }] }) },
  '/api/nested': { status: 500, type: 'application/json', body: JSON.stringify({ error: { code: 'E1', message: 'Database is down' } }) },
  '/api/plain': { status: 500, type: 'text/plain', body: '  Upstream\n timed out  ' },
  '/api/html': { status: 502, type: 'text/html', body: '<html><body>Bad gateway</body></html>' },
  '/api/no-message': { status: 500, type: 'application/json', body: JSON.stringify({ code: 42 }) },
  '/api/long': { status: 500, type: 'application/json', body: JSON.stringify({ message: 'x'.repeat(1000) }) },
  '/api/huge': { status: 500, type: 'application/json', chunks: [`{"message":"${'y'.repeat(6000)}`, `${'y'.repeat(6000)}"}`] },
}

// Two servers on purpose: ZipLogger ingest on one origin, the app's own API on another. Requests
// to the ingest origin are never instrumented (the SDK does not trace its own shipping), so the
// API has to live elsewhere for propagation to happen — exactly as in a real deployment.
let ingest, api, requests, apiRequests, originalFetch

beforeEach(async () => {
  requests = []
  apiRequests = []
  originalFetch = globalThis.fetch
  ingest = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      requests.push({ path: req.url, lines: body.split('\n').filter(Boolean).map((l) => JSON.parse(l)) })
      res.statusCode = 202
      res.end()
    })
  })
  api = http.createServer((req, res) => {
    apiRequests.push({ path: req.url, traceparent: req.headers.traceparent, baggage: req.headers.baggage })
    const canned = FAILURES[req.url]
    if (canned) {
      res.statusCode = canned.status
      if (canned.type) res.setHeader('Content-Type', canned.type)
      if (canned.chunks) {                     // no Content-Length: the size is only known by reading
        for (const chunk of canned.chunks) res.write(chunk)
        res.end()
      } else {
        res.end(canned.body)
      }
      return
    }
    res.statusCode = req.url.includes('fail') ? 500 : 200
    res.end('{}')
  })
  await Promise.all([
    new Promise((resolve) => ingest.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => api.listen(0, '127.0.0.1', resolve)),
  ])
})

afterEach(() => {
  globalThis.fetch = originalFetch          // instrumentFetch replaced window.fetch (= globalThis.fetch)
  ingest.close()
  api.close()
})

const ingestOrigin = () => `http://127.0.0.1:${ingest.address().port}`
const origin = () => `http://127.0.0.1:${api.address().port}`
const makeClient = (overrides = {}) => new ZipLoggerBrowser({
  endpoint: ingestOrigin(),
  apiKey: 'zk_test',
  flushIntervalMs: 30,
  retryBaseDelayMs: 10,
  ...overrides,
})
const events = () => requests.filter((r) => r.path.includes('/events')).flatMap((r) => r.lines)
const traceIdOf = (traceparent) => traceparent.split('-')[1]

test('track without any instrumented fetch carries no requestId', async () => {
  const c = makeClient()
  c.track('button_clicked', { button: 'signup' })
  await c.flush()

  const e = events()[0]
  assert.equal(e.name, 'button_clicked')
  assert.equal(e.properties.button, 'signup')
  assert.equal(e.requestId, undefined)
  assert.ok(!('requestId' in e), 'no requestId key at all: one is never invented')
  await c.close()
})

test('instrumentFetch followed by track links the event to that request', async () => {
  const c = makeClient()
  // The API is a different origin from the page, so it is named in propagateTo, the way a
  // cross-origin API is configured in a real app.
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false })

  await fetch(`${origin()}/api/checkout`, { method: 'POST' })
  c.track('checkout_completed', { amount: 99 })
  await c.flush()

  assert.equal(apiRequests.length, 1)
  assert.match(apiRequests[0].traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/, 'traceparent still propagated')
  const e = events().find((x) => x.name === 'checkout_completed')
  assert.equal(e.requestId, traceIdOf(apiRequests[0].traceparent))
  stop()
  await c.close()
})

test('after the correlation TTL the request is no longer inferred', async () => {
  const c = makeClient({ requestCorrelationTtlMs: 40 })
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false })

  await fetch(`${origin()}/api/data`)
  await new Promise((r) => setTimeout(r, 80))
  c.track('viewed_later')
  await c.flush()

  assert.equal(events().find((x) => x.name === 'viewed_later').requestId, undefined)
  stop()
  await c.close()
})

test('the session id rides along as W3C baggage, and on the browser span', async () => {
  const c = makeClient({ sessionId: 'sess_abc' })
  const stop = c.instrumentFetch({ propagateTo: [origin()] })

  await fetch(`${origin()}/api/cart`)
  await c.flush()
  await new Promise((r) => setTimeout(r, 60))   // the span batch flushes on its own timer

  assert.equal(apiRequests.length, 1)
  assert.equal(apiRequests[0].baggage, 'session.id=sess_abc', 'the standard header, the standard key')
  assert.match(apiRequests[0].traceparent, /^00-[0-9a-f]{32}-/, 'traceparent is still there beside it')

  const spanBatch = requests.find((r) => r.path === '/v1/traces')
  assert.ok(spanBatch, 'a browser span was exported')
  const span = spanBatch.lines[0].resourceSpans[0].scopeSpans[0].spans[0]
  const session = span.attributes.find((a) => a.key === 'session.id')
  assert.equal(session?.value?.stringValue, 'sess_abc', 'the span carries session.id')
  stop()
  await c.close()
})

test('propagateSession: false keeps the request to traceparent only', async () => {
  const c = makeClient({ sessionId: 'sess_abc' })
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false, propagateSession: false })

  await fetch(`${origin()}/api/cart`)

  assert.equal(apiRequests[0].baggage, undefined)
  assert.ok(apiRequests[0].traceparent)
  stop()
  await c.close()
})

test('an explicit requestId is used as given', async () => {
  const c = makeClient()
  c.track('event', {}, { requestId: 'explicit-request-id' })
  await c.flush()

  assert.equal(events()[0].requestId, 'explicit-request-id')
  await c.close()
})

test('an explicit requestId overrides the inferred one', async () => {
  const c = makeClient()
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false })

  await fetch(`${origin()}/api/data`)
  c.track('pinned', {}, { requestId: 'explicit-request-id' })
  c.track('inferred')
  await c.flush()

  const all = events()
  assert.equal(all.find((x) => x.name === 'pinned').requestId, 'explicit-request-id')
  assert.equal(all.find((x) => x.name === 'inferred').requestId, traceIdOf(apiRequests[0].traceparent))
  stop()
  await c.close()
})

test('with several instrumented fetches the most recent one wins', async () => {
  const c = makeClient()
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false })

  await fetch(`${origin()}/api/first`)
  await fetch(`${origin()}/api/second`)
  await Promise.all([fetch(`${origin()}/api/third`), fetch(`${origin()}/api/fourth`)])
  c.track('after_many')
  await c.flush()

  const byPath = Object.fromEntries(apiRequests.map((r) => [r.path, traceIdOf(r.traceparent)]))
  const got = events().find((x) => x.name === 'after_many').requestId
  assert.ok([byPath['/api/third'], byPath['/api/fourth']].includes(got), 'one of the two most recent (concurrent) requests')
  assert.notEqual(got, byPath['/api/first'])
  assert.notEqual(got, byPath['/api/second'])
  stop()
  await c.close()
})

test('the SDK’s own telemetry shipping is never the correlated request', async () => {
  const c = makeClient()
  const stop = c.instrumentFetch({ propagateTo: [ingestOrigin()], sendSpans: false })   // even when named, the ingest origin is excluded

  c.log({ severity: 'info', message: 'ship me' })
  await c.flush()                                          // POSTs to /ingest/v1/logs through window.fetch
  c.track('after_shipping')
  await c.flush()

  assert.equal(events().find((x) => x.name === 'after_shipping').requestId, undefined)
  stop()
  await c.close()
})

test('instrumentFetch still logs failed requests with the trace id and stop() ends propagation', async () => {
  const c = makeClient()
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false })

  const res = await fetch(`${origin()}/api/fail`)
  assert.equal(res.status, 500)
  stop()
  await fetch(`${origin()}/api/after-stop`)
  c.track('after_stop')
  await c.close()

  assert.match(apiRequests[0].traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.equal(apiRequests[1].traceparent, undefined, 'no traceparent once instrumentation is stopped')
  const failure = requests.filter((r) => r.path.includes('/logs')).flatMap((r) => r.lines).find((l) => /HTTP 500/.test(l.message))
  assert.ok(failure, 'the failed request was logged')
  assert.equal(failure.fields.traceId, traceIdOf(apiRequests[0].traceparent))
  assert.equal(failure.severity, 'error')
  // The un-instrumented request after stop() established no trace id, so the failed one (still
  // inside the TTL) remains the most recent instrumented request.
  assert.equal(events().find((x) => x.name === 'after_stop').requestId, traceIdOf(apiRequests[0].traceparent))
})

test('requestCorrelationTtlMs: 0 turns inference off but keeps explicit ids', async () => {
  const c = makeClient({ requestCorrelationTtlMs: 0 })
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false })

  await fetch(`${origin()}/api/data`)
  c.track('not_linked')
  c.track('linked', {}, { requestId: 'abc' })
  await c.flush()

  assert.equal(events().find((x) => x.name === 'not_linked').requestId, undefined)
  assert.equal(events().find((x) => x.name === 'linked').requestId, 'abc')
  stop()
  await c.close()
})

const failureLogs = () => requests.filter((r) => r.path.includes('/logs')).flatMap((r) => r.lines).filter((l) => /failed with HTTP/.test(l.message))

test('a failed request is logged with the message the server sent, and the app still reads the body', async () => {
  const c = makeClient()
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false })

  const res = await fetch(`${origin()}/api/not-configured`)
  // The SDK reads a clone: the app's own response is untouched.
  assert.deepEqual(await res.json(), { message: 'The research service is not configured on this server.' })
  stop()
  await c.close()

  const [failure] = failureLogs()
  assert.equal(failure.message, `GET ${origin()}/api/not-configured failed with HTTP 503: The research service is not configured on this server.`)
  assert.equal(failure.fields.responseMessage, 'The research service is not configured on this server.')
  assert.equal(failure.fields.httpStatus, 503)
  assert.equal(failure.fields.traceId, traceIdOf(apiRequests[0].traceparent))
  assert.equal(failure.severity, 'error')
})

test('the message is found in the common error body shapes', async () => {
  const c = makeClient()
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false })
  const cases = {
    '/api/problem': 'Name is required',                                  // ProblemDetails: detail before title
    '/api/title-only': 'One or more validation errors occurred.',
    '/api/fastapi': 'field required; too short',
    '/api/nested': 'Database is down',
    '/api/plain': 'Upstream timed out',                                  // whitespace collapsed
  }
  for (const path of Object.keys(cases)) await fetch(`${origin()}${path}`)
  stop()
  await c.close()

  const logs = failureLogs()
  for (const [path, expected] of Object.entries(cases)) {
    const log = logs.find((l) => l.fields.requestUrl === `${origin()}${path}`)
    assert.ok(log, `${path} was logged`)
    assert.equal(log.fields.responseMessage, expected, path)
  }
  assert.equal(logs.find((l) => l.fields.requestUrl.endsWith('/api/problem')).severity, 'warn')
})

test('no message from HTML, from a body without one, or from an oversized body; long ones are cut', async () => {
  const c = makeClient()
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false })
  for (const path of ['/api/html', '/api/no-message', '/api/huge', '/api/long']) {
    const res = await fetch(`${origin()}${path}`)
    await res.text()                                                     // the app can still read every one
  }
  stop()
  await c.close()

  const logs = failureLogs()
  const by = (path) => logs.find((l) => l.fields.requestUrl === `${origin()}${path}`)
  for (const path of ['/api/html', '/api/no-message', '/api/huge']) {
    assert.ok(by(path), `${path} was still logged`)
    assert.equal(by(path).fields.responseMessage, undefined, path)
    assert.match(by(path).message, /failed with HTTP \d+$/, path)
  }
  assert.equal(by('/api/long').fields.responseMessage.length, 300)
  assert.ok(by('/api/long').fields.responseMessage.endsWith('…'))
})

test('captureResponseMessage: false logs the status only', async () => {
  const c = makeClient()
  const stop = c.instrumentFetch({ propagateTo: [origin()], sendSpans: false, captureResponseMessage: false })
  await fetch(`${origin()}/api/not-configured`)
  stop()
  await c.close()

  const [failure] = failureLogs()
  assert.equal(failure.message, `GET ${origin()}/api/not-configured failed with HTTP 503`)
  assert.equal(failure.fields.responseMessage, undefined)
})
