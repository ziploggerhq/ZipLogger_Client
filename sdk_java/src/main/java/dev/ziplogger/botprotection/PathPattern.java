package dev.ziplogger.botprotection;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Request path readings and rule pattern matching (the same rules as every ZipLogger implementation, pinned by the
 * shared conformance vectors).
 *
 * <p><b>Why a path has several readings.</b> The filter cannot know how the application's router reads an unusual
 * path: whether {@code %2F} separates segments, whether {@code ..} is resolved, whether {@code ;x=1} is dropped,
 * whether {@code \} is a slash, whether {@code #} ends the path. Each choice is a reading ({@link #views}). A rule
 * applies when it matches <i>any</i> reading; an exclusion applies only when it covers <i>every</i> reading. So
 * writing a path differently can only bring a request under more protection, never less. An ordinary path has
 * exactly one reading.
 */
public final class PathPattern {
    private PathPattern() {}

    /**
     * Paths are read up to this many characters (query string not counted). A longer one is not matched against
     * patterns: it is never excluded and every rule applies to it.
     */
    public static final int MAX_PATH_LENGTH = 2048;

    /**
     * The readings of one request's path.
     *
     * @param all every distinct reading, the canonical one first; never empty
     * @param truncated the path was longer than {@link #MAX_PATH_LENGTH}: no exclusion applies and every rule does
     */
    public record Views(List<String> all, boolean truncated) {
        /** The reading that is recorded and reported. */
        public String canonical() { return all.get(0); }
    }

    /** The canonical reading of a path: what is recorded and reported. Never empty. */
    public static String normalizePath(String path) {
        return views(new String[] {path}).canonical();
    }

    /**
     * Every distinct reading of the request's path, canonical first. Each target is a request target or path as some
     * layer saw it (the raw request line, the container's decoded path); {@code null} targets are skipped.
     *
     * <p>For one target: an absolute-form origin ({@code http://host}) and the query string are dropped, then each
     * combination of these choices gives one reading, in this order (first choice outermost), duplicates removed:
     * {@code #} ends the path or is an ordinary character; {@code ;} is kept or starts path parameters that are
     * removed from each segment; {@code \} is a separator or an ordinary character; {@code .} and {@code ..}
     * segments are resolved or kept; {@code %2F %5C %25} stay escapes or are decoded too; control characters stay
     * escapes or are dropped. In every reading ASCII letters are lower-cased, empty segments are dropped and there
     * is no trailing slash.
     */
    public static Views views(String... targets) {
        List<String> all = new ArrayList<>(2);
        boolean truncated = false;
        if (targets != null) {
            for (String target : targets) if (target != null) truncated |= addViews(target, all);
        }
        if (all.isEmpty()) all.add("/");
        return new Views(Collections.unmodifiableList(all), truncated);
    }

    private static final boolean[] ONCE = {true};
    private static final boolean[] BOTH = {true, false};

    private static boolean addViews(String target, List<String> into) {
        String path = stripOrigin(target);
        int q = path.indexOf('?');
        if (q >= 0) path = path.substring(0, q);
        boolean truncated = path.length() > MAX_PATH_LENGTH;
        if (truncated) path = path.substring(0, MAX_PATH_LENGTH);

        // A choice is only tried when the path has the character it is about: otherwise both give the same reading.
        boolean escapes = path.indexOf('%') >= 0;
        boolean[] fragment = path.indexOf('#') >= 0 ? BOTH : ONCE;
        boolean[] parameters = path.indexOf(';') >= 0 || (escapes && hasEscape(path, '3', 'b')) ? BOTH : ONCE;
        boolean[] backslash = path.indexOf('\\') >= 0 || (escapes && hasEscape(path, '5', 'c')) ? BOTH : ONCE;
        boolean[] dots = path.indexOf('.') >= 0 || (escapes && hasEscape(path, '2', 'e')) ? BOTH : ONCE;
        boolean[] decoding = escapes && (hasEscape(path, '2', 'f') || hasEscape(path, '5', 'c') || hasEscape(path, '2', '5')) ? BOTH : ONCE;
        boolean[] controls = hasControl(path) ? BOTH : ONCE;

        for (boolean cutFragment : fragment)
            for (boolean keepParameters : parameters)
                for (boolean backslashSeparates : backslash)
                    for (boolean resolveDots : dots)
                        for (boolean keepSeparatorEscapes : decoding)
                            for (boolean keepControls : controls) {
                                String view = view(path, cutFragment, keepParameters, backslashSeparates, resolveDots, keepSeparatorEscapes, keepControls);
                                if (!into.contains(view)) into.add(view);
                            }
        return truncated;
    }

    private static boolean isAsciiLetter(char c) { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'); }

    private static boolean isAsciiDigit(char c) { return c >= '0' && c <= '9'; }

    /** Removes {@code scheme://authority} from an absolute-form request target. What is left starts with {@code /} or {@code \}. */
    private static String stripOrigin(String target) {
        if (!target.isEmpty() && isAsciiLetter(target.charAt(0))) {
            int i = 1;
            while (i < target.length()) {
                char c = target.charAt(i);
                if (isAsciiLetter(c) || isAsciiDigit(c) || c == '+' || c == '-' || c == '.') i++;
                else break;
            }
            if (i + 2 < target.length() && target.charAt(i) == ':' && target.charAt(i + 1) == '/' && target.charAt(i + 2) == '/') {
                i += 3;
                while (i < target.length()) {
                    char c = target.charAt(i);
                    if (c == '/' || c == '?' || c == '#' || c == '\\') break;
                    i++;
                }
                target = target.substring(i);
            }
        }
        return target.isEmpty() || (target.charAt(0) != '/' && target.charAt(0) != '\\') ? "/" + target : target;
    }

    /** Whether the path has the escape {@code %<high><low>} (the low digit compared case-insensitively). */
    private static boolean hasEscape(String path, char high, char low) {
        for (int i = path.indexOf('%'); i >= 0 && i + 2 < path.length(); i = path.indexOf('%', i + 1)) {
            if (path.charAt(i + 1) == high && (path.charAt(i + 2) | 0x20) == low) return true;
        }
        return false;
    }

    /** A control character in the path, raw or as an escape (%00-%1F, %7F). */
    private static boolean hasControl(String path) {
        for (int i = 0; i < path.length(); i++) {
            char c = path.charAt(i);
            if (c < 0x20 || c == 0x7f) return true;
            if (c == '%') {
                int b = byteAt(path, i);
                if (b >= 0 && (b < 0x20 || b == 0x7f)) return true;
            }
        }
        return false;
    }

    private static String view(String path, boolean cutFragment, boolean keepParameters, boolean backslashSeparates, boolean resolveDots,
                               boolean keepSeparatorEscapes, boolean keepControls) {
        if (cutFragment) {
            int hash = path.indexOf('#');
            if (hash >= 0) path = path.substring(0, hash);
        }
        String text = decode(path, keepSeparatorEscapes, keepControls, false);
        if (backslashSeparates) text = text.replace('\\', '/');
        List<String> segments = new ArrayList<>();
        int start = 0;
        while (start <= text.length()) {
            int slash = text.indexOf('/', start);
            if (slash < 0) slash = text.length();
            String segment = text.substring(start, slash);
            start = slash + 1;
            if (!keepParameters) {
                int semicolon = segment.indexOf(';');
                if (semicolon >= 0) segment = segment.substring(0, semicolon);
            }
            if (segment.isEmpty()) continue;
            if (resolveDots) {
                if (segment.equals(".")) continue;
                if (segment.equals("..")) { if (!segments.isEmpty()) segments.remove(segments.size() - 1); continue; }
            }
            segments.add(segment);
        }
        return "/" + String.join("/", segments);
    }

    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private static void appendEscape(StringBuilder sb, int b) {
        sb.append('%').append(HEX[(b >> 4) & 15]).append(HEX[b & 15]);
    }

    /** The byte of the escape {@code %XX} at {@code at}, or -1 when there is none there. */
    private static int byteAt(String text, int at) {
        if (at < 0 || at + 2 > text.length() - 1) return -1;
        if (text.charAt(at) != '%' || !Js.isAsciiHex(text.charAt(at + 1)) || !Js.isAsciiHex(text.charAt(at + 2))) return -1;
        return Character.digit(text.charAt(at + 1), 16) * 16 + Character.digit(text.charAt(at + 2), 16);
    }

    /**
     * Percent-decodes and lower-cases ASCII letters. Stays an escape (lower-case hex): a byte sequence that is not
     * valid UTF-8, {@code %2F %5C %25} when {@code keepSeparatorEscapes}, and {@code %2A}. A star is the wildcard
     * only when written bare in a pattern; in a path it is written {@code %2a}, which is also how a pattern names
     * it. A control character becomes an escape, or is dropped.
     */
    private static String decode(String text, boolean keepSeparatorEscapes, boolean keepControls, boolean pattern) {
        StringBuilder sb = new StringBuilder(text.length());
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            int b = c == '%' ? byteAt(text, i) : -1;
            if (b < 0) {
                if (c < 0x20 || c == 0x7f) { if (keepControls) appendEscape(sb, c); }
                else if (c == '*' && !pattern) appendEscape(sb, c); // in a path a star is a character, never a wildcard
                else sb.append(c >= 'A' && c <= 'Z' ? (char) (c | 0x20) : c);
                continue;
            }
            if (b < 0x80) {
                if (b < 0x20 || b == 0x7f) { if (keepControls) appendEscape(sb, b); }
                else if ((keepSeparatorEscapes && (b == 0x2f || b == 0x5c || b == 0x25)) || b == 0x2a) appendEscape(sb, b);
                else sb.append(b >= 'A' && b <= 'Z' ? (char) (b | 0x20) : (char) b);
                i += 2;
                continue;
            }
            // A UTF-8 sequence written as consecutive escapes becomes its character; anything else stays as it is.
            int length = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;
            int code = length == 2 ? b & 0x1f : length == 3 ? b & 0x0f : b & 0x07;
            boolean ok = length > 0;
            for (int k = 1; ok && k < length; k++) {
                int next = byteAt(text, i + 3 * k);
                ok = next >= 0 && (next & 0xc0) == 0x80;
                code = (code << 6) | (next & 0x3f);
            }
            ok = ok && code >= (length == 2 ? 0x80 : length == 3 ? 0x800 : 0x10000) && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
            if (!ok) { appendEscape(sb, b); i += 2; continue; }
            sb.appendCodePoint(code);
            i += 3 * length - 1;
        }
        return sb.toString();
    }

    // ---------------------------------------------------------------------------------------------
    // Patterns

    private static final int CANONICAL_CACHE_LIMIT = 4096;
    private static final Map<String, String> CANONICAL = new ConcurrentHashMap<>();

    /** The pattern as it is compared: ASCII lower-case, escapes decoded like a path's canonical reading, no trailing slash. */
    private static String canonical(String pattern) {
        String cached = CANONICAL.get(pattern);
        if (cached != null) return cached;
        String p = decode(pattern, true, true, true);
        if (p.length() > 1 && p.endsWith("/") && !p.endsWith("*/")) {
            int end = p.length();
            while (end > 0 && p.charAt(end - 1) == '/') end--;
            p = p.substring(0, end);
        }
        // Patterns come from the policy and the options: a bounded set. The limit only guards against misuse.
        if (CANONICAL.size() < CANONICAL_CACHE_LIMIT) CANONICAL.put(pattern, p);
        return p;
    }

    /**
     * A pattern that names a file type ({@code /**.js}, {@code /static/*.css}, {@code /**}{@code /*.min.js}): its
     * last segment is only wildcards and extensions. As an exclusion it covers fetching such a file (GET, HEAD) and
     * nothing else, so a POST to a protected action cannot be exempted by ending its URL in {@code .js}.
     */
    public static boolean isFileType(String pattern) {
        if (pattern == null) return false;
        String last = pattern.substring(pattern.lastIndexOf('/') + 1);
        int i = 0;
        while (i < last.length() && last.charAt(i) == '*') i++;
        if (i == 0 || i == last.length()) return false;
        while (i < last.length()) {
            if (last.charAt(i) != '.') return false;
            int start = ++i;
            while (i < last.length() && (isAsciiLetter(last.charAt(i)) || isAsciiDigit(last.charAt(i)))) i++;
            if (i == start) return false;
        }
        return true;
    }

    /**
     * Whether an exclusion pattern can apply to a request. {@code methods} are all the methods the request may be
     * handled as (upper-case): a file-type exclusion needs every one to be GET or HEAD.
     */
    public static boolean exclusionApplies(String pattern, List<String> methods) {
        if (!isFileType(pattern)) return true;
        for (String m : methods) if (!"GET".equals(m) && !"HEAD".equals(m)) return false;
        return true;
    }

    /** Whether one reading of a path (see {@link #views}) matches a rule pattern. {@code /x/*} and {@code /x/**} cover {@code /x} too. */
    public static boolean matchesPattern(String pattern, String normalizedPath) {
        String p = canonical(pattern == null ? "null" : pattern);
        if (p.endsWith("/**") || p.endsWith("/*")) {
            String prefix = p.substring(0, p.lastIndexOf('/'));
            if (prefix.isEmpty()) return true; // "/*" and "/**": the whole site
            if (prefix.indexOf('*') < 0) {
                return normalizedPath.startsWith(prefix)
                        && (normalizedPath.length() == prefix.length() || normalizedPath.charAt(prefix.length()) == '/');
            }
            int star = prefix.indexOf('*');
            if (!normalizedPath.regionMatches(0, prefix, 0, star)) return false;
            return globPrefix(prefix, normalizedPath);
        }
        // No wildcard: the pattern is the path.
        int star = p.indexOf('*');
        if (star < 0) return p.equals(normalizedPath);
        // The text before the first wildcard and after the last one must be there: most patterns are told apart
        // here, without the full comparison.
        int tail = p.length() - 1 - p.lastIndexOf('*');
        if (normalizedPath.length() < star + tail
                || !normalizedPath.regionMatches(0, p, 0, star)
                || !normalizedPath.regionMatches(normalizedPath.length() - tail, p, p.length() - tail, tail)) return false;
        return globRow(p, normalizedPath)[normalizedPath.length()];
    }

    /** The number of characters (code points) in a pattern that are not wildcards. */
    static int specificity(String pattern) {
        return (int) pattern.codePoints().filter(c -> c != '*').count();
    }

    private static final int ANY = -2;      // **
    private static final int SEGMENT = -1;  // *

    private static int[] tokenize(String pattern) {
        int[] tokens = new int[pattern.length()];
        int n = 0;
        for (int i = 0; i < pattern.length(); i++) {
            char c = pattern.charAt(i);
            if (c == '*') {
                if (i + 1 < pattern.length() && pattern.charAt(i + 1) == '*') { tokens[n++] = ANY; i++; }
                else tokens[n++] = SEGMENT;
            } else tokens[n++] = c;
        }
        int[] out = new int[n];
        System.arraycopy(tokens, 0, out, 0, n);
        return out;
    }

    /**
     * {@code *} matches anything but {@code /}, {@code **} matches anything. Dynamic programming with two rolling
     * rows, no backtracking: O(pattern x text) time, O(text) memory. row[j] says whether the whole pattern matches
     * text[0, j).
     */
    private static boolean[] globRow(String pattern, String text) {
        int len = text.length();
        boolean[] prev = new boolean[len + 1];
        boolean[] cur = new boolean[len + 1];
        prev[0] = true;
        for (int t : tokenize(pattern)) {
            if (t == ANY) {
                for (int j = 0; j <= len; j++) cur[j] = prev[j] || (j > 0 && cur[j - 1]);
            } else if (t == SEGMENT) {
                for (int j = 0; j <= len; j++) cur[j] = prev[j] || (j > 0 && text.charAt(j - 1) != '/' && cur[j - 1]);
            } else {
                cur[0] = false;
                for (int j = 1; j <= len; j++) cur[j] = prev[j - 1] && text.charAt(j - 1) == t;
            }
            boolean[] swap = prev;
            prev = cur;
            cur = swap;
        }
        return prev;
    }

    /** The prefix (with wildcards) matches the whole path or a leading run of whole segments. One pass, read at each '/'. */
    private static boolean globPrefix(String prefix, String path) {
        boolean[] row = globRow(prefix, path);
        for (int i = 1; i < path.length(); i++) if (path.charAt(i) == '/' && row[i]) return true;
        return row[path.length()];
    }
}
