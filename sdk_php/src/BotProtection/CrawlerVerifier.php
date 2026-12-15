<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

use Closure;
use Throwable;

/**
 * Confirms a search-engine crawler's identity by reverse and forward DNS: "Googlebot" is believed only when the
 * address resolves to a host under Google's published domains and that host resolves back to the same address.
 *
 * Answers are cached (12 hours verified, 30 minutes not, 1 minute when DNS gave no answer) in APCu when it is enabled, otherwise in a small JSON
 * file. PHP's resolver functions have no timeout, so the middleware asks only when the answer can change the
 * outcome: a rule applies to the request and lets that crawler's category through.
 */
class CrawlerVerifier
{
    private const VERIFIED_TTL_MS = 12 * 3600 * 1000;
    private const UNVERIFIED_TTL_MS = 30 * 60 * 1000;
    /** No answer (a timeout, no name) says nothing about the address: ask again soon. */
    private const UNANSWERED_TTL_MS = 60 * 1000;
    private const MAX_ENTRIES = 10000;

    private readonly Closure $reverse;
    private readonly Closure $forward;
    private readonly Closure $now;

    /**
     * @param string|null $cacheFile JSON cache file when APCu is not available (null: no cross-request cache)
     * @param callable(string): (string|false)|null $reverse PTR lookup (default gethostbyaddr)
     * @param callable(string): list<string>|null $forward A/AAAA lookup (default dns_get_record, then gethostbynamel)
     * @param callable(): (int|float)|null $now Unix milliseconds
     */
    public function __construct(
        private readonly ?string $cacheFile = null,
        ?callable $reverse = null,
        ?callable $forward = null,
        ?callable $now = null,
        private readonly bool $useApcu = true,
    ) {
        $this->reverse = Closure::fromCallable($reverse ?? static fn (string $ip): string|false => @gethostbyaddr($ip));
        $this->forward = Closure::fromCallable($forward ?? [self::class, 'lookup']);
        $this->now = Closure::fromCallable($now ?? static fn (): int => (int) floor(microtime(true) * 1000));
    }

    /** The category of a crawler whose claimed identity checks out by DNS, or null. */
    public function verify(?string $userAgent, ?string $ip): ?string
    {
        $bot = BotCatalog::identify($userAgent);
        if ($bot === null || $bot['verifyDomains'] === [] || $ip === null || $ip === '') {
            return null;
        }
        $addr = Cidr::toV4IfMapped(Cidr::parseIp($ip));
        if ($addr === null) {
            return null;
        }
        $key = $bot['name'] . '|' . bin2hex($addr);
        $now = ($this->now)();
        $hit = $this->cached($key, $now);
        if ($hit !== false) {
            return $hit;
        }
        $category = null;
        $answered = false;
        try {
            $plain = strlen($addr) === 4 ? (string) inet_ntop($addr) : $ip;
            $names = ($this->reverse)($plain);
            $host = is_string($names) ? strtolower(rtrim($names, '.')) : '';
            if ($host !== '' && $host !== $plain) {
                $answered = true;
                foreach ($bot['verifyDomains'] as $d) {
                    if ($host === $d || str_ends_with($host, '.' . $d)) {
                        $addresses = ($this->forward)($host);
                        $answered = $addresses !== [];
                        foreach ($addresses as $a) {
                            $back = Cidr::toV4IfMapped(Cidr::parseIp($a));
                            if ($back !== null && $back === $addr) {
                                $category = $bot['category'];
                                break 2;
                            }
                        }
                        break;
                    }
                }
            }
        } catch (Throwable) {
            $category = null;
            $answered = false;
        }
        $ttl = $answered ? self::UNVERIFIED_TTL_MS : self::UNANSWERED_TTL_MS;
        $this->store($key, $category, $now + ($category !== null ? self::VERIFIED_TTL_MS : $ttl), $now);

        return $category;
    }

    /** @return list<string> every A and AAAA address of a host */
    public static function lookup(string $host): array
    {
        $out = [];
        if (function_exists('dns_get_record')) {
            $records = @dns_get_record($host, DNS_A | DNS_AAAA);
            foreach (is_array($records) ? $records : [] as $r) {
                if (isset($r['ip'])) {
                    $out[] = (string) $r['ip'];
                } elseif (isset($r['ipv6'])) {
                    $out[] = (string) $r['ipv6'];
                }
            }
        }
        if ($out === []) {
            $v4 = @gethostbynamel($host);
            $out = is_array($v4) ? $v4 : [];
        }

        return $out;
    }

    private function apcu(): bool
    {
        return $this->useApcu && function_exists('apcu_enabled') && apcu_enabled();
    }

    /** @return string|null|false the cached category (null: verified as not a crawler), or false on a miss */
    private function cached(string $key, int|float $now): string|null|false
    {
        if ($this->apcu()) {
            $hit = apcu_fetch('ziplogger_bpc_' . md5($key), $ok);

            return $ok && is_array($hit) && ($hit['until'] ?? 0) > $now ? ($hit['c'] ?? null) : false;
        }
        $hit = $this->readFile()[$key] ?? null;

        return is_array($hit) && ($hit['until'] ?? 0) > $now ? ($hit['c'] ?? null) : false;
    }

    private function store(string $key, ?string $category, int|float $until, int|float $now): void
    {
        if ($this->apcu()) {
            apcu_store('ziplogger_bpc_' . md5($key), ['c' => $category, 'until' => $until], (int) ceil(($until - $now) / 1000));

            return;
        }
        if ($this->cacheFile === null) {
            return;
        }
        $fh = @fopen($this->cacheFile, 'c+');
        if ($fh === false) {
            return;
        }
        try {
            if (!flock($fh, LOCK_EX)) {
                return;
            }
            $all = json_decode((string) stream_get_contents($fh), true);
            $all = is_array($all) ? $all : [];
            foreach ($all as $k => $v) {
                if (!is_array($v) || ($v['until'] ?? 0) <= $now) {
                    unset($all[$k]);
                }
            }
            if (count($all) > self::MAX_ENTRIES) {
                $all = [];
            }
            $all[$key] = ['c' => $category, 'until' => $until];
            ftruncate($fh, 0);
            rewind($fh);
            fwrite($fh, (string) json_encode($all, JSON_UNESCAPED_SLASHES));
            fflush($fh);
            flock($fh, LOCK_UN);
        } finally {
            fclose($fh);
        }
    }

    /** @return array<string, mixed> */
    private function readFile(): array
    {
        if ($this->cacheFile === null) {
            return [];
        }
        $raw = @file_get_contents($this->cacheFile);
        $all = $raw === false ? null : json_decode($raw, true);

        return is_array($all) ? $all : [];
    }
}
