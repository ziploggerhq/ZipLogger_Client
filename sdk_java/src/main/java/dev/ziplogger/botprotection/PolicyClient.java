package dev.ziplogger.botprotection;

import java.io.IOException;
import java.net.InetAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import java.util.logging.Level;
import java.util.logging.Logger;

/**
 * Keeps the protection policy current ({@code GET /bot/v1/policy} with the {@code botprotect} key, ETag-aware)
 * and sends decision reports ({@code POST /bot/v1/report}). Polls on one daemon thread; never blocks a request.
 */
public final class PolicyClient implements AutoCloseable {
    /** This library's version, sent in reports. Kept equal to the pom.xml version (a test checks it). */
    public static final String LIBRARY_VERSION = "0.5.0";

    private static final Duration HTTP_TIMEOUT = Duration.ofSeconds(10);

    private final BotProtectionOptions options;
    private final DecisionRecorder recorder;
    private final LongSupplier now;
    private final Logger logger;
    private final HttpClient http;
    private final String instanceId;
    private final ScheduledExecutorService scheduler;

    private volatile Policy policy;
    private volatile String etag;
    private volatile boolean everSucceeded;
    private volatile long lastSuccess;
    private volatile long lastReport;
    private volatile String lastError;
    private volatile ScheduledFuture<?> timer;
    private volatile boolean started;
    private volatile boolean stopped;

