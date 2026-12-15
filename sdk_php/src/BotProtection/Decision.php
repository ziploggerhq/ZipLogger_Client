<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

/**
 * What Bot Protection decided for one request.
 *
 * - `action`: allow, challenge, block or unavailable (what the middleware does; always allow in Monitor mode)
 * - `intended`: what the rule would do in Enforce mode
 * - `outcome`: allowed, challenged, blocked, unavailable, would_challenge or would_block
 * - `reason`: protection_off, excluded, no_rule, trusted_automation, verified_crawler, verified_human, bot,
 *   below_threshold, unverified, expired_token, invalid_token, fail_open or fail_closed
 * - `rule`: the policy rule that applied (as served by ZipLogger), or null
 * - `tokenStatus`: see {@see Token::validate()}; `claims`: the token's claims when it could be read
 */
final class Decision
{
    /**
     * @param array<string, mixed>|null $rule
     * @param array<string, mixed>|null $claims
     */
    public function __construct(
        public readonly string $action,
        public readonly string $intended,
        public readonly ?array $rule,
        public readonly string $outcome,
        public readonly string $reason,
        public readonly string $tokenStatus,
        public readonly ?array $claims,
        public readonly string $normalizedPath,
    ) {
    }

    /** The id of the rule that applied, or null. */
    public function ruleId(): ?string
    {
        $id = $this->rule['id'] ?? null;

        return is_string($id) ? $id : null;
    }
}
