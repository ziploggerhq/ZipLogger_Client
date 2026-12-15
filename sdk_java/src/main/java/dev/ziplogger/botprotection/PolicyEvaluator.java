package dev.ziplogger.botprotection;

import java.util.ArrayList;
import java.util.List;

/**
 * The decision for one request. Pure: the same policy, request, clock and availability always give the same answer.
 *
 * <p><b>A path with more than one reading.</b> An unusual path ({@code %2F}, {@code ..}, {@code ;x}, a backslash, an
 * absolute-form target) can be read in several ways, and the application's router picks one the filter cannot know
 * ({@link PathPattern#views}). Every reading is judged on its own and the strictest verdict wins: block or
 * unavailable, then challenge, then would-block, would-challenge, allowed under a rule, allowed without one. So an
 * exclusion only lets a request through when it covers every reading, and writing a path differently never reaches a
 * more lenient rule. An exclusion that names a file type ({@link PathPattern#isFileType}) covers GET and HEAD only.
 * A path longer than {@link PathPattern#MAX_PATH_LENGTH} is not matched at all: no exclusion applies and every rule
 * that covers the method is judged.
 */
public final class PolicyEvaluator {
    private PolicyEvaluator() {}

    /**
     * What the decision needs to know about a request. {@code path} is the raw request target (path and query);
     * {@code sessionId == null} means the token is not session-bound (it came from the cookie).
     *
     * <p>{@code otherPaths} are the same request's path as other layers see it (the container's decoded path): the
     * application may route on any of them, so each is judged too. {@code otherMethods} are other methods the
     * application may handle the request as (a method-override header, a form's {@code _method} field): a rule
     * limited to certain methods applies when it names any of them.
     */
    public record Request(String method, String path, String userAgent, String clientIp, String token,
                          String sessionId, String automationSecret, List<String> otherPaths, List<String> otherMethods) {
        public Request {
            otherPaths = otherPaths == null ? List.of() : otherPaths;
            otherMethods = otherMethods == null ? List.of() : otherMethods;
        }

        public Request(String method, String path, String userAgent, String clientIp, String token,
                       String sessionId, String automationSecret) {
            this(method, path, userAgent, clientIp, token, sessionId, automationSecret, List.of(), List.of());
        }

        /** Every reading of this request's path ({@link PathPattern#views}). */
        PathPattern.Views views() {
            String[] targets = new String[1 + otherPaths.size()];
            targets[0] = path;
            for (int i = 0; i < otherPaths.size(); i++) targets[i + 1] = otherPaths.get(i);
            return PathPattern.views(targets);
        }
    }

    /** The decision: what to do ({@code action}), what the rule wanted ({@code intended}) and what is recorded. */
    public static final class Decision {
        final String action;
        final String intended;
        final Policy.Rule rule;
        final String outcome;
        final String reason;
        final String tokenStatus;
        final VerificationToken.Claims claims;
        final String normalizedPath;

        Decision(String action, String intended, Policy.Rule rule, String outcome, String reason, String tokenStatus,
                 VerificationToken.Claims claims, String normalizedPath) {
            this.action = action; this.intended = intended; this.rule = rule; this.outcome = outcome; this.reason = reason;
            this.tokenStatus = tokenStatus; this.claims = claims; this.normalizedPath = normalizedPath;
        }

        /** {@code allow}, {@code challenge}, {@code block} or {@code unavailable}. */
        public String action() { return action; }
        public String intended() { return intended; }
        /** The rule that applied, or {@code null}. */
        public Policy.Rule rule() { return rule; }
        /** {@code allowed}, {@code challenged}, {@code blocked}, {@code unavailable}, {@code would_challenge} or {@code would_block}. */
        public String outcome() { return outcome; }
        public String reason() { return reason; }
        public String tokenStatus() { return tokenStatus; }
        public VerificationToken.Claims claims() { return claims; }
        public String normalizedPath() { return normalizedPath; }

        @Override public String toString() {
            return action + " " + outcome + " " + reason + " " + (rule == null ? "-" : rule.id());
        }
    }

    private static boolean isActive(Policy.Rule rule) { return "monitor".equals(rule.mode) || "enforce".equals(rule.mode); }

    /** The request's methods, upper-case, the real one first, no duplicates. */
    public static List<String> methods(String method, List<String> others) {
        List<String> list = new ArrayList<>(1);
        list.add(method == null || method.isEmpty() ? "GET" : Js.upper(method));
        if (others != null) {
            for (String o : others) {
                if (o == null || o.isEmpty()) continue;
                String u = Js.upper(o);
                if (!list.contains(u)) list.add(u);
            }
        }
        return list;
    }

    /** Whether the rule's method list is empty or names one of the request's methods. */
    private static boolean covers(Policy.Rule rule, List<String> methods) {
        if (rule.methods.isEmpty()) return true;
        for (String m : methods) {
            for (String x : rule.methods) {
                String u = Js.upper(x);
                // HEAD is a GET without the body (servers route it to GET handlers), so a GET rule covers it too.
                if (u.equals(m) || (m.equals("HEAD") && u.equals("GET"))) return true;
            }
        }
        return false;
    }

