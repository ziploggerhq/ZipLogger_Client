# Go

A standard-library-only client with a first-class `log/slog` handler. Batching, retry with backoff
(429-aware), drop-on-backpressure, automatic enrichment. Go 1.21 or newer, zero dependencies.

```bash
go get github.com/ziploggerhq/ZipLogger_Client/sdk_go
```

```go
import ziplogger "github.com/ziploggerhq/ZipLogger_Client/sdk_go"
```

## slog (recommended)

```go
client, err := ziplogger.New(ziplogger.Options{
    Endpoint: "https://app.ziplogger.ai",
    APIKey:   os.Getenv("ZIPLOGGER_API_KEY"),
    Source:   "orders-api",
})
if err != nil { panic(err) }
defer client.Close(5 * time.Second)

logger := slog.New(ziplogger.NewSlogHandler(client, slog.LevelInfo))
slog.SetDefault(logger)   // so every package's slog calls ship too

logger.Info("order created", "orderId", 83112, "customer", "acme")
logger.Error("payment failed", "err", err)   // err becomes stackTrace + exception fields
```

`New` returns an error only for a missing endpoint or key, so a config mistake surfaces at startup
rather than as silent loss later.

### Errors

An attribute keyed `err` or `error` whose value is an `error` is special-cased: it populates the
entry's error rather than becoming an ordinary field, which is what produces `stackTrace`,
`fields.exceptionType`, and `fields.exceptionMessage`.

```go
logger.Error("payment failed", "err", err)       // recognized
logger.Error("payment failed", "cause", err)     // just a field, no stack trace
```

To get a real stack trace rather than just the error message, wrap with something that captures
one and set `StackTrace` explicitly on a direct `Entry`. A plain `error` only carries its message.

### Attributes and groups

`With` and `WithGroup` behave as the `slog` contract requires, and groups become dotted field
names, which keeps them readable in search:

```go
reqLog := logger.With("requestId", id).WithGroup("http")
reqLog.Info("handled", "method", "GET", "status", 200)
// fields: requestId, http.method, http.status
```

A logger built with `With` is the idiomatic way to carry request context in Go: build it once per
request, pass it down, and every line inherits the fields.

### Level mapping

| slog level | ZipLogger severity |
|---|---|
| below `LevelInfo` | `debug` |
| `LevelInfo` | `info` |
| `LevelWarn` | `warn` |
| `LevelError` to `LevelError+3` | `error` |
| `LevelError+4` and above | `fatal` |

The handler's own level argument filters before anything is queued, so debug logs you do not want
never cost quota.

## Direct client

```go
client.Log(ziplogger.Entry{
    Severity: "error",
    Message:  "job failed",
    Err:      err,
    Fields:   map[string]any{"jobId": 42},
})
```

`Entry` fields: `Timestamp`, `Severity`, `Message`, `Source`, `Release`, `CommitSha`, `StackTrace`,
`Err`, `Fields`, `Tags`. Anything left zero falls back to the client's enrichment.

## Recipes

### net/http middleware

```go
func WithLogging(logger *slog.Logger, next http.Handler) http.Handler {
    return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        start := time.Now()
        rec := &statusRecorder{ResponseWriter: w, status: 200}
        next.ServeHTTP(rec, r)

        reqLog := logger.With(
            "method", r.Method,
            "route", routePattern(r),   // the pattern, not the raw path: low cardinality
            "status", rec.status,
            "durationMs", time.Since(start).Milliseconds(),
        )
        if rec.status >= 500 {
            reqLog.Error("request failed")
        } else {
            reqLog.Info("request handled")
        }
    })
}
```

### Panics

A panic in a handler bypasses your logging entirely unless you recover:

```go
defer func() {
    if r := recover(); r != nil {
        client.Log(ziplogger.Entry{
            Severity:   "fatal",
            Message:    fmt.Sprintf("panic: %v", r),
            StackTrace: string(debug.Stack()),   // the real stack, which regression analysis needs
        })
        client.Close(2 * time.Second)
        panic(r)
    }
}()
```

`debug.Stack()` is the one place Go gives you a full stack trace, so this recipe is worth having in
every long-running service. It is what turns a panic into a "which commit broke this?" answer.

### Graceful shutdown

```go
ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
defer stop()
<-ctx.Done()

_ = srv.Shutdown(context.Background())
client.Close(5 * time.Second)   // bounded flush; never blocks exit indefinitely
```

`Close` flushes what is buffered, up to the timeout you pass, and is idempotent: a second call
returns immediately, so a `defer` plus an explicit call in a signal handler is safe.

### Proxies, custom transports, and tests

`Options.HTTPClient` replaces the default client outright, which is the hook for corporate proxies,
custom TLS, and tests:

```go
client, _ := ziplogger.New(ziplogger.Options{
    Endpoint:   "https://app.ziplogger.ai",
    APIKey:     "zk_...",
    HTTPClient: &http.Client{Timeout: 3 * time.Second, Transport: myTransport},
})
```

```go
// in tests, point at a stub and assert on what was shipped
srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
    body, _ := io.ReadAll(r.Body)
    received = append(received, string(body))
    w.WriteHeader(http.StatusAccepted)
}))
client, _ := ziplogger.New(ziplogger.Options{Endpoint: srv.URL, APIKey: "test"})
```

