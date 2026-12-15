<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

use Psr\Log\LoggerInterface;
use Throwable;

/**
 * The protection policy from ZipLogger, kept in a cache file, and the decision report back to it.
 *
 * GET {endpoint}/bot/v1/policy with the secret `botprotect` key (and the last ETag, so an unchanged policy
 * costs a 304); POST {endpoint}/bot/v1/report with the decision counters. There is no background thread in
 * PHP, so both happen on a request: whichever request first finds the policy older than refreshSeconds (or
 * the report older than reportSeconds) takes a non-blocking flock and does it, everyone else carries on with
 * the cached policy. A failed refresh keeps the last good policy.
 *
 * Files, all next to `policyCachePath`:
 *   <path>             the last good policy (JSON, as served)
 *   <path>.state.json  etag, lastSuccess, lastAttempt, lastError (Unix ms)
 *   <path>.lock        held while one request refreshes the policy
 *   <path>.report.json lastReport (Unix ms)
 *   <path>.report.lock held while one request sends the report
 *   <path>.spool       decisions waiting for the next report (see Recorder)
 *
 * Verification counts as available when the policy was fetched or confirmed unchanged within
 * max(60, unavailableAfterSeconds) seconds, the same rule as the Node.js middleware. Loading the cache file
 * alone is not proof that ZipLogger is reachable: only lastSuccess in the state file is.
 */
final class PolicyStore
{
    private const JSON_FLAGS = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE;

    /** @var array<string, mixed>|null */
    private ?array $policy = null;
    /** @var array{0: int, 1: int}|null mtime and size of the cache file that $policy came from */
    private ?array $loadedFrom = null;
    /** @var array<string, mixed> */
    private array $state = [];
    private readonly string $path;
    private readonly Http $http;

    public function __construct(
        private readonly Options $options,
        private readonly Recorder $recorder,
        private readonly ?LoggerInterface $logger = null,
        ?Http $http = null,
    ) {
        $this->path = $options->resolvedCachePath();
        $this->http = $http ?? new Http($options->connectTimeout, $options->timeout);
    }

    public function cachePath(): string
    {
        return $this->path;
    }

    /**
     * Reads the cache and state files (cheap when they did not change: the decoded policy is kept for as long
     * as this object lives, which matters in long-running workers).
     */
    public function load(): void
    {
        $this->state = $this->readJson($this->path . '.state.json');
        clearstatcache(true, $this->path);
        $mtime = @filemtime($this->path);
        $size = @filesize($this->path);
        if ($mtime === false || $size === false) {
            return;
        }
        if ($this->loadedFrom === [$mtime, $size] && $this->policy !== null) {
            return;
        }
        $raw = @file_get_contents($this->path);
        if ($raw === false) {
            return;
        }
        $policy = json_decode($raw, true);
        // Enforced, but not proof that ZipLogger is reachable: lastSuccess decides that.
        if (is_array($policy) && ($policy['format'] ?? null) === Evaluator::POLICY_FORMAT) {
            $this->policy = $policy;
            $this->loadedFrom = [$mtime, $size];
        } else {
            $this->warn("the policy cache {$this->path} could not be read");
        }
    }

    /** @return array<string, mixed>|null the policy in force, or null when none was ever loaded */
    public function policy(): ?array
    {
        return $this->policy;
    }

    /** @return array<string, mixed> etag, lastSuccess, lastAttempt, lastError */
    public function state(): array
    {
        return $this->state;
    }

    public function lastError(): ?string
    {
        $e = $this->state['lastError'] ?? null;

        return is_string($e) && $e !== '' ? $e : null;
    }

    /** Verification is reachable: the policy was fetched or confirmed unchanged recently, and ext-openssl is loaded. */
    public function verificationAvailable(): bool
    {
        if ($this->policy === null || !Token::cryptoAvailable()) {
            return false;
        }
        $last = $this->state['lastSuccess'] ?? null;
        if (!is_int($last) && !is_float($last)) {
            return false;
        }
        $after = $this->policy['unavailableAfterSeconds'] ?? null;
        $after = (is_int($after) || is_float($after)) && $after > 0 ? $after : 180;

        return $this->options->nowMs() - $last <= max(60, $after) * 1000;
    }

    /** Seconds between policy fetches: the policy's refreshSeconds, clamped to 5..600 (default 30). */
    public function refreshSeconds(): int
    {
        $v = $this->policy['refreshSeconds'] ?? null;

        return (int) min(600, max(5, is_int($v) || is_float($v) ? $v : 30));
    }

