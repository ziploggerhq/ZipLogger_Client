# ziplogger (Java)

Java SDK for [Vanraso](https://vanraso.com) — a JDK-only client (Java 17+)
with a `java.util.logging` handler. Batching, retry with backoff (429-aware),
drop-on-backpressure, automatic enrichment. **Zero dependencies.**

> Vanraso was called ZipLogger until December 2026. Package names, class names, settings and your existing code stay the same.

```xml
<dependency>
  <groupId>dev.ziplogger</groupId>
  <artifactId>ziplogger</artifactId>
  <version>0.5.0</version>
</dependency>
```

## Direct client

```java
var client = new ZipLoggerClient(new ZipLoggerClient.Options(
    "https://app.vanraso.com", "zk_..."));

client.log(new ZipLoggerClient.Entry()
    .message("order created")
    .field("orderId", 83112).field("customer", "acme"));

client.log(new ZipLoggerClient.Entry()
    .severity("error").message("payment failed").error(exception)); // → stackTrace

client.close(); // flush on shutdown
```

## java.util.logging

```java
Logger.getLogger("").addHandler(new ZipLoggerJulHandler(client, true));
log.info("hello");
log.log(Level.SEVERE, "it failed", exception);
```

SLF4J/Logback and Log4j2 users can log through the client directly today; native appenders are
on the roadmap.

## Bot Protection middleware

`dev.ziplogger.botprotection.ZipLoggerBotProtectionFilter` is a Jakarta Servlet filter (Spring Boot 3,
Tomcat 10+, Jetty 11+) that blocks or challenges automated traffic using the Bot Protection rules you configure
in Vanraso. It downloads the site's policy and decides each request locally by checking the visitor's
verification token; nothing on the request path waits on Vanraso. `jakarta.servlet-api` is a `provided`,
optional dependency, so the logging client keeps zero runtime dependencies.

The key is a **server secret with the `botprotect` scope**, never your ingestion key and never sent to a browser.

```java
// Plain Servlet, no web.xml (for example in a ServletContextListener)
var options = BotProtectionOptions.builder()
    .apiKey(System.getenv("ZIPLOGGER_BOTPROTECT_KEY"))
    .policyCachePath("/var/cache/orders-api/ziplogger-policy.json")
    .build();
servletContext.addFilter("ziplogger-bot-protection", new ZipLoggerBotProtectionFilter(options))
    .addMappingForUrlPatterns(EnumSet.of(DispatcherType.REQUEST), false, "/*");
```

```java
// Spring Boot: register through FilterRegistrationBean only (not also as a Filter @Bean)
@Bean
FilterRegistrationBean<ZipLoggerBotProtectionFilter> zipLoggerBotProtection(
        @Value("${ziplogger.botprotect-key}") String apiKey) {
    var registration = new FilterRegistrationBean<>(new ZipLoggerBotProtectionFilter(
        BotProtectionOptions.builder().apiKey(apiKey).build()));
    registration.addUrlPatterns("/*");
    registration.setOrder(Ordered.HIGHEST_PRECEDENCE + 10);
    return registration;
}
```

| Option | Default | Purpose |
|---|---|---|
| `apiKey` | required | `botprotect` key, sent as `X-Api-Key` |
| `endpoint` | `https://app.vanraso.com` | Vanraso base URL |
| `policyCachePath` | none | Last good policy, enforced after a restart while Vanraso is down |
| `failModeWithoutPolicy` | `open` | `closed` answers 503 until a policy has loaded |
| `alwaysAllowPaths` | `/health`, `/healthz`, `/favicon.ico`, `/robots.txt` | Never evaluated |
| `verifyCrawlers` | `true` | Reverse and forward DNS check of claimed search crawlers |
| `diagnosticHeaders` | `false` | `X-ZipLogger-Protection: <outcome>; <reason>` |
| `trustProxy` | `false` | `true` or a hop count: read `X-Forwarded-For` from the right |

Rules in monitor mode never block or challenge; they only record `would_block` / `would_challenge`. Any error
inside the filter is logged and the request is let through. Full guide: [docs/java.md](../docs/java.md).

## Behavior

`log()` never blocks and never throws. Entries buffer in a bounded queue (default 10,000), ship
as NDJSON batches (default 100 per request, 2s linger) to `/ingest/v1/logs`, retry transient
failures (429 honoring `Retry-After`, 5xx, network) with exponential backoff, and drop with a
counter (`client.dropped()`) when the queue overflows or retries exhaust. Enrichment —
`environment`, `machineName`, `release`, `commitSha` (from `Options` or the standard
`ZIPLOGGER_*` / `GIT_COMMIT` env vars) — feeds Vanraso's git regression detection.

## Test

```bash
mvn test   # JUnit: Bot Protection conformance vectors and the filter against a fake Vanraso

javac -d out src/main/java/dev/ziplogger/*.java src/test/java/dev/ziplogger/SmokeTest.java
java -cp out dev.ziplogger.SmokeTest
```
