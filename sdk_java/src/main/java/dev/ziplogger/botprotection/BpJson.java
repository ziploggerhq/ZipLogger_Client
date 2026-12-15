package dev.ziplogger.botprotection;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * A small, strict JSON reader and writer (JDK-only). Reading follows {@code JSON.parse}: objects become
 * {@link LinkedHashMap}s (a JSON {@code null} is a present key with a {@code null} value, an absent key is
 * absent), arrays become {@link List}s, every number becomes a {@link Double} (JavaScript semantics).
 */
final class BpJson {
    private BpJson() {}

    /** Thrown for any text that {@code JSON.parse} would refuse. */
    static final class JsonException extends RuntimeException {
        JsonException(String message) { super(message); }
    }

    static Object parse(String text) {
        Reader r = new Reader(text);
        r.ws();
        Object value = r.value(0);
        r.ws();
        if (r.i != text.length()) throw r.error("unexpected text after the JSON value");
        return value;
    }

    private static final class Reader {
        final String s;
        int i;

        Reader(String s) { this.s = s; }

        JsonException error(String what) { return new JsonException(what + " at position " + i); }

        void ws() {
            while (i < s.length()) {
                char c = s.charAt(i);
                if (c == ' ' || c == '\t' || c == '\n' || c == '\r') i++;
                else break;
            }
        }

        Object value(int depth) {
            if (depth > 512) throw error("nesting too deep");
            if (i >= s.length()) throw error("unexpected end of JSON");
            char c = s.charAt(i);
            switch (c) {
                case '{': return object(depth);
                case '[': return array(depth);
                case '"': return string();
                case 't': literal("true"); return Boolean.TRUE;
                case 'f': literal("false"); return Boolean.FALSE;
                case 'n': literal("null"); return null;
                default:
                    if (c == '-' || (c >= '0' && c <= '9')) return number();
                    throw error("unexpected character");
            }
        }

        void literal(String word) {
            if (!s.startsWith(word, i)) throw error("unexpected token");
            i += word.length();
        }

        Map<String, Object> object(int depth) {
            Map<String, Object> map = new LinkedHashMap<>();
            i++; // {
            ws();
            if (i < s.length() && s.charAt(i) == '}') { i++; return map; }
            while (true) {
                ws();
                if (i >= s.length() || s.charAt(i) != '"') throw error("expected a property name");
                String key = string();
                ws();
                if (i >= s.length() || s.charAt(i) != ':') throw error("expected ':'");
                i++;
                ws();
                map.put(key, value(depth + 1));
                ws();
                if (i >= s.length()) throw error("unexpected end of JSON");
                char c = s.charAt(i++);
                if (c == '}') return map;
                if (c != ',') throw error("expected ',' or '}'");
            }
        }

        List<Object> array(int depth) {
            List<Object> list = new ArrayList<>();
            i++; // [
            ws();
            if (i < s.length() && s.charAt(i) == ']') { i++; return list; }
            while (true) {
                ws();
                list.add(value(depth + 1));
                ws();
                if (i >= s.length()) throw error("unexpected end of JSON");
                char c = s.charAt(i++);
                if (c == ']') return list;
                if (c != ',') throw error("expected ',' or ']'");
            }
        }

        String string() {
            i++; // opening quote
            StringBuilder out = new StringBuilder();
            while (true) {
                if (i >= s.length()) throw error("unterminated string");
                char c = s.charAt(i++);
                if (c == '"') return out.toString();
                if (c < 0x20) throw error("control character in string");
                if (c != '\\') { out.append(c); continue; }
                if (i >= s.length()) throw error("unterminated string");
                char e = s.charAt(i++);
                switch (e) {
                    case '"': out.append('"'); break;
                    case '\\': out.append('\\'); break;
                    case '/': out.append('/'); break;
                    case 'b': out.append('\b'); break;
                    case 'f': out.append('\f'); break;
                    case 'n': out.append('\n'); break;
                    case 'r': out.append('\r'); break;
                    case 't': out.append('\t'); break;
                    case 'u': {
                        if (i + 4 > s.length()) throw error("bad unicode escape");
                        int v = 0;
                        for (int k = 0; k < 4; k++) {
                            int d = Character.digit(s.charAt(i + k), 16);
                            if (d < 0) throw error("bad unicode escape");
                            v = v * 16 + d;
                        }
                        i += 4;
                        out.append((char) v);
                        break;
                    }
                    default: throw error("bad escape");
                }
            }
        }

