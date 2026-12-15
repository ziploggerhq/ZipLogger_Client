# Python

A standard `logging` handler: batching, retries with backoff (429-aware), drop-on-backpressure, and
automatic enrichment. **Standard library only**, no dependencies. The optional
[Bot Protection middleware](#bot-protection-middleware-wsgi-and-asgi) needs the `bot-protection` extra.

Because it is an ordinary `logging.Handler`, every library in your process that uses `logging`
starts shipping the moment you attach it. You do not instrument call sites.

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
    endpoint="https://app.ziplogger.ai",
    api_key="zk_...",
    source="billing-worker",          # optional; defaults to the script name
))

log = logging.getLogger("app.orders")
log.info("Order %s created", 83112, extra={"orderId": 83112, "customer": "acme"})

try:
    charge()
except Exception:
    log.exception("Payment failed")   # full traceback to ZipLogger's stackTrace field
```

- `extra={...}` values become searchable ZipLogger fields, and the logger name becomes `category`.
- Exceptions logged with `log.exception(...)` or `exc_info=True` ship the full traceback, which
  feeds git regression detection.
- Enrichment is automatic: `environment`, `machineName`, plus `release` and `commitSha` from the
  constructor or the `ZIPLOGGER_RELEASE` / `ZIPLOGGER_COMMIT_SHA` / `GIT_COMMIT` variables.

Use `%s` formatting rather than f-strings. `log.info("Order %s created", order_id)` keeps one
message template that ZipLogger can cluster and count; `log.info(f"Order {order_id} created")`
produces a distinct message per order and ruins pattern grouping.

### Field types

Field values that are not `str`, `int`, `float`, `bool`, or `None` are stringified before they are
sent, so dataclasses and model objects arrive as their `repr`. Pass the pieces you want to query on
explicitly:

```python
# searchable numbers and strings
log.info("Order created", extra={"orderId": order.id, "total": float(order.total),
                                 "currency": order.currency})
```

Avoid `extra` keys that collide with `LogRecord` attributes (`message`, `module`, `args`,
`process`, and friends). The handler skips reserved names rather than overwriting them.

## Configuration via dictConfig

Most real projects configure logging declaratively. The handler works as any other:

```python
LOGGING = {
    "version": 1,
    "disable_existing_loggers": False,
    "formatters": {"plain": {"format": "%(asctime)s %(levelname)s %(name)s %(message)s"}},
    "handlers": {
        "console": {"class": "logging.StreamHandler", "formatter": "plain"},
        "ziplogger": {
            "class": "ziplogger.ZipLoggerHandler",
            "level": "INFO",
            "endpoint": "https://app.ziplogger.ai",
            "api_key": os.environ["ZIPLOGGER_API_KEY"],
            "source": "web",
        },
    },
    "root": {"level": "INFO", "handlers": ["console", "ziplogger"]},
    "loggers": {
        # keep the noise local, ship the signal
        "django.db.backends": {"level": "WARNING", "handlers": ["console"], "propagate": False},
    },
}
```

Attaching the handler only when a key is present keeps local development quiet:

```python
handlers = ["console"]
if os.environ.get("ZIPLOGGER_API_KEY"):
    handlers.append("ziplogger")
```

## Recipes

### Django

Put the `LOGGING` dict above in `settings.py`. Django's own error logging (`django.request`) then
ships with tracebacks, which is exactly what you want for regression attribution.

To stamp request context onto every record, combine a middleware with a `logging.Filter`. A filter
can add attributes to the record, and the handler turns them into fields:

```python
import contextvars, logging

_request = contextvars.ContextVar("zl_request", default={})

class RequestContextFilter(logging.Filter):
    def filter(self, record):
        for key, value in _request.get().items():
            setattr(record, key, value)
        return True

class ZipLoggerContextMiddleware:
    def __init__(self, get_response): self.get_response = get_response

    def __call__(self, request):
        _request.set({"path": request.path, "method": request.method,
                      "userId": getattr(request.user, "id", None)})
        try:
            return self.get_response(request)
        finally:
            _request.set({})
```

Register the filter on the `ziplogger` handler in your `LOGGING` dict
(`"filters": {"reqctx": {"()": "myapp.logging.RequestContextFilter"}}`, then
`"handlers": {"ziplogger": {..., "filters": ["reqctx"]}}`).

### Flask and FastAPI

```python
import logging
from ziplogger import ZipLoggerHandler