    private static boolean excludedBy(List<String> exclusions, List<String> methods, String view) {
        for (String x : exclusions) {
            if (PathPattern.exclusionApplies(x, methods) && PathPattern.matchesPattern(x, view)) return true;
        }
        return false;
    }

    /** The rule that covers one reading of a path for a request with one method, or null. */
    public static Policy.Rule selectRule(Policy policy, String method, String normalizedPath) {
        return selectRule(policy, methods(method, null), normalizedPath);
    }

    /**
     * The rule that covers one reading of a path ({@link PathPattern#views}), or null: lowest priority, then most
     * specific pattern, then the older rule. {@code methods} are upper-case ({@link #methods}).
     */
    public static Policy.Rule selectRule(Policy policy, List<String> methods, String normalizedPath) {
        Policy.Rule best = null;
        int bestSpecificity = -1;
        for (Policy.Rule rule : policy.rules) {
            if (!isActive(rule) || !covers(rule, methods)) continue;
            int spec = -1;
            if ("website".equals(rule.scope) && rule.patternsMissingOrEmpty) {
                if (PathPattern.matchesPattern("/**", normalizedPath)) spec = Math.max(spec, PathPattern.specificity("/**"));
            } else {
                for (String p : rule.patterns) if (PathPattern.matchesPattern(p, normalizedPath)) spec = Math.max(spec, PathPattern.specificity(p));
            }
            if (spec < 0) continue;
            if (excludedBy(rule.exclusions, methods, normalizedPath)) continue;
            if (best == null || rule.priority < best.priority
                    || (rule.priority == best.priority && spec > bestSpecificity)
                    || (rule.priority == best.priority && spec == bestSpecificity && rule.order < best.order)) {
                best = rule;
                bestSpecificity = spec;
            }
        }
        return best;
    }

    /** What one or more readings of the path come under: a rule, or no rule with the reason. */
    private record Reading(Policy.Rule rule, String reason) {}

    private static boolean hasReason(List<Reading> list, String reason) {
        for (Reading r : list) if (r.rule == null && r.reason.equals(reason)) return true;
        return false;
    }

    private static boolean hasRule(List<Reading> list, Policy.Rule rule) {
        for (Reading r : list) if (r.rule == rule) return true;
        return false;
    }

    /**
     * What each reading of the path comes under, in the order of the readings: a rule (each rule once), or no rule
     * with the reason (excluded, no_rule). A path too long to read comes under every rule that covers its methods.
     */
    private static List<Reading> readings(Policy policy, List<String> methods, PathPattern.Views views) {
        List<Reading> list = new ArrayList<>(1);
        if (views.truncated()) {
            for (Policy.Rule rule : policy.rules) if (isActive(rule) && covers(rule, methods)) list.add(new Reading(rule, ""));
            if (list.isEmpty()) list.add(new Reading(null, "no_rule"));
            return list;
        }
        for (String view : views.all()) {
            if (excludedBy(policy.exclusions, methods, view)) {
                if (!hasReason(list, "excluded")) list.add(new Reading(null, "excluded"));
                continue;
            }
            Policy.Rule rule = selectRule(policy, methods, view);
            if (rule != null) {
                if (!hasRule(list, rule)) list.add(new Reading(rule, ""));
            } else if (!hasReason(list, "no_rule")) list.add(new Reading(null, "no_rule"));
        }
        return list;
    }

    /** How strict a verdict is: the higher one wins between two readings of the same path. */
    private static int severity(Decision d) {
        if (!"allow".equals(d.action)) return "challenge".equals(d.action) ? 4 : 5; // block, unavailable
        if ("would_block".equals(d.outcome)) return 3;
        if ("would_challenge".equals(d.outcome)) return 2;
        return d.rule != null ? 1 : 0;
    }

    static boolean isTrustedAutomation(Policy policy, Request request) {
        for (Policy.TrustedAutomation t : policy.trustedAutomation) {
            if (Js.truthy(t.secretHash) && request.automationSecret() != null && !request.automationSecret().isEmpty()) {
                String hash = Js.hex(VerificationToken.sha256(Js.utf8(request.automationSecret())));
                if (VerificationToken.fixedEquals(hash, Js.lower(Js.str(t.secretHash)))) return true;
            }
            String ip = request.clientIp();
            if (!t.cidrs.isEmpty() && ip != null && !ip.isEmpty()) {
                boolean inside = false;
                for (String c : t.cidrs) if (CidrMatcher.cidrContains(c, ip)) { inside = true; break; }
                if (inside) {
                    String ua = request.userAgent() == null ? "" : request.userAgent();
                    if (!Js.truthy(t.userAgentContains) || Js.lower(ua).contains(Js.lower(Js.str(t.userAgentContains)))) return true;
                }
            }
        }
        return false;
    }

