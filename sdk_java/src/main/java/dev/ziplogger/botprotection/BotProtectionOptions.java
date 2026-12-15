package dev.ziplogger.botprotection;

import java.net.http.HttpClient;
import java.nio.file.Path;
import java.util.List;
import java.util.Objects;
import java.util.function.LongSupplier;
import java.util.logging.Logger;

/**
 * Bot Protection settings. Build with {@link #builder()}; the names mirror the Node middleware's options.
 *
 * <pre>{@code
 * BotProtectionOptions options = BotProtectionOptions.builder()
 *     .apiKey(System.getenv("ZIPLOGGER_BOTPROTECT_KEY"))   // a server secret with the botprotect scope
 *     .policyCachePath(Path.of("/var/cache/myapp/ziplogger-policy.json"))
 *     .build();
 * }</pre>
 */
public final class BotProtectionOptions {
    public static final String DEFAULT_ENDPOINT = "https://app.ziplogger.ai";
    public static final List<String> DEFAULT_ALWAYS_ALLOW_PATHS = List.of("/health", "/healthz", "/favicon.ico", "/robots.txt");

    final String apiKey;
    final String endpoint;
    final Path policyCachePath;
    final String failModeWithoutPolicy;
    final List<String> alwaysAllowPaths;
    final boolean verifyCrawlers;
    final boolean diagnosticHeaders;
    final int trustProxy;
    final String kind;
    final String instanceId;
    final LongSupplier now;
    final Logger logger;
    final boolean autoStart;
    final HttpClient httpClient;
    final DecisionRecorder recorder;
    final PolicyClient client;
    final CrawlerVerifier crawlerVerifier;

    private BotProtectionOptions(Builder b) {
        apiKey = b.apiKey;
        endpoint = b.endpoint;
        policyCachePath = b.policyCachePath;
        failModeWithoutPolicy = b.failModeWithoutPolicy;
        alwaysAllowPaths = List.copyOf(b.alwaysAllowPaths);
        verifyCrawlers = b.verifyCrawlers;
        diagnosticHeaders = b.diagnosticHeaders;
        trustProxy = b.trustProxy;
        kind = b.kind;
        instanceId = b.instanceId;
        now = b.now != null ? b.now : System::currentTimeMillis;
        logger = b.logger != null ? b.logger : Logger.getLogger("dev.ziplogger.botprotection");
        autoStart = b.autoStart;
        httpClient = b.httpClient;
        recorder = b.recorder;
        client = b.client;
        crawlerVerifier = b.crawlerVerifier;
    }

    public static Builder builder() { return new Builder(); }

    public String apiKey() { return apiKey; }
    public String endpoint() { return endpoint; }
    public Path policyCachePath() { return policyCachePath; }
    public String failModeWithoutPolicy() { return failModeWithoutPolicy; }
    public List<String> alwaysAllowPaths() { return alwaysAllowPaths; }
    public boolean verifyCrawlers() { return verifyCrawlers; }
    public boolean diagnosticHeaders() { return diagnosticHeaders; }
    /** Trusted proxy hops: 0 = use the socket address, n = read X-Forwarded-For n entries from the right. */
    public int trustProxy() { return trustProxy; }
    public String kind() { return kind; }
    public String instanceId() { return instanceId; }
    public LongSupplier now() { return now; }
    public Logger logger() { return logger; }

    public static final class Builder {
        private String apiKey;
        private String endpoint = DEFAULT_ENDPOINT;
        private Path policyCachePath;
        private String failModeWithoutPolicy = "open";
        private List<String> alwaysAllowPaths = DEFAULT_ALWAYS_ALLOW_PATHS;
        private boolean verifyCrawlers = true;
        private boolean diagnosticHeaders = false;
        private int trustProxy = 0;
        private String kind = "java-servlet";
        private String instanceId;
        private LongSupplier now;
        private Logger logger;
        private boolean autoStart = true;
        private HttpClient httpClient;
        private DecisionRecorder recorder;
        private PolicyClient client;
        private CrawlerVerifier crawlerVerifier;

        private Builder() {}

        /** Required: a workspace key with the {@code botprotect} scope. Secret; server-side only. */
        public Builder apiKey(String apiKey) { this.apiKey = apiKey; return this; }

        /** ZipLogger base URL (default https://app.ziplogger.ai). */
        public Builder endpoint(String endpoint) { this.endpoint = Objects.requireNonNull(endpoint, "endpoint"); return this; }

        /** File for the last good policy, so a restart while ZipLogger is unreachable still enforces it. */
        public Builder policyCachePath(Path path) { this.policyCachePath = path; return this; }

        public Builder policyCachePath(String path) { this.policyCachePath = path == null ? null : Path.of(path); return this; }

        /** {@code open} (default) or {@code closed}: what happens before any policy was ever loaded. */
        public Builder failModeWithoutPolicy(String mode) {
            if (!"open".equals(mode) && !"closed".equals(mode)) throw new IllegalArgumentException("failModeWithoutPolicy must be open or closed");
            this.failModeWithoutPolicy = mode;
            return this;
        }

        /** Paths that are never evaluated (patterns; default /health, /healthz, /favicon.ico, /robots.txt). */
        public Builder alwaysAllowPaths(List<String> paths) { this.alwaysAllowPaths = List.copyOf(paths); return this; }

        /** Reverse-and-forward DNS check of crawlers that claim to be a search engine (default true). */
        public Builder verifyCrawlers(boolean verify) { this.verifyCrawlers = verify; return this; }

        /** Adds {@code X-ZipLogger-Protection: <outcome>; <reason>} to every evaluated response (default false). */
        public Builder diagnosticHeaders(boolean on) { this.diagnosticHeaders = on; return this; }

        /** {@code true}: behind one proxy you control, read X-Forwarded-For from the right. Default false (socket address). */
        public Builder trustProxy(boolean trust) { this.trustProxy = trust ? 1 : 0; return this; }

        /** The number of proxy hops you control in front of the application. */
        public Builder trustProxy(int hops) {
            if (hops < 0) throw new IllegalArgumentException("trustProxy hops must be >= 0");
            this.trustProxy = hops;
            return this;
        }

        /** The integration name in reports (default {@code java-servlet}). */
        public Builder kind(String kind) { this.kind = Objects.requireNonNull(kind, "kind"); return this; }

        /** This instance's id in reports (default: host name plus a random suffix). */
        public Builder instanceId(String id) { this.instanceId = id; return this; }

        /** The clock, in epoch milliseconds (tests). */
        public Builder now(LongSupplier now) { this.now = now; return this; }

        /** Where warnings and errors go (default the JUL logger {@code dev.ziplogger.botprotection}). */
        public Builder logger(Logger logger) { this.logger = logger; return this; }

        /** Fetch the policy and start polling when the filter is created (default true). */
        public Builder autoStart(boolean autoStart) { this.autoStart = autoStart; return this; }

        /** The HTTP client for ZipLogger calls (default a new {@link HttpClient}). */
        public Builder httpClient(HttpClient httpClient) { this.httpClient = httpClient; return this; }

        public Builder recorder(DecisionRecorder recorder) { this.recorder = recorder; return this; }

        public Builder client(PolicyClient client) { this.client = client; return this; }

        public Builder crawlerVerifier(CrawlerVerifier verifier) { this.crawlerVerifier = verifier; return this; }

        public BotProtectionOptions build() { return new BotProtectionOptions(this); }
    }
}