    /** Seconds between reports: at least 15 (default 60). */
    public function reportSeconds(): int
    {
        $v = $this->policy['reportSeconds'] ?? null;

        return (int) max(15, is_int($v) || is_float($v) ? $v : 60);
    }

    public function refreshDue(): bool
    {
        $last = $this->state['lastAttempt'] ?? null;
        if (!is_int($last) && !is_float($last)) {
            return true;
        }

        return $this->options->nowMs() - $last >= $this->refreshSeconds() * 1000;
    }

    public function reportDue(): bool
    {
        $last = $this->readJson($this->path . '.report.json')['lastReport'] ?? null;
        if (!is_int($last) && !is_float($last)) {
            return true;
        }

        return $this->options->nowMs() - $last >= $this->reportSeconds() * 1000;
    }

    /**
     * Refreshes the policy if it is due and no other request is refreshing it right now.
     *
     * @return bool whether this call fetched (successfully or not)
     */
    public function maybeRefresh(): bool
    {
        if (!$this->options->configured() || !$this->refreshDue()) {
            return false;
        }

        return (bool) $this->exclusively($this->path . '.lock', function (): bool {
            $this->load();
            if (!$this->refreshDue()) {
                return false; // another request refreshed it while we waited for the file
            }
            $this->writeState(['lastAttempt' => $this->options->nowMs()]);
            $this->refresh();

            return true;
        });
    }

    /**
     * Fetches the policy now (callers normally use maybeRefresh(), which is locked and rate-limited).
     * Never throws: a failure is recorded and the last good policy stays in force.
     */
    public function refresh(): void
    {
        // Freshness counts from when the policy was asked for, not from when the answer arrived.
        $askedAt = $this->options->nowMs();
        $headers = [
            'X-Api-Key' => (string) $this->options->apiKey,
            'X-ZipLogger-Instance' => $this->instanceId(),
            'Accept' => 'application/json',
        ];
        // Echo the server's ETag: it changes with every edit and whenever the published keys change.
        $etag = $this->state['etag'] ?? null;
        if ($this->policy !== null && is_string($etag) && $etag !== '') {
            $headers['If-None-Match'] = $etag;
        }
        try {
            $res = $this->http->request('GET', $this->url('/bot/v1/policy'), $headers);
        } catch (Throwable $e) {
            $this->fail('policy fetch failed: ' . $e->getMessage());

            return;
        }
        if ($res['status'] === 304) {
            $this->success([], $askedAt);

            return;
        }
        if ($res['status'] < 200 || $res['status'] >= 300) {
            $this->fail('policy fetch answered ' . $res['status']);

            return;
        }
        $policy = json_decode($res['body'], true);
        if (!is_array($policy) || ($policy['format'] ?? null) !== Evaluator::POLICY_FORMAT || empty($policy['site'])) {
            $this->fail('policy response was not a policy this version understands');

            return;
        }
        $this->policy = $policy;
        $this->saveCache($res['body']);
        $this->success(['etag' => $res['headers']['etag'] ?? null], $askedAt);
    }

    /**
     * Sends the report if it is due and no other request is sending it.
     *
     * @return bool whether this call sent a report
     */
    public function maybeReport(): bool
    {
        if (!$this->options->configured()) {
            return false;
        }
        $last = $this->readJson($this->path . '.report.json')['lastReport'] ?? null;
        if (!is_int($last) && !is_float($last)) {
            // The first request starts the clock, as the Node.js middleware's start does.
            $this->writeJson($this->path . '.report.json', ['lastReport' => $this->options->nowMs()]);

            return false;
        }
        if (!$this->reportDue()) {
            return false;
        }

        return (bool) $this->exclusively($this->path . '.report.lock', function (): bool {
            if (!$this->reportDue()) {
                return false;
            }
            $this->report();

            return true;
        });
    }

