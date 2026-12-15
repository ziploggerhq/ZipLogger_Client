<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

/**
 * The decision procedure, a port of the Node.js middleware (bot-protection.js). Pure: the same policy,
 * request, clock and availability always give the same answer. Nothing here touches the network or disk.
 *
 * The policy is the decoded JSON document ZipLogger serves (camelCase keys). A request is an array:
 * method, path (raw request target), userAgent, clientIp, token, sessionId, automationSecret, otherPaths (the same
 * path as other layers see it) and otherMethods (what else the application may handle it as: a method override).
 */
final class Evaluator
{
    public const POLICY_FORMAT = 1;

    /** Whether a rule is active (monitor or enforce). @param array<string, mixed> $rule */
    public static function isActive(array $rule): bool
    {
        $mode = $rule['mode'] ?? null;

        return $mode === 'monitor' || $mode === 'enforce';
    }

    /**
     * The request's methods, upper-case, the real one first.
     *
     * @param list<string> $others
     * @return non-empty-list<string>
     */
    public static function methods(?string $method, array $others = []): array
    {
        $list = [strtoupper($method !== null && $method !== '' ? $method : 'GET')];
        foreach ($others as $o) {
            $o = strtoupper($o);
            if ($o !== '' && !in_array($o, $list, true)) {
                $list[] = $o;
            }
        }

        return $list;
    }

    /**
     * Whether the rule's method list is empty or names one of the request's methods. HEAD is a GET without the body,
     * so a GET rule covers it too.
     *
     * @param array<string, mixed> $rule
     * @param list<string> $methods
     */
    private static function covers(array $rule, array $methods): bool
    {
        $listed = self::strings($rule['methods'] ?? null);
        foreach ($listed as $x) {
            $u = strtoupper($x);
            if (in_array($u, $methods, true) || ($u === 'GET' && in_array('HEAD', $methods, true))) {
                return true;
            }
        }

        return $listed === [];
    }

    /**
     * The rule that covers one reading of a path (PathPattern::views()), or null: lowest priority, then most specific
     * pattern, then the older rule.
     *
     * @param array<string, mixed> $policy
     * @param string|list<string>|null $method one method, or every method the request may be handled as (methods())
     * @return array<string, mixed>|null
     */
    public static function selectRule(array $policy, string|array|null $method, string $normalizedPath): ?array
    {
        $methods = is_array($method) ? $method : self::methods($method);
        $best = null;
        $bestSpec = -1;
        foreach (self::lists($policy['rules'] ?? null) as $rule) {
            if (!is_array($rule) || !self::isActive($rule) || !self::covers($rule, $methods)) {
                continue;
            }
            $patterns = self::strings($rule['patterns'] ?? null);
            if (($rule['scope'] ?? null) === 'website' && $patterns === []) {
                $patterns = ['/**'];
            }
            $spec = -1;
            foreach ($patterns as $p) {
                if (PathPattern::matches($p, $normalizedPath)) {
                    $spec = max($spec, PathPattern::specificity($p));
                }
            }
            if ($spec < 0) {
                continue;
            }
            if (PathPattern::excluded(self::strings($rule['exclusions'] ?? null), $methods, $normalizedPath)) {
                continue;
            }
            if ($best === null) {
                $best = $rule;
                $bestSpec = $spec;
                continue;
            }
            $priority = (float) self::num($rule, 'priority', 100);
            $bestPriority = (float) self::num($best, 'priority', 100);
            if ($priority < $bestPriority
                || ($priority === $bestPriority && $spec > $bestSpec)
                || ($priority === $bestPriority && $spec === $bestSpec && (float) self::num($rule, 'order', 0) < (float) self::num($best, 'order', 0))) {
                $best = $rule;
                $bestSpec = $spec;
            }
        }

        return $best;
    }

