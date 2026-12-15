package dev.ziplogger.botprotection;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
import dev.ziplogger.botprotection.ServletFakes.FakeRequest;
import dev.ziplogger.botprotection.ServletFakes.FakeResponse;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import java.util.logging.Level;
import java.util.logging.Logger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/** The servlet filter against a fake ZipLogger (com.sun.net.httpserver) with hand-written servlet fakes. */
class FilterTest {
    static final long NOW = ConformanceTest.NOW;
    static final String UA = ConformanceTest.UA;
    static final Map<String, Object> POLICY = ConformanceTest.POLICY_MAP;
    static final String POLICY_JSON = BpJson.write(POLICY);
    static final String ETAG = "\"v" + Js.str(POLICY.get("version")) + "\"";
    static final String UNREACHABLE = "http://127.0.0.1:9";

    static String token(String name) { return ConformanceTest.token(name); }

    static Logger silent() {
        Logger l = Logger.getAnonymousLogger();
        l.setUseParentHandlers(false);
        l.setLevel(Level.OFF);
        return l;
    }

    /** A local HTTP server playing ZipLogger. */
    static final class FakeZipLogger implements AutoCloseable {
        final HttpServer server;
        final AtomicInteger policyCalls = new AtomicInteger();
        final List<Integer> policyStatuses = new CopyOnWriteArrayList<>();
        final List<String> keys = new CopyOnWriteArrayList<>();
        final List<String> instances = new CopyOnWriteArrayList<>();
        final List<Map<String, Object>> reports = new CopyOnWriteArrayList<>();

