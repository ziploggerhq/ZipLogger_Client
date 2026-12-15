package dev.ziplogger.botprotection;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.AlgorithmParameters;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.ECFieldFp;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.security.spec.EllipticCurve;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/** ZipLogger verification tokens: ES256 JWS, {@code typ: zlbv}, validated against the policy's public keys. */
public final class VerificationToken {
    private VerificationToken() {}

    static final String ISSUER = "ziplogger";
    static final String TOKEN_TYPE = "zlbv";
    static final int SKEW_SECONDS = 60;
    static final int MAX_TOKEN_LENGTH = 2048;

    public static final String MISSING = "missing";
    public static final String VALID = "valid";
    public static final String MALFORMED = "malformed";
    public static final String BAD_SIGNATURE = "bad_signature";
    public static final String UNKNOWN_KEY = "unknown_key";
    public static final String EXPIRED = "expired";
    public static final String NOT_YET_VALID = "not_yet_valid";
    public static final String WRONG_TENANT = "wrong_tenant";
    public static final String WRONG_SITE = "wrong_site";
    public static final String WRONG_SESSION = "wrong_session";
    public static final String WRONG_BROWSER = "wrong_browser";
    public static final String REVOKED = "revoked";

    /** A token's claims, with the reference implementation's defaults applied. */
    public static final class Claims {
        final double version;
        final String issuer;
        final String tenant;
        final String site;
        final String session;
        final String classification;
        final double humanScore;
        final String category;
        final String userAgentHash;
        final double issuedAt;
        final double expiresAt;
        final String id;

        Claims(double version, String issuer, String tenant, String site, String session, String classification,
               double humanScore, String category, String userAgentHash, double issuedAt, double expiresAt, String id) {
            this.version = version; this.issuer = issuer; this.tenant = tenant; this.site = site; this.session = session;
            this.classification = classification; this.humanScore = humanScore; this.category = category;
            this.userAgentHash = userAgentHash; this.issuedAt = issuedAt; this.expiresAt = expiresAt; this.id = id;
        }

        public String session() { return session; }
        /** {@code human}, {@code bot} or {@code unknown} (may be null when the token says null). */
        public String classification() { return classification; }
        public double humanScore() { return humanScore; }
        public String category() { return category; }
        public long issuedAt() { return (long) issuedAt; }
        public long expiresAt() { return (long) expiresAt; }
        public String id() { return id; }
    }

    /** The outcome of validating a token: a status and, once the signature checked out, the claims. */
    public record Result(String status, Claims claims) {}

    private static final Result MISSING_RESULT = new Result(MISSING, null);
    private static final Result MALFORMED_RESULT = new Result(MALFORMED, null);

