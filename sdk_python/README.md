# ziplogger (Python)

Python `logging` handler for [Vanraso](https://vanraso.com) — batching,
retries with backoff (429-aware), drop-on-backpressure, and automatic enrichment.
**Standard library only** — no dependencies. The optional
[Bot Protection middleware](#bot-protection-middleware-wsgi-and-asgi) needs the `bot-protection` extra.

> Vanraso was called ZipLogger until December 2026. Package names, class names, settings and your existing code stay the same.

## Install

```bash
pip install ziplogger
```

## Usage

```python
import logging
from ziplogger import ZipLoggerHandler

logging.basicConfig(level=logging.INFO)
logging.getLogger().addHandler(ZipLoggerHandler(
    endpoint="https://app.vanraso.com",
    api_key="zk_...",
    source="billing-worker",          # optional; defaults to the script name
))

log = logging.getLogger("app.orders")
log.info("Order %s created", 83112, extra={"orderId": 83112, "customer": "acme"})

try:
    charge()
except Exception:
    log.exception("Payment failed")   # full traceback → Vanraso's stackTrace field
```

- `extra={...}` values become searchable Vanraso fields; the logger name becomes `category`.
- Exceptions logged with `log.exception(...)` / `exc_info=True` ship the full traceback, which
  feeds Vanraso's git regression detection.
- Enrichment is automatic: `environment`, `machineName`, plus `release`/`commitSha` from the
  constructor or `ZIPLOGGER_RELEASE` / `ZIPLOGGER_COMMIT_SHA` / `GIT_COMMIT` env vars.

## Behavior

A logging call never blocks and never raises. Entries go into a bounded in-memory queue
(default 10,000); a daemon thread batches them (default 100 per request, 2s linger) and POSTs
NDJSON to `/ingest/v1/logs`. Transient failures (429 with `Retry-After`, 5xx, network) retry
with exponential backoff; non-transient responses and exhausted retries drop the batch and
increment `handler.dropped`. `logging.shutdown()` (automatic at exit) flushes the buffer.

## Options

| Parameter | Default | Purpose |
|---|---|---|
| `endpoint`, `api_key` | required | Server base URL + ingestion key |
| `source`, `release`, `commit_sha`, `environment`, `tags` | auto | Enrichment overrides |
| `queue_size` | 10000 | Max buffered entries (drops beyond) |
| `batch_size` / `flush_interval` | 100 / 2.0s | Batching |
| `max_retries`, `retry_base_delay`, `retry_max_delay` | 5 / 0.5s / 30s | Retry policy |
| `timeout` | 10.0s | Per-request HTTP timeout |

## Bot Protection middleware (WSGI and ASGI)

Blocks or challenges automated traffic on the paths you choose, using the Bot Protection rules you
configure in Vanraso (**Bot Protection** in the app). The browser SDK observes how a visitor behaves;
Vanraso scores it and issues a short-lived signed token; this middleware checks that token locally
against your site's public keys. Nothing on the request path waits on Vanraso.

Token signatures need the `cryptography` package, so install the extra. The logging handler itself
still has no dependencies.

```bash
pip install "ziplogger[bot-protection]"
```

Flask (or any WSGI app):

```python
import os
from flask import Flask
from ziplogger.bot_protection import BotProtectionMiddleware

app = Flask(__name__)
app.wsgi_app = BotProtectionMiddleware(
    app.wsgi_app,
    api_key=os.environ["ZIPLOGGER_BOTPROTECT_KEY"],      # a key with the "botprotect" scope: secret, server only
    policy_cache_path="/var/cache/myapp/zl-policy.json",  # keeps enforcing across a restart while Vanraso is down
)
```

Django: wrap the application in `wsgi.py` (or `asgi.py` with the ASGI class below):

```python
application = BotProtectionMiddleware(get_wsgi_application(), api_key=os.environ["ZIPLOGGER_BOTPROTECT_KEY"])
```

FastAPI or Starlette (ASGI):

```python
from fastapi import FastAPI
from ziplogger.bot_protection import BotProtectionASGIMiddleware

app = FastAPI()
app.add_middleware(BotProtectionASGIMiddleware, api_key=os.environ["ZIPLOGGER_BOTPROTECT_KEY"])
```

| Option | Default | Purpose |
|---|---|---|
| `api_key` | required | Workspace key with the `botprotect` scope. A server secret: never ship it to a browser |
| `endpoint` | `https://app.vanraso.com` | Vanraso base URL |
| `policy_cache_path` | none | File for the last good policy, enforced after a restart while Vanraso is unreachable |
| `fail_mode_without_policy` | `"open"` | `"closed"` answers 503 until a policy has been loaded once |
| `always_allow_paths` | `/health`, `/healthz`, `/favicon.ico`, `/robots.txt` | Never evaluated |
| `verify_crawlers` | `True` | Confirms a declared crawler by reverse and forward DNS, only where a rule allows its category |
| `diagnostic_headers` | `False` | Adds `X-ZipLogger-Protection: <outcome>; <reason>` to responses |
| `trust_proxy` | `False` | `True` behind one proxy you control, or the number of proxies; client IP and scheme then come from `X-Forwarded-*` |
| `logger` | `ziplogger.bot_protection` | A `logging.Logger` for warnings (unreachable Vanraso, rejected key) |

- Rules, modes (Disabled / Monitor / Enforce), thresholds and exclusions all live in Vanraso. A daemon
  thread polls the policy (ETag, 30 s) and reports aggregated decisions once a minute.
- **Monitor** never blocks: it records what would have happened (`would_block`, `would_challenge`), so
  you can check the impact first.
- Browsers without a token are sent to Vanraso's verification page and come back with one; API calls
  get `401 {"error":"bot_verification_required","verifyUrl":…}`; bots get `403` (your block page for
  browsers, JSON for APIs).
- Only a token signed for your workspace, site, browser session and user agent counts, and it expires
  within minutes.
- `X-Forwarded-For` is read from the right, so entries a client adds itself are never trusted.
- Your own automation (CI checks, partners) can pass with an `X-ZipLogger-Automation` secret or from a
  trusted network, configured under **Bot Protection → Trusted automation**.
- If evaluating a request raises, the request is let through and the error is logged and reported.
- The decision is available to your code as `environ["ziplogger.bot_protection"]` (WSGI) or
  `scope["ziplogger.bot_protection"]` (ASGI). `close()` stops the thread and sends a final report.
- Pre-fork servers (gunicorn `--preload`) are handled: a worker starts its own polling thread on its
  first request. uWSGI needs `--enable-threads`.

Setup steps with your own site and key are in the app under **Bot Protection → Setup**.
