package dev.ziplogger.botprotection;

import java.math.BigInteger;
import java.util.Arrays;

/** IP literal parsing and CIDR membership (IPv4 and IPv6; IPv4-mapped IPv6 compares as IPv4). No DNS, ever. */
public final class CidrMatcher {
    private CidrMatcher() {}

    /** Whether {@code ip} is inside {@code cidr}. */
    public static boolean cidrContains(String cidr, String ip) {
        if (cidr == null || cidr.isEmpty()) return false;
        String[] parts = Js.trim(cidr).split("/", -1);
        byte[] network = parseIp(parts[0]);
        byte[] addr = parseIp(ip);
        if (network == null || addr == null) return false;
        int max = network.length * 8;
        int prefix = max;
        if (parts.length == 2) {
            if (!parts[1].matches("[0-9]+")) return false;
            BigInteger value = new BigInteger(parts[1]);
            if (value.compareTo(BigInteger.valueOf(max)) > 0) return false;
            prefix = value.intValue();
        } else if (parts.length != 1) return false;
        addr = toV4IfMapped(addr);
        if (network.length == 16 && toV4IfMapped(network).length == 4) {
            network = toV4IfMapped(network);
            prefix = Math.max(0, prefix - 96);
        }
        if (addr.length != network.length) return false;
        int full = prefix / 8;
        for (int i = 0; i < full; i++) if (addr[i] != network[i]) return false;
        int rest = prefix % 8;
        if (rest == 0) return true;
        int mask = (0xff << (8 - rest)) & 0xff;
        return (addr[full] & mask) == (network[full] & mask);
    }

    /** The bytes of an IPv4 or IPv6 literal (brackets and a zone id allowed), or {@code null}. */
    static byte[] parseIp(String text) {
        if (text == null) return null;
        String s = Js.trim(text);
        if (s.startsWith("[") && s.endsWith("]") && s.length() >= 2) s = s.substring(1, s.length() - 1);
        int zone = s.indexOf('%');
        if (zone >= 0) s = s.substring(0, zone);
        byte[] v4 = parseV4(s);
        if (v4 != null) return v4;
        return parseV6(s);
    }

    /** Dotted decimal, four parts, 0-255, no leading zeros (Node's net.isIPv4). */
    private static byte[] parseV4(String s) {
        String[] parts = s.split("\\.", -1);
        if (parts.length != 4) return null;
        byte[] out = new byte[4];
        for (int i = 0; i < 4; i++) {
            String p = parts[i];
            if (p.isEmpty() || p.length() > 3) return null;
            for (int k = 0; k < p.length(); k++) if (p.charAt(k) < '0' || p.charAt(k) > '9') return null;
            if (p.length() > 1 && p.charAt(0) == '0') return null;
            int v = Integer.parseInt(p);
            if (v > 255) return null;
            out[i] = (byte) v;
        }
        return out;
    }

    private static byte[] parseV6(String s) {
        if (s.isEmpty() || s.indexOf(':') < 0) return null;
        byte[] tail = null;
        int lastColon = s.lastIndexOf(':');
        String after = s.substring(lastColon + 1);
        if (after.indexOf('.') >= 0) {
            tail = parseV4(after);
            if (tail == null) return null;
            s = s.substring(0, lastColon + 1) + "0:0";
        }
        int dbl = s.indexOf("::");
        if (dbl >= 0 && s.indexOf("::", dbl + 1) >= 0) return null;
        String[] head;
        String[] rest = null;
        if (dbl >= 0) {
            String h = s.substring(0, dbl);
            String r = s.substring(dbl + 2);
            head = h.isEmpty() ? new String[0] : h.split(":", -1);
            rest = r.isEmpty() ? new String[0] : r.split(":", -1);
            if (head.length + rest.length > 7) return null;
        } else {
            head = s.split(":", -1);
            if (head.length != 8) return null;
        }
        int[] groups = new int[8];
        int gi = 0;
        for (String g : head) { int v = group(g); if (v < 0) return null; groups[gi++] = v; }
        if (rest != null) {
            gi = 8 - rest.length;
            for (String g : rest) { int v = group(g); if (v < 0) return null; groups[gi++] = v; }
        }
        byte[] bytes = new byte[16];
        for (int i = 0; i < 8; i++) { bytes[i * 2] = (byte) (groups[i] >> 8); bytes[i * 2 + 1] = (byte) groups[i]; }
        if (tail != null) System.arraycopy(tail, 0, bytes, 12, 4);
        return bytes;
    }

    private static int group(String g) {
        if (g.isEmpty() || g.length() > 4) return -1;
        int v = 0;
        for (int i = 0; i < g.length(); i++) {
            int d = Js.isAsciiHex(g.charAt(i)) ? Character.digit(g.charAt(i), 16) : -1;
            if (d < 0) return -1;
            v = v * 16 + d;
        }
        return v;
    }

    static byte[] toV4IfMapped(byte[] bytes) {
        if (bytes != null && bytes.length == 16) {
            for (int i = 0; i < 10; i++) if (bytes[i] != 0) return bytes;
            if ((bytes[10] & 0xff) == 0xff && (bytes[11] & 0xff) == 0xff) return Arrays.copyOfRange(bytes, 12, 16);
        }
        return bytes;
    }
}