    /**
     * Whether the request is the customer's own declared automation: a shared secret, or a network plus an
     * optional user-agent condition.
     *
     * @param array<string, mixed> $policy
     * @param array<string, mixed> $request
     */
    public static function isTrustedAutomation(array $policy, array $request): bool
    {
        $secret = is_string($request['automationSecret'] ?? null) ? $request['automationSecret'] : '';
        $ip = is_string($request['clientIp'] ?? null) ? $request['clientIp'] : '';
        $ua = is_string($request['userAgent'] ?? null) ? $request['userAgent'] : '';
        foreach (self::lists($policy['trustedAutomation'] ?? null) as $t) {
            if (!is_array($t)) {
                continue;
            }
            if (!empty($t['secretHash']) && is_string($t['secretHash']) && $secret !== '') {
                if (Token::fixedEquals(hash('sha256', $secret), strtolower($t['secretHash']))) {
                    return true;
                }
            }
            $cidrs = self::strings($t['cidrs'] ?? null);
            if ($cidrs !== [] && $ip !== '') {
                foreach ($cidrs as $c) {
                    if (Cidr::contains($c, $ip)) {
                        $needle = is_string($t['userAgentContains'] ?? null) ? $t['userAgentContains'] : '';
                        if ($needle === '' || str_contains(strtolower($ua), strtolower($needle))) {
                            return true;
                        }
                        break;
                    }
                }
            }
        }

        return false;
    }

    /**
     * What each reading of the path comes under, in order: a rule (each rule once), or null with the reason. A path too
     * long to read comes under every rule that covers its methods.
     *
     * @param array<string, mixed> $policy
     * @param list<string> $methods
     * @param array{all: non-empty-list<string>, truncated: bool} $views
     * @return non-empty-list<array{0: array<string, mixed>|null, 1: string}>
     */
    private static function readings(array $policy, array $methods, array $views): array
    {
        $out = [];
        if ($views['truncated']) {
            foreach (self::lists($policy['rules'] ?? null) as $rule) {
                if (is_array($rule) && self::isActive($rule) && self::covers($rule, $methods)) {
                    $out[] = [$rule, ''];
                }
            }

            return $out !== [] ? $out : [[null, 'no_rule']];
        }
        $exclusions = self::strings($policy['exclusions'] ?? null);
        foreach ($views['all'] as $view) {
            $rule = null;
            if (PathPattern::excluded($exclusions, $methods, $view)) {
                $reason = 'excluded';
            } else {
                $rule = self::selectRule($policy, $methods, $view);
                $reason = $rule === null ? 'no_rule' : '';
            }
            if (!in_array([$rule, $reason], $out, true)) {
                $out[] = [$rule, $reason];
            }
        }

        return $out;
    }

    /**
     * The rules evaluate() would judge the request by (none while protection is off).
     *
     * @param array<string, mixed> $policy
     * @param list<string> $methods
     * @param array{all: non-empty-list<string>, truncated: bool} $views
     * @return list<array<string, mixed>>
     */
    public static function applicableRules(array $policy, array $methods, array $views): array
    {
        return empty($policy['enabled']) ? [] : array_values(array_filter(array_column(self::readings($policy, $methods, $views), 0)));
    }

    /** How strict a verdict is: the higher one wins between two readings of the same path. */
    private static function severity(Decision $d): int
    {
        return match (true) {
            $d->action === 'block', $d->action === 'unavailable' => 5,
            $d->action === 'challenge' => 4,
            $d->outcome === 'would_block' => 3,
            $d->outcome === 'would_challenge' => 2,
            default => $d->rule !== null ? 1 : 0,
        };
    }

    /**
     * Decides one request. Every reading of the path (PathPattern::views()) is judged on its own and the strictest
     * verdict is the answer.
     *
     * @param array<string, mixed> $policy
     * @param array<string, mixed> $request method, path, userAgent, clientIp, token, sessionId, automationSecret,
     *     otherPaths, otherMethods
     * @param int|float $nowMs Unix time in milliseconds
     * @param bool $verificationAvailable whether ZipLogger was reached recently (see PolicyStore)
     * @param string|null $verifiedCrawlerCategory the category of a crawler verified by DNS, or null
     */
    public static function evaluate(array $policy, array $request, int|float $nowMs, bool $verificationAvailable = true, ?string $verifiedCrawlerCategory = null): Decision
    {
        $views = PathPattern::views(is_string($request['path'] ?? null) ? $request['path'] : '/', ...self::strings($request['otherPaths'] ?? null));
        $path = $views['all'][0];
        if (empty($policy['enabled'])) {
            return self::allow($path, null, 'protection_off');
        }
        $methods = self::methods(is_string($request['method'] ?? null) ? $request['method'] : 'GET', self::strings($request['otherMethods'] ?? null));
        $strictest = null;
        foreach (self::readings($policy, $methods, $views) as [$rule, $reason]) {
            $d = $rule === null
                ? self::allow($path, null, $reason)
                : self::judge($policy, $request, $rule, $path, $nowMs, $verificationAvailable, $verifiedCrawlerCategory);
            if ($strictest === null || self::severity($d) > self::severity($strictest)) {
                $strictest = $d;
            }
        }

        return $strictest;
    }

