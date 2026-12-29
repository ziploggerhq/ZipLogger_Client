# ziplogger (Ruby)

Ruby SDK for [Vanraso](https://vanraso.com) — a standard-library-only client plus a
`::Logger` you can hand to Rails, Sidekiq, Rack, or your own code. Batching, retry with
backoff (429-aware), drop-on-backpressure, automatic enrichment. Ruby ≥ 3.0, **zero
dependencies**.

> Vanraso was called ZipLogger until December 2026. Package names, class names, settings and your existing code stay the same.

```bash
gem install ziplogger        # or in your Gemfile: gem "ziplogger"
```

## Logger (recommended)

```ruby
require "ziplogger"

client = Ziplogger::Client.new(endpoint: "https://app.vanraso.com", api_key: "zk_...")
logger = Ziplogger::Logger.new(client)          # a real ::Logger that ships every record

logger.info("Order created")
logger.info(message: "Order created", orderId: 83112, customer: "acme")   # hash => fields
logger.error(exception)                          # class + message + backtrace => stackTrace
logger.add(Logger::WARN, "Slow query", "ActiveRecord")                    # progname => category
```

## Rails

```ruby
# config/initializers/ziplogger.rb
if ENV["ZIPLOGGER_API_KEY"].present?
  client = Ziplogger::Client.new(endpoint: "https://app.vanraso.com",
                                 api_key: ENV["ZIPLOGGER_API_KEY"], source: "web")
  Rails.logger.broadcast_to(Ziplogger::Logger.new(client))      # Rails 7.1+
  # Rails < 7.1: Rails.logger.extend(ActiveSupport::Logger.broadcast(Ziplogger::Logger.new(client)))
end
```

Rails keeps writing its own log; Vanraso receives a copy of every record. See
[docs/ruby.md](../docs/ruby.md) for Puma, Sidekiq, `Rails.error`, and request context.

## Core client (any framework, or none)

```ruby
client.info("job finished", jobId: 42)
client.error("job failed", exception: e, jobId: 42)
client.log(severity: :warn, message: "Stock low", fields: { sku: "KEN-AA-250" }, tags: ["inventory"])
client.close        # flush on shutdown (also installed as an at_exit hook)
```

## Bot Protection (Rack middleware)

Blocks or challenges automated traffic on the paths you choose, using the Bot Protection rules you
configure in Vanraso (**Bot Protection** in the app). Vanraso issues a short-lived signed token
to verified visitors; this middleware checks it locally against your site's public keys. Nothing on
the request path waits on Vanraso. Opt in with `require "ziplogger/bot_protection"` (it is not
loaded by `require "ziplogger"`).

```ruby
# Rails: config/application.rb (require at the top, the line inside class Application)
require "ziplogger/bot_protection"
config.middleware.insert_before 0, Ziplogger::BotProtection::Middleware,
                                api_key: ENV["ZIPLOGGER_BOTPROTECT_KEY"],   # "botprotect" scope: server secret
                                policy_cache_path: Rails.root.join("tmp/zl-policy.json").to_s

# Sinatra / config.ru
use Ziplogger::BotProtection::Middleware, api_key: ENV["ZIPLOGGER_BOTPROTECT_KEY"],
                                          policy_cache_path: "/var/cache/myapp/zl-policy.json"
```

- The key needs the `botprotect` scope and stays on the server; browsers only use the public ingest key.
- **Monitor** rules never block: they record what would have happened. **Enforce** rules redirect
  browsers to verification (APIs get `401` JSON) and block bots with `403` (your block page, or JSON).
- `fail_mode_without_policy: :closed` answers `503` until a policy was loaded; `trust_proxy: true`
  (or the number of proxies) reads the client IP from the right of `X-Forwarded-For`;
  `diagnostic_headers: true` adds `X-ZipLogger-Protection`; `always_allow_paths:` defaults to
  `/health`, `/healthz`, `/favicon.ico`, `/robots.txt`.
- Puma cluster mode and Unicorn: each forked worker starts its own policy thread on its first request.

Every option is in [docs/ruby.md](../docs/ruby.md#bot-protection-middleware).

## Behavior

A logging call never blocks and never raises. Entries buffer in a bounded queue (default
10,000), ship as NDJSON batches (default 100 per request, 2 s linger) to `/ingest/v1/logs`,
retry transient failures (429 honoring `Retry-After`, 408, 5xx, network) with exponential
backoff, and drop with a counter (`client.dropped`) when the queue overflows or retries
exhaust. Every entry is enriched with `environment` (`ZIPLOGGER_ENVIRONMENT`, `RAILS_ENV`,
`RACK_ENV`), `machineName`, `release` (`ZIPLOGGER_RELEASE`) and `commitSha`
(`ZIPLOGGER_COMMIT_SHA` / `GIT_COMMIT` / `COMMIT_SHA`), which power git regression detection.
A forked worker (Puma cluster mode, Unicorn) gets its own shipper thread automatically.

## Options

| Parameter | Default | Purpose |
|---|---|---|
| `endpoint:`, `api_key:` | required | Server origin and ingestion key |
| `source:`, `release:`, `commit_sha:`, `environment:`, `tags:` | auto | Enrichment overrides |
| `queue_size:` | 10000 | Max buffered entries (drops beyond) |
| `batch_size:` / `flush_interval:` | 100 / 2.0 s | Batching |
| `max_retries:`, `retry_base_delay:`, `retry_max_delay:` | 5 / 0.5 s / 30 s | Retry policy |
| `timeout:` | 10.0 s | Per-request HTTP timeout |

Methods: `log(...)`, `debug/info/warn/error/fatal(message, **fields)`, `flush(timeout: 5)`,
`close(timeout: 5)`, and the `dropped` counter.

## Test

```bash
bundle install && bundle exec rake test
```
