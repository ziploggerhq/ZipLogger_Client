<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

/**
 * Request paths and rule patterns, exactly as the Node.js, ASP.NET Core and WordPress implementations
 * treat them (pinned by the shared conformance vectors).
 */
final class PathPattern
{
    /**
     * How much of a path is read (query string not counted). A longer one is not matched against patterns: it is
     * never excluded and every rule applies to it.
     */
    public const MAX_PATH_LENGTH = 2048;

    private const ORIGIN = '~^[A-Za-z][A-Za-z0-9+.\-]*://[^/?#\\\\]*~';
    private const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    private const LOWER = 'abcdefghijklmnopqrstuvwxyz';
    /** One well-formed UTF-8 sequence of two to four bytes. */
    private const UTF8 = '/\G(?:[\xC2-\xDF][\x80-\xBF]|\xE0[\xA0-\xBF][\x80-\xBF]|[\xE1-\xEC\xEE\xEF][\x80-\xBF]{2}|\xED[\x80-\x9F][\x80-\xBF]|\xF0[\x90-\xBF][\x80-\xBF]{2}|[\xF1-\xF3][\x80-\xBF]{3}|\xF4[\x80-\x8F][\x80-\xBF]{2})/';

    /** @var array<string, string> rule patterns in the form paths are compared in */
    private static array $canonical = [];

    /** The canonical reading of a path: what is recorded and reported. Never empty. */
    public static function normalize(?string $path): string
    {
        return self::views($path)['all'][0];
    }