    /**
     * The verdict of one rule on the request.
     *
     * @param array<string, mixed> $policy
     * @param array<string, mixed> $request
     * @param array<string, mixed> $rule
     */
    private static function judge(array $policy, array $request, array $rule, string $path, int|float $nowMs, bool $verificationAvailable, ?string $verifiedCrawlerCategory): Decision
    {
        if (self::isTrustedAutomation($policy, $request)) {
            return self::allow($path, $rule, 'trusted_automation');
        }
        $allowCategories = self::strings($rule['allowCategories'] ?? null);
        if ($allowCategories !== [] && $verifiedCrawlerCategory !== null && $verifiedCrawlerCategory !== ''
            && in_array($verifiedCrawlerCategory, $allowCategories, true)) {
            return self::allow($path, $rule, 'verified_crawler');
        }

        $checked = Token::validate(
            $request['token'] ?? null,
            $policy,
            is_string($request['userAgent'] ?? null) ? $request['userAgent'] : null,
            is_string($request['sessionId'] ?? null) ? $request['sessionId'] : null,
            $nowMs,
        );
        $status = $checked['status'];
        $claims = $checked['claims'];
        if ($status === 'valid' && $claims !== null) {
            $score = (float) $claims['humanScore'];
            if ($claims['classification'] === 'human' && $score >= (float) self::num($rule, 'humanThreshold', 0.85)) {
                return self::finish($path, $rule, 'allow', 'verified_human', $status, $claims);
            }
            if ($claims['classification'] === 'bot' && 1 - $score >= (float) self::num($rule, 'botThreshold', 0.85)) {
                return self::finish($path, $rule, 'block', 'bot', $status, $claims);
            }
            $intended = self::unknownAction($rule);
            $reason = 'below_threshold';
        } else {
            $reason = match ($status) {
                'missing' => 'unverified',
                'expired' => 'expired_token',
                default => 'invalid_token',
            };
            $intended = self::unknownAction($rule);
        }
        if ($intended !== 'allow' && !$verificationAvailable) {
            return ($rule['failMode'] ?? null) === 'closed'
                ? self::finish($path, $rule, 'unavailable', 'fail_closed', $status, $claims)
                : self::finish($path, $rule, 'allow', 'fail_open', $status, $claims);
        }

        return self::finish($path, $rule, $intended, $reason, $status, $claims);
    }

    /**
     * A decision: Monitor mode never acts, it only says what it would have done.
     *
     * @param array<string, mixed> $rule
     * @param array<string, mixed>|null $claims
     */
    public static function finish(string $path, array $rule, string $intended, string $reason, string $status, ?array $claims): Decision
    {
        $enforce = ($rule['mode'] ?? null) === 'enforce';
        $outcome = match ($intended) {
            'block' => $enforce ? 'blocked' : 'would_block',
            'challenge' => $enforce ? 'challenged' : 'would_challenge',
            'unavailable' => $enforce ? 'unavailable' : 'would_block',
            default => 'allowed',
        };

        return new Decision($enforce ? $intended : 'allow', $intended, $rule, $outcome, $reason, $status, $claims, $path);
    }

    /** @param array<string, mixed>|null $rule */
    private static function allow(string $path, ?array $rule, string $reason): Decision
    {
        return new Decision('allow', 'allow', $rule, 'allowed', $reason, 'missing', null, $path);
    }

    /** @param array<string, mixed> $rule */
    private static function unknownAction(array $rule): string
    {
        return match ($rule['unknownPolicy'] ?? null) {
            'allow' => 'allow',
            'block' => 'block',
            default => 'challenge',
        };
    }

    /** @param array<string, mixed> $a */
    private static function num(array $a, string $key, int|float $fallback): int|float
    {
        $v = $a[$key] ?? null;

        return is_int($v) || is_float($v) ? $v : $fallback;
    }

    /** @return list<string> the string items of a JSON list */
    public static function strings(mixed $values): array
    {
        $out = [];
        foreach (self::lists($values) as $item) {
            if (is_string($item)) {
                $out[] = $item;
            }
        }

        return $out;
    }

    /** @return array<mixed> */
    private static function lists(mixed $values): array
    {
        return is_array($values) ? $values : [];
    }
}