    public PolicyClient(BotProtectionOptions options, DecisionRecorder recorder) {
        this.options = options;
        this.recorder = recorder;
        this.now = options.now;
        this.logger = options.logger;
        this.http = options.httpClient != null ? options.httpClient : HttpClient.newBuilder().connectTimeout(HTTP_TIMEOUT).build();
        this.instanceId = options.instanceId != null && !options.instanceId.isEmpty() ? options.instanceId : hostName() + "-" + randomHex(3);
        this.lastReport = now.getAsLong();
        this.scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "ziplogger-bot-protection");
            t.setDaemon(true);
            return t;
        });
        loadCache();
    }

    static String hostName() {
        String h = System.getenv("HOSTNAME");
        if (h == null || h.isEmpty()) h = System.getenv("COMPUTERNAME");
        if (h != null && !h.isEmpty()) return h;
        try {
            return InetAddress.getLocalHost().getHostName();
        } catch (IOException e) {
            return "localhost";
        }
    }

    private static String randomHex(int bytes) {
        byte[] b = new byte[bytes];
        new SecureRandom().nextBytes(b);
        return Js.hex(b);
    }

    /** The current policy (fetched, or loaded from the cache file), or {@code null}. */
    public Policy policy() { return policy; }

    /** The last fetch error, or {@code null} after a success. */
    public String lastError() { return lastError; }

    public String instanceId() { return instanceId; }

    /** Whether an API key and a valid endpoint are set. */
    public boolean configured() {
        String k = options.apiKey;
        if (k == null || k.isEmpty() || k.startsWith("__SET_VIA")) return false;
        try {
            return new URI(options.endpoint).isAbsolute();
        } catch (Exception e) {
            return false;
        }
    }

    /** Verification is reachable: the policy was fetched or confirmed unchanged recently. */
    public boolean verificationAvailable() {
        Policy p = policy;
        if (p == null || !everSucceeded) return false;
        double after = Js.num(p.unavailableAfterSeconds);
        if (after == 0 || Double.isNaN(after)) after = 180;
        return now.getAsLong() - lastSuccess <= Math.max(60, after) * 1000;
    }

    private String url(String path) {
        String base = options.endpoint;
        int end = base.length();
        while (end > 0 && base.charAt(end - 1) == '/') end--;
        return base.substring(0, end) + path;
    }

    /** Replaces the policy (tests, or a policy delivered some other way). {@code fresh} counts as a successful fetch. */
    public void setPolicy(Policy policy, boolean fresh) {
        this.policy = policy;
        if (fresh) { lastSuccess = now.getAsLong(); everSucceeded = true; }
    }

    /** Fetches the policy once (blocking). Never throws; a failure keeps the last known policy. */
    public void refresh() {
        // Freshness counts from when the policy was asked for, not from when the answer arrived: a fetch that started
        // before an outage and completes during it must not make the policy look newer than what ZipLogger last said.
        long askedAt = now.getAsLong();
        try {
            HttpRequest.Builder req = HttpRequest.newBuilder(URI.create(url("/bot/v1/policy")))
                    .timeout(HTTP_TIMEOUT)
                    .header("X-Api-Key", String.valueOf(options.apiKey))
                    .header("X-ZipLogger-Instance", instanceId)
                    .header("Accept", "application/json")
                    .GET();
            // Echo the server's ETag: it changes with every edit and whenever the published keys change.
            String tag = etag;
            if (policy != null && tag != null) req.header("If-None-Match", tag);
            HttpResponse<String> res = http.send(req.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (res.statusCode() == 304) { success(askedAt); return; }
            if (res.statusCode() < 200 || res.statusCode() > 299) { fail("policy fetch answered " + res.statusCode()); return; }
            String body = res.body();
            Object parsed = BpJson.parse(body);
            Map<String, Object> m = Js.object(parsed);
            Policy p = m == null ? null : Policy.fromMap(m);
            if (p == null || !p.isSupportedFormat() || !Js.truthy(p.site)) {
                fail("policy response was not a policy this version understands");
                return;
            }
            policy = p;
            etag = res.headers().firstValue("etag").orElse(null);
            success(askedAt);
            saveCache(body);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            fail("policy fetch failed: interrupted");
        } catch (Exception e) {
            fail("policy fetch failed: " + message(e));
        }
    }

    /** {@link #refresh()} on the client's own thread. */
    public CompletableFuture<Void> refreshAsync() { return CompletableFuture.runAsync(this::refresh, scheduler); }

    private static String message(Throwable e) {
        String m = e.getMessage();
        return m == null || m.isEmpty() ? e.getClass().getSimpleName() : m;
    }

    /** Sends everything recorded since the last report (blocking). Never throws; undelivered data is kept for the next one. */
    public void report() {
        DecisionRecorder.Report report = recorder.drain();
        lastReport = now.getAsLong();
        Map<String, Object> body = report.toJson();
        body.put("instanceId", instanceId);
        body.put("kind", options.kind);
        body.put("version", LIBRARY_VERSION);
        body.put("host", hostName());
        Policy p = policy;
        body.put("policyVersion", p == null ? Double.valueOf(0) : p.version());
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(url("/bot/v1/report")))
                    .timeout(HTTP_TIMEOUT)
                    .header("X-Api-Key", options.apiKey)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(BpJson.write(body), StandardCharsets.UTF_8))
                    .build();
            HttpResponse<Void> res = http.send(req, HttpResponse.BodyHandlers.discarding());
            if (res.statusCode() >= 500) recorder.restore(report);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            recorder.restore(report);
        } catch (Exception e) {
            recorder.restore(report);
        }
    }

    private static long refreshDelayMs(Policy p) {
        double s = p == null ? Double.NaN : Js.num(p.refreshSeconds);
        if (Double.isNaN(s)) s = 30;
        return (long) (Math.min(600, Math.max(5, s)) * 1000);
    }

    private static long reportIntervalMs(Policy p) {
        double s = p == null ? Double.NaN : Js.num(p.reportSeconds);
        if (Double.isNaN(s)) s = 60;
        return (long) (Math.max(15, s) * 1000);
    }

    /** The delay before the next refresh: the policy's refreshSeconds clamped to 5..600 (default 30). */
    long nextRefreshDelayMs() { return refreshDelayMs(policy); }

    /** Starts polling on the daemon thread (never keeps the JVM alive). */
    public synchronized void start(long firstDelayMs) {
        if (started || stopped || !configured()) return;
        started = true;
        timer = scheduler.schedule(this::tick, Math.max(0, firstDelayMs), TimeUnit.MILLISECONDS);
    }

    private void tick() {
        try {
            refresh();
            if (now.getAsLong() - lastReport >= reportIntervalMs(policy)) report();
        } catch (RuntimeException e) {
            logger.log(Level.WARNING, "ZipLogger Bot Protection: polling failed", e);
        } finally {
            synchronized (this) {
                if (!stopped) {
                    try {
                        timer = scheduler.schedule(this::tick, refreshDelayMs(policy), TimeUnit.MILLISECONDS);
                    } catch (RuntimeException ignored) {
                        // shut down
                    }
                }
            }
        }
    }

    /** Stops polling and sends a final report. Idempotent. */
    public void stop() {
        boolean wasStopped;
        synchronized (this) {
            wasStopped = stopped;
            stopped = true;
            ScheduledFuture<?> t = timer;
            if (t != null) t.cancel(false);
            timer = null;
        }
        if (wasStopped) return;
        scheduler.shutdown();
        if (configured()) report();
    }

    @Override public void close() { stop(); }

    private synchronized void success(long askedAt) {
        // Two fetches can overlap (the poller and a manual refresh): keep the later one.
        if (!everSucceeded || askedAt > lastSuccess) lastSuccess = askedAt;
        everSucceeded = true;
        lastError = null;
    }

    private void fail(String message) {
        lastError = message;
        recorder.error(message, now.getAsLong());
        logger.warning("ZipLogger Bot Protection: " + message + ". The last known policy stays in force.");
    }

    private void loadCache() {
        Path p = options.policyCachePath;
        if (p == null || !Files.exists(p)) return;
        try {
            Map<String, Object> m = Js.object(BpJson.parse(Files.readString(p, StandardCharsets.UTF_8)));
            Policy loaded = m == null ? null : Policy.fromMap(m);
            // Enforced, but not proof that ZipLogger is reachable: lastSuccess stays unset.
            if (loaded != null && loaded.isSupportedFormat()) policy = loaded;
        } catch (Exception e) {
            logger.warning("ZipLogger Bot Protection: the policy cache " + p + " could not be read: " + message(e));
        }
    }

    private void saveCache(String body) {
        Path p = options.policyCachePath;
        if (p == null) return;
        Path tmp = p.resolveSibling(p.getFileName() + ".tmp");
        try {
            Files.writeString(tmp, body, StandardCharsets.UTF_8);
            try {
                Files.move(tmp, p, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp, p, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Exception e) {
            logger.warning("ZipLogger Bot Protection: the policy cache " + p + " could not be written: " + message(e));
        }
    }
}