handler = ZipLoggerHandler(endpoint="https://app.ziplogger.ai",
                          api_key=os.environ["ZIPLOGGER_API_KEY"], source="api")
logging.getLogger().addHandler(handler)
logging.getLogger().setLevel(logging.INFO)

# FastAPI/Uvicorn: also capture the server's own loggers
for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
    logging.getLogger(name).addHandler(handler)
```

Unhandled exceptions in a Flask or FastAPI view are logged by the framework at error level with a
traceback, so they arrive without extra work.

### Celery

Celery replaces logging configuration by default. Opt out and attach the handler yourself:

```python
from celery.signals import setup_logging, after_setup_logger

@setup_logging.connect
def _no_hijack(**kwargs):
    pass   # keep our dictConfig

@after_setup_logger.connect
def _attach(logger, **kwargs):
    logger.addHandler(ZipLoggerHandler(endpoint=..., api_key=..., source="worker"))
```

### Gunicorn and uWSGI: fork safety

The handler starts a daemon thread in the process that creates it. A pre-fork server that
instantiates it in the master **before** forking leaves workers with a queue whose worker thread
does not exist in the child, so entries buffer and never ship.

Create the handler after the fork:

```python
# gunicorn.conf.py
def post_fork(server, worker):
    import logging
    from ziplogger import ZipLoggerHandler
    logging.getLogger().addHandler(ZipLoggerHandler(
        endpoint="https://app.ziplogger.ai", api_key=os.environ["ZIPLOGGER_API_KEY"],
        source=f"web"))
```

The same rule applies to `multiprocessing` workers: configure logging inside the child, not in the
parent.

### Scripts, cron jobs, and notebooks

`logging.shutdown()` runs automatically at interpreter exit and flushes. For a process killed with
`SIGKILL`, or a notebook kernel you restart, nothing can flush, so lower the linger if the job is
very short:

```python
handler = ZipLoggerHandler(..., flush_interval=0.25)
```

## Severity mapping

| Python level | ZipLogger severity |
|---|---|
| `DEBUG` (and below) | `debug` |
| `INFO` | `info` |
| `WARNING` | `warn` |
| `ERROR` | `error` |
| `CRITICAL` | `fatal` |

Custom levels map by numeric value: below `WARNING` becomes `info`, at or above becomes `error`.

## Behavior

A logging call never blocks and never raises. Entries go into a bounded in-memory queue (default
10,000); a daemon thread batches them (default 100 per request, 2 s linger) and POSTs NDJSON to
`/ingest/v1/logs`. Transient failures (429 with `Retry-After`, 5xx, network) retry with exponential
backoff; non-transient responses and exhausted retries drop the batch and increment
`handler.dropped`. `logging.shutdown()`, which runs at exit, flushes the buffer.

Watch `handler.dropped` in long-running services. A non-zero value means real loss, either from a
full queue or from an unreachable endpoint:

```python
if handler.dropped:
    print(f"ziplogger dropped {handler.dropped} entries", file=sys.stderr)
```

## Options

| Parameter | Default | Purpose |
|---|---|---|
| `endpoint`, `api_key` | required | Server origin and ingestion key |
| `source` | script name | Service name |
| `release`, `commit_sha` | env vars | Build identity, powers regression attribution |
| `environment` | `production` | Deployment environment |
| `tags` | none | Tags added to every entry |
| `queue_size` | 10000 | Max buffered entries (drops beyond) |
| `batch_size` | 100 | Entries per request |
| `flush_interval` | 2.0 s | Linger before flushing a partial batch |
| `max_retries` | 5 | Retry attempts per batch |
| `retry_base_delay` | 0.5 s | First backoff delay |
| `retry_max_delay` | 30 s | Backoff ceiling |
| `timeout` | 10.0 s | Per-request HTTP timeout |
| `level` | `NOTSET` | Handler-level filter |

`endpoint` and `api_key` are validated in the constructor: a missing value raises `ValueError` at
startup rather than failing silently later.

## Bot Protection middleware (WSGI and ASGI)

Blocks or challenges automated traffic on the paths you choose, using the Bot Protection rules you
configure in ZipLogger (**Bot Protection** in the app). The browser SDK observes how a visitor behaves;
ZipLogger scores it and issues a short-lived signed token; this middleware checks that token locally
against your site's public keys. Nothing on the request path waits on ZipLogger.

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
    policy_cache_path="/var/cache/myapp/zl-policy.json",  # keeps enforcing across a restart while ZipLogger is down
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
| `endpoint` | `https://app.ziplogger.ai` | ZipLogger base URL |
| `policy_cache_path` | none | File for the last good policy, enforced after a restart while ZipLogger is unreachable |
| `fail_mode_without_policy` | `"open"` | `"closed"` answers 503 until a policy has been loaded once |
| `always_allow_paths` | `/health`, `/healthz`, `/favicon.ico`, `/robots.txt` | Never evaluated |
| `verify_crawlers` | `True` | Confirms a declared crawler by reverse and forward DNS, only where a rule allows its category |
| `diagnostic_headers` | `False` | Adds `X-ZipLogger-Protection: <outcome>; <reason>` to responses |
| `trust_proxy` | `False` | `True` behind one proxy you control, or the number of proxies; client IP and scheme then come from `X-Forwarded-*` |
| `logger` | `ziplogger.bot_protection` | A `logging.Logger` for warnings (unreachable ZipLogger, rejected key) |

