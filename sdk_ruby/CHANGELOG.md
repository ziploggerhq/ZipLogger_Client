# Changelog

## 0.6.0

- ZipLogger is now Vanraso: new name, links and texts. The gem name, the `Ziplogger` module, the settings and the API are unchanged.
- The default endpoint is `https://app.vanraso.com`. It is the same service as `https://app.ziplogger.ai`, which keeps working: set
  `endpoint` to it if your firewall allows only that address.

## 0.5.0

- `Ziplogger::BotProtection::Middleware`: Rack middleware (Rails, Sinatra, plain `config.ru`) that
  enforces Vanraso Bot Protection rules locally. Downloads the site's policy with a `botprotect`
  key (ETag polling, last good policy cached on disk), verifies ES256 verification tokens, redirects
  browsers to verification or answers `401` JSON, blocks with the block page or `403` JSON, never
  blocks in Monitor mode, and reports counters and samples every minute. Opt in with
  `require "ziplogger/bot_protection"`; `require "ziplogger"` does not load it. Standard library
  only, no dependency on the `rack` gem; Rack 2 and Rack 3. A forked worker starts its own policy
  thread. Every way a path can be read is checked and the strictest answer applies. Passes the shared
  Bot Protection conformance vectors.

## 0.4.0

First release of the Ruby SDK, versioned in step with the other Vanraso SDKs.

- `Ziplogger::Client`: non-blocking, never-raising `log` with a bounded queue, NDJSON batches,
  retry with exponential backoff (429 `Retry-After`, 408, 5xx, network), drop-on-backpressure
  with a public `dropped` counter, bounded `flush` / `close`, and an `at_exit` flush.
- Automatic enrichment: `source`, `release`, `commitSha`, `environment` (`RAILS_ENV` and
  `RACK_ENV` honoured), `machineName`, optional `tags`.
- Fork detection: a forked worker (Puma cluster mode, Unicorn, Resque) gets its own shipper thread.
- `Ziplogger::Logger`: a `::Logger` that ships every record; Hash messages become fields,
  exceptions become `stackTrace`, `progname` becomes `fields.category`.
- `Ziplogger::LogDevice`: a `write`/`close` device for frameworks that emit formatted lines.
