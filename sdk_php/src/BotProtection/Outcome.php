<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

/**
 * What the middleware does with one request: let it through (possibly adding headers to the application's
 * response), or answer it itself (a redirect, the block page or a JSON error).
 */
final class Outcome
{
    /**
     * @param int|null $status the response to send instead of the application's; null lets the request through
     * @param list<array{0: string, 1: string}> $headers name/value pairs: the whole response's headers when
     *        $status is set, otherwise headers to add to the application's response
     */
    public function __construct(
        public readonly ?Decision $decision,
        public readonly ?int $status = null,
        public readonly array $headers = [],
        public readonly string $body = '',
    ) {
    }

    /** Whether the middleware answered the request and the application must not run. */
    public function stops(): bool
    {
        return $this->status !== null;
    }

    /** The first value of a header (case-insensitive), or null. */
    public function header(string $name): ?string
    {
        foreach ($this->headers as [$n, $v]) {
            if (strcasecmp($n, $name) === 0) {
                return $v;
            }
        }

        return null;
    }
}