        Double number() {
            int start = i;
            if (s.charAt(i) == '-') i++;
            if (i >= s.length()) throw error("bad number");
            if (s.charAt(i) == '0') i++;
            else if (s.charAt(i) >= '1' && s.charAt(i) <= '9') { while (i < s.length() && isDigit(s.charAt(i))) i++; }
            else throw error("bad number");
            if (i < s.length() && s.charAt(i) == '.') {
                i++;
                if (i >= s.length() || !isDigit(s.charAt(i))) throw error("bad number");
                while (i < s.length() && isDigit(s.charAt(i))) i++;
            }
            if (i < s.length() && (s.charAt(i) == 'e' || s.charAt(i) == 'E')) {
                i++;
                if (i < s.length() && (s.charAt(i) == '+' || s.charAt(i) == '-')) i++;
                if (i >= s.length() || !isDigit(s.charAt(i))) throw error("bad number");
                while (i < s.length() && isDigit(s.charAt(i))) i++;
            }
            return Double.parseDouble(s.substring(start, i));
        }

        static boolean isDigit(char c) { return c >= '0' && c <= '9'; }
    }

    // ------------------------------------------------------------------------------------------
    // Writing (JSON.stringify semantics for the types the reports use)

    static String write(Object value) {
        StringBuilder out = new StringBuilder(256);
        append(out, value);
        return out.toString();
    }

    private static void append(StringBuilder out, Object value) {
        if (value == null) { out.append("null"); return; }
        if (value instanceof String text) { appendString(out, text); return; }
        if (value instanceof Boolean) { out.append(value); return; }
        if (value instanceof Double || value instanceof Float) { appendNumber(out, ((Number) value).doubleValue()); return; }
        if (value instanceof Number) { out.append(value); return; }
        if (value instanceof Map<?, ?> map) {
            out.append('{');
            boolean first = true;
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (!first) out.append(',');
                first = false;
                appendString(out, String.valueOf(entry.getKey()));
                out.append(':');
                append(out, entry.getValue());
            }
            out.append('}');
            return;
        }
        if (value instanceof List<?> list) {
            out.append('[');
            for (int k = 0; k < list.size(); k++) {
                if (k > 0) out.append(',');
                append(out, list.get(k));
            }
            out.append(']');
            return;
        }
        appendString(out, String.valueOf(value));
    }

    static void appendNumber(StringBuilder out, double d) {
        if (Double.isNaN(d) || Double.isInfinite(d)) { out.append("null"); return; }
        if (d == Math.rint(d) && Math.abs(d) < 1e21) {
            if (d == 0) { out.append('0'); return; }
            out.append(new BigDecimal(d).toPlainString());
            return;
        }
        double a = Math.abs(d);
        if (a >= 1e-6 && a < 1e21) { out.append(new BigDecimal(Double.toString(d)).stripTrailingZeros().toPlainString()); return; }
        String t = Double.toString(d).replace('E', 'e');
        int e = t.indexOf('e');
        if (e >= 0 && e + 1 < t.length() && t.charAt(e + 1) != '-') t = t.substring(0, e + 1) + '+' + t.substring(e + 1);
        out.append(t.replace(".0e", "e"));
    }

    private static void appendString(StringBuilder out, String text) {
        out.append('"');
        for (int k = 0; k < text.length(); k++) {
            char c = text.charAt(k);
            switch (c) {
                case '"' -> out.append("\\\"");
                case '\\' -> out.append("\\\\");
                case '\n' -> out.append("\\n");
                case '\r' -> out.append("\\r");
                case '\t' -> out.append("\\t");
                case '\b' -> out.append("\\b");
                case '\f' -> out.append("\\f");
                default -> {
                    if (c < 0x20) out.append(String.format("\\u%04x", (int) c));
                    else if (Character.isHighSurrogate(c) && k + 1 < text.length() && Character.isLowSurrogate(text.charAt(k + 1))) {
                        out.append(c).append(text.charAt(++k));
                    } else if (Character.isSurrogate(c)) out.append(String.format("\\u%04x", (int) c));
                    else out.append(c);
                }
            }
        }
        out.append('"');
    }
}