Note that when `HTTPClient` is set, its own `Timeout` governs requests rather than
`Options.Timeout`.

### CLI tools and short-lived jobs

```go
client, _ := ziplogger.New(ziplogger.Options{
    Endpoint:      endpoint,
    APIKey:        key,
    FlushInterval: 250 * time.Millisecond,
})
defer client.Close(3 * time.Second)
```

Without the explicit `Close`, a process that exits inside the 2 s linger loses the batch.

## Behavior

`Log` never blocks and never panics. Entries buffer in a bounded channel (default 10,000), ship as
NDJSON batches (default 100 per request, 2 s linger) to `/ingest/v1/logs`, retry transient failures
(429 honoring `Retry-After`, 5xx, network) with exponential backoff, and drop with a counter
(`client.Dropped()`) when the queue overflows or retries exhaust.

Every entry is enriched with `environment`, `machineName`, and, from `ZIPLOGGER_RELEASE` /
`ZIPLOGGER_COMMIT_SHA` / `GIT_COMMIT` or `Options`, the release and commit SHA that power
ZipLogger's git regression detection.

Export `Dropped()` somewhere you will notice it:

```go
go func() {
    for range time.Tick(time.Minute) {
        if n := client.Dropped(); n > 0 {
            fmt.Fprintf(os.Stderr, "ziplogger dropped %d entries\n", n)
        }
    }
}()
```

## Options

| Option | Default | Purpose |
|---|---|---|
| `Endpoint` | required | Server origin. `/ingest/v1/logs` is appended unless it already ends in `/logs` |
| `APIKey` | required | Ingestion key, sent as `X-Api-Key` |
| `Source` | executable name | Service name (or `ZIPLOGGER_SOURCE`) |
| `Release` | `ZIPLOGGER_RELEASE` | Build version |
| `CommitSha` | `ZIPLOGGER_COMMIT_SHA`, `GIT_COMMIT`, `COMMIT_SHA` | Commit of the running build |
| `Environment` | `ZIPLOGGER_ENVIRONMENT` or `production` | Deployment environment |
| `Tags` | none | Tags added to every entry |
| `QueueCapacity` | 10000 | Max buffered entries |
| `BatchSize` | 100 | Entries per request |
| `FlushInterval` | 2 s | Linger before flushing a partial batch |
| `MaxRetries` | 5 | Retry attempts per batch |
| `RetryBaseDelay` / `RetryMaxDelay` | 500 ms / 30 s | Backoff bounds |
| `Timeout` | 10 s | Per-request HTTP timeout |
| `HTTPClient` | none | Replace the default client (proxies, tests) |

Zero values take the documented defaults, so you only set what you mean to change.

### Injecting release and commit at build time

```bash
go build -ldflags "-X main.commit=$(git rev-parse HEAD)" ./...
```

```go
var commit string   // set by -ldflags

client, _ := ziplogger.New(ziplogger.Options{
    Endpoint: endpoint, APIKey: key, CommitSha: commit,
})
```

Or set `ZIPLOGGER_COMMIT_SHA` in the environment and skip the wiring. See the
[configuration reference](configuration.md).

## Tracing

Go has no auto-instrumentation agent, so traces are wired in code with the standard OTel packages:

```go
exp, _ := otlptracehttp.New(ctx,
    otlptracehttp.WithEndpoint("app.ziplogger.ai"),
    otlptracehttp.WithHeaders(map[string]string{"X-Api-Key": key}),
)
tp := sdktrace.NewTracerProvider(
    sdktrace.WithBatcher(exp),
    sdktrace.WithResource(resource.NewWithAttributes(semconv.SchemaURL,
        semconv.ServiceName("orders-api"))),
)
otel.SetTracerProvider(tp)

// wrap handlers and clients
handler := otelhttp.NewHandler(mux, "server")
```

Then add the trace id to your log fields so lines link to waterfalls:

```go
sc := trace.SpanContextFromContext(ctx)
logger.Error("payment failed", "err", err, "traceId", sc.TraceID().String())
```

See [tracing](tracing.md).

## Bot Protection middleware

Blocks or challenges automated traffic on the paths you choose, using the Bot Protection rules you
configure in ZipLogger (**Bot Protection** in the app). The browser SDK observes how a visitor behaves;
ZipLogger scores it and issues a short-lived signed verification token (ES256); this middleware checks
that token locally against your site's public keys. Nothing on the request path waits on ZipLogger.
Standard library only, Go 1.21 or newer.

```go
import "github.com/ziploggerhq/ZipLogger_Client/sdk_go/botprotection"
```

The key is a workspace key with the `botprotect` scope. It is a server secret: keep it out of
client code and out of your repository.

### net/http

```go
bp, err := botprotection.New(botprotection.Options{
    APIKey:          os.Getenv("ZIPLOGGER_BOTPROTECT_KEY"),
    PolicyCachePath: "/var/cache/myapp/zl-policy.json", // keeps enforcing across a restart while ZipLogger is down
})
if err != nil { panic(err) }       // only for an invalid option value
defer bp.Close(context.Background()) // stops polling, sends the last report

mux := http.NewServeMux()
mux.HandleFunc("/checkout/", checkout)
http.ListenAndServe(":8080", bp.Middleware(mux))
```

