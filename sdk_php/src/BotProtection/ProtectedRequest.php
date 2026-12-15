<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

/**
 * The parts of an HTTP request Bot Protection reads, independent of any framework.
 */
final class ProtectedRequest
{
    /** @var array<string, string> lower-case header name => value */
    private readonly array $headers;

    /**
     * @param string $target the raw request target: path and query exactly as received (REQUEST_URI)
     * @param array<string, string|list<string>> $headers any letter case; for a list the values are joined with ", "
     * @param string|null $remoteAddr the socket peer address (REMOTE_ADDR)
     * @param bool $secure the connection to this server is TLS
     * @param list<string> $otherPaths the same request's path as the framework routes it, when that differs
     * @param list<string> $otherMethods methods a `_method` form or query field asks for
     */
    public function __construct(
        public readonly string $method,
        public readonly string $target,
        array $headers,
        public readonly ?string $remoteAddr,
        public readonly bool $secure,
        public readonly array $otherPaths = [],
        public readonly array $otherMethods = [],
    ) {
        $h = [];
        foreach ($headers as $name => $value) {
            $h[strtolower((string) $name)] = is_array($value) ? implode(', ', array_map('strval', $value)) : (string) $value;
        }
        $this->headers = $h;
    }

    /**
     * From a $_SERVER-shaped array (PHP-FPM, Apache, the built-in server, Symfony's ServerBag).
     *
     * @param array<string, mixed> $server
     * @param array<mixed> $form the parsed form body ($_POST)
     * @param array<mixed> $query the parsed query string ($_GET)
     */
    public static function fromServer(array $server, array $form = [], array $query = []): self
    {
        $headers = [];
        foreach ($server as $key => $value) {
            if (!is_string($key) || !is_scalar($value)) {
                continue;
            }
            if (str_starts_with($key, 'HTTP_')) {
                $headers[str_replace('_', '-', substr($key, 5))] = (string) $value;
            } elseif ($key === 'CONTENT_TYPE' || $key === 'CONTENT_LENGTH') {
                $headers[str_replace('_', '-', $key)] = (string) $value;
            }
        }
        $https = strtolower((string) ($server['HTTPS'] ?? ''));
        $target = self::originForm(is_string($server['REQUEST_URI'] ?? null) ? $server['REQUEST_URI'] : '/');

        return new self(
            is_string($server['REQUEST_METHOD'] ?? null) && $server['REQUEST_METHOD'] !== '' ? $server['REQUEST_METHOD'] : 'GET',
            $target,
            $headers,
            is_string($server['REMOTE_ADDR'] ?? null) && $server['REMOTE_ADDR'] !== '' ? $server['REMOTE_ADDR'] : null,
            $https !== '' && $https !== 'off',
            self::routedPaths($target, $server),
            self::methodFields($form, $query),
        );
    }

    /**
     * The path below index.php when the URL names it (`/index.php/checkout` is routed as `/checkout`).
     *
     * @param array<string, mixed> $server
     * @return list<string>
     */
    public static function routedPaths(string $target, array $server): array
    {
        $below = PathPattern::belowIndex($target, $server['SCRIPT_NAME'] ?? null);

        return $below === null ? [] : [$below];
    }

    /**
     * The `_method` fields Symfony, Laravel, Slim and others read a form's real method from.
     *
     * @return list<string>
     */
    public static function methodFields(mixed $form, mixed $query): array
    {
        $out = [];
        foreach ([$form, $query] as $fields) {
            if (is_array($fields) && is_string($fields['_method'] ?? null)) {
                $out[] = $fields['_method'];
            }
        }

        return $out;
    }

    /** A request header, or null when absent. */
    public function header(string $name): ?string
    {
        return $this->headers[strtolower($name)] ?? null;
    }

    /** @return array<string, string> */
    public function headers(): array
    {
        return $this->headers;
    }

    /** An absolute-form target ("http://host/path?q", sent to proxies) reduced to its path and query. */
    public static function originForm(string $target): string
    {
        if ($target === '') {
            return '/';
        }
        if ($target[0] !== '/' && preg_match('#^[a-z][a-z0-9+.\-]*://[^/?]*#i', $target, $m) === 1) {
            $rest = substr($target, strlen($m[0]));

            return $rest === '' || $rest[0] !== '/' ? '/' . $rest : $rest;
        }

        return $target;
    }
}
