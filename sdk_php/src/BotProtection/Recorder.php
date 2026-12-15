<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

/**
 * Decision counters, samples, token statuses and errors, kept until the next report.
 *
 * The PHP twin of the Node.js DecisionRecorder. PHP-FPM has no long-lived process, so the state lives in an
 * append-only spool file next to the policy cache: each request appends one short JSON line under an
 * exclusive flock (two workers never lose a count), and whichever request sends the report drains the file
 * and aggregates it with Node's caps (5000 counter keys, 200 samples, 20 errors). When the spool grows past
 * 1 MB (ZipLogger unreachable for a long time) the appender compacts it into one aggregate line, so it
 * stays bounded.
 */
final class Recorder
{
    public const MAX_COUNTERS = 5000;
    public const MAX_SAMPLES = 200;
    public const MAX_ERRORS = 20;
    private const COMPACT_BYTES = 1_048_576;
    private const JSON_FLAGS = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR;

    public function __construct(private readonly string $spoolPath)
    {
    }

    public function spoolPath(): string
    {
        return $this->spoolPath;
    }

    /** Count one decision. */
    public function record(Decision $d, string $method, int|float $nowMs): void
    {
        $minute = (int) floor($nowMs / 60000);
        $line = ['d' => [$d->ruleId() ?? '', $minute, $d->outcome, $d->reason]];
        if ($d->rule !== null) {
            $line['t'] = match ($d->tokenStatus) {
                'valid', 'missing', 'expired' => $d->tokenStatus,
                default => 'invalid',
            };
        }
        if ($d->outcome !== 'allowed') {
            $line['s'] = [
                'ruleId' => $d->ruleId() ?? '',
                'at' => self::iso($nowMs),
                'method' => substr($method, 0, 8),
                'path' => self::samplePath($d->normalizedPath),
                'outcome' => $d->outcome,
                'reason' => $d->reason,
                'sessionId' => $d->claims['session'] ?? null,
                'classification' => $d->claims['classification'] ?? null,
                'humanScore' => $d->claims['humanScore'] ?? null,
            ];
        }
        $this->append($line);
    }

    /** At most 256 bytes, never ending inside a UTF-8 character. */
    private static function samplePath(string $path): string
    {
        $n = min(256, strlen($path));
        for ($i = 0; $i < 3 && $n > 0 && $n < strlen($path) && (ord($path[$n]) & 0xC0) === 0x80; $i++) {
            $n--;
        }

        return substr($path, 0, $n);
    }

    /** Keep an error for the next report (the 20 most recent). */
    public function error(string $message, int|float $nowMs): void
    {
        $this->append(['e' => ['at' => self::iso($nowMs), 'message' => substr($message, 0, 300)]]);
    }

    /**
     * Takes everything recorded since the last report and empties the spool.
     *
     * @return array{counters: list<array{ruleId: string, minute: string, outcome: string, reason: string, count: int}>, samples: list<array<string, mixed>>, tokens: array<string, int>, errors: list<array{at: string, message: string}>}
     */
    public function drain(): array
    {
        $raw = $this->withLock(static function ($fh): string {
            rewind($fh);
            $raw = (string) stream_get_contents($fh);
            ftruncate($fh, 0);
            fflush($fh);

            return $raw;
        });

        return self::toReport(self::aggregate((string) $raw));
    }

    /**
     * What drain() would return now, without emptying the spool (diagnostics, tests).
     *
     * @return array{counters: list<array<string, mixed>>, samples: list<array<string, mixed>>, tokens: array<string, int>, errors: list<array<string, string>>}
     */
    public function peek(): array
    {
        $raw = $this->withLock(static function ($fh): string {
            rewind($fh);

            return (string) stream_get_contents($fh);
        });

        return self::toReport(self::aggregate((string) $raw));
    }

    /**
     * Puts a report that could not be delivered back, to go with the next one.
     *
     * @param array<string, mixed> $report what drain() returned
     */
    public function restore(array $report): void
    {
        $this->append(['r' => [
            'counters' => $report['counters'] ?? [],
            'samples' => $report['samples'] ?? [],
            'tokens' => (object) ($report['tokens'] ?? []),
            'errors' => $report['errors'] ?? [],
        ]]);
    }

    /** ISO-8601 UTC with milliseconds, as JavaScript's toISOString() writes it. */
    public static function iso(int|float $ms): string
    {
        $ms = (int) floor($ms);
        $seconds = intdiv($ms, 1000) - ($ms % 1000 < 0 ? 1 : 0);
        $millis = $ms - $seconds * 1000;

        return gmdate('Y-m-d\TH:i:s', $seconds) . sprintf('.%03dZ', $millis);
    }

    /** @param array<string, mixed> $line */
    private function append(array $line): void
    {
        $json = json_encode($line, self::JSON_FLAGS);
        if ($json === false) {
            return;
        }
        $this->withLock(static function ($fh) use ($json): void {
            fseek($fh, 0, SEEK_END);
            fwrite($fh, $json . "\n");
            fflush($fh);
            $stat = fstat($fh);
            if (is_array($stat) && $stat['size'] > self::COMPACT_BYTES) {
                rewind($fh);
                $state = self::aggregate((string) stream_get_contents($fh));
                $report = self::toReport($state);
                $compact = json_encode(['r' => [
                    'counters' => $report['counters'], 'samples' => $report['samples'],
                    'tokens' => (object) $report['tokens'], 'errors' => $report['errors'],
                ]], self::JSON_FLAGS);
                ftruncate($fh, 0);
                rewind($fh);
                if ($compact !== false) {
                    fwrite($fh, $compact . "\n");
                }
                fflush($fh);
            }
        });
    }