`New` starts fetching the policy in the background. Until the first fetch finishes, the
`FailModeWithoutPolicy` (or a cached policy) applies; wait on `<-bp.Ready()` if you would rather not
serve before then.

### chi, gorilla/mux, echo and gin

```go
r := chi.NewRouter()
r.Use(bp.Middleware)
```

gorilla/mux is the same: `r.Use(bp.Middleware)`. echo takes it as `e.Use(echo.WrapMiddleware(bp.Middleware))`.
gin has no wrapper for `func(http.Handler) http.Handler`, so use a small adapter:

```go
func BotProtection(bp *botprotection.Protection) gin.HandlerFunc {
    return func(c *gin.Context) {
        passed := false
        bp.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
            passed = true
            c.Request = r
            c.Next()
        })).ServeHTTP(c.Writer, c.Request)
        if !passed { c.Abort() }
    }
}
```

The middleware reads the raw request target (`r.RequestURI`), so a router's mount point or
`http.StripPrefix` does not change which rule applies. The decision is on the request context:
`d, ok := botprotection.DecisionFromContext(r.Context())`.

### What visitors see

- **Monitor** rules never block or challenge: they record `would_block` / `would_challenge`, so you can
  check the impact before you enforce.
- A browser without a valid token (GET, `Accept: text/html`) is redirected to ZipLogger's verification
  page and comes back with a token, which the middleware moves into an `HttpOnly`, `SameSite=Lax`
  cookie before reloading the clean URL. Only a human token is ever stored that way.
- Other requests get `401 {"error":"bot_verification_required","verifyUrl":…}` with
  `WWW-Authenticate: ZipLogger-Verification`.
- Bots get `403`: your block page for browsers, `{"error":"automated_traffic_blocked"}` for APIs.
- A client-supplied score is never trusted: only a token signed for your workspace, site, browser
  session and user agent counts, and it expires within minutes.
- Your own automation (CI checks, partners) passes with an `X-ZipLogger-Automation` secret or from a
  trusted network, configured under **Bot Protection → Trusted automation**.

The middleware never takes your site down: any panic while it evaluates a request is recovered, logged,
reported to ZipLogger, and the request goes through. A panic in your own handler is not touched.

### Bot Protection options

| Option | Default | Purpose |
|---|---|---|
| `APIKey` | required | Key with the `botprotect` scope. Without it a warning is logged and nothing is enforced |
| `Endpoint` | `https://app.ziplogger.ai` | ZipLogger origin |
| `PolicyCachePath` | none | File for the last good policy (written atomically), loaded at start |
| `FailModeWithoutPolicy` | `open` | `closed` answers 503 `verification_unavailable` (`Retry-After: 30`) until a policy is loaded |
| `AlwaysAllowPaths` | `/health`, `/healthz`, `/favicon.ico`, `/robots.txt` | Never evaluated. An empty non-nil slice means none |
| `DisableCrawlerVerification` | `false` | Turns off the reverse + forward DNS check of declared crawlers |
| `DiagnosticHeaders` | `false` | Adds `X-ZipLogger-Protection: <outcome>; <reason>` |
| `TrustProxyHops` | `0` | Proxies you control in front of the app. 0: the client IP is the socket address. n: read `X-Forwarded-For` n entries from the right, and trust `X-Forwarded-Proto` / `X-Forwarded-Host` |
| `Logger` | `slog.Default()` | Warnings and errors |
| `HTTPClient` | default client | Proxies, custom TLS, tests. Each request is bounded at 10 s |

An address that can be read in more than one way (`%2F`, `..`, `;x=1`, `\`) is checked in every reading and the
strictest answer applies; an exclusion or always-allow pattern counts only when it covers every reading. A file-type
exclusion such as `/**.js` covers `GET` and `HEAD` only.

A `POST` with an `X-HTTP-Method-Override` header also comes under the rules for the method it names. A `_method` form
field is not read: if your app honours it, let the rule cover `POST` as well.

Each rule also has its own fail mode for when ZipLogger becomes unreachable later: verification counts
as unavailable when the policy has not been confirmed for `unavailableAfterSeconds` (180 s by default).
Setup steps with your own site and key are in the app under **Bot Protection → Setup**.

## Troubleshooting

| Symptom | Check |
|---|---|
| `ziplogger: Endpoint is required` | `New` validates up front. Check your env plumbing. |
| Nothing arrives from a short program | Add `defer client.Close(...)`; a process that exits inside the linger loses the batch. |
| No `stackTrace` on errors | The attribute must be keyed `err` or `error`, and hold an `error` value. |
| Group fields look wrong | `WithGroup` dots the keys (`http.method`). Search for the dotted name. |
| `Options.Timeout` seems ignored | You supplied `HTTPClient`; its own `Timeout` wins. |
| `Dropped()` climbing | Queue full or endpoint unreachable. Verify the key, then raise `BatchSize`. |
