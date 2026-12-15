<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

/** IP addresses and networks (IPv4 and IPv6; IPv4-mapped IPv6 compares as IPv4). */
final class Cidr
{
    /** An address as packed bytes (4 or 16), or null. Accepts brackets and an IPv6 zone. */
    public static function parseIp(mixed $text): ?string
    {
        if (!is_string($text)) {
            return null;
        }
        $s = trim($text);
        if (strlen($s) > 1 && $s[0] === '[' && str_ends_with($s, ']')) {
            $s = substr($s, 1, -1);
        }
        $zone = strpos($s, '%');
        if ($zone !== false) {
            $s = substr($s, 0, $zone);
        }
        if ($s === '' || filter_var($s, FILTER_VALIDATE_IP) === false) {
            return null;
        }
        $packed = @inet_pton($s);

        return is_string($packed) && (strlen($packed) === 4 || strlen($packed) === 16) ? $packed : null;
    }

    /** The IPv4 address inside an IPv4-mapped IPv6 address, else the address itself. */
    public static function toV4IfMapped(?string $bytes): ?string
    {
        if ($bytes !== null && strlen($bytes) === 16 && substr($bytes, 0, 12) === str_repeat("\0", 10) . "\xff\xff") {
            return substr($bytes, 12);
        }

        return $bytes;
    }

    /** Whether `$ip` is inside `$cidr` ("203.0.113.0/24", "2001:db8::/32" or a single address). */
    public static function contains(mixed $cidr, mixed $ip): bool
    {
        if (!is_string($cidr) || $cidr === '') {
            return false;
        }
        $parts = explode('/', trim($cidr));
        $network = self::parseIp($parts[0]);
        $addr = self::parseIp($ip);
        if ($network === null || $addr === null) {
            return false;
        }
        $max = strlen($network) * 8;
        $prefix = $max;
        if (count($parts) === 2) {
            if (preg_match('/^\d+$/', $parts[1]) !== 1) {
                return false;
            }
            $prefix = (int) $parts[1];
            if ($prefix < 0 || $prefix > $max) {
                return false;
            }
        } elseif (count($parts) !== 1) {
            return false;
        }
        $addr = (string) self::toV4IfMapped($addr);
        if (strlen($network) === 16 && strlen((string) self::toV4IfMapped($network)) === 4) {
            $network = (string) self::toV4IfMapped($network);
            $prefix = max(0, $prefix - 96);
        }
        if (strlen($addr) !== strlen($network)) {
            return false;
        }
        $full = intdiv($prefix, 8);
        if ($full > 0 && strncmp($addr, $network, $full) !== 0) {
            return false;
        }
        $rest = $prefix % 8;
        if ($rest === 0) {
            return true;
        }
        $mask = (0xff << (8 - $rest)) & 0xff;

        return (ord($addr[$full]) & $mask) === (ord($network[$full]) & $mask);
    }
}
