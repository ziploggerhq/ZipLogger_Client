<img src="https://raw.githubusercontent.com/ziploggerhq/ZipLogger_Client/main/assets/ziplogger-icon.png" alt="Vanraso" width="64" height="64">

# ziplogger (Node.js)

Node.js SDK for [Vanraso](https://vanraso.com) — a zero-dependency core client
plus **Pino** and **Winston** transports. Batching, retry with backoff (429-aware),
drop-on-backpressure, automatic enrichment. Node ≥ 18.

> Vanraso was called ZipLogger until December 2026. Package names, class names, settings and your existing code stay the same.

```bash
npm install ziplogger
```

## Pino

```js
const pino = require('pino')

const logger = pino(pino.transport({
  target: 'ziplogger/pino',
  options: { endpoint: 'https://app.vanraso.com', apiKey: 'zk_...' },
}))

logger.info({ orderId: 83112, customer: 'acme' }, 'Order created')
logger.error({ err }, 'Payment failed')   // err.stack → Vanraso stackTrace
```

Requires `pino-abstract-transport` (`npm i pino pino-abstract-transport`).

## Winston

```js
const winston = require('winston')
const { ZipLoggerTransport } = require('ziplogger/winston')

const logger = winston.createLogger({
  transports: [
    new ZipLoggerTransport({ endpoint: 'https://app.vanraso.com', apiKey: 'zk_...' }),
  ],
})

logger.info('Order created', { orderId: 83112 })
```

## Core client (any framework, or none)

```js
const { ZipLoggerClient } = require('ziplogger')

const zl = new ZipLoggerClient({ endpoint: 'https://app.vanraso.com', apiKey: 'zk_...' })
zl.log({ severity: 'info', message: 'job finished', fields: { jobId: 42 } })
zl.log({ severity: 'error', message: 'job failed', error: err })
await zl.close()   // flush on shutdown
```

## Behavior

`log()` never blocks and never throws. Entries buffer in a bounded queue (default 10,000),
ship as NDJSON batches (default 100 per request, 2s linger) to `/ingest/v1/logs`, retry
transient failures (429 honoring `Retry-After`, 5xx, network) with exponential backoff, and
drop with a counter (`client.dropped`) when the queue overflows or retries exhaust. Timers are
`unref`ed — the SDK never keeps your process alive. Every entry is enriched with
`environment`, `machineName`, `release` (nearest package.json), and `commitSha`
(`GIT_COMMIT`/`COMMIT_SHA` env vars) — the inputs to Vanraso's git regression detection.

## Bot Protection (Express, Connect, plain `http`)

Blocks or challenges automated traffic on the paths you choose, using the Bot Protection rules you
configure in Vanraso (**Bot Protection** in the app). The browser SDK observes how a visitor behaves;
Vanraso scores it and issues a short-lived signed token; this middleware checks that token locally
against your site's public keys. Nothing on the request path waits on Vanraso.

```js
const express = require('express');
const { botProtection } = require('ziplogger/express');

const app = express();
app.use(botProtection({
  apiKey: process.env.ZIPLOGGER_BOTPROTECT_KEY,   // a key with the "botprotect" scope: secret, server only
  policyCachePath: '/var/cache/myapp/zl-policy.json', // keeps enforcing across a restart while Vanraso is down
}));
```

- Rules, modes (Disabled / Monitor / Enforce), thresholds and exclusions all live in Vanraso; the
  middleware polls the policy (ETag, 30 s) and reports aggregated decisions once a minute.
- **Monitor** never blocks: it records what would have happened, so you can check the impact first.
- Browsers without a token are sent to Vanraso's verification page and come back with one; API
  calls get `401 {"error":"bot_verification_required","verifyUrl":…}`; bots get `403` (your block page
  for browsers, JSON for APIs).
- A client-supplied `actor.type` or score is never trusted: only a token signed for your workspace,
  site, browser session and user agent counts, and it expires within minutes.
- `failModeWithoutPolicy: 'closed'` answers 503 if no policy was ever loaded; each rule has its own
  fail mode for when Vanraso is unreachable later.
- Behind a reverse proxy you control, set `trustProxy: true` (one proxy) or the number of proxies in front
  of the app, so the client IP and scheme come from `X-Forwarded-*`. The IP is read from the right of
  `X-Forwarded-For`; entries a client adds itself are never trusted.
- An address that can be read in more than one way (`%2F`, `..`, `;x=1`, `\`) is checked in every reading and the
  strictest answer applies; an exclusion or always-allow pattern counts only when it covers every reading. A file-type
  exclusion such as `/**.js` covers `GET` and `HEAD` only.
- A `POST` with an `X-HTTP-Method-Override` header also comes under the rules for the method it names. A `_method` form
  field is not read: if your app honours it, let the rule cover `POST` as well.
- Your own automation (CI checks, partners) can pass with an `X-ZipLogger-Automation` secret or from a
  trusted network, configured under **Bot Protection → Trusted automation**.

Setup steps with your own site and key are in the app under **Bot Protection → Setup**.

## Release health

When a release is known (option, `ZIPLOGGER_RELEASE`, or the nearest package.json version), the client reports one
session per process to `/ingest/v1/sessions`: when it starts, at its first error-level log, when it ends normally
(`close()`, or the event loop draining) and as **crashed** when an uncaught exception or unhandled rejection is about
to end the process. The crash update is sent synchronously by a short-lived child process (at most 3 seconds) through
`uncaughtExceptionMonitor`, so how your process crashes does not change. Vanraso shows crash-free sessions per release
under Issues → Releases.

```js
const zl = new ZipLoggerClient({ endpoint, apiKey, release: 'api@2.4.0', sessionDistinctId: tenantId })
zl.sessionStatus   // 'ok', later 'exited' or 'crashed'
```

`sessionDistinctId` (optional) counts crash-free users. `trackSessions: false` turns sessions off. A process ended with
`process.exit()` keeps its last status (not crashed).

## The `ziplogger` CLI: releases, deploys, source maps and symbol files from CI

The package includes a command line for CI (0.6.0 and later). It needs a key with the **CI: releases and source maps**
permission (Settings → API keys), created in the environment you deploy to.

```bash
export ZIPLOGGER_API_KEY=zk_...      # a CI secret
VERSION="web@$(git rev-parse --short HEAD)"
npx ziplogger releases new "$VERSION" --service web        # commit + commits since the previous release
npx ziplogger sourcemaps upload ./dist --release "$VERSION" --url-prefix "~/assets/"
npx ziplogger releases finalize "$VERSION" --service web
npx ziplogger releases deploy "$VERSION" --service web --name "deploy #42"
```

For mobile and native crashes, upload the symbol files of each build: R8/ProGuard mappings, `.so` files with symbols
and dSYMs. Name files or a build directory:

```bash
npx ziplogger symbols upload app/build/outputs/mapping/release/mapping.txt --uuid "$MAPPING_UUID"
npx ziplogger symbols upload app/build/intermediates/merged_native_libs/release
npx ziplogger symbols upload "$DWARF_DSYM_FOLDER_PATH"
```

`--uuid` is the ProGuard UUID in the app (`io.sentry.ProguardUuids`); without it a mapping is found by the ids in its
content. The command waits for the server to process the files and exits 1 when none was stored.

`releases new` sends `git rev-parse HEAD` and `git log <previous release's commit>..HEAD`. In a shallow clone it
sends only the commit and Vanraso reads the range from the connected GitHub or GitLab repository. `ziplogger --help`
lists every option; [docs/releases.md](../docs/releases.md) has the details.