    /**
     * Drains the recorder and posts the report now. Restored on a network error or a 5xx, so nothing is lost
     * while ZipLogger is unreachable. Never throws.
     */
    public function report(): void
    {
        $this->writeJson($this->path . '.report.json', ['lastReport' => $this->options->nowMs()]);
        $report = $this->recorder->drain();
        $body = $report + [
            'instanceId' => $this->instanceId(),
            'kind' => substr($this->options->kind ?? 'php', 0, 20),
            'version' => self::libraryVersion(),
            'host' => (string) gethostname(),
            'policyVersion' => is_int($this->policy['version'] ?? null) ? $this->policy['version'] : 0,
        ];
        $body['tokens'] = (object) $report['tokens'];
        try {
            $json = json_encode($body, self::JSON_FLAGS | JSON_THROW_ON_ERROR);
            $res = $this->http->request('POST', $this->url('/bot/v1/report'), [
                'X-Api-Key' => (string) $this->options->apiKey,
                'Content-Type' => 'application/json',
            ], $json);
            if ($res['status'] >= 500) {
                $this->recorder->restore($report);
            }
        } catch (Throwable) {
            $this->recorder->restore($report);
        }
    }

    /** The id this server reports under: stable across the requests and workers that share a cache file. */
    public function instanceId(): string
    {
        if ($this->options->instanceId !== null && $this->options->instanceId !== '') {
            return $this->options->instanceId;
        }

        return gethostname() . '-' . substr(hash('sha256', $this->path), 0, 6);
    }

    /** The SDK version from Composer's metadata, when available. */
    public static function libraryVersion(): string
    {
        try {
            if (class_exists(\Composer\InstalledVersions::class) && \Composer\InstalledVersions::isInstalled('ziplogger/ziplogger')) {
                return (string) \Composer\InstalledVersions::getPrettyVersion('ziplogger/ziplogger');
            }
        } catch (Throwable) {
        }

        return 'unknown';
    }

    private function url(string $path): string
    {
        return rtrim($this->options->endpoint, '/') . $path;
    }

    /** @param array<string, mixed> $values */
    private function success(array $values, int|float $askedAt): void
    {
        $this->writeState($values + ['lastSuccess' => $askedAt, 'lastError' => null]);
    }

    private function fail(string $message): void
    {
        $this->writeState(['lastError' => $message]);
        $this->recorder->error($message, $this->options->nowMs());
        $this->warn($message . '. The last known policy stays in force.');
    }

    private function warn(string $message): void
    {
        $message = 'ZipLogger Bot Protection: ' . $message;
        if ($this->logger !== null) {
            $this->logger->warning($message);
        } else {
            error_log($message);
        }
    }

    private function saveCache(string $body): void
    {
        if (!$this->writeAtomically($this->path, $body)) {
            $this->warn("the policy cache {$this->path} could not be written");
        }
        clearstatcache(true, $this->path);
        $mtime = @filemtime($this->path);
        $size = @filesize($this->path);
        $this->loadedFrom = $mtime !== false && $size !== false ? [$mtime, $size] : null;
    }

    /** @param array<string, mixed> $values */
    private function writeState(array $values): void
    {
        $this->state = array_merge($this->readJson($this->path . '.state.json'), $values);
        $this->writeJson($this->path . '.state.json', $this->state);
    }

    /** @return array<string, mixed> */
    private function readJson(string $file): array
    {
        $raw = @file_get_contents($file);
        $data = $raw === false ? null : json_decode($raw, true);

        return is_array($data) ? $data : [];
    }

    /** @param array<string, mixed> $data */
    private function writeJson(string $file, array $data): void
    {
        $json = json_encode($data, self::JSON_FLAGS);
        if ($json !== false) {
            $this->writeAtomically($file, $json);
        }
    }

    /** Write to a temporary file and rename it into place: a reader never sees half a file. */
    private function writeAtomically(string $file, string $contents): bool
    {
        $tmp = $file . '.' . bin2hex(random_bytes(4)) . '.tmp';
        if (@file_put_contents($tmp, $contents) === false) {
            return false;
        }
        if (!@rename($tmp, $file)) {
            @unlink($tmp);

            return false;
        }

        return true;
    }

    /**
     * Runs $fn while holding a non-blocking exclusive lock on $lockFile; returns null without running it when
     * another process holds the lock.
     *
     * @template T
     * @param callable(): T $fn
     * @return T|null
     */
    private function exclusively(string $lockFile, callable $fn): mixed
    {
        $fh = @fopen($lockFile, 'c');
        if ($fh === false) {
            return null;
        }
        try {
            if (!flock($fh, LOCK_EX | LOCK_NB)) {
                return null;
            }
            try {
                return $fn();
            } finally {
                flock($fh, LOCK_UN);
            }
        } finally {
            fclose($fh);
        }
    }
}
