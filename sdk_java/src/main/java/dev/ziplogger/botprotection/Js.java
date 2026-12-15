package dev.ziplogger.botprotection;

import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetEncoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * The few JavaScript semantics the reference implementation (Node) relies on, so the port decides
 * exactly the same way: {@code String(x)}, truthiness, {@code trim()}, UTF-8 with U+FFFD for lone
 * surrogates, and the URI component codecs.
 */
final class Js {
    private Js() {}

    /** Marker for "the key is absent" (JavaScript {@code undefined}), as opposed to JSON {@code null}. */
    static final Object UNDEFINED = new Object() { @Override public String toString() { return "undefined"; } };

    static Object get(Map<String, Object> map, String key) {
        if (map == null || !map.containsKey(key)) return UNDEFINED;
        return map.get(key);
    }

    static boolean isNullish(Object v) { return v == null || v == UNDEFINED; }

    /** JavaScript {@code String(v)}. */
    static String str(Object v) {
        if (v == UNDEFINED) return "undefined";
        if (v == null) return "null";
        if (v instanceof String s) return s;
        if (v instanceof Double d) {
            StringBuilder out = new StringBuilder();
            if (Double.isNaN(d)) return "NaN";
            if (Double.isInfinite(d)) return d > 0 ? "Infinity" : "-Infinity";
            BpJson.appendNumber(out, d);
            return out.toString();
        }
        if (v instanceof List<?> list) {
            StringBuilder out = new StringBuilder();
            for (int i = 0; i < list.size(); i++) {
                if (i > 0) out.append(',');
                Object e = list.get(i);
                if (!isNullish(e)) out.append(str(e));
            }
            return out.toString();
        }
        if (v instanceof Map<?, ?>) return "[object Object]";
        return String.valueOf(v);
    }

    /** {@code v ?? fallback} then {@code String()}; a non-string value keeps JavaScript's conversion. */
    static String strOr(Object v, String fallback) { return isNullish(v) ? fallback : str(v); }

    /** A string field, or {@code null} when it is absent, null or not a string. */
    static String stringOrNull(Object v) { return v instanceof String s ? s : null; }

    static boolean truthy(Object v) {
        if (isNullish(v)) return false;
        if (v instanceof Boolean b) return b;
        if (v instanceof Double d) return d != 0 && !Double.isNaN(d);
        if (v instanceof Number n) return n.doubleValue() != 0;
        if (v instanceof String s) return !s.isEmpty();
        return true;
    }

    /** A number field, or NaN (comparisons with NaN are false, as they are with {@code undefined}). */
    static double num(Object v) { return v instanceof Double d ? d : Double.NaN; }

    /** A list field ({@code x || []}); anything that is not a list counts as empty. */
    static List<Object> list(Object v) {
        if (v instanceof List<?> l) {
            @SuppressWarnings("unchecked") List<Object> cast = (List<Object>) l;
            return cast;
        }
        return Collections.emptyList();
    }

