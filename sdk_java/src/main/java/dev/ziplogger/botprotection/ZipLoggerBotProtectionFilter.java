package dev.ziplogger.botprotection;

import jakarta.servlet.Filter;
import jakarta.servlet.FilterChain;
import jakarta.servlet.FilterConfig;
import jakarta.servlet.ServletException;
import jakarta.servlet.ServletRequest;
import jakarta.servlet.ServletResponse;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.function.LongSupplier;
import java.util.logging.Level;
import java.util.logging.Logger;

/**
 * ZipLogger Bot Protection for Jakarta Servlet containers (Spring Boot 3, Tomcat 10+, Jetty 11+).
 *
 * <p>The decision is local: a short-lived verification token (ES256 JWS) issued by ZipLogger is checked against the
 * public keys in the site's protection policy, which this filter downloads with a secret {@code botprotect} API key
 * and keeps current. Nothing on the request path waits on ZipLogger. Monitor-mode rules never block.
 *
 * <pre>{@code
 * servletContext.addFilter("ziplogger-bot-protection", new ZipLoggerBotProtectionFilter(
 *         BotProtectionOptions.builder().apiKey(System.getenv("ZIPLOGGER_BOTPROTECT_KEY")).build()))
 *     .addMappingForUrlPatterns(null, false, "/*");
 * }</pre>
 */
public class ZipLoggerBotProtectionFilter implements Filter, AutoCloseable {
    /** Request attribute holding the {@link PolicyEvaluator.Decision} for an evaluated request. */
    public static final String DECISION_ATTRIBUTE = "zipLoggerProtection";

    static final String SESSION_HEADER = "X-ZipLogger-Session";
    static final String AUTOMATION_HEADER = "X-ZipLogger-Automation";
    static final String BLOCK_PAGE_CSP =
            "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

    private final BotProtectionOptions opts;
    private final LongSupplier now;
    private final Logger logger;
    private final DecisionRecorder recorder;
    private final PolicyClient client;
    private final CrawlerVerifier crawlers;
    private final CompletableFuture<Void> ready;

    public ZipLoggerBotProtectionFilter(BotProtectionOptions options) {
        this.opts = options;
        this.now = options.now;
        this.logger = options.logger;
        this.recorder = options.recorder != null ? options.recorder : new DecisionRecorder();
        this.client = options.client != null ? options.client : new PolicyClient(options, recorder);
        this.crawlers = options.crawlerVerifier != null ? options.crawlerVerifier : new CrawlerVerifier(null, null, now, 1500);
        CompletableFuture<Void> r = CompletableFuture.completedFuture(null);
        if (options.autoStart) {
            if (client.configured()) {
                r = client.refreshAsync().thenRun(() -> client.start(client.nextRefreshDelayMs()));
            } else {
                logger.warning("ZipLogger Bot Protection is not configured (apiKey); no rule is enforced.");
            }
        }
        this.ready = r;
    }

    /** The policy client (current policy, refresh, report). */
    public PolicyClient client() { return client; }

    public DecisionRecorder recorder() { return recorder; }

    /** Completes after the first policy fetch (successful or not). */
    public CompletableFuture<Void> ready() { return ready; }

    @Override public void init(FilterConfig filterConfig) { }

    @Override public void destroy() { close(); }

    /** Stops polling and sends a final report. */
    @Override public void close() { client.stop(); }

    @Override
    public void doFilter(ServletRequest request, ServletResponse response, FilterChain chain) throws IOException, ServletException {
        if (!(request instanceof HttpServletRequest req) || !(response instanceof HttpServletResponse res)) {
            chain.doFilter(request, response);
            return;
        }
        boolean pass;
        try {
            pass = handle(req, res);
        } catch (RuntimeException e) {
            logger.log(Level.SEVERE, "ZipLogger Bot Protection failed; the request was allowed.", e);
            pass = !res.isCommitted();
        }
        if (pass) chain.doFilter(request, response);
    }

