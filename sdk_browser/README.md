<img src="https://raw.githubusercontent.com/ziploggerhq/ZipLogger_Client/main/assets/ziplogger-icon.png" alt="Vanraso" width="64" height="64">

# @ziplogger/browser

Browser SDK for [Vanraso](https://vanraso.com) — product-analytics events,
uncaught errors, unhandled promise rejections and distributed tracing from web apps, with a
first-class React error boundary. Core collection has zero dependencies. Optional
consented [RUM and feedback](../docs/rum.md) collection (`@ziplogger/browser/rum`, needs the
`web-vitals` peer): Core Web Vitals plus FCP and TTFB, page-load phases, fetch/XHR timings linked to
backend traces, the slowest page-load assets and main-thread long tasks.

> Vanraso was called ZipLogger until December 2026. Package names, class names, settings and your existing code stay the same.

```bash
npm install @ziplogger/browser
```

## Quick start

```js
import { ZipLoggerBrowser } from '@ziplogger/browser'

export const ziplogger = new ZipLoggerBrowser({
  endpoint: 'https://app.vanraso.com',
  apiKey: 'zk_...',            // use a key dedicated to browser traffic
  release: import.meta.env.VITE_APP_VERSION,
})

ziplogger.captureGlobalErrors()  // window.onerror + unhandledrejection

ziplogger.log({ severity: 'info', message: 'checkout started', fields: { cartValue: 214.9 } })
try { risky() } catch (err) { ziplogger.captureError(err, { step: 'payment' }) }
```

## Events

Events are what people did; logs are what you read when something breaks. They are separate calls
because Vanraso answers different questions with each.

```js
ziplogger.track('checkout_started', { cartValue: 214.9, currency: 'USD' })

// After sign-in. Links everything this browser did anonymously to the account, so the visitor
// stops being counted as two people.
ziplogger.identify('user_42')

ziplogger.reset()   // on sign-out: a fresh anonymous identity from here
```

An un-identified visitor still needs an id, or the server has nobody to attribute the event to. The
SDK mints one on first use and keeps it in `localStorage` (`zl_anon`), with a per-tab session id in
`sessionStorage` (`zl_sess`) — that stored anonymous id is exactly what `identify()` later links.
Both fall back to memory when storage is unavailable, so private mode degrades to per-page
attribution rather than an error.

Every event carries an `insertId`, so a retry after a timeout cannot count it twice.

### Page views and where visitors came from

```js
const ziplogger = new ZipLoggerBrowser({ endpoint, apiKey, trackPageViews: true })
// or later, for example after consent: ziplogger.trackPageViews()
```

Sends a `page_view` for the page the browser opened and for every later page of a single-page app
(`history.pushState`/`replaceState` that change the path, back and forward; `{ includeHash: true }` also counts
hash routes). Each carries `path`, `title`, `navigation` (`load` or `spa`), the `referrer` and the address's
`utm_*` tags; nothing else from the query string is read. Vanraso works out the channel (organic or paid
search, social, AI assistants, email, referral, direct) on the server, and the **Traffic** page shows page views,
visitors, landing pages, sources, campaigns and who came in from where. Off by default, because every page view
is an event on your plan.

### Linking events to requests

With `instrumentFetch()` on, every same-origin request (and any origin in `propagateTo`) carries
a W3C `traceparent` header, and the event you track right after it carries that request's trace
id as `requestId`. Vanraso then shows the logs and traces of the request the event happened in
("Requests sampled", "Errors on these requests" on the event page).

```js
ziplogger.instrumentFetch({ propagateTo: ['https://api.example.com'] })

const res = await fetch('/api/checkout', { method: 'POST', body })
ziplogger.track('checkout_completed', { amount: 99 })   // requestId = that request's trace id
```

The same requests also carry the user's **session id** as W3C `baggage` (`session.id=…`), and the
browser-side span carries it as the OpenTelemetry `session.id` attribute. A backend on
`ZipLogger.Metrics.AspNetCore` (or any OpenTelemetry SDK with a baggage span processor) copies it
onto its own spans, which is what lets Vanraso's **Investigate** view show everything a session
did across services, not only the one request. Cross-origin APIs must allow the `baggage` header in
CORS alongside `traceparent`. Pass `propagateSession: false` to send the trace id only.

Inference uses the most recent instrumented fetch within `requestCorrelationTtlMs` (default 5 s,
a constructor option; 0 disables it). An event with no recent request carries no `requestId` —
one is never invented. To pin an event to a specific request yourself, pass its trace id (or the
full `traceparent` value) explicitly; it wins over the inferred one:

```js
ziplogger.track('checkout_completed', { amount: 99 }, { requestId: traceId })
```

**Do not put credentials in properties.** Values that look like tokens, keys or card numbers are
redacted server-side, but the safe habit is not to send them.

Every event carries `url`, `userAgent`, and `environment` fields automatically; `Error` objects
map to Vanraso's `stackTrace`. A final `fetch(…, { keepalive: true })` flush fires on
`pagehide` so events survive navigation and tab closes.

## React

```jsx
import React from 'react'
import { createErrorBoundary, createUseZipLogger } from '@ziplogger/browser/react'
import { ziplogger } from './ziplogger'

const ZipLoggerErrorBoundary = createErrorBoundary(React, ziplogger)
export const useZipLogger = createUseZipLogger(React, ziplogger)

root.render(
  <ZipLoggerErrorBoundary fallback={<p>Something went wrong.</p>}>
    <App />
  </ZipLoggerErrorBoundary>,
)

// in any component
const { captureError } = useZipLogger()
```

Render errors ship with the component stack; the factory pattern (`createErrorBoundary(React, …)`)
keeps this package free of a React dependency, so it works with any React ≥ 16.8 — and the core
client works with Vue, Svelte, Angular, or no framework at all.

## Session replay

```bash
npm install @rrweb/record        # optional peer dependency; only if you want replay
```

```js
import { attachSessionReplay } from '@ziplogger/browser/replay'

const ziplogger = new ZipLoggerBrowser({
  endpoint: 'https://app.vanraso.com',
  apiKey: 'zk_...',
  sessionReplay: { enabled: true, sampleRate: 0.1 },   // record 10% of sessions
})
attachSessionReplay(ziplogger)

ziplogger.sessionReplay.isRecording()
```

Records the DOM, not video, and attaches to the same session id your events and errors carry.
Passwords, payment fields and one-time codes are always masked, every other input is masked by
default, and `data-ziplogger-mask` / `data-ziplogger-ignore` mark up anything else — in the
browser, before it is sent. The recorder is loaded only for visitors who are sampled in: a page
that does not record replays ships the same bytes it always did.

See [docs/session-replay.md](https://github.com/ziploggerhq/ZipLogger_Client/blob/main/docs/session-replay.md).

## Click heatmaps

From 0.13.0. Off until enabled and consented; a separate entry without dependencies.

```js
import { attachHeatmap } from '@ziplogger/browser/heatmap'

const heatmap = attachHeatmap(ziplogger, { enabled: true, hasConsent: false, sampleRate: 0.25 })
heatmap.setConsent(true)     // from your consent banner
```

Sends one `heatmap_click` event per recorded click: which element, and where on it. Never its text or value, nothing typed,
and nothing inside what session replay masks or ignores. Each click counts as a product event; `sampleRate` is the volume
control. See [docs/heatmap.md](https://github.com/ziploggerhq/ZipLogger_Client/blob/main/docs/heatmap.md).

## Human or bot (actor detection)

Labels every session human, bot or unknown from how the visitor behaves: pointer dynamics, timing,
clicks and key *categories*. Events, logs and replays of the session then carry the verdict, so you can
filter bots out of analytics or look only at them.

```js
import { attachActorDetector } from '@ziplogger/browser/actor'

const detector = attachActorDetector(zl)             // zl: your ZipLoggerBrowser
detector.onVerdict((v) => console.log(v.classification, v.status))
```

- Vanraso decides, not the page: the detector sends aggregated measurements and the server scores them
  with its own rules. A score or `actor.type` set by a page is ignored.
- A person is labelled human from 85 % confidence after enough activity, at the earliest 10 seconds into the visit (the
  workspace's *Observation window* setting decides when the check runs); a quiet or
  short session stays **unknown**, never "bot" by default.
- Nothing typed, no key values, no form values, no password-field events, no coordinates and no query
  strings leave the page. Add `data-zl-no-track` to any element to keep presses and keys inside it out.
- `excludePaths: ['/admin', /^\/internal/]` keeps it off pages you do not want measured.
- `platform: 'wordpress'` (default `'web'`) tells Bot Protection → Health which integration reports;
  integrations set it for you.
- With **Bot Protection** on, a verified visitor also gets a short-lived signed token (in a first-party
  `__zl_bv` cookie; `detector.headers()` gives it for your own API calls) that your server middleware
  checks: `ziplogger/express` for Node, `ZipLogger.BotProtection.AspNetCore` for .NET.
  The cookie is shared by all tabs while each tab is judged by itself: a tab that is still unknown never
  replaces another tab's human or bot token.
- When Bot Protection refuses a `fetch` or `XMLHttpRequest`, the visitor sees a popup with a **Verify I'm a person**
  button and comes back to the same page afterwards. Your code still gets the 401 / 403 answer. Style it in Vanraso:
  Bots → Protection → Block page & popup. For your own UI:

  ```js
  const detector = attachActorDetector(zl, {
    blockPopup: false,
    onBlocked: ({ code, method }) => showMyMessage({ onVerify: () => detector.verify() }),
  })
  ```

  `detector.showBlocked()` opens the popup yourself; `onVerify` runs right before the visitor leaves to verify.

## Engage

Messages, product tours, checklists, surveys, NPS, a two-way chat (0.16.0), announcements, changelog, feedback form and web push, made in the Vanraso
dashboard and shown in your product, also as banners in named places of your pages, and with arrows, highlights and looks chosen in the dashboard (both 0.17.0). From 0.14.0. Engage has to be switched on for your workspace.

```js
import { attachEngage } from '@ziplogger/browser/engage'

const engage = attachEngage(zl)      // returns at once; loads what it needs later
zl.identify('user_1', { plan: 'pro' })
engage.feedback.open()
engage.chat.open()                   // your team answers in Vanraso → Engage → Chat
```

`createUseEngage(React, zl, attachEngage)` from `@ziplogger/browser/react` is the hook. For push, serve `ziplogger-sw.js` at the top of
your site. If the site has a service worker already, add `importScripts('/ziplogger-sw.js')` to it and pass `serviceWorker: '/sw.js'` to
`attachEngage`.

## Notes

- Browser API keys are visible to users by design (like every client-side telemetry key). Use a
  dedicated key so it can be revoked independently, and rely on your plan's rate limits.
- Batching defaults are browser-tuned: 20 events/request, 3s linger, 2 retries, 1,000-event buffer.

## Release health

With a `release` set, the SDK reports one release-health session per page load to Vanraso (Issues → Releases shows
crash-free sessions and users per release). The first error logged at `error`/`fatal` marks the session errored;
with `captureGlobalErrors()` an uncaught error or unhandled rejection marks it crashed; leaving the page reports the
exit. Pass `trackSessions: false` to turn it off. `client.sessionStatus` shows the current state.