- Rules, modes (Disabled / Monitor / Enforce), thresholds and exclusions all live in ZipLogger. A daemon
  thread polls the policy (ETag, 30 s) and reports aggregated decisions once a minute.
- **Monitor** never blocks: it records what would have happened (`would_block`, `would_challenge`), so
  you can check the impact first.
- Browsers without a token are sent to ZipLogger's verification page and come back with one; API calls
  get `401 {"error":"bot_verification_required","verifyUrl":…}`; bots get `403` (your block page for
  browsers, JSON for APIs).
- Only a token signed for your workspace, site, browser session and user agent counts, and it expires
  within minutes.
- `X-Forwarded-For` is read from the right, so entries a client adds itself are never trusted.
- An address that can be read in more than one way (`%2F`, `..`, `;x=1`, `\`) is checked in every reading and the
  strictest answer applies; an exclusion or always-allow pattern counts only when it covers every reading. A file-type
  exclusion such as `/**.js` covers `GET` and `HEAD` only.
- A `POST` with an `X-HTTP-Method-Override` header also comes under the rules for the method it names. A `_method` form
  field is not read: if your app honours it, let the rule cover `POST` as well.
- Your own automation (CI checks, partners) can pass with an `X-ZipLogger-Automation` secret or from a
  trusted network, configured under **Bot Protection → Trusted automation**.
- If evaluating a request raises, the request is let through and the error is logged and reported.
- The decision is available to your code as `environ["ziplogger.bot_protection"]` (WSGI) or
  `scope["ziplogger.bot_protection"]` (ASGI). `close()` stops the thread and sends a final report.
- Pre-fork servers (gunicorn `--preload`) are handled: a worker starts its own polling thread on its
  first request. uWSGI needs `--enable-threads`.

Setup steps with your own site and key are in the app under **Bot Protection → Setup**.

## Tracing

For distributed traces, use OpenTelemetry auto-instrumentation and point it at ZipLogger; there is
nothing ZipLogger-specific to install:

```bash
pip install opentelemetry-distro opentelemetry-exporter-otlp
opentelemetry-bootstrap -a install
OTEL_EXPORTER_OTLP_ENDPOINT=https://app.ziplogger.ai \
OTEL_EXPORTER_OTLP_HEADERS=X-Api-Key=zk_... \
OTEL_SERVICE_NAME=billing-api \
  opentelemetry-instrument gunicorn app:wsgi
```

Then stamp the trace id onto your logs so each line links to its waterfall. See
[tracing](tracing.md#correlating-logs-with-traces).

## Troubleshooting

| Symptom | Check |
|---|---|
| Nothing arrives | The root logger's level. `addHandler` does not change it, so `INFO` records are filtered before the handler sees them. |
| Nothing arrives under gunicorn or uWSGI | The handler was created before the fork. See fork safety above. |
| Nothing arrives from Celery | Celery hijacked logging. Connect `setup_logging` as shown. |
| Fields missing | They must go in `extra={...}`, and reserved `LogRecord` names are skipped. |
| Fields arrive as strings | Only str/int/float/bool/None pass through untouched; everything else is stringified. |
| `handler.dropped` climbing | Queue full or endpoint unreachable. Check the key, then raise `batch_size`. |
| Every message is its own pattern | f-strings instead of `%s` formatting. |
| Bot Protection enforces nothing | `client.last_error` on the middleware and the `ziplogger.bot_protection` warnings: a key without the `botprotect` scope answers 401, and without a policy nothing is enforced. |
