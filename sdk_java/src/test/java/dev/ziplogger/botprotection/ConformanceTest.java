package dev.ziplogger.botprotection;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;

/** The shared conformance vectors (same file as the Node, .NET and WordPress tests) plus the Node unit checks. */
class ConformanceTest {
    static final Map<String, Object> VECTORS = load();
    static final long NOW = OffsetDateTime.parse((String) VECTORS.get("now")).toInstant().toEpochMilli();
    @SuppressWarnings("unchecked")
    static final Map<String, Object> POLICY_MAP = (Map<String, Object>) VECTORS.get("policy");
    static final Policy POLICY = Policy.fromMap(POLICY_MAP);
    @SuppressWarnings("unchecked")
    static final Map<String, Object> TOKENS = (Map<String, Object>) VECTORS.get("tokens");
    static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    @SuppressWarnings("unchecked")
    private static Map<String, Object> load() {
        try (InputStream in = ConformanceTest.class.getResourceAsStream("/bot-protection-conformance.json")) {
            return (Map<String, Object>) BpJson.parse(new String(in.readAllBytes(), StandardCharsets.UTF_8));
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    static String token(String name) { return (String) TOKENS.get(name); }

    /** A vector's token: a name from the tokens map, else the literal text, else null. */
    static String tok(Object name) {
        if (name == null) return null;
        Object t = TOKENS.get((String) name);
        return t != null ? (String) t : (String) name;
    }

    @SuppressWarnings("unchecked")
    static List<Map<String, Object>> section(String name) { return (List<Map<String, Object>>) VECTORS.get(name); }

    @Test
    void pathNormalisation() {
        List<Map<String, Object>> cases = section("normalize");
        assertFalse(cases.isEmpty());
        for (Map<String, Object> c : cases) {
            assertEquals(c.get("expected"), PathPattern.normalizePath((String) c.get("input")), "normalize " + c.get("input"));
        }
    }

    @Test
    void patternMatching() {
        List<Map<String, Object>> cases = section("matches");
        assertFalse(cases.isEmpty());
        for (Map<String, Object> c : cases) {
            assertEquals(c.get("matches"), PathPattern.matchesPattern((String) c.get("pattern"), (String) c.get("path")),
                    c.get("pattern") + " ~ " + c.get("path"));
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void readingsOfAPath() {
        List<Map<String, Object>> cases = section("views");
        assertFalse(cases.isEmpty());
        for (Map<String, Object> c : cases) {
            PathPattern.Views views = PathPattern.views(((List<String>) c.get("targets")).toArray(new String[0]));
            assertEquals(c.get("views"), views.all(), "views " + c.get("targets"));
            assertEquals(c.get("truncated"), views.truncated(), "truncated " + c.get("targets"));
        }
    }

    @Test
    void fileTypePatterns() {
        List<Map<String, Object>> cases = section("fileTypes");
        assertFalse(cases.isEmpty());
        for (Map<String, Object> c : cases) assertEquals(c.get("fileType"), PathPattern.isFileType((String) c.get("pattern")), (String) c.get("pattern"));
    }

    @Test
    void declaredBotIdentification() {
        List<Map<String, Object>> cases = section("identify");
        assertFalse(cases.isEmpty());
        for (Map<String, Object> c : cases) {
            BotCatalog.Bot bot = BotCatalog.identifyBot((String) c.get("userAgent"));
            assertEquals(c.get("category"), bot == null ? null : bot.category(), (String) c.get("userAgent"));
        }
    }

    @Test
    void tokenValidation() {
        List<Map<String, Object>> cases = section("tokenStatus");
        assertFalse(cases.isEmpty());
        for (Map<String, Object> v : cases) {
            VerificationToken.Result r = VerificationToken.validate(tok(v.get("token")), POLICY, (String) v.get("userAgent"),
                    (String) v.get("sessionId"), NOW);
            assertEquals(v.get("expected"), r.status(), (String) v.get("name"));
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void decisions() {
        List<Map<String, Object>> cases = section("decisions");
        assertFalse(cases.isEmpty());
        for (Map<String, Object> v : cases) {
            Map<String, Object> r = (Map<String, Object>) v.get("request");
            PolicyEvaluator.Request request = new PolicyEvaluator.Request((String) r.get("method"), (String) r.get("path"),
                    (String) r.get("userAgent"), (String) r.get("clientIp"), tok(r.get("token")), (String) r.get("sessionId"),
                    (String) r.get("automationSecret"), (List<String>) r.get("otherPaths"), (List<String>) r.get("otherMethods"));
            Object available = v.get("verificationAvailable");
            PolicyEvaluator.Decision d = PolicyEvaluator.evaluate(POLICY, request, NOW,
                    available == null || (Boolean) available, (String) v.get("verifiedCrawlerCategory"));
            Map<String, Object> e = (Map<String, Object>) v.get("expect");
            String got = d.action() + " " + d.outcome() + " " + d.reason() + " " + (d.rule() == null ? "-" : d.rule().id());
            String want = e.get("action") + " " + e.get("outcome") + " " + e.get("reason") + " " + (e.get("rule") == null ? "-" : e.get("rule"));
            assertEquals(want, got, (String) v.get("name"));
        }
    }

    @Test
    void ipv4MappedNetworkNotation() {
        assertTrue(CidrMatcher.cidrContains("::ffff:203.0.113.0/120", "203.0.113.7"));
        assertFalse(CidrMatcher.cidrContains("::ffff:203.0.113.0/120", "203.0.114.7"));
        assertFalse(CidrMatcher.cidrContains("10.0.0.0/33", "10.0.0.1"));
        assertFalse(CidrMatcher.cidrContains("not-an-ip/8", "10.0.0.1"));
        assertFalse(CidrMatcher.cidrContains("10.0.0.0/", "10.0.0.1"));
        assertTrue(CidrMatcher.cidrContains("10.0.0.0/8", "::ffff:10.1.2.3"));
        assertTrue(CidrMatcher.cidrContains("2001:db8::/32", "[2001:db8::1]"));
        assertFalse(CidrMatcher.cidrContains("10.0.0.0/8", "010.0.0.1"));
    }

    @Test
    void getRuleCoversHead() {
        Policy policy = Policy.parse("{\"enabled\":true,\"rules\":[{\"id\":\"g\",\"scope\":\"page\",\"patterns\":[\"/x/**\"],"
                + "\"methods\":[\"GET\"],\"mode\":\"enforce\",\"priority\":1,\"order\":0}]}");
        assertEquals("g", PolicyEvaluator.selectRule(policy, "HEAD", "/x/1").id());
        assertNull(PolicyEvaluator.selectRule(policy, "POST", "/x/1"));
    }

    @Test
    void websiteScopeWithoutPatternsCoversEverything() {
        Policy policy = Policy.parse("{\"enabled\":true,\"rules\":[{\"id\":\"w\",\"scope\":\"website\",\"patterns\":[],"
                + "\"mode\":\"monitor\",\"priority\":1,\"order\":0}]}");
        assertEquals("w", PolicyEvaluator.selectRule(policy, "GET", "/any/thing").id());
    }

    @Test
    void wildcardPrefixesMatchLongPathsInLinearTime() {
        String longPath = "/a".repeat(4000);
        long started = System.nanoTime();
        assertFalse(PathPattern.matchesPattern("/api/*/admin/**", longPath));
        assertTrue(PathPattern.matchesPattern("/a/*/a/**", longPath));
        assertTrue(PathPattern.matchesPattern("/x*/y/**", "/xa/y"));
        assertTrue(PathPattern.matchesPattern("/x*/y/**", "/xa/y/z/w"));
        assertFalse(PathPattern.matchesPattern("/x*/y/**", "/xa/yz"));
        assertTrue((System.nanoTime() - started) / 1e6 < 500, "took too long");
    }

    @Test
    void googlebotIsVerifiedOnlyThroughGooglebotAndGoogle() {
        BotCatalog.Bot g = BotCatalog.identifyBot("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)");
        assertEquals(List.of("googlebot.com", "google.com"), g.verifyDomains());
    }

    @Test
    void catalogueMatchesTheNodeReference() throws IOException {
        // The Node file is the authority: same entries, same order (first match wins).
        Path node = Path.of(System.getProperty("basedir", "."), "..", "sdk_node", "bot-protection.js");
        if (!Files.exists(node)) return; // published source jar: no sibling SDKs
        String js = Files.readString(node, StandardCharsets.UTF_8);
        Matcher m = Pattern.compile("^\\s*\\['([^']+)', '([^']+)', '([a-z_]+)', \\[([^\\]]*)\\]\\],?\\s*$", Pattern.MULTILINE).matcher(js);
        List<String> expected = new ArrayList<>();
        while (m.find()) expected.add(m.group(1) + "|" + m.group(2) + "|" + m.group(3) + "|" + m.group(4).replace("'", "").replace(" ", ""));
        List<String> actual = new ArrayList<>();
        for (BotCatalog.Bot b : BotCatalog.BOTS) actual.add(b.name() + "|" + b.token() + "|" + b.category() + "|" + String.join(",", b.verifyDomains()));
        assertEquals(expected, actual);
    }

    @Test
    void tokenBindingHashMatchesTheOtherImplementations() throws Exception {
        byte[] digest = java.security.MessageDigest.getInstance("SHA-256").digest(new byte[0]);
        byte[] first = java.util.Arrays.copyOf(digest, 16);
        assertEquals(Base64.getUrlEncoder().withoutPadding().encodeToString(first), VerificationToken.hashUserAgent(""));
        assertEquals(VerificationToken.hashUserAgent(""), VerificationToken.hashUserAgent(null));
    }

    @Test
    void crawlerVerificationNeedsReverseAndForwardDnsToAgree() {
        String googlebot = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
        CrawlerVerifier good = new CrawlerVerifier(ip -> List.of("crawl-66-249-66-1.googlebot.com."), h -> List.of("66.249.66.1"), null, 1500);
        assertEquals("search_engine", good.verify(googlebot, "66.249.66.1"));
        CrawlerVerifier spoofedPtr = new CrawlerVerifier(ip -> List.of("crawl.googlebot.com.evil.net"), h -> List.of("1.2.3.4"), null, 1500);
        assertNull(spoofedPtr.verify(googlebot, "1.2.3.4"));
        CrawlerVerifier noForward = new CrawlerVerifier(ip -> List.of("x.googlebot.com"), h -> List.of("9.9.9.9"), null, 1500);
        assertNull(noForward.verify(googlebot, "1.2.3.4"));
        CrawlerVerifier unverifiable = new CrawlerVerifier(ip -> { throw new AssertionError("should not be called"); }, null, null, 1500);
        assertNull(unverifiable.verify("GPTBot/1.0", "1.2.3.4"));
        CrawlerVerifier slow = new CrawlerVerifier(ip -> { Thread.sleep(5000); return List.of("x.googlebot.com"); }, h -> List.of("1.2.3.4"), null, 100);
        long started = System.nanoTime();
        assertNull(slow.verify(googlebot, "1.2.3.4"));
        assertTrue((System.nanoTime() - started) / 1e6 < 2000, "the DNS timeout was not applied");
    }

    @Test
    void crawlerVerificationIsCached() {
        int[] calls = {0};
        long[] clock = {1_000_000};
        CrawlerVerifier v = new CrawlerVerifier(ip -> { calls[0]++; return List.of("crawl.googlebot.com"); }, h -> List.of("66.249.66.1"),
                () -> clock[0], 1500);
        String ua = "Googlebot/2.1";
        assertEquals("search_engine", v.verify(ua, "66.249.66.1"));
        assertEquals("search_engine", v.verify(ua, "::ffff:66.249.66.1"));
        assertEquals(1, calls[0]);
        clock[0] += 12 * 3600_000L + 1;
        v.verify(ua, "66.249.66.1");
        assertEquals(2, calls[0]);
    }

    @Test
    void jsonParserIsStrict() {
        for (String bad : new String[] {"", "{", "{'a':1}", "[1,]", "{\"a\":1,}", "01", "1.", "+1", "\"\t\"", "nul", "{} x", "NaN"}) {
            assertThrows(BpJson.JsonException.class, () -> BpJson.parse(bad), bad);
        }
        assertEquals(Map.of("a", List.of(1.0, "\u00e9", true)), BpJson.parse(" {\"a\" : [1, \"\\u00e9\", true]} "));
        Map<String, Object> out = new java.util.LinkedHashMap<>();
        out.put("n", 7.0);
        out.put("f", 0.97);
        out.put("s", "a\"b");
        out.put("z", null);
        assertEquals("{\"n\":7,\"f\":0.97,\"s\":\"a\\\"b\",\"z\":null}", BpJson.write(out));
    }

    @Test
    void claimsTypesAreChecked() {
        assertThrows(IllegalArgumentException.class, () -> VerificationToken.readClaims("{\"iat\":1.5}"));
        assertThrows(IllegalArgumentException.class, () -> VerificationToken.readClaims("{\"v\":null}"));
        assertThrows(IllegalArgumentException.class, () -> VerificationToken.readClaims("{\"hs\":\"0.9\"}"));
        assertThrows(IllegalArgumentException.class, () -> VerificationToken.readClaims("{\"sid\":5}"));
        assertThrows(IllegalArgumentException.class, () -> VerificationToken.readClaims("[]"));
        VerificationToken.Claims c = VerificationToken.readClaims("{\"cls\":null,\"tid\":null}");
        assertNull(c.classification());
        assertEquals("", c.tenant);
        assertEquals("unknown", VerificationToken.readClaims("{}").classification());
    }

    @Test
    void decisionRecorderCapsAndRestores() {
        DecisionRecorder rec = new DecisionRecorder();
        PolicyEvaluator.Decision d = PolicyEvaluator.evaluate(POLICY,
                new PolicyEvaluator.Request("GET", "/checkout/pay", UA, null, null, null, null), NOW, true, null);
        for (int i = 0; i < 250; i++) rec.record(d, "GET", NOW);
        DecisionRecorder.Report r = rec.drain();
        assertEquals(250, r.totalCount());
        assertEquals(200, r.samples.size());
        assertEquals(250L, r.tokens.get("missing"));
        rec.restore(r);
        rec.record(d, "GET", NOW);
        DecisionRecorder.Report again = rec.drain();
        assertEquals(251, again.totalCount());
        assertEquals(200, again.samples.size());
        for (int i = 0; i < 25; i++) rec.error("e" + i, NOW);
        assertEquals(20, rec.recentErrors().size());
        assertEquals("e5", rec.recentErrors().get(0).get("message"));
    }

    @Test
    void aDnsFailureIsAskedAgainAfterAMinute() {
        String ua = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
        long[] clock = {NOW};
        int[] calls = {0};
        boolean[] down = {true};
        CrawlerVerifier v = new CrawlerVerifier(ip -> {
            calls[0]++;
            if (down[0]) throw new IOException("resolver down");
            return List.of("crawl.googlebot.com");
        }, h -> List.of("66.249.66.1"), () -> clock[0], 1500);
        assertNull(v.verify(ua, "66.249.66.1"));
        down[0] = false;
        assertNull(v.verify(ua, "66.249.66.1"));
        assertEquals(1, calls[0]);
        clock[0] = NOW + 61_000;
        assertEquals("search_engine", v.verify(ua, "66.249.66.1"));
    }
}