    private static String unknownAction(Policy.Rule rule) {
        if ("allow".equals(rule.unknownPolicy)) return "allow";
        if ("block".equals(rule.unknownPolicy)) return "block";
        return "challenge";
    }

    private static Decision allowDecision(String path, Policy.Rule rule, String reason) {
        return new Decision("allow", "allow", rule, "allowed", reason, VerificationToken.MISSING, null, path);
    }

    private static Decision finish(String path, Policy.Rule rule, String intended, String reason, String status, VerificationToken.Claims claims) {
        boolean enforce = "enforce".equals(rule.mode);
        String action = enforce ? intended : "allow";
        String outcome = "allowed";
        if (intended.equals("block")) outcome = enforce ? "blocked" : "would_block";
        else if (intended.equals("challenge")) outcome = enforce ? "challenged" : "would_challenge";
        else if (intended.equals("unavailable")) outcome = enforce ? "unavailable" : "would_block";
        return new Decision(action, intended, rule, outcome, reason, status, claims, path);
    }

    /**
     * The rules {@link #evaluate} would judge the request by (protection on; one per reading of the path that is not
     * excluded). Lets the filter skip work that only matters under a rule, such as crawler DNS lookups.
     */
    public static List<Policy.Rule> applicableRules(Policy policy, List<String> methods, PathPattern.Views views) {
        List<Policy.Rule> out = new ArrayList<>(1);
        if (!policy.enabled) return out;
        for (Reading r : readings(policy, methods, views)) if (r.rule != null) out.add(r.rule);
        return out;
    }

    /** The rule {@link #evaluate} would apply to one reading of a path with one method (protection on, not excluded), or null. */
    public static Policy.Rule applicableRule(Policy policy, String method, String normalizedPath) {
        if (!policy.enabled) return null;
        List<String> methods = methods(method, null);
        if (excludedBy(policy.exclusions, methods, normalizedPath)) return null;
        return selectRule(policy, methods, normalizedPath);
    }

    /**
     * Decides one request: every reading of its path is judged on its own and the strictest verdict is the answer
     * (the earlier reading wins a tie).
     * @param verificationAvailable whether ZipLogger confirmed the policy recently
     * @param verifiedCrawlerCategory the category of a crawler verified by DNS, or null
     */
    public static Decision evaluate(Policy policy, Request request, long nowMs, boolean verificationAvailable, String verifiedCrawlerCategory) {
        PathPattern.Views views = request.views();
        String path = views.canonical();
        if (!policy.enabled) return allowDecision(path, null, "protection_off");
        Decision strictest = null;
        for (Reading reading : readings(policy, methods(request.method(), request.otherMethods()), views)) {
            Decision decision = reading.rule == null
                    ? allowDecision(path, null, reading.reason)
                    : judge(policy, request, reading.rule, path, nowMs, verificationAvailable, verifiedCrawlerCategory);
            if (strictest == null || severity(decision) > severity(strictest)) strictest = decision;
        }
        return strictest;
    }

    /** The verdict of one rule on the request. */
    private static Decision judge(Policy policy, Request request, Policy.Rule rule, String path, long nowMs,
                                  boolean verificationAvailable, String verifiedCrawlerCategory) {
        if (isTrustedAutomation(policy, request)) return allowDecision(path, rule, "trusted_automation");
        if (!rule.allowCategories.isEmpty() && verifiedCrawlerCategory != null && !verifiedCrawlerCategory.isEmpty()
                && rule.allowCategories.contains(verifiedCrawlerCategory)) {
            return allowDecision(path, rule, "verified_crawler");
        }

        VerificationToken.Result r = VerificationToken.validate(request.token(), policy, request.userAgent(), request.sessionId(), nowMs);
        String status = r.status();
        VerificationToken.Claims claims = r.claims();
        String intended;
        String reason;
        if (status.equals(VerificationToken.VALID) && claims != null) {
            if ("human".equals(claims.classification) && claims.humanScore >= rule.humanThreshold) {
                return finish(path, rule, "allow", "verified_human", status, claims);
            }
            if ("bot".equals(claims.classification) && 1 - claims.humanScore >= rule.botThreshold) {
                return finish(path, rule, "block", "bot", status, claims);
            }
            intended = unknownAction(rule);
            reason = "below_threshold";
        } else {
            reason = status.equals(VerificationToken.MISSING) ? "unverified" : status.equals(VerificationToken.EXPIRED) ? "expired_token" : "invalid_token";
            intended = unknownAction(rule);
        }
        if (!intended.equals("allow") && !verificationAvailable) {
            return "closed".equals(rule.failMode)
                    ? finish(path, rule, "unavailable", "fail_closed", status, claims)
                    : finish(path, rule, "allow", "fail_open", status, claims);
        }
        return finish(path, rule, intended, reason, status, claims);
    }
}