    /** Decides the request and writes the response when it is not let through. True: continue the chain. */
    private boolean handle(HttpServletRequest req, HttpServletResponse res) throws IOException {
        Policy policy = client.policy();
        String rawPath = originalUrl(req);
        // The path as the client wrote it and as the container routes it: the application may act on either.
        List<String> otherPaths = routedPath(req);
        PathPattern.Views views = PathPattern.views(rawPath, otherPaths.isEmpty() ? null : otherPaths.get(0));
        if (alwaysAllowed(views)) return true;

        if (policy == null) {
            if (client.configured() && "closed".equals(opts.failModeWithoutPolicy)) {
                recorder.error("no protection policy loaded; failing closed", now.getAsLong());
                sendJson(res, 503, Map.of("error", "verification_unavailable"), Map.of("Retry-After", "30"));
                return false;
            }
            return true;
        }

        // Returning from the verification page: move the token from the URL into an HttpOnly cookie, reload clean.
        String method = Js.upper(req.getMethod() == null || req.getMethod().isEmpty() ? "GET" : req.getMethod());
        int qIndex = rawPath.indexOf('?');
        if (method.equals("GET") && qIndex >= 0) {
            List<String[]> params = Js.parseQuery(rawPath.substring(qIndex + 1));
            String param = Js.lower(policy.tokenParam);
            List<String> values = new ArrayList<>();
            List<String[]> rest = new ArrayList<>();
            for (String[] kv : params) {
                if (Js.lower(kv[0]).equals(param)) values.add(kv[1]);
                else rest.add(kv);
            }
            if (values.size() == 1) {
                VerificationToken.Result r = VerificationToken.validate(values.get(0), policy, header(req, "User-Agent"), null, now.getAsLong());
                // Only a human token is handed over in a link (the verification page issues nothing else); accepting a bot
                // token here would let anyone lock a visitor out by sending them a link carrying one.
                if (r.status().equals(VerificationToken.VALID) && r.claims() != null && "human".equals(r.claims().classification)) {
                    long maxAge = (long) Math.max(1, r.claims().expiresAt - Math.floor(now.getAsLong() / 1000.0));
                    String secure = isSecure(req) ? "; Secure" : "";
                    res.addHeader("Set-Cookie", policy.cookieName + "=" + values.get(0) + "; Path=/; Max-Age=" + maxAge + "; HttpOnly; SameSite=Lax" + secure);
                }
                String query = Js.serializeQuery(rest);
                redirect(res, safeLocalPath(rawPath.substring(0, qIndex)) + (query.isEmpty() ? "" : "?" + query));
                return false;
            }
        }

        PolicyEvaluator.Decision decision;
        try {
            String authz = Js.trim(nullToEmpty(header(req, policy.headerName)));
            String fromHeader = authz.regionMatches(true, 0, "bearer ", 0, 7) ? Js.trim(authz.substring(7)) : authz;
            String cookie = fromHeader.isEmpty() ? parseCookies(req).get(policy.cookieName) : null;
            String token = !fromHeader.isEmpty() ? fromHeader : (cookie != null && !cookie.isEmpty() ? cookie : null);
            String userAgent = nullToEmpty(header(req, "User-Agent"));
            String ip = clientIp(req);
            // Session binding applies to a token the SDK sends with its own session (header); a cookie may come from the
            // hosted verification page, whose session is not the one the site's own fetches name in baggage. A header
            // token without a session is refused: the SDK always sends both.
            String sessionId = null;
            if (!fromHeader.isEmpty()) {
                String s = sessionFrom(req);
                sessionId = s == null ? "" : s;
            }
            PolicyEvaluator.Request request = new PolicyEvaluator.Request(method, rawPath, userAgent, ip, token, sessionId,
                    nullToEmpty(header(req, AUTOMATION_HEADER)), otherPaths, overriddenMethods(req, method));
            // DNS only when it can change the outcome: a rule applies here and lets some crawler category through.
            String crawlerCategory = null;
            BotCatalog.Bot claimed = BotCatalog.identifyBot(userAgent);
            if (opts.verifyCrawlers && claimed != null && !claimed.verifyDomains().isEmpty()) {
                for (Policy.Rule rule : PolicyEvaluator.applicableRules(policy, PolicyEvaluator.methods(method, request.otherMethods()), views)) {
                    if (rule.allowCategories.isEmpty()) continue;
                    crawlerCategory = crawlers.verify(userAgent, ip);
                    break;
                }
            }
            decision = PolicyEvaluator.evaluate(policy, request, now.getAsLong(), client.verificationAvailable(), crawlerCategory);
            recorder.record(decision, method, now.getAsLong());
        } catch (RuntimeException e) {
            // A bug here must not take the site down: let the request through and make the error visible.
            logger.log(Level.SEVERE, "ZipLogger Bot Protection could not evaluate " + rawPath + "; the request was allowed.", e);
            recorder.error("evaluation failed: " + e.getClass().getSimpleName(), now.getAsLong());
            return true;
        }

        if (opts.diagnosticHeaders) res.setHeader("X-ZipLogger-Protection", decision.outcome + "; " + decision.reason);
        req.setAttribute(DECISION_ATTRIBUTE, decision);

        String scope = decision.rule == null ? null : decision.rule.scope;
        switch (decision.action) {
            case "allow":
                return true;
            case "challenge": {
                String url = verifyUrl(policy, req);
                if (!"api".equals(scope) && wantsHtml(req) && method.equals("GET")) {
                    redirect(res, url);
                    return false;
                }
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("error", "bot_verification_required");
                body.put("verifyUrl", url);
                sendJson(res, 401, body, Map.of("WWW-Authenticate", "ZipLogger-Verification"));
                return false;
            }
            case "block": {
                if (!"api".equals(scope) && wantsHtml(req) && policy.blockPageHtml != null && !policy.blockPageHtml.isEmpty()) {
                    byte[] html = policy.blockPageHtml.replace("{{verifyUrl}}", htmlEncode(verifyUrl(policy, req))).getBytes(StandardCharsets.UTF_8);
                    res.setStatus(403);
                    res.setContentType("text/html; charset=utf-8");
                    res.setHeader("Cache-Control", "no-store");
                    // The block page carries no script; this makes sure nothing injected into it could run.
                    res.setHeader("Content-Security-Policy", BLOCK_PAGE_CSP);
                    res.setHeader("X-Content-Type-Options", "nosniff");
                    res.setContentLength(html.length);
                    res.getOutputStream().write(html);
                    res.flushBuffer();
                    return false;
                }
                sendJson(res, 403, Map.of("error", "automated_traffic_blocked"), Map.of());
                return false;
            }
            default:
                sendJson(res, 503, Map.of("error", "verification_unavailable"), Map.of("Retry-After", "30"));
                return false;
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Request helpers

    private static String nullToEmpty(String s) { return s == null ? "" : s; }

    private static String header(HttpServletRequest req, String name) { return req.getHeader(name); }

    /** Every value of a repeated header, joined the way Node joins them. */
    private static String joined(HttpServletRequest req, String name, String separator) {
        Enumeration<String> values = req.getHeaders(name);
        if (values == null) return req.getHeader(name);
        StringBuilder out = null;
        while (values.hasMoreElements()) {
            String v = values.nextElement();
            if (out == null) out = new StringBuilder(v);
            else out.append(separator).append(v);
        }
        return out == null ? null : out.toString();
    }

    static Map<String, String> parseCookies(HttpServletRequest req) {
        Map<String, String> out = new HashMap<>();
        for (String part : nullToEmpty(joined(req, "Cookie", "; ")).split(";", -1)) {
            int i = part.indexOf('=');
            if (i <= 0) continue;
            String k = Js.trim(part.substring(0, i));
            if (out.containsKey(k)) continue;
            String v = Js.trim(part.substring(i + 1));
            try {
                out.put(k, Js.decodeURIComponent(v));
            } catch (IllegalArgumentException e) {
                out.put(k, v);
            }
        }
        return out;
    }

    private static boolean wantsHtml(HttpServletRequest req) {
        return Js.lower(nullToEmpty(joined(req, "Accept", ", "))).contains("text/html") || "navigate".equals(header(req, "Sec-Fetch-Mode"));
    }

    /** The browser session, from the SDK's header or its W3C baggage entry. */
    static String sessionFrom(HttpServletRequest req) {
        String direct = Js.trim(nullToEmpty(header(req, SESSION_HEADER)));
        if (!direct.isEmpty() && direct.length() <= 128) return direct;
        for (String entry : nullToEmpty(joined(req, "baggage", ",")).split(",", -1)) {
            String[] kv = entry.split(";", -1)[0].split("=", -1);
            if (kv.length >= 2 && Js.trim(kv[0]).equals("session.id")) {
                String v;
                try {
                    v = Js.decodeURIComponent(Js.trim(String.join("=", java.util.Arrays.copyOfRange(kv, 1, kv.length))));
                } catch (IllegalArgumentException e) {
                    return null;
                }
                return !v.isEmpty() && v.length() <= 128 ? v : null;
            }
        }
        return null;
    }

    private boolean isSecure(HttpServletRequest req) {
        if (req.isSecure()) return true;
        if (opts.trustProxy <= 0) return false;
        String proto = nullToEmpty(header(req, "X-Forwarded-Proto"));
        return Js.trim(proto.split(",", -1)[0]).equals("https");
    }

    /** The request target as the client sent it: path and query, undecoded. */
    static String originalUrl(HttpServletRequest req) {
        String uri = req.getRequestURI();
        if (uri == null || uri.isEmpty()) uri = "/";
        String q = req.getQueryString();
        return q == null ? uri : uri + "?" + q;
    }

    /** Never evaluated: only when every reading of the path is on the list. */
    private boolean alwaysAllowed(PathPattern.Views views) {
        if (views.truncated()) return false;
        for (String view : views.all()) {
            boolean listed = false;
            for (String p : opts.alwaysAllowPaths) if (PathPattern.matchesPattern(p, view)) { listed = true; break; }
            if (!listed) return false;
        }
        return true;
    }

    /** The path the container matched the application's servlets against (decoded), or an empty list. */
    private static List<String> routedPath(HttpServletRequest req) {
        String path = nullToEmpty(req.getContextPath()) + nullToEmpty(req.getServletPath()) + nullToEmpty(req.getPathInfo());
        return path.isEmpty() ? List.of() : List.of(path);
    }

    /**
     * The method a POST asks to be handled as (X-HTTP-Method-Override, read by method-override filters and by many API
     * gateways), so a rule for PUT or DELETE covers it as well.
     */
    private static List<String> overriddenMethods(HttpServletRequest req, String method) {
        if (!method.equals("POST")) return List.of();
        List<String> out = new ArrayList<>(0);
        for (String name : METHOD_OVERRIDE_HEADERS) {
            for (String v : nullToEmpty(joined(req, name, ",")).split(",", -1)) {
                String m = Js.trim(v);
                if (m.matches("[A-Za-z]{1,16}")) out.add(m);
            }
        }
        return out;
    }

    private static final List<String> METHOD_OVERRIDE_HEADERS = List.of("X-HTTP-Method-Override", "X-HTTP-Method", "X-Method-Override");

    /** A path on this site: leading slashes and backslashes collapse to one, so //evil.example cannot redirect off-site. */
    static String safeLocalPath(String path) {
        String p = path == null ? "" : path;
        int i = 0;
        while (i < p.length() && (p.charAt(i) == '/' || p.charAt(i) == '\\')) i++;
        return "/" + p.substring(i);
    }

    /**
     * The client address. Without trustProxy it is the socket address. With it, X-Forwarded-For is read from the RIGHT:
     * each proxy appends the address it received the request from, so the left-most entries are whatever the client sent.
     */
    String clientIp(HttpServletRequest req) {
        String remote = req.getRemoteAddr();
        int hops = opts.trustProxy;
        if (hops <= 0) return remote;
        List<String> list = new ArrayList<>();
        for (String s : nullToEmpty(joined(req, "X-Forwarded-For", ", ")).split(",", -1)) {
            String t = Js.trim(s);
            if (!t.isEmpty()) list.add(t);
        }
        if (list.isEmpty()) return remote;
        return list.get(Math.max(0, list.size() - hops));
    }

    private String absoluteUrl(HttpServletRequest req) {
        String host = opts.trustProxy > 0 ? header(req, "X-Forwarded-Host") : null;
        if (host == null || host.isEmpty()) host = header(req, "Host");
        if (host == null || host.isEmpty()) host = "localhost";
        return (isSecure(req) ? "https" : "http") + "://" + Js.trim(host.split(",", -1)[0]) + originalUrl(req);
    }

    private String verifyUrl(Policy policy, HttpServletRequest req) {
        String sep = policy.verifyUrl.contains("?") ? "&" : "?";
        return policy.verifyUrl + sep + "return=" + Js.encodeURIComponent(absoluteUrl(req));
    }

    static String htmlEncode(String s) {
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;").replace("'", "&#39;");
    }

    private static void sendJson(HttpServletResponse res, int status, Map<String, ?> body, Map<String, String> extra) throws IOException {
        byte[] bytes = BpJson.write(body).getBytes(StandardCharsets.UTF_8);
        res.setStatus(status);
        res.setContentType("application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        for (Map.Entry<String, String> e : extra.entrySet()) res.setHeader(e.getKey(), e.getValue());
        res.setContentLength(bytes.length);
        res.getOutputStream().write(bytes);
        res.flushBuffer();
    }

    private static void redirect(HttpServletResponse res, String location) throws IOException {
        res.setStatus(302);
        res.setHeader("Location", location);
        res.setHeader("Cache-Control", "no-store");
        res.setContentLength(0);
        res.flushBuffer();
    }
}