        FakeZipLogger() throws IOException {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/", ex -> {
                byte[] body;
                try (InputStream in = ex.getRequestBody()) { body = in.readAllBytes(); }
                String key = ex.getRequestHeaders().getFirst("X-Api-Key");
                keys.add(String.valueOf(key));
                if (!"zk_botprotect".equals(key)) { send(ex, 401, "{}"); return; }
                String path = ex.getRequestURI().getPath();
                if (path.equals("/bot/v1/policy")) {
                    policyCalls.incrementAndGet();
                    instances.add(ex.getRequestHeaders().getFirst("X-ZipLogger-Instance"));
                    if (ETAG.equals(ex.getRequestHeaders().getFirst("If-None-Match"))) {
                        policyStatuses.add(304);
                        ex.sendResponseHeaders(304, -1);
                        ex.close();
                        return;
                    }
                    policyStatuses.add(200);
                    ex.getResponseHeaders().add("ETag", ETAG);
                    send(ex, 200, POLICY_JSON);
                    return;
                }
                if (path.equals("/bot/v1/report")) {
                    @SuppressWarnings("unchecked")
                    Map<String, Object> report = (Map<String, Object>) BpJson.parse(new String(body, StandardCharsets.UTF_8));
                    reports.add(report);
                    send(ex, 202, "{}");
                    return;
                }
                send(ex, 404, "");
            });
            server.start();
        }

        static void send(com.sun.net.httpserver.HttpExchange ex, int status, String text) throws IOException {
            byte[] b = text.getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(status, b.length == 0 ? -1 : b.length);
            if (b.length > 0) ex.getResponseBody().write(b);
            ex.close();
        }

        String url() { return "http://127.0.0.1:" + server.getAddress().getPort(); }

        @Override public void close() { server.stop(0); }
    }

    private final List<AutoCloseable> cleanup = new ArrayList<>();

    @AfterEach
    void tearDown() throws Exception {
        for (int i = cleanup.size() - 1; i >= 0; i--) cleanup.get(i).close();
    }

    FakeZipLogger zipLogger() throws IOException {
        FakeZipLogger zl = new FakeZipLogger();
        cleanup.add(zl);
        return zl;
    }

    ZipLoggerBotProtectionFilter site(String endpoint, Consumer<BotProtectionOptions.Builder> extra) throws Exception {
        BotProtectionOptions.Builder b = BotProtectionOptions.builder()
                .apiKey("zk_botprotect").endpoint(endpoint).now(() -> NOW).diagnosticHeaders(true).verifyCrawlers(false).logger(silent());
        if (extra != null) extra.accept(b);
        ZipLoggerBotProtectionFilter filter = new ZipLoggerBotProtectionFilter(b.build());
        filter.ready().get(20, TimeUnit.SECONDS);
        cleanup.add(filter);
        return filter;
    }

    /** One request through the filter; {@code passed} says whether the application behind it was reached. */
    static final class Call {
        final ZipLoggerBotProtectionFilter filter;
        final FakeRequest req = new FakeRequest();
        String token;
        String session = "sess_conformance";

        Call(ZipLoggerBotProtectionFilter filter, String target) {
            this.filter = filter;
            req.target(target);
            req.header("Host", "127.0.0.1:8080");
        }

        Call method(String m) { req.method = m; return this; }
        Call ua(String ua) { req.headers.remove("User-Agent"); if (ua != null) req.header("User-Agent", ua); return this; }
        Call accept(String a) { req.headers.remove("Accept"); req.header("Accept", a); return this; }
        Call token(String t) { token = t; return this; }
        Call session(String s) { session = s; return this; }
        Call header(String k, String v) { req.header(k, v); return this; }
        Call remote(String ip) { req.remoteAddr = ip; return this; }
        Call secure() { req.secure = true; return this; }

        Result run() throws Exception {
            if (!req.headers.containsKey("User-Agent")) req.header("User-Agent", UA);
            if (!req.headers.containsKey("Accept")) req.header("Accept", "text/html");
            if (token != null) req.header("X-ZipLogger-Verification", token);
            if (token != null && session != null) req.header("X-ZipLogger-Session", session);
            FakeResponse res = new FakeResponse();
            boolean[] passed = {false};
            filter.doFilter(req.proxy(), res.proxy(), (rq, rs) -> {
                passed[0] = true;
                rs.getOutputStream().write("page".getBytes(StandardCharsets.UTF_8));
            });
            return new Result(passed[0], res, req);
        }
    }

    record Result(boolean passed, FakeResponse res, FakeRequest req) {
        int status() { return passed ? 200 : res.status; }
        String header(String name) { return res.header(name); }
        String body() { return res.text(); }
        @SuppressWarnings("unchecked") Map<String, Object> json() { return (Map<String, Object>) BpJson.parse(body()); }
    }

    static Call get(ZipLoggerBotProtectionFilter f, String target) { return new Call(f, target); }

    // ---------------------------------------------------------------------------------------------

    @Test
    void fetchesThePolicyWithTheBotprotectKeyAndEnforcesItLocally() throws Exception {
        FakeZipLogger zl = zipLogger();
        ZipLoggerBotProtectionFilter s = site(zl.url(), null);

        assertEquals(1, zl.policyCalls.get());
        assertEquals("zk_botprotect", zl.keys.get(0));
        assertNotNull(zl.instances.get(0));
        assertEquals("zbs_conformance", s.client().policy().site());
        assertTrue(s.client().verificationAvailable());

        Result challenged = get(s, "/checkout/pay").run();
        assertEquals(302, challenged.status());
        assertTrue(challenged.header("Location").startsWith("https://app.ziplogger.ai/verify?site=zbs_conformance&return=http%3A%2F%2F127.0.0.1%3A8080%2Fcheckout%2Fpay"),
                challenged.header("Location"));
        assertEquals("no-store", challenged.header("Cache-Control"));
        assertEquals("challenged; unverified", challenged.header("X-ZipLogger-Protection"));

        Result human = get(s, "/checkout/pay").token(token("human")).run();
        assertTrue(human.passed());
        assertEquals("allowed; verified_human", human.header("X-ZipLogger-Protection"));
        PolicyEvaluator.Decision decision = (PolicyEvaluator.Decision) human.req().attributes.get(ZipLoggerBotProtectionFilter.DECISION_ATTRIBUTE);
        assertEquals("r_checkout", decision.rule().id());

        Result bot = get(s, "/checkout/pay").token(token("bot")).run();
        assertEquals(403, bot.status());
        assertEquals(ZipLoggerBotProtectionFilter.BLOCK_PAGE_CSP, bot.header("Content-Security-Policy"));
        assertEquals("nosniff", bot.header("X-Content-Type-Options"));
        assertEquals("no-store", bot.header("Cache-Control"));
        assertTrue(bot.header("Content-Type").startsWith("text/html"));
        String html = bot.body();
        assertTrue(html.contains("href=\"https://app.ziplogger.ai/verify?site=zbs_conformance&amp;return=http%3A%2F%2F127.0.0.1%3A8080%2Fcheckout%2Fpay\""), html);
        assertFalse(html.toLowerCase().contains("<script"));

        Result api = get(s, "/api/orders/1").method("POST").accept("application/json").ua("python-requests/2.32").run();
        assertEquals(401, api.status());
        assertEquals("bot_verification_required", api.json().get("error"));
        assertTrue(((String) api.json().get("verifyUrl")).startsWith("https://app.ziplogger.ai/verify?site=zbs_conformance&return="));
        assertEquals("ZipLogger-Verification", api.header("WWW-Authenticate"));
        assertEquals("no-store", api.header("Cache-Control"));
        assertTrue(api.header("Content-Type").startsWith("application/json"));

        assertTrue(get(s, "/assets/app.js").ua("curl/8.4.0").run().passed());

        // ETag: an unchanged policy costs a 304.
        s.client().refresh();
        assertEquals(2, zl.policyCalls.get());
        assertEquals(List.of(200, 304), zl.policyStatuses);
        assertEquals(7.0, s.client().policy().version());
        assertNull(s.client().lastError());
    }

    @Test
    void challengeOfAnHtmlPostOrHeadIsJson() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), null);
        Result post = get(s, "/checkout/pay").method("POST").run();
        assertEquals(401, post.status());
        Result navigate = get(s, "/checkout/pay").accept("*/*").header("Sec-Fetch-Mode", "navigate").run();
        assertEquals(302, navigate.status());
    }

    @Test
    void apiScopeBlocksWithJsonEvenForBrowsers() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), null);
        Result r = get(s, "/api/orders/1").method("POST").token(token("bot")).run();
        assertEquals(403, r.status());
        assertEquals(Map.of("error", "automated_traffic_blocked"), r.json());
        assertTrue(r.header("Content-Type").startsWith("application/json"));
        assertEquals("no-store", r.header("Cache-Control"));
        assertNull(r.header("Content-Security-Policy"));
    }

    @Test
    void monitorModeNeverBlocks() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), null);
        Result unverified = get(s, "/account/orders").run();
        assertTrue(unverified.passed());
        assertEquals("would_challenge; unverified", unverified.header("X-ZipLogger-Protection"));
        Result bot = get(s, "/account/orders").token(token("bot")).run();
        assertTrue(bot.passed());
        assertEquals("would_block; bot", bot.header("X-ZipLogger-Protection"));
        Result site = get(s, "/about").token(token("bot")).ua(UA).run();
        assertTrue(site.passed());
        assertEquals("would_block; bot", site.header("X-ZipLogger-Protection"));
    }

    @Test
    void theVerificationReturnMovesTheTokenIntoAnHttpOnlyCookie() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), null);

        Result back = get(s, "/checkout/pay?step=2&__zlbv=" + Js.encodeURIComponent(token("human"))).run();
        assertEquals(302, back.status());
        assertEquals("/checkout/pay?step=2", back.header("Location"));
        assertEquals("no-store", back.header("Cache-Control"));
        String cookie = back.header("Set-Cookie");
        assertNotNull(cookie);
        long expectedMaxAge = VerificationToken.validate(token("human"), ConformanceTest.POLICY, UA, null, NOW).claims().expiresAt() - NOW / 1000;
        assertEquals("__zl_bv=" + token("human") + "; Path=/; Max-Age=" + expectedMaxAge + "; HttpOnly; SameSite=Lax", cookie);

        Result page = get(s, "/checkout/pay?step=2").header("Cookie", "other=1; " + cookie.split(";")[0]).run();
        assertTrue(page.passed());
        assertEquals("allowed; verified_human", page.header("X-ZipLogger-Protection"));

        // A forged token in the URL sets no cookie.
        Result forged = get(s, "/checkout/pay?__zlbv=" + Js.encodeURIComponent(token("tampered"))).run();
        assertEquals(302, forged.status());
        assertNull(forged.header("Set-Cookie"));

        // Over https the cookie is Secure.
        Result secure = get(s, "/checkout/pay?__zlbv=" + token("human")).secure().run();
        assertTrue(secure.header("Set-Cookie").endsWith("; HttpOnly; SameSite=Lax; Secure"), secure.header("Set-Cookie"));
    }

    @Test
    void theTokenHandOverNeverRedirectsOffSiteAndTakesOnlyHumanTokens() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), null);

        Result offsite = get(s, "//evil.example/?__zlbv=x").run();
        assertEquals(302, offsite.status());
        assertEquals("/evil.example/", offsite.header("Location"));
        Result backslash = get(s, "/%5C/evil.example/?a=1&__zlbv=x").run();
        assertFalse(backslash.header("Location").matches("^/[/\\\\].*"), backslash.header("Location"));
        Result rawBackslash = get(s, "/\\/evil.example/?__zlbv=x").run();
        assertEquals("/evil.example/", rawBackslash.header("Location"));

        Result human = get(s, "/checkout/pay?__zlbv=" + token("human") + "&x=1").run();
        assertEquals("/checkout/pay?x=1", human.header("Location"));
        assertTrue(human.header("Set-Cookie").matches("^__zl_bv=.+; HttpOnly; SameSite=Lax$"), human.header("Set-Cookie"));
        // A bot token in a link would let anyone lock a visitor out: it is stripped, never stored.
        Result bot = get(s, "/checkout/pay?__zlbv=" + token("bot")).run();
        assertEquals("/checkout/pay", bot.header("Location"));
        assertNull(bot.header("Set-Cookie"));
        // Any letter case of the parameter is removed, so the clean URL cannot loop.
        assertEquals("/checkout/pay", get(s, "/checkout/pay?__ZLBV=x").run().header("Location"));
        // Two values: not a hand-over; the request is evaluated as it is.
        assertEquals("challenged; unverified", get(s, "/checkout/pay?__zlbv=a&__zlbv=b").run().header("X-ZipLogger-Protection"));
        // Only GET.
        assertEquals(401, get(s, "/checkout/pay?__zlbv=x").method("POST").run().status());
    }

    @Test
    void aHeaderTokenIsOnlyAcceptedWithItsOwnSession() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), null);
        assertTrue(get(s, "/checkout/pay").token(token("human")).run().passed());
        Result none = get(s, "/checkout/pay").token(token("human")).session(null).run();
        assertEquals(302, none.status());
        assertEquals("challenged; invalid_token", none.header("X-ZipLogger-Protection"));
        assertEquals(302, get(s, "/checkout/pay").token(token("human")).session("someone-else").run().status());
        // W3C baggage carries the session too, and "Bearer " is optional.
        Result baggage = get(s, "/checkout/pay").session(null)
                .header("X-ZipLogger-Verification", "Bearer " + token("human"))
                .header("baggage", "userId=1, session.id=sess_conformance;prop=x").run();
        assertTrue(baggage.passed(), baggage.header("X-ZipLogger-Protection"));
        // A cookie token is not session-bound.
        Result cookie = get(s, "/checkout/pay").header("Cookie", "__zl_bv=" + token("human")).run();
        assertTrue(cookie.passed());
    }

    @Test
    void reportsCountersAndSamplesNeverTheToken() throws Exception {
        FakeZipLogger zl = zipLogger();
        ZipLoggerBotProtectionFilter s = site(zl.url(), null);
        get(s, "/checkout/pay").token(token("bot")).run();
        get(s, "/account/orders").run();
        get(s, "/checkout/pay").token(token("human")).run();
        s.client().report();
        Map<String, Object> report = zl.reports.get(zl.reports.size() - 1);
        assertEquals("java-servlet", report.get("kind"));
        assertEquals(PolicyClient.LIBRARY_VERSION, report.get("version"));
        assertEquals(s.client().instanceId(), report.get("instanceId"));
        assertEquals(7.0, report.get("policyVersion"));
        assertNotNull(report.get("host"));
        @SuppressWarnings("unchecked") List<Map<String, Object>> counters = (List<Map<String, Object>>) report.get("counters");
        double total = 0;
        for (Map<String, Object> c : counters) total += (Double) c.get("count");
        assertEquals(3, total);
        assertTrue(counters.stream().anyMatch(c -> "r_checkout".equals(c.get("ruleId")) && "blocked".equals(c.get("outcome")) && "bot".equals(c.get("reason"))));
        assertTrue(counters.stream().anyMatch(c -> "r_account".equals(c.get("ruleId")) && "would_challenge".equals(c.get("outcome"))));
        assertTrue(counters.stream().allMatch(c -> ((String) c.get("minute")).matches("\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:00\\.000Z")));
        assertEquals(2, ((List<?>) report.get("samples")).size());
        @SuppressWarnings("unchecked") Map<String, Object> tokens = (Map<String, Object>) report.get("tokens");
        assertEquals(2.0, tokens.get("valid"));
        assertEquals(1.0, tokens.get("missing"));
        assertFalse(BpJson.write(report).contains(token("bot").split("\\.")[2]));
        assertTrue(zl.keys.stream().allMatch("zk_botprotect"::equals));

        // Drained: the next report is empty.
        s.client().report();
        assertTrue(((List<?>) zl.reports.get(zl.reports.size() - 1).get("counters")).isEmpty());
    }

    @Test
    void anUndeliveredReportIsKeptForTheNextOne() throws Exception {
        FakeZipLogger zl = zipLogger();
        ZipLoggerBotProtectionFilter s = site(zl.url(), null);
        get(s, "/checkout/pay").run();
        zl.server.stop(0);
        s.client().report();
        assertEquals(1, s.recorder().drain().totalCount());
    }

    @Test
    void unreachableZipLoggerUsesTheConfiguredFailMode() throws Exception {
        ZipLoggerBotProtectionFilter open = site(UNREACHABLE, b -> b.failModeWithoutPolicy("open"));
        ZipLoggerBotProtectionFilter closed = site(UNREACHABLE, b -> b.failModeWithoutPolicy("closed"));
        assertTrue(get(open, "/checkout/pay").run().passed());
        Result r = get(closed, "/checkout/pay").run();
        assertEquals(503, r.status());
        assertEquals("30", r.header("Retry-After"));
        assertEquals("no-store", r.header("Cache-Control"));
        assertEquals(Map.of("error", "verification_unavailable"), r.json());
        // Health checks are never evaluated.
        assertTrue(get(closed, "/healthz").run().passed());
        assertTrue(get(closed, "/robots.txt").run().passed());
        assertTrue(get(closed, "/favicon.ico").run().passed());
        assertTrue(get(closed, "/health").run().passed());
        assertTrue(closed.recorder().recentErrors().stream().anyMatch(e -> ((String) e.get("message")).contains("failing closed")));
    }

    @Test
    void aRejectedKeyIsReportedAndNothingIsEnforced() throws Exception {
        FakeZipLogger zl = zipLogger();
        ZipLoggerBotProtectionFilter s = site(zl.url(), b -> b.apiKey("zk_wrong"));
        assertNull(s.client().policy());
        assertTrue(s.client().lastError().contains("401"), s.client().lastError());
        assertTrue(get(s, "/checkout/pay").run().passed());
    }

    @Test
    void notConfiguredEnforcesNothingAndCallsNobody() throws Exception {
        ZipLoggerBotProtectionFilter s = site(UNREACHABLE, b -> b.apiKey(null).failModeWithoutPolicy("closed"));
        assertFalse(s.client().configured());
        assertTrue(get(s, "/checkout/pay").run().passed());
    }

    @Test
    void theCachedPolicySurvivesARestartWhileZipLoggerIsDown() throws Exception {
        Path dir = Files.createTempDirectory("zl-bp-");
        Path cache = dir.resolve("policy.json");
        try {
            FakeZipLogger zl = new FakeZipLogger();
            ZipLoggerBotProtectionFilter first = site(zl.url(), b -> b.policyCachePath(cache));
            first.close();
            zl.close();
            assertTrue(Files.exists(cache));
            assertFalse(Files.exists(dir.resolve("policy.json.tmp")));
            assertEquals(POLICY_JSON, Files.readString(cache));

            ZipLoggerBotProtectionFilter second = site(UNREACHABLE, b -> b.policyCachePath(cache));
            assertEquals("zbs_conformance", second.client().policy().site());
            // Enforced, but verification counts as unavailable: the rule's fail mode applies to unverified visitors.
            assertFalse(second.client().verificationAvailable());
            assertTrue(get(second, "/checkout/pay").run().passed());
            assertEquals(503, get(second, "/login").method("POST").run().status());
            assertEquals(403, get(second, "/checkout/pay").token(token("bot")).run().status());
            second.close();
        } finally {
            try (var files = Files.list(dir)) { files.forEach(p -> p.toFile().delete()); }
            Files.deleteIfExists(dir);
        }
    }

    @Test
    void behindAProxyTheClientIpIsTheRightMostForwardedAddress() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), b -> b.trustProxy(true));
        // "Deploy probe" trusts 203.0.113.0/24 with a DeployCheck user agent.
        Result spoofed = get(s, "/checkout/pay").ua("DeployCheck/1").header("X-Forwarded-For", "203.0.113.9, 198.51.100.7").run();
        assertEquals(302, spoofed.status(), "a client-supplied left-most entry is not trusted");
        Result real = get(s, "/checkout/pay").ua("DeployCheck/1").header("X-Forwarded-For", "198.51.100.7, 203.0.113.9").run();
        assertTrue(real.passed());
        assertEquals("allowed; trusted_automation", real.header("X-ZipLogger-Protection"));
        // A second header line counts as appended entries, as Node joins them.
        Result twoLines = get(s, "/checkout/pay").ua("DeployCheck/1").header("X-Forwarded-For", "198.51.100.7")
                .header("X-Forwarded-For", "203.0.113.9").run();
        assertTrue(twoLines.passed());
        // The return URL uses the forwarded host and protocol.
        Result fwd = get(s, "/checkout/pay").header("X-Forwarded-Host", "shop.example").header("X-Forwarded-Proto", "https").run();
        assertTrue(fwd.header("Location").endsWith("return=https%3A%2F%2Fshop.example%2Fcheckout%2Fpay"), fwd.header("Location"));

        ZipLoggerBotProtectionFilter direct = site(zipLogger().url(), null);
        Result ignored = get(direct, "/checkout/pay").ua("DeployCheck/1").header("X-Forwarded-For", "203.0.113.9").run();
        assertEquals(302, ignored.status(), "without trustProxy the socket address is used");
        assertTrue(get(direct, "/checkout/pay").ua("DeployCheck/1").remote("203.0.113.9").run().passed());

        ZipLoggerBotProtectionFilter twoHops = site(zipLogger().url(), b -> b.trustProxy(2));
        assertTrue(get(twoHops, "/checkout/pay").ua("DeployCheck/1").header("X-Forwarded-For", "1.1.1.1, 203.0.113.9, 10.0.0.2").run().passed());
    }

    @Test
    void anotherSpellingOfAPathDoesNotGetAroundARule() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), null);
        for (String target : List.of("/checkout%2Fpay", "/assets/..%2Fcheckout%2Fpay", "/checkout;x=1/pay", "/health/../checkout/pay",
                "/health/..%2fcheckout/pay", "http://shop.example/checkout/pay", "/assets/" + "a".repeat(2100))) {
            int status = get(s, target).accept("application/json").run().status();
            assertTrue(status == 401 || status == 403, target + ": " + status);
        }
        Call routed = get(s, "/assets/x").accept("application/json");
        routed.req.servletPath = "/checkout/pay";
        assertEquals(401, routed.run().status());
        assertNull(get(s, "/health").run().header("X-ZipLogger-Protection"));
        assertEquals("allowed; excluded", get(s, "/assets/app.js").run().header("X-ZipLogger-Protection"));
        assertEquals(401, get(s, "/checkout/pay.js").method("POST").run().status());
    }

    @Test
    void aMethodOverrideIsJudgedAsTheMethodItAsksFor() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), null);
        assertEquals(200, get(s, "/reports/q4").method("POST").run().status());
        assertEquals(401, get(s, "/reports/q4").method("POST").header("X-HTTP-Method-Override", "GET").run().status());
    }

    @Test
    void freshnessCountsFromWhenThePolicyWasAskedFor() throws Exception {
        FakeZipLogger zl = zipLogger();
        long[] later = {0};
        // The answer arrives 170 s after the question.
        ZipLoggerBotProtectionFilter s = site(zl.url(), b -> b.autoStart(false)
                .now(() -> zl.policyCalls.get() == 0 ? NOW : NOW + 170_000 + later[0]));
        s.client().refresh();
        assertTrue(s.client().verificationAvailable());
        later[0] = 11_000;
        assertFalse(s.client().verificationAvailable());
    }

    @Test
    void theTrustedAutomationSecretLetsCiThrough() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), null);
        Result ci = get(s, "/checkout/pay").ua("curl/8.4.0").header("X-ZipLogger-Automation", "zla_conformance_secret_value").run();
        assertTrue(ci.passed());
        assertEquals("allowed; trusted_automation", ci.header("X-ZipLogger-Protection"));
        assertEquals(302, get(s, "/checkout/pay").ua("curl/8.4.0").header("X-ZipLogger-Automation", "zla_wrong").run().status());
    }

    @Test
    void anExceptionWhileEvaluatingLetsTheRequestThrough() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), null);
        Call call = get(s, "/checkout/pay");
        call.req.throwOnHeader = "X-ZipLogger-Verification";
        Result r = call.run();
        assertTrue(r.passed());
        assertTrue(s.recorder().recentErrors().stream().anyMatch(e -> "evaluation failed: IllegalStateException".equals(e.get("message"))));

        // A crawler check that blows up is inside the same guard.
        ZipLoggerBotProtectionFilter crawling = site(zipLogger().url(), b -> b.verifyCrawlers(true).crawlerVerifier(new CrawlerVerifier() {
            @Override public String verify(String userAgent, String ip) { throw new IllegalArgumentException("dns exploded"); }
        }));
        Result googlebot = get(crawling, "/account/orders").ua("Mozilla/5.0 (compatible; Googlebot/2.1)").run();
        assertTrue(googlebot.passed());
        assertTrue(crawling.recorder().recentErrors().stream().anyMatch(e -> "evaluation failed: IllegalArgumentException".equals(e.get("message"))));
    }

    @Test
    void aVerifiedCrawlerPassesAnAllowCategoryRule() throws Exception {
        String[] asked = {null};
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), b -> b.verifyCrawlers(true).crawlerVerifier(new CrawlerVerifier() {
            @Override public String verify(String userAgent, String ip) { asked[0] = ip; return "search_engine"; }
        }));
        Result r = get(s, "/account/orders").ua("Mozilla/5.0 (compatible; Googlebot/2.1)").remote("66.249.66.1").run();
        assertEquals("allowed; verified_crawler", r.header("X-ZipLogger-Protection"));
        assertEquals("66.249.66.1", asked[0]);
        // No DNS where no rule lets a crawler category through.
        asked[0] = null;
        get(s, "/checkout/pay").ua("Mozilla/5.0 (compatible; Googlebot/2.1)").run();
        assertNull(asked[0]);
    }

    @Test
    void nonHttpRequestsAndDisabledProtectionPassThrough() throws Exception {
        ZipLoggerBotProtectionFilter s = site(zipLogger().url(), b -> b.autoStart(false));
        assertNull(s.client().policy());
        Map<String, Object> off = new java.util.LinkedHashMap<>(POLICY);
        off.put("enabled", false);
        s.client().setPolicy(Policy.fromMap(off), true);
        Result r = get(s, "/checkout/pay").run();
        assertTrue(r.passed());
        assertEquals("allowed; protection_off", r.header("X-ZipLogger-Protection"));
        assertSame(off, s.client().policy().raw);
    }
}