    static List<String> strings(Object v) {
        List<Object> raw = list(v);
        List<String> out = new ArrayList<>(raw.size());
        for (Object o : raw) out.add(o == null ? "null" : str(o));
        return Collections.unmodifiableList(out);
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> object(Object v) { return v instanceof Map<?, ?> m ? (Map<String, Object>) m : null; }

    static String lower(String s) { return s.toLowerCase(Locale.ROOT); }

    static String upper(String s) { return s.toUpperCase(Locale.ROOT); }

    /** JavaScript whitespace and line terminators, as {@code String.prototype.trim} removes them. */
    static boolean isJsSpace(char c) {
        switch (c) {
            case '\t': case '\n': case '\u000B': case '\f': case '\r': case ' ':
            case ' ': case ' ': case ' ': case ' ': case ' ':
            case ' ': case '　': case '﻿':
                return true;
            default:
                return c >= ' ' && c <= ' ';
        }
    }

    static String trim(String s) {
        if (s == null) return "";
        int a = 0;
        int b = s.length();
        while (a < b && isJsSpace(s.charAt(a))) a++;
        while (b > a && isJsSpace(s.charAt(b - 1))) b--;
        return s.substring(a, b);
    }

    private static final byte[] REPLACEMENT = {(byte) 0xEF, (byte) 0xBF, (byte) 0xBD};

    /** UTF-8 as Node encodes a JavaScript string: a lone surrogate becomes U+FFFD. */
    static byte[] utf8(String s) {
        boolean clean = true;
        for (int i = 0; i < s.length(); i++) {
            if (Character.isSurrogate(s.charAt(i))) { clean = false; break; }
        }
        if (clean) return s.getBytes(StandardCharsets.UTF_8);
        try {
            CharsetEncoder enc = StandardCharsets.UTF_8.newEncoder()
                    .onMalformedInput(CodingErrorAction.REPLACE)
                    .onUnmappableCharacter(CodingErrorAction.REPLACE)
                    .replaceWith(REPLACEMENT);
            ByteBuffer buf = enc.encode(CharBuffer.wrap(s));
            byte[] out = new byte[buf.remaining()];
            buf.get(out);
            return out;
        } catch (CharacterCodingException e) {
            return s.getBytes(StandardCharsets.UTF_8);
        }
    }

    static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) out.append(Character.forDigit((b >> 4) & 0xf, 16)).append(Character.forDigit(b & 0xf, 16));
        return out.toString();
    }

    // ------------------------------------------------------------------------------------------
    // URI codecs

    private static final String COMPONENT_SAFE = "-_.!~*'()";

    /** JavaScript {@code encodeURIComponent}. */
    static String encodeURIComponent(String s) {
        StringBuilder out = new StringBuilder(s.length() + 16);
        for (byte b : utf8(s)) {
            int c = b & 0xff;
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || (c < 0x80 && COMPONENT_SAFE.indexOf(c) >= 0)) {
                out.append((char) c);
            } else {
                out.append('%').append(Character.toUpperCase(Character.forDigit(c >> 4, 16))).append(Character.toUpperCase(Character.forDigit(c & 0xf, 16)));
            }
        }
        return out.toString();
    }

    /** JavaScript {@code decodeURIComponent}: throws {@link IllegalArgumentException} where it throws URIError. */
    static String decodeURIComponent(String s) {
        if (s.indexOf('%') < 0) return s;
        StringBuilder out = new StringBuilder(s.length());
        int i = 0;
        while (i < s.length()) {
            char c = s.charAt(i);
            if (c != '%') { out.append(c); i++; continue; }
            int b0 = hexByte(s, i);
            i += 3;
            if (b0 < 0x80) { out.append((char) b0); continue; }
            int n;
            if ((b0 & 0xE0) == 0xC0) n = 1;
            else if ((b0 & 0xF0) == 0xE0) n = 2;
            else if ((b0 & 0xF8) == 0xF0) n = 3;
            else throw new IllegalArgumentException("URI malformed");
            byte[] bytes = new byte[n + 1];
            bytes[0] = (byte) b0;
            for (int k = 1; k <= n; k++) {
                if (i >= s.length() || s.charAt(i) != '%') throw new IllegalArgumentException("URI malformed");
                int b = hexByte(s, i);
                if ((b & 0xC0) != 0x80) throw new IllegalArgumentException("URI malformed");
                bytes[k] = (byte) b;
                i += 3;
            }
            try {
                String decoded = StandardCharsets.UTF_8.newDecoder()
                        .onMalformedInput(CodingErrorAction.REPORT)
                        .onUnmappableCharacter(CodingErrorAction.REPORT)
                        .decode(ByteBuffer.wrap(bytes)).toString();
                out.append(decoded);
            } catch (CharacterCodingException e) {
                throw new IllegalArgumentException("URI malformed");
            }
        }
        return out.toString();
    }

    private static int hexByte(String s, int i) {
        if (i + 2 >= s.length()) throw new IllegalArgumentException("URI malformed");
        int hi = Character.digit(s.charAt(i + 1), 16);
        int lo = Character.digit(s.charAt(i + 2), 16);
        if (hi < 0 || lo < 0 || s.charAt(i + 1) > 0x7f || s.charAt(i + 2) > 0x7f) throw new IllegalArgumentException("URI malformed");
        return hi * 16 + lo;
    }

    /** The {@code application/x-www-form-urlencoded} parser behind {@code URLSearchParams}. */
    static List<String[]> parseQuery(String query) {
        List<String[]> pairs = new ArrayList<>();
        for (String part : query.split("&", -1)) {
            if (part.isEmpty()) continue;
            int eq = part.indexOf('=');
            String name = eq >= 0 ? part.substring(0, eq) : part;
            String value = eq >= 0 ? part.substring(eq + 1) : "";
            pairs.add(new String[] {formDecode(name), formDecode(value)});
        }
        return pairs;
    }

    /** Percent-decoding that leaves an invalid escape as it is and decodes bytes as UTF-8 with replacement. */
    static String formDecode(String s) {
        s = s.replace('+', ' ');
        if (s.indexOf('%') < 0) return s;
        java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '%' && i + 2 < s.length() && isAsciiHex(s.charAt(i + 1)) && isAsciiHex(s.charAt(i + 2))) {
                bytes.write(Character.digit(s.charAt(i + 1), 16) * 16 + Character.digit(s.charAt(i + 2), 16));
                i += 2;
            } else {
                byte[] b = utf8(String.valueOf(c));
                if (Character.isHighSurrogate(c) && i + 1 < s.length() && Character.isLowSurrogate(s.charAt(i + 1))) {
                    b = utf8(s.substring(i, i + 2));
                    i++;
                }
                bytes.write(b, 0, b.length);
            }
        }
        return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    }

    static boolean isAsciiHex(char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'); }

    /** The serializer behind {@code URLSearchParams.toString()}. */
    static String serializeQuery(List<String[]> pairs) {
        StringBuilder out = new StringBuilder();
        for (String[] p : pairs) {
            if (out.length() > 0) out.append('&');
            out.append(formEncode(p[0])).append('=').append(formEncode(p[1]));
        }
        return out.toString();
    }

    static String formEncode(String s) {
        StringBuilder out = new StringBuilder(s.length() + 8);
        for (byte b : utf8(s)) {
            int c = b & 0xff;
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '*' || c == '-' || c == '.' || c == '_') out.append((char) c);
            else if (c == ' ') out.append('+');
            else out.append('%').append(Character.toUpperCase(Character.forDigit(c >> 4, 16))).append(Character.toUpperCase(Character.forDigit(c & 0xf, 16)));
        }
        return out.toString();
    }
}
