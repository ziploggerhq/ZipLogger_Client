package dev.ziplogger.botprotection;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;

/**
 * A site's protection policy as ZipLogger publishes it ({@code GET /bot/v1/policy}). Immutable. Fields keep the
 * reference implementation's JavaScript semantics: a missing number compares as NaN (never true), a missing list
 * is empty, and a field of the wrong type counts as missing.
 */
public final class Policy {
    /** The policy format this version understands. */
    public static final int FORMAT = 1;

    final Map<String, Object> raw;
    final Object version;
    final Object tenant;
    final Object site;
    final boolean enabled;
    final String verifyUrl;
    final String cookieName;
    final String headerName;
    final String tokenParam;
    final List<Key> keys;
    final Object revokedBefore;
    final List<Object> revokedTokenIds;
    final List<String> exclusions;
    final List<TrustedAutomation> trustedAutomation;
    final List<Rule> rules;
    final String blockPageHtml;
    final Object refreshSeconds;
    final Object reportSeconds;
    final Object unavailableAfterSeconds;

    private Policy(Map<String, Object> m) {
        raw = m;
        version = Js.get(m, "version");
        tenant = Js.get(m, "tenant");
        site = Js.get(m, "site");
        enabled = Js.truthy(Js.get(m, "enabled"));
        verifyUrl = Js.stringOrNull(Js.get(m, "verifyUrl"));
        cookieName = Js.str(Js.get(m, "cookieName"));
        headerName = Js.str(Js.get(m, "headerName"));
        tokenParam = Js.str(Js.get(m, "tokenParam"));
        List<Key> ks = new ArrayList<>();
        for (Object o : Js.list(Js.get(m, "keys"))) {
            Map<String, Object> k = Js.object(o);
            if (k != null) ks.add(new Key(Js.get(k, "kid"), Js.get(k, "x"), Js.get(k, "y")));
        }
        keys = Collections.unmodifiableList(ks);
        revokedBefore = Js.get(m, "revokedBefore");
        revokedTokenIds = Js.list(Js.get(m, "revokedTokenIds"));
        exclusions = Js.strings(Js.get(m, "exclusions"));
        List<TrustedAutomation> ts = new ArrayList<>();
        for (Object o : Js.list(Js.get(m, "trustedAutomation"))) {
            Map<String, Object> t = Js.object(o);
            if (t != null) ts.add(new TrustedAutomation(t));
        }
        trustedAutomation = Collections.unmodifiableList(ts);
        List<Rule> rs = new ArrayList<>();
        for (Object o : Js.list(Js.get(m, "rules"))) {
            Map<String, Object> r = Js.object(o);
            if (r != null) rs.add(new Rule(r));
        }
        rules = Collections.unmodifiableList(rs);
        blockPageHtml = Js.stringOrNull(Js.get(m, "blockPageHtml"));
        refreshSeconds = Js.get(m, "refreshSeconds");
        reportSeconds = Js.get(m, "reportSeconds");
        unavailableAfterSeconds = Js.get(m, "unavailableAfterSeconds");
    }

    /** Parses a policy document. Throws {@link IllegalArgumentException} for text that is not a JSON object. */
    public static Policy parse(String json) {
        Map<String, Object> m = Js.object(BpJson.parse(json));
        if (m == null) throw new IllegalArgumentException("the policy is not a JSON object");
        return new Policy(m);
    }

    static Policy fromMap(Map<String, Object> m) { return new Policy(m); }

    /** Whether the document is in a format this version understands ({@code format === 1}). */
    public boolean isSupportedFormat() {
        Object f = Js.get(raw, "format");
        return f instanceof Double d && d == FORMAT;
    }

    public String site() { return Js.isNullish(site) ? null : Js.str(site); }

    public String tenant() { return Js.isNullish(tenant) ? null : Js.str(tenant); }

    /** The policy version as published (a number), or 0 when absent. */
    public Object version() { return Js.isNullish(version) ? Double.valueOf(0) : version; }

    public boolean enabled() { return enabled; }

    public String verifyUrl() { return verifyUrl; }

    public String cookieName() { return cookieName; }

    public String headerName() { return headerName; }

    public String tokenParam() { return tokenParam; }

    public List<Rule> rules() { return rules; }

    public String blockPageHtml() { return blockPageHtml; }

    /** A published verification key (P-256, JWK coordinates). */
    static final class Key {
        final Object kid;
        final Object x;
        final Object y;

        Key(Object kid, Object x, Object y) { this.kid = kid; this.x = x; this.y = y; }
    }

    static final class TrustedAutomation {
        final Object secretHash;
        final List<String> cidrs;
        final Object userAgentContains;

        TrustedAutomation(Map<String, Object> t) {
            secretHash = Js.get(t, "secretHash");
            cidrs = Js.strings(Js.get(t, "cidrs"));
            userAgentContains = Js.get(t, "userAgentContains");
        }
    }

    /** One protection rule. */
    public static final class Rule {
        final Object id;
        final String scope;
        final String mode;
        final boolean patternsMissingOrEmpty;
        final List<String> patterns;
        final List<String> exclusions;
        final List<String> methods;
        final double humanThreshold;
        final double botThreshold;
        final Object unknownPolicy;
        final Object failMode;
        final List<Object> allowCategories;
        final double priority;
        final double order;

        Rule(Map<String, Object> r) {
            id = Js.get(r, "id");
            scope = Js.stringOrNull(Js.get(r, "scope"));
            mode = Js.stringOrNull(Js.get(r, "mode"));
            patterns = Js.strings(Js.get(r, "patterns"));
            patternsMissingOrEmpty = patterns.isEmpty();
            exclusions = Js.strings(Js.get(r, "exclusions"));
            methods = Js.strings(Js.get(r, "methods"));
            humanThreshold = Js.num(Js.get(r, "humanThreshold"));
            botThreshold = Js.num(Js.get(r, "botThreshold"));
            unknownPolicy = Js.get(r, "unknownPolicy");
            failMode = Js.get(r, "failMode");
            allowCategories = Js.list(Js.get(r, "allowCategories"));
            priority = Js.num(Js.get(r, "priority"));
            order = Js.num(Js.get(r, "order"));
        }

        /** The rule id, or {@code null}. */
        public String id() { return Js.isNullish(id) ? null : Js.str(id); }

        /** {@code page}, {@code api} or {@code website}. */
        public String scope() { return scope; }

        /** {@code enforce}, {@code monitor} or {@code disabled}. */
        public String mode() { return mode; }

        @Override public String toString() { return "Rule(" + id() + ")"; }
    }
}
