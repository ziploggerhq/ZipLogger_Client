# ziplogger (Go)

Go SDK for [Vanraso](https://vanraso.com) — a standard-library-only client
with a first-class `log/slog` handler. Batching, retry with backoff (429-aware),
drop-on-backpressure, automatic enrichment. Go ≥ 1.21.

> Vanraso was called ZipLogger until December 2026. Package names, class names, settings and your existing code stay the same.

```bash
go get github.com/ziploggerhq/ZipLogger_Client/sdk_go
```

## slog (recommended)

```go
client, err := ziplogger.New(ziplogger.Options{
    Endpoint: "https://app.vanraso.com",
    APIKey:   "zk_...",
})
if err != nil { panic(err) }
defer client.Close(5 * time.Second)

logger := slog.New(ziplogger.NewSlogHandler(client, slog.LevelInfo))
logger.Info("order created", "orderId", 83112, "customer", "acme")
logger.Error("payment failed", "err", err)   // err → stackTrace + exception fields
```

## Direct client

```go
client.Log(ziplogger.Entry{
    Severity: "error",
    Message:  "job failed",
    Err:      err,
    Fields:   map[string]any{"jobId": 42},
})
```

## Behavior

`Log` never blocks and never panics. Entries buffer in a bounded channel (default 10,000), ship
as NDJSON batches (default 100 per request, 2s linger) to `/ingest/v1/logs`, retry transient
failures (429 honoring `Retry-After`, 5xx, network) with exponential backoff, and drop with a
counter (`client.Dropped()`) when the queue overflows or retries exhaust. Every entry is
enriched with `environment`, `machineName`, and — from `ZIPLOGGER_RELEASE` /
`ZIPLOGGER_COMMIT_SHA` / `GIT_COMMIT` env vars or `Options` — the release and commit SHA that
power Vanraso's git regression detection.

## Bot Protection middleware (net/http, chi, gorilla/mux)

Blocks or challenges automated traffic on the paths you choose, using the Bot Protection rules you
configure in Vanraso (**Bot Protection** in the app). The browser SDK observes how a visitor behaves;
Vanraso scores it and issues a short-lived signed token; this middleware checks that token locally
against your site's public keys. Nothing on the request path waits on Vanraso. Standard library only.

```go
import "github.com/ziploggerhq/ZipLogger_Client/sdk_go/botprotection"

bp, err := botprotection.New(botprotection.Options{
    APIKey:          os.Getenv("ZIPLOGGER_BOTPROTECT_KEY"), // "botprotect" scope: secret, server only
    PolicyCachePath: "/var/cache/myapp/zl-policy.json",     // keeps enforcing across a restart while Vanraso is down
})
if err != nil { panic(err) }
defer bp.Close(context.Background())

http.ListenAndServe(":8080", bp.Middleware(mux))   // chi / gorilla: r.Use(bp.Middleware)
```

- Rules, modes (Disabled / Monitor / Enforce), thresholds and exclusions all live in Vanraso; the
  middleware polls the policy (ETag, 30 s) and reports aggregated decisions once a minute.
- **Monitor** never blocks: it records what would have happened, so you can check the impact first.
- Browsers without a token are sent to the verification page; API calls get
  `401 {"error":"bot_verification_required","verifyUrl":…}`; bots get `403`.
- `FailModeWithoutPolicy: "closed"` answers 503 until a policy was loaded; behind proxies you control set
  `TrustProxyHops` (X-Forwarded-For is read from the right). Any panic inside the middleware lets the
  request through and is reported.

Full options and the chi, gin and echo wiring: [docs/go.md](../docs/go.md#bot-protection-middleware).