    /**
     * Runs $fn with the spool open and exclusively locked. Never throws: a spool that cannot be opened (a
     * read-only directory) loses the counts, never the request.
     *
     * @template T
     * @param callable(resource): T $fn
     * @return T|null
     */
    private function withLock(callable $fn): mixed
    {
        $fh = @fopen($this->spoolPath, 'c+');
        if ($fh === false) {
            return null;
        }
        try {
            if (!flock($fh, LOCK_EX)) {
                return null;
            }
            try {
                return $fn($fh);
            } finally {
                flock($fh, LOCK_UN);
            }
        } finally {
            fclose($fh);
        }
    }

    /**
     * Folds spool lines in order, with the Node.js recorder's caps and merge rules.
     *
     * @return array{counters: array<string, int>, samples: list<array<string, mixed>>, tokens: array<string, int>, errors: list<array<string, mixed>>}
     */
    private static function aggregate(string $raw): array
    {
        $s = ['counters' => [], 'samples' => [], 'tokens' => [], 'errors' => []];
        foreach (explode("\n", $raw) as $text) {
            if ($text === '') {
                continue;
            }
            $line = json_decode($text, true);
            if (!is_array($line)) {
                continue;
            }
            if (isset($line['d']) && is_array($line['d']) && count($line['d']) === 4) {
                self::count($s, json_encode(array_values($line['d']), self::JSON_FLAGS), 1);
                if (isset($line['t']) && is_string($line['t'])) {
                    $s['tokens'][$line['t']] = ($s['tokens'][$line['t']] ?? 0) + 1;
                }
                if (isset($line['s']) && is_array($line['s']) && count($s['samples']) < self::MAX_SAMPLES) {
                    $s['samples'][] = $line['s'];
                }
            } elseif (isset($line['e']) && is_array($line['e'])) {
                $s['errors'][] = $line['e'];
                if (count($s['errors']) > self::MAX_ERRORS) {
                    array_shift($s['errors']);
                }
            } elseif (isset($line['r']) && is_array($line['r'])) {
                $r = $line['r'];
                foreach (is_array($r['counters'] ?? null) ? $r['counters'] : [] as $c) {
                    if (!is_array($c) || !isset($c['minute'], $c['count'])) {
                        continue;
                    }
                    $t = Token::parseTime((string) $c['minute']);
                    if ($t === null) {
                        continue;
                    }
                    $key = json_encode([(string) ($c['ruleId'] ?? ''), intdiv($t, 60), (string) ($c['outcome'] ?? ''), (string) ($c['reason'] ?? '')], self::JSON_FLAGS);
                    self::count($s, $key, (int) $c['count']);
                }
                $samples = is_array($r['samples'] ?? null) ? array_values($r['samples']) : [];
                $s['samples'] = array_merge($s['samples'], array_slice($samples, 0, max(0, self::MAX_SAMPLES - count($s['samples']))));
                foreach (is_array($r['tokens'] ?? null) ? $r['tokens'] : [] as $k => $v) {
                    $s['tokens'][(string) $k] = ($s['tokens'][(string) $k] ?? 0) + (int) $v;
                }
                $errors = is_array($r['errors'] ?? null) ? array_values($r['errors']) : [];
                $s['errors'] = array_merge($s['errors'], array_slice($errors, 0, max(0, self::MAX_ERRORS - count($s['errors']))));
            }
        }

        return $s;
    }

    /** @param array{counters: array<string, int>} $s */
    private static function count(array &$s, string|false $key, int $by): void
    {
        if ($key === false || $by <= 0) {
            return;
        }
        if (count($s['counters']) < self::MAX_COUNTERS || isset($s['counters'][$key])) {
            $s['counters'][$key] = ($s['counters'][$key] ?? 0) + $by;
        }
    }

    /**
     * @param array{counters: array<string, int>, samples: list<array<string, mixed>>, tokens: array<string, int>, errors: list<array<string, mixed>>} $s
     * @return array{counters: list<array{ruleId: string, minute: string, outcome: string, reason: string, count: int}>, samples: list<array<string, mixed>>, tokens: array<string, int>, errors: list<array{at: string, message: string}>}
     */
    private static function toReport(array $s): array
    {
        $counters = [];
        foreach ($s['counters'] as $key => $count) {
            [$ruleId, $minute, $outcome, $reason] = json_decode((string) $key, true);
            $counters[] = [
                'ruleId' => (string) $ruleId,
                'minute' => self::iso((int) $minute * 60000),
                'outcome' => (string) $outcome,
                'reason' => (string) $reason,
                'count' => $count,
            ];
        }
        $errors = [];
        foreach ($s['errors'] as $e) {
            $errors[] = ['at' => (string) ($e['at'] ?? ''), 'message' => (string) ($e['message'] ?? '')];
        }

        return ['counters' => $counters, 'samples' => $s['samples'], 'tokens' => $s['tokens'], 'errors' => $errors];
    }
}
