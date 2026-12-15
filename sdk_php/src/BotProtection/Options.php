<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

use Closure;
use InvalidArgumentException;
use Psr\Log\LoggerInterface;
use Throwable;

/**
 * Bot Protection middleware options. The names mirror the Node.js middleware's options.
 *
 * Build it with named arguments (`new Options(apiKey: ...)`) or from an array with the same keys
 * (`Options::from(['apiKey' => ...])`). An unknown key throws InvalidArgumentException.
 */
final class Options
{
    public const DEFAULT_ENDPOINT = 'https://app.ziplogger.ai';
    public const DEFAULT_ALWAYS_ALLOW = ['/health', '/healthz', '/favicon.ico', '/robots.txt'];

    /** The clock, in Unix milliseconds (tests pin it). */
    public readonly ?Closure $now;

    /**
     * @param string|null $apiKey a workspace key with the `botprotect` scope. Secret; server-side only.
     * @param string $endpoint ZipLogger base URL
     * @param string|null $policyCachePath file for the last good policy; the state, lock and decision spool
     *        files sit next to it. Default: sys_get_temp_dir()/ziplogger-bot-policy-<hash of the key>.json
     * @param string $failModeWithoutPolicy 'open' or 'closed' while no policy was ever loaded
     * @param list<string> $alwaysAllowPaths never evaluated
     * @param bool $verifyCrawlers verify declared search-engine crawlers by reverse + forward DNS
     * @param bool $diagnosticHeaders add `X-ZipLogger-Protection: <outcome>; <reason>`
     * @param bool|int $trustProxy false: the client IP is REMOTE_ADDR; true: one proxy hop you control; n: n hops.
     *        X-Forwarded-For is then read from the right.
     * @param string|null $kind reported to ZipLogger (default per entry point: php, php-psr15, php-laravel)
     * @param string|null $instanceId reported to ZipLogger (default: host name plus a hash of the cache path)
     * @param LoggerInterface|null $logger where warnings and errors go (default error_log())
     * @param callable|null $now the clock, returning Unix milliseconds
     * @param bool $deferToShutdown under PHP-FPM / LiteSpeed, refresh and report after the response was sent
     * @param float $connectTimeout seconds, for the policy fetch and the report
     * @param float $timeout seconds, whole request, for the policy fetch and the report
     * @param CrawlerVerifier|null $crawlerVerifier replace the DNS verifier (tests)
     */
    public function __construct(
        public readonly ?string $apiKey = null,
        public readonly string $endpoint = self::DEFAULT_ENDPOINT,
        public readonly ?string $policyCachePath = null,
        public readonly string $failModeWithoutPolicy = 'open',
        public readonly array $alwaysAllowPaths = self::DEFAULT_ALWAYS_ALLOW,
        public readonly bool $verifyCrawlers = true,
        public readonly bool $diagnosticHeaders = false,
        public readonly bool|int $trustProxy = false,
        public readonly ?string $kind = null,
        public readonly ?string $instanceId = null,
        public readonly ?LoggerInterface $logger = null,
        ?callable $now = null,
        public readonly bool $deferToShutdown = true,
        public readonly float $connectTimeout = 2.0,
        public readonly float $timeout = 3.0,
        public readonly ?CrawlerVerifier $crawlerVerifier = null,
    ) {
        if ($failModeWithoutPolicy !== 'open' && $failModeWithoutPolicy !== 'closed') {
            throw new InvalidArgumentException("failModeWithoutPolicy must be 'open' or 'closed'");
        }
        $this->now = $now === null ? null : Closure::fromCallable($now);
    }

    /** @param Options|array<string, mixed> $options */
    public static function from(self|array $options): self
    {
        if ($options instanceof self) {
            return $options;
        }
        try {
            return new self(...$options);
        } catch (InvalidArgumentException $e) {
            throw $e;
        } catch (Throwable $e) {
            // Unknown named parameter, wrong type: one exception type for a bad configuration.
            throw new InvalidArgumentException('Invalid Bot Protection options: ' . $e->getMessage(), 0, $e);
        }
    }

    /** A copy with a different `kind` unless one was set explicitly. */
    public function withDefaultKind(string $kind): self
    {
        if ($this->kind !== null) {
            return $this;
        }
        $args = get_object_vars($this);
        $args['kind'] = $kind;

        return new self(...$args);
    }

    /** Whether an API key and a usable endpoint are set. */
    public function configured(): bool
    {
        $key = (string) $this->apiKey;
        if ($key === '' || str_starts_with($key, '__SET_VIA')) {
            return false;
        }
        $scheme = strtolower((string) parse_url($this->endpoint, PHP_URL_SCHEME));

        return filter_var($this->endpoint, FILTER_VALIDATE_URL) !== false && ($scheme === 'http' || $scheme === 'https');
    }

    /** The policy cache file: the option, or one per key in the system temp directory. */
    public function resolvedCachePath(): string
    {
        if ($this->policyCachePath !== null && $this->policyCachePath !== '') {
            return $this->policyCachePath;
        }

        return rtrim(sys_get_temp_dir(), '/\\') . DIRECTORY_SEPARATOR . 'ziplogger-bot-policy-'
            . substr(hash('sha256', (string) $this->apiKey), 0, 16) . '.json';
    }

    /** The trusted proxy hops (0: none). */
    public function proxyHops(): int
    {
        if ($this->trustProxy === true) {
            return 1;
        }

        return is_int($this->trustProxy) && $this->trustProxy > 0 ? $this->trustProxy : 0;
    }

    /** Unix milliseconds. */
    public function nowMs(): int|float
    {
        return $this->now !== null ? ($this->now)() : (int) floor(microtime(true) * 1000);
    }
}