    /**
     * Every distinct reading of a request's path, the canonical one first.
     *
     * The middleware cannot know how the application's router reads an unusual path: whether `%2F` separates
     * segments, whether `..` is resolved, whether `;x=1` is dropped, whether `\` is a slash, whether `#` ends the
     * path. Each choice is a reading. A rule applies when it matches any reading; an exclusion only when it covers
     * every one, so writing a path differently can only bring a request under more protection. An ordinary path has
     * one reading.
     *
     * @param string|null ...$targets the raw request target, and the same path as other layers saw it
     * @return array{all: non-empty-list<string>, truncated: bool} truncated: the path was longer than MAX_PATH_LENGTH
     */
    public static function views(?string ...$targets): array
    {
        $all = [];
        $truncated = false;
        foreach ($targets as $target) {
            if ($target === null) {
                continue;
            }
            $path = self::pathOf($target);
            if (strlen($path) > self::MAX_PATH_LENGTH) {
                $truncated = true;
                $path = substr($path, 0, self::MAX_PATH_LENGTH);
            }
            // A choice is only tried when the path has the character it is about: otherwise both give the same reading.
            $when = static fn (string $pattern): array => preg_match($pattern, $path) === 1 ? [true, false] : [true];
            $parameters = $when('/;|%3b/i');
            $backslashes = $when('/\\\\|%5c/i');
            $dots = $when('/\.|%2e/i');
            $decoding = $when('/%(?:2f|5c|25)/i');
            $controls = $when('/[\x00-\x1F\x7F]|%(?:[01][0-9a-f]|7f)/i');
            foreach ($when('/#/') as $cutFragment) {
                foreach ($parameters as $keepParameters) {
                    foreach ($backslashes as $backslashSeparates) {
                        foreach ($dots as $resolveDots) {
                            foreach ($decoding as $keepSeparators) {
                                foreach ($controls as $keepControls) {
                                    $view = self::view($path, $cutFragment, $keepParameters, $backslashSeparates, $resolveDots, $keepSeparators, $keepControls);
                                    if (!in_array($view, $all, true)) {
                                        $all[] = $view;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        return ['all' => $all !== [] ? $all : ['/'], 'truncated' => $truncated];
    }

    /** The path of a request target, without scheme, host and query string. Starts with a slash or backslash. */
    private static function pathOf(string $target): string
    {
        // A target may be written with scheme and host ("GET http://host/path", what a proxy is sent).
        $path = (string) preg_replace(self::ORIGIN, '', $target);
        if ($path === '' || ($path[0] !== '/' && $path[0] !== '\\')) {
            $path = '/' . $path;
        }

        return substr($path, 0, strcspn($path, '?'));
    }

    /**
     * The path below an index.php named in the URL: `/index.php/checkout/pay` is routed as `/checkout/pay` by Symfony,
     * Laravel, WordPress and others. Null when the URL does not name it.
     */
    public static function belowIndex(string $target, mixed $scriptName): ?string
    {
        if (!is_string($scriptName) || preg_match('~^/(?:.*/)?index\.php$~iD', $scriptName) !== 1) {
            return null;
        }
        $path = self::pathOf($target);
        $n = strlen($path);
        $at = 0;
        foreach (str_split($scriptName) as $c) {
            $escaped = $at + 2 < $n && $path[$at] === '%' && ctype_xdigit(substr($path, $at + 1, 2));
            $got = $escaped ? chr((int) hexdec(substr($path, $at + 1, 2))) : substr($path, $at, 1);
            if (strcasecmp($got, $c) !== 0) {
                return null;
            }
            $at += $escaped ? 3 : 1;
        }
        $rest = substr($path, $at);
        if ($rest !== '' && $rest[0] !== '/') {
            return null;
        }

        return substr($scriptName, 0, (int) strrpos($scriptName, '/')) . ($rest === '' ? '/' : $rest);
    }

    private static function view(string $path, bool $cutFragment, bool $keepParameters, bool $backslashSeparates, bool $resolveDots, bool $keepSeparators, bool $keepControls): string
    {
        $text = self::decode($cutFragment ? substr($path, 0, strcspn($path, '#')) : $path, $keepSeparators, $keepControls, false);
        if ($backslashSeparates) {
            $text = str_replace('\\', '/', $text);
        }
        $segments = [];
        foreach (explode('/', $text) as $seg) {
            if (!$keepParameters) {
                $seg = substr($seg, 0, strcspn($seg, ';'));
            }
            if ($seg === '' || ($resolveDots && $seg === '.')) {
                continue;
            }
            if ($resolveDots && $seg === '..') {
                array_pop($segments);
                continue;
            }
            $segments[] = $seg;
        }

        return '/' . implode('/', $segments);
    }

    /**
     * Percent-decodes and lower-cases ASCII letters. Stays an escape (lower-case hex): a byte sequence that is not
     * valid UTF-8, `%2F %5C %25` when $keepSeparators, and `%2A` (a star is the wildcard only when written bare in a
     * pattern; in a path it is `%2a`). A control character becomes an escape, or is dropped.
     */
    private static function decode(string $text, bool $keepSeparators, bool $keepControls, bool $pattern): string
    {
        $out = preg_replace_callback('/(?:%[0-9A-Fa-f]{2})++|[\x00-\x1F\x7F]|\*/', static function (array $m) use ($keepSeparators, $keepControls, $pattern): string {
            if ($m[0] === '*') {
                return $pattern ? '*' : '%2a';
            }
            $bytes = $m[0][0] === '%' ? (string) hex2bin(str_replace('%', '', $m[0])) : $m[0];
            $s = '';
            for ($i = 0, $n = strlen($bytes); $i < $n; $i++) {
                $c = $bytes[$i];
                $o = ord($c);
                if ($o < 0x20 || $o === 0x7F) {
                    $s .= $keepControls ? '%' . bin2hex($c) : '';
                } elseif ($o < 0x80) {
                    $s .= $c === '*' || ($keepSeparators && ($c === '/' || $c === '\\' || $c === '%')) ? '%' . bin2hex($c) : $c;
                } elseif (preg_match(self::UTF8, $bytes, $u, 0, $i) === 1) {
                    $s .= $u[0];
                    $i += strlen($u[0]) - 1;
                } else {
                    $s .= '%' . bin2hex($c);
                }
            }

            return $s;
        }, $text);

        return strtr((string) $out, self::UPPER, self::LOWER);
    }

    /** A pattern in the form paths are compared in, without a trailing slash. */
    private static function canonical(string $pattern): string
    {
        if (isset(self::$canonical[$pattern])) {
            return self::$canonical[$pattern];
        }
        $p = self::decode($pattern, true, true, true);
        if (strlen($p) > 1 && str_ends_with($p, '/') && !str_ends_with($p, '*/')) {
            $p = rtrim($p, '/');
        }
        if (count(self::$canonical) >= 4096) {
            self::$canonical = [];
        }

        return self::$canonical[$pattern] = $p;
    }

    /**
     * Whether a pattern names a file type (`/**.js`, `/static/*.css`): its last segment is only wildcards and
     * extensions. As an exclusion it covers fetching such a file (GET, HEAD) and nothing else.
     */
    public static function isFileType(string $pattern): bool
    {
        $slash = strrpos($pattern, '/');

        return preg_match('/\A\*+(?:\.[A-Za-z0-9]+)+\z/', $slash === false ? $pattern : substr($pattern, $slash + 1)) === 1;
    }

    /**
     * Whether one of the exclusions covers one reading.
     *
     * @param list<string> $exclusions
     * @param list<string> $methods every method the request may be handled as
     */
    public static function excluded(array $exclusions, array $methods, string $view): bool
    {
        $reads = array_diff($methods, ['GET', 'HEAD']) === [];
        foreach ($exclusions as $x) {
            if (($reads || !self::isFileType($x)) && self::matches($x, $view)) {
                return true;
            }
        }

        return false;
    }

    /** Whether one reading of a path (see views()) matches a rule pattern. `/x/*` and `/x/**` cover `/x` too. */
    public static function matches(mixed $pattern, string $normalizedPath): bool
    {
        $p = self::canonical(is_scalar($pattern) ? (string) $pattern : '');
        if (str_ends_with($p, '/**') || str_ends_with($p, '/*')) {
            $prefix = substr($p, 0, (int) strrpos($p, '/'));
            if ($prefix === '') {
                return true;
            }
            if (!str_contains($prefix, '*')) {
                return $normalizedPath === $prefix || str_starts_with($normalizedPath, $prefix . '/');
            }
            // The prefix matches the path, or a leading run of its whole segments: one pass, read at each `/`.
            $row = self::globRow($prefix, $normalizedPath);
            for ($i = strpos($row, "\x01"); $i !== false; $i = strpos($row, "\x01", $i + 1)) {
                if ($i === strlen($normalizedPath) || ($i > 0 && $normalizedPath[$i] === '/')) {
                    return true;
                }
            }

            return false;
        }
        // No wildcard: the pattern is the path. Otherwise the text before the first wildcard and after the last one must
        // be there: most patterns are told apart here, without the full comparison.
        $star = strpos($p, '*');
        if ($star === false) {
            return $p === $normalizedPath;
        }
        $tail = substr($p, (int) strrpos($p, '*') + 1);
        if (strlen($normalizedPath) < $star + strlen($tail)
            || strncmp($normalizedPath, $p, $star) !== 0 || !str_ends_with($normalizedPath, $tail)) {
            return false;
        }

        return self::globRow($p, $normalizedPath)[strlen($normalizedPath)] === "\x01";
    }

    /** How specific a pattern is: its characters other than `*`. */
    public static function specificity(string $pattern): int
    {
        $rest = str_replace('*', '', $pattern);

        return function_exists('mb_strlen') && preg_match('//u', $rest) === 1 ? mb_strlen($rest, 'UTF-8') : strlen($rest);
    }

    /**
     * `*` matches anything but `/`, `**` matches anything. No regex, so no backtracking.
     *
     * Byte j of the answer is "\x01" when the whole pattern matches the first j bytes. A row is one string, so a
     * character of the pattern costs one string operation instead of a loop over the path.
     */
    private static function globRow(string $pattern, string $text): string
    {
        $n = strlen($text);
        $none = str_repeat("\x00", $n + 1);
        $row = "\x01" . substr($none, 1);
        $masks = [];
        $plen = strlen($pattern);
        for ($i = 0; $i < $plen; $i++) {
            $c = $pattern[$i];
            if ($c !== '*') {
                $masks[$c] ??= self::mask($c, $text);
                $row = "\x00" . (substr($row, 0, $n) & $masks[$c]);
            } elseif ($i + 1 < $plen && $pattern[$i + 1] === '*') {
                $i++;
                $first = (int) strpos($row, "\x01");
                $row = substr($none, 0, $first) . str_repeat("\x01", $n + 1 - $first);
            } else {
                // From each match up to the next slash.
                $next = '';
                $at = 0;
                while ($at <= $n && ($from = strpos($row, "\x01", $at)) !== false) {
                    $to = strpos($text, '/', $from);
                    $to = $to === false ? $n : $to;
                    $next .= str_repeat("\x00", $from - $at) . str_repeat("\x01", $to - $from + 1);
                    $at = $to + 1;
                }
                $row = $next . str_repeat("\x00", $n + 1 - $at);
            }
            if (!str_contains($row, "\x01")) {
                return $none;
            }
        }

        return $row;
    }

    /** "\x01" where the text has the character, "\x00" elsewhere. */
    private static function mask(string $c, string $text): string
    {
        static $bytes = null;
        $bytes ??= implode('', array_map('chr', range(0, 255)));
        $to = str_repeat("\x00", 256);
        $to[ord($c)] = "\x01";

        return strtr($text, $bytes, $to);
    }
}