    static byte[] fromBase64Url(String s) {
        if (s == null || s.length() % 4 == 1) throw new IllegalArgumentException("bad base64url");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            boolean ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_';
            if (!ok) throw new IllegalArgumentException("bad base64url");
        }
        return Base64.getUrlDecoder().decode(s);
    }

    static String base64Url(byte[] bytes) { return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes); }

    static byte[] sha256(byte[] data) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(data);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    /** The token's browser binding: first 16 bytes of SHA-256 of the User-Agent, base64url. */
    public static String hashUserAgent(String userAgent) {
        byte[] digest = sha256(Js.utf8(userAgent == null ? "" : userAgent));
        byte[] first = new byte[16];
        System.arraycopy(digest, 0, first, 0, 16);
        return base64Url(first);
    }

    /** Constant-time string comparison (UTF-8 bytes). */
    static boolean fixedEquals(String a, String b) {
        return MessageDigest.isEqual(Js.utf8(a == null ? "" : a), Js.utf8(b == null ? "" : b));
    }

    private static final Map<String, PublicKey> KEY_CACHE = new ConcurrentHashMap<>();
    private static volatile ECParameterSpec p256;

    private static ECParameterSpec p256() throws Exception {
        ECParameterSpec spec = p256;
        if (spec == null) {
            AlgorithmParameters params = AlgorithmParameters.getInstance("EC");
            params.init(new ECGenParameterSpec("secp256r1"));
            spec = params.getParameterSpec(ECParameterSpec.class);
            p256 = spec;
        }
        return spec;
    }

    private static PublicKey publicKey(Policy.Key k) throws Exception {
        String id = Js.str(k.kid) + ":" + Js.str(k.x) + ":" + Js.str(k.y);
        PublicKey key = KEY_CACHE.get(id);
        if (key != null) return key;
        if (!(k.x instanceof String xs) || !(k.y instanceof String ys)) throw new IllegalArgumentException("invalid JWK");
        byte[] xb = fromBase64Url(xs);
        byte[] yb = fromBase64Url(ys);
        if (xb.length != 32 || yb.length != 32) throw new IllegalArgumentException("invalid JWK");
        ECParameterSpec spec = p256();
        BigInteger x = new BigInteger(1, xb);
        BigInteger y = new BigInteger(1, yb);
        EllipticCurve curve = spec.getCurve();
        BigInteger p = ((ECFieldFp) curve.getField()).getP();
        if (x.compareTo(p) >= 0 || y.compareTo(p) >= 0) throw new IllegalArgumentException("invalid JWK");
        // On the curve: y^2 = x^3 + ax + b (mod p). Java's KeyFactory does not check this itself.
        BigInteger lhs = y.multiply(y).mod(p);
        BigInteger rhs = x.pow(3).add(curve.getA().multiply(x)).add(curve.getB()).mod(p);
        if (!lhs.equals(rhs)) throw new IllegalArgumentException("invalid JWK: point not on P-256");
        key = KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(new ECPoint(x, y), spec));
        if (KEY_CACHE.size() > 64) KEY_CACHE.clear();
        KEY_CACHE.put(id, key);
        return key;
    }

    private static boolean isStr(Map<String, Object> c, String f) {
        Object v = Js.get(c, f);
        return v == Js.UNDEFINED || v == null || v instanceof String;
    }

    private static boolean isInt(Map<String, Object> c, String f) {
        Object v = Js.get(c, f);
        if (v == Js.UNDEFINED) return true;
        return v instanceof Double d && !Double.isInfinite(d) && !Double.isNaN(d) && d == Math.rint(d);
    }

    private static String strOrDefault(Map<String, Object> c, String f, String fallback) {
        Object v = Js.get(c, f);
        return Js.isNullish(v) ? fallback : (String) v;
    }

    private static double numOrDefault(Map<String, Object> c, String f, double fallback) {
        Object v = Js.get(c, f);
        return Js.isNullish(v) ? fallback : (Double) v;
    }

    static Claims readClaims(String json) {
        Map<String, Object> c = Js.object(BpJson.parse(json));
        if (c == null) throw new IllegalArgumentException("claims");
        for (String f : new String[] {"iss", "tid", "site", "sid", "cls", "cat", "uah", "jti"}) {
            if (!isStr(c, f)) throw new IllegalArgumentException(f);
        }
        if (!isInt(c, "v") || !isInt(c, "iat") || !isInt(c, "exp")) throw new IllegalArgumentException("numbers");
        Object hs = Js.get(c, "hs");
        if (hs != Js.UNDEFINED && !(hs instanceof Double)) throw new IllegalArgumentException("hs");
        Object iss = Js.get(c, "iss");
        Object cls = Js.get(c, "cls");
        return new Claims(
                numOrDefault(c, "v", 1),
                iss == Js.UNDEFINED ? ISSUER : (String) iss,
                strOrDefault(c, "tid", ""),
                strOrDefault(c, "site", ""),
                strOrDefault(c, "sid", ""),
                cls == Js.UNDEFINED ? "unknown" : (String) cls,
                numOrDefault(c, "hs", 0),
                strOrDefault(c, "cat", null),
                strOrDefault(c, "uah", ""),
                numOrDefault(c, "iat", 0),
                numOrDefault(c, "exp", 0),
                strOrDefault(c, "jti", ""));
    }

    /** JavaScript {@code Date.parse} for the ISO-8601 forms ZipLogger publishes; NaN when unparseable. */
    static double parseDateMs(String text) {
        try { return OffsetDateTime.parse(text).toInstant().toEpochMilli(); } catch (RuntimeException ignored) { }
        try { return Instant.parse(text).toEpochMilli(); } catch (RuntimeException ignored) { }
        try { return LocalDate.parse(text).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(); } catch (RuntimeException ignored) { }
        try { return LocalDateTime.parse(text).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli(); } catch (RuntimeException ignored) { }
        return Double.NaN;
    }

    /**
     * Validates a verification token against a policy and the request it came with. Never throws.
     * {@code sessionId == null}: not session-bound (cookie). Anything else, {@code ""} included, must be the token's own session.
     */
    public static Result validate(String token, Policy policy, String userAgent, String sessionId, long nowMs) {
        if (token == null || Js.trim(token).isEmpty()) return MISSING_RESULT;
        if (token.length() > MAX_TOKEN_LENGTH) return MALFORMED_RESULT;
        String[] parts = token.split("\\.", -1);
        if (parts.length != 3) return MALFORMED_RESULT;
        Object kid;
        try {
            Map<String, Object> header = Js.object(BpJson.parse(new String(fromBase64Url(parts[0]), StandardCharsets.UTF_8)));
            if (header == null) return MALFORMED_RESULT;
            // Only ES256: "none", HS256 with the public key as a secret and every other confusion stop here.
            if (!"ES256".equals(Js.get(header, "alg")) || !TOKEN_TYPE.equals(Js.get(header, "typ"))) return MALFORMED_RESULT;
            kid = Js.get(header, "kid");
            if (!Js.isNullish(kid) && !(kid instanceof String)) return MALFORMED_RESULT;
            if (Js.isNullish(kid)) kid = null;
        } catch (RuntimeException e) {
            return MALFORMED_RESULT;
        }

        Policy.Key key = null;
        if (kid != null) {
            for (Policy.Key k : policy.keys) {
                if (kid.equals(k.kid)) { key = k; break; }
            }
        }
        if (key == null) return new Result(UNKNOWN_KEY, null);

        byte[] signature;
        try { signature = fromBase64Url(parts[2]); } catch (RuntimeException e) { return MALFORMED_RESULT; }
        if (signature.length != 64) return new Result(BAD_SIGNATURE, null);
        boolean ok;
        try {
            Signature verifier = Signature.getInstance("SHA256withECDSAinP1363Format");
            verifier.initVerify(publicKey(key));
            verifier.update((parts[0] + "." + parts[1]).getBytes(StandardCharsets.ISO_8859_1));
            ok = verifier.verify(signature);
        } catch (Exception e) {
            ok = false;
        }
        if (!ok) return new Result(BAD_SIGNATURE, null);

        Claims c;
        try {
            c = readClaims(new String(fromBase64Url(parts[1]), StandardCharsets.UTF_8));
        } catch (RuntimeException e) {
            return MALFORMED_RESULT;
        }
        if (!ISSUER.equals(c.issuer) || c.version != 1) return MALFORMED_RESULT;

        double now = Math.floor(nowMs / 1000.0);
        if (c.expiresAt + SKEW_SECONDS < now) return new Result(EXPIRED, c);
        if (c.issuedAt - SKEW_SECONDS > now) return new Result(NOT_YET_VALID, c);
        if (!fixedEquals(c.tenant, Js.strOr(policy.tenant, ""))) return new Result(WRONG_TENANT, c);
        if (!fixedEquals(c.site, Js.strOr(policy.site, ""))) return new Result(WRONG_SITE, c);
        if (Js.truthy(policy.revokedBefore)) {
            double before = Math.floor(parseDateMs(Js.str(policy.revokedBefore)) / 1000);
            if (c.issuedAt < before) return new Result(REVOKED, c);
        }
        for (Object revoked : policy.revokedTokenIds) {
            if (c.id.equals(revoked)) return new Result(REVOKED, c);
        }
        if (!fixedEquals(c.userAgentHash, hashUserAgent(userAgent))) return new Result(WRONG_BROWSER, c);
        if (sessionId != null && !fixedEquals(c.session, sessionId)) return new Result(WRONG_SESSION, c);
        return new Result(VALID, c);
    }
}
