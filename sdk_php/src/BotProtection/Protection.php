<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

use Throwable;

/**
 * The Bot Protection middleware, framework-free: Guard (plain PHP), Middleware (PSR-15) and
 * Laravel\ProtectRequests are thin adapters around it. A port of the Node.js middleware's request handling.
 *
 * Request lifecycle (PHP has no background thread):
 *  - no policy yet (first request, no cache file): one request fetches it inline, with short timeouts, so
 *    protection starts at once; the others carry on under failModeWithoutPolicy;
 *  - policy older than refreshSeconds, or report older than reportSeconds: under PHP-FPM or LiteSpeed the
 *    work runs after the response was sent (fastcgi_finish_request); elsewhere (Apache mod_php, the built-in
 *    server, long-running workers) the one request that wins the lock does it inline;
 *  - a failed refresh keeps the last good policy; a failed report is restored for the next one.
 */
final class Protection
{
    public const BLOCK_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
    private const SESSION_HEADER = 'x-ziplogger-session';
    private const AUTOMATION_HEADER = 'x-ziplogger-automation';

    /** When deferred work runs: after the response via a shutdown function, inline, or by the caller (afterResponse()). */
    public const DEFER_AUTO = 'auto';
    public const DEFER_CALLER = 'caller';

    private static bool $warnedUnconfigured = false;

    private readonly Options $options;
    private readonly Recorder $recorder;
    private readonly PolicyStore $store;
    private readonly ?CrawlerVerifier $crawlers;
    private bool $shutdownRegistered = false;

    public function __construct(Options|array $options, private readonly string $deferMode = self::DEFER_AUTO)
    {
        $this->options = Options::from($options);
        $cache = $this->options->resolvedCachePath();
        $this->recorder = new Recorder($cache . '.spool');
        $this->store = new PolicyStore($this->options, $this->recorder, $this->options->logger);
        $this->crawlers = $this->options->crawlerVerifier
            ?? ($this->options->verifyCrawlers ? new CrawlerVerifier($cache . '.crawlers.json', now: fn () => $this->options->nowMs()) : null);
    }

    public function options(): Options
    {
        return $this->options;
    }

    public function store(): PolicyStore
    {
        return $this->store;
    }

    public function recorder(): Recorder
    {
        return $this->recorder;
    }

    /** Decides one request. Never throws: anything unexpected lets the request through and is recorded. */
    public function handle(ProtectedRequest $request): Outcome
    {
        $rawPath = $request->target;
        try {
            $views = PathPattern::views($rawPath, ...$request->otherPaths);
            if ($this->alwaysAllowed($views)) {
                return new Outcome(null);
            }
            $this->store->load();
            $this->maintain();
            $policy = $this->store->policy();
            if ($policy === null) {
                if ($this->options->configured() && $this->options->failModeWithoutPolicy === 'closed') {
                    $this->recorder->error('no protection policy loaded; failing closed', $this->options->nowMs());

                    return $this->json(null, 503, ['error' => 'verification_unavailable'], [['Retry-After', '30']]);
                }

                return new Outcome(null);
            }

            $method = strtoupper($request->method !== '' ? $request->method : 'GET');
            $back = $this->tokenReturn($request, $policy, $method);
            if ($back !== null) {
                return $back;
            }

            $headerName = is_string($policy['headerName'] ?? null) ? $policy['headerName'] : 'X-ZipLogger-Verification';
            $authz = trim((string) $request->header($headerName));
            $fromHeader = preg_match('/^bearer /i', $authz) === 1 ? trim(substr($authz, 7)) : $authz;
            $cookieName = is_string($policy['cookieName'] ?? null) ? $policy['cookieName'] : '__zl_bv';
            $cookie = self::parseCookies((string) $request->header('cookie'))[$cookieName] ?? '';
            $token = $fromHeader !== '' ? $fromHeader : ($cookie !== '' ? $cookie : null);
            $userAgent = (string) $request->header('user-agent');
            $clientIp = $this->clientIp($request);
            $evaluated = [
                'method' => $method,
                'path' => $rawPath,
                'userAgent' => $userAgent,
                'clientIp' => $clientIp,
                'token' => $token,
                // Session binding applies to a token the SDK sends with its own session (header); a cookie may
                // come from the hosted verification page, whose session is not the one the site's own fetches
                // name in baggage. A header token without a session is refused: the SDK always sends both.
                'sessionId' => $fromHeader !== '' ? (self::sessionFrom($request) ?? '') : null,
                'automationSecret' => (string) $request->header(self::AUTOMATION_HEADER),
                'otherPaths' => $request->otherPaths,
                'otherMethods' => self::overriddenMethods($request, $method),
            ];
            $now = $this->options->nowMs();
            // DNS only when it can change the outcome: a rule applies here and lets this crawler's category through.
            $crawlerCategory = null;
            $claimed = BotCatalog::identify($userAgent);
            if ($this->crawlers !== null && $claimed !== null && $claimed['verifyDomains'] !== []) {
                foreach (Evaluator::applicableRules($policy, Evaluator::methods($method, $evaluated['otherMethods']), $views) as $rule) {
                    if (in_array($claimed['category'], Evaluator::strings($rule['allowCategories'] ?? null), true)) {
                        $crawlerCategory = $this->crawlers->verify($userAgent, $clientIp);
                        break;
                    }
                }
            }
            $decision = Evaluator::evaluate($policy, $evaluated, $now, $this->store->verificationAvailable(), $crawlerCategory);
            $this->recorder->record($decision, $method, $now);
        } catch (Throwable $e) {
            // A bug here must not take the site down: let the request through and make the error visible.
            $this->failed($e, $rawPath);

            return new Outcome(null);
        }

        try {
            return $this->respond($decision, $request, $policy, $method);
        } catch (Throwable $e) {
            $this->failed($e, $rawPath);

            return new Outcome($decision);
        }
    }

    /**
     * Never evaluated: only when every reading of the path is on the list.
     *
     * @param array{all: non-empty-list<string>, truncated: bool} $views
     */
    private function alwaysAllowed(array $views): bool
    {
        if ($views['truncated']) {
            return false;
        }
        foreach ($views['all'] as $view) {
            foreach ($this->options->alwaysAllowPaths as $p) {
                if (PathPattern::matches($p, $view)) {
                    continue 2;
                }
            }

            return false;
        }

        return true;
    }

    /**
     * The methods a POST asks to be handled as (X-HTTP-Method-Override, a `_method` field: read by most frameworks and
     * by many API gateways), so a rule for PUT or DELETE covers it as well.
     *
     * @return list<string>
     */
    private static function overriddenMethods(ProtectedRequest $request, string $method): array
    {
        if ($method !== 'POST') {
            return [];
        }
        $values = $request->otherMethods;
        foreach (['X-HTTP-Method-Override', 'X-HTTP-Method', 'X-Method-Override'] as $name) {
            $values = [...$values, ...explode(',', (string) $request->header($name))];
        }

        return array_values(array_filter(array_map('trim', $values), static fn (string $m): bool => preg_match('/\A[A-Za-z]{1,16}\z/', $m) === 1));
    }

    /**
     * Refreshes the policy and sends the report when they are due. Adapters that run code after the response
     * was sent (Laravel's terminate()) call this; Guard and the PSR-15 middleware schedule it themselves.
     */
    public function afterResponse(): void
    {
        try {
            $this->store->load();
            $this->store->maybeRefresh();
            $this->store->maybeReport();
        } catch (Throwable $e) {
            $this->log('error', 'ZipLogger Bot Protection: background refresh failed: ' . $e->getMessage());
        }
    }

    /** Fetch now when there is no policy at all; otherwise schedule (or run) the refresh and report when due. */
    private function maintain(): void
    {
        if (!$this->options->configured()) {
            if (!self::$warnedUnconfigured) {
                self::$warnedUnconfigured = true;
                $this->log('warning', 'ZipLogger Bot Protection is not configured (apiKey); no rule is enforced.');
            }

            return;
        }
        if ($this->store->policy() === null) {
            $this->store->maybeRefresh();
        }
        if (!$this->store->refreshDue() && !$this->store->reportDue()) {
            return;
        }
        if ($this->deferMode === self::DEFER_CALLER) {
            return;
        }
        if ($this->canDefer()) {
            if (!$this->shutdownRegistered) {
                $this->shutdownRegistered = true;
                register_shutdown_function(function (): void {
                    if (function_exists('fastcgi_finish_request')) {
                        @fastcgi_finish_request();
                    } elseif (function_exists('litespeed_finish_request')) {
                        @litespeed_finish_request();
                    }
                    $this->afterResponse();
                });
            }

            return;
        }
        $this->store->maybeRefresh();
        $this->store->maybeReport();
    }

    private function canDefer(): bool
    {
        return $this->options->deferToShutdown && PHP_SAPI !== 'cli'
            && (function_exists('fastcgi_finish_request') || function_exists('litespeed_finish_request'));
    }

    /**
     * Returning from the verification page: move the token from the URL into an HttpOnly cookie, reload clean.
     *
     * @param array<string, mixed> $policy
     */
    private function tokenReturn(ProtectedRequest $request, array $policy, string $method): ?Outcome
    {
        $rawPath = $request->target;
        $q = strpos($rawPath, '?');
        if ($method !== 'GET' || $q === false) {
            return null;
        }
        $param = strtolower(is_string($policy['tokenParam'] ?? null) ? $policy['tokenParam'] : '__zlbv');
        $params = self::parseQuery(substr($rawPath, $q + 1));
        $values = [];
        $rest = [];
        foreach ($params as [$name, $value]) {
            if (strtolower($name) === $param) {
                $values[] = $value;
            } else {
                $rest[] = [$name, $value];
            }
        }
        if (count($values) !== 1) {
            return null;
        }
        $headers = [];
        $now = $this->options->nowMs();
        $checked = Token::validate($values[0], $policy, $request->header('user-agent'), null, $now);
        // Only a human token is handed over in a link (the verification page issues nothing else); accepting a
        // bot token here would let anyone lock a visitor out by sending them a link carrying one.
        if ($checked['status'] === 'valid' && $checked['claims'] !== null && $checked['claims']['classification'] === 'human') {
            $maxAge = max(1, $checked['claims']['expiresAt'] - (int) floor($now / 1000));
            $cookieName = is_string($policy['cookieName'] ?? null) ? $policy['cookieName'] : '__zl_bv';
            $secure = $this->isSecure($request) ? '; Secure' : '';
            $headers[] = ['Set-Cookie', "{$cookieName}={$values[0]}; Path=/; Max-Age={$maxAge}; HttpOnly; SameSite=Lax{$secure}"];
        }
        $query = self::buildQuery($rest);

        return $this->redirect(null, self::safeLocalPath(substr($rawPath, 0, $q)) . ($query !== '' ? '?' . $query : ''), $headers);
    }

    /** @param array<string, mixed> $policy */
    private function respond(Decision $decision, ProtectedRequest $request, array $policy, string $method): Outcome
    {
        $extra = $this->options->diagnosticHeaders ? [['X-ZipLogger-Protection', $decision->outcome . '; ' . $decision->reason]] : [];
        if ($decision->action === 'allow') {
            return new Outcome($decision, null, $extra);
        }
        $api = ($decision->rule['scope'] ?? null) === 'api';
        if ($decision->action === 'challenge') {
            $url = $this->verifyUrl($policy, $request);
            if (!$api && self::wantsHtml($request) && $method === 'GET') {
                return $this->redirect($decision, $url, $extra);
            }

            return $this->json($decision, 401, ['error' => 'bot_verification_required', 'verifyUrl' => $url], [...$extra, ['WWW-Authenticate', 'ZipLogger-Verification']]);
        }
        if ($decision->action === 'block') {
            $page = is_string($policy['blockPageHtml'] ?? null) ? $policy['blockPageHtml'] : '';
            if (!$api && self::wantsHtml($request) && $page !== '') {
                $body = str_replace('{{verifyUrl}}', self::htmlEncode($this->verifyUrl($policy, $request)), $page);

                return new Outcome($decision, 403, [
                    ...$extra,
                    ['Content-Type', 'text/html; charset=utf-8'],
                    ['Cache-Control', 'no-store'],
                    // The block page carries no script; this makes sure nothing injected into it could run.
                    ['Content-Security-Policy', self::BLOCK_PAGE_CSP],
                    ['X-Content-Type-Options', 'nosniff'],
                ], $body);
            }

            return $this->json($decision, 403, ['error' => 'automated_traffic_blocked'], $extra);
        }

        return $this->json($decision, 503, ['error' => 'verification_unavailable'], [...$extra, ['Retry-After', '30']]);
    }

    /**
     * @param array<string, mixed> $body
     * @param list<array{0: string, 1: string}> $headers
     */
    private function json(?Decision $decision, int $status, array $body, array $headers = []): Outcome
    {
        return new Outcome($decision, $status, [
            ...$headers,
            ['Content-Type', 'application/json; charset=utf-8'],
            ['Cache-Control', 'no-store'],
        ], (string) json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE));
    }

    /** @param list<array{0: string, 1: string}> $headers */
    private function redirect(?Decision $decision, string $location, array $headers = []): Outcome
    {
        return new Outcome($decision, 302, [
            ...$headers,
            ['Location', str_replace(["\r", "\n", "\0"], '', $location)],
            ['Cache-Control', 'no-store'],
        ]);
    }

    private function failed(Throwable $e, string $rawPath): void
    {
        try {
            $this->log('error', "ZipLogger Bot Protection could not evaluate {$rawPath}; the request was allowed. " . get_class($e) . ': ' . $e->getMessage(), $e);
            $this->recorder->error('evaluation failed: ' . (new \ReflectionClass($e))->getShortName(), $this->options->nowMs());
        } catch (Throwable) {
        }
    }

    private function log(string $level, string $message, ?Throwable $e = null): void
    {
        $logger = $this->options->logger;
        if ($logger !== null) {
            $logger->log($level, $message, $e !== null ? ['exception' => $e] : []);

            return;
        }
        error_log($message);
    }

    /**
     * The client address. Without trustProxy it is the socket address. With it, X-Forwarded-For is read from
     * the RIGHT: each proxy appends the address it received the request from, so the left-most entries are
     * whatever the client sent.
     */
    public function clientIp(ProtectedRequest $request): ?string
    {
        $hops = $this->options->proxyHops();
        if ($hops === 0) {
            return $request->remoteAddr;
        }
        $list = array_values(array_filter(array_map('trim', explode(',', (string) $request->header('x-forwarded-for'))), static fn (string $s): bool => $s !== ''));
        if ($list === []) {
            return $request->remoteAddr;
        }

        return $list[max(0, count($list) - $hops)];
    }

    private function isSecure(ProtectedRequest $request): bool
    {
        if ($request->secure) {
            return true;
        }

        return $this->options->proxyHops() > 0
            && trim(explode(',', (string) $request->header('x-forwarded-proto'))[0]) === 'https';
    }

    private function absoluteUrl(ProtectedRequest $request): string
    {
        $forwarded = $this->options->proxyHops() > 0 ? (string) $request->header('x-forwarded-host') : '';
        $host = $forwarded !== '' ? $forwarded : (string) $request->header('host');
        if ($host === '') {
            $host = 'localhost';
        }

        return ($this->isSecure($request) ? 'https' : 'http') . '://' . trim(explode(',', $host)[0]) . $request->target;
    }

    /** @param array<string, mixed> $policy */
    private function verifyUrl(array $policy, ProtectedRequest $request): string
    {
        $base = is_string($policy['verifyUrl'] ?? null) ? $policy['verifyUrl'] : '';

        return $base . (str_contains($base, '?') ? '&' : '?') . 'return=' . self::encodeUriComponent($this->absoluteUrl($request));
    }

    private static function wantsHtml(ProtectedRequest $request): bool
    {
        return str_contains(strtolower((string) $request->header('accept')), 'text/html')
            || $request->header('sec-fetch-mode') === 'navigate';
    }

    /** The browser session, from the SDK's header or its W3C baggage entry. */
    public static function sessionFrom(ProtectedRequest $request): ?string
    {
        $direct = trim((string) $request->header(self::SESSION_HEADER));
        if ($direct !== '' && strlen($direct) <= 128) {
            return $direct;
        }
        foreach (explode(',', (string) $request->header('baggage')) as $entry) {
            $kv = explode('=', explode(';', $entry)[0]);
            if (count($kv) >= 2 && trim($kv[0]) === 'session.id') {
                $v = self::decodeUriComponent(trim(implode('=', array_slice($kv, 1))));
                if ($v === null) {
                    return null;
                }

                return $v !== '' && strlen($v) <= 128 ? $v : null;
            }
        }

        return null;
    }

    /**
     * Cookies from a Cookie header, the first value of each name winning (as the Node.js middleware reads
     * them; independent of framework cookie decryption).
     *
     * @return array<string, string>
     */
    public static function parseCookies(string $header): array
    {
        $out = [];
        foreach (explode(';', $header) as $part) {
            $i = strpos($part, '=');
            if ($i === false || $i === 0) {
                continue;
            }
            $k = trim(substr($part, 0, $i));
            if (!array_key_exists($k, $out)) {
                $raw = trim(substr($part, $i + 1));
                $out[$k] = self::decodeUriComponent($raw) ?? $raw;
            }
        }

        return $out;
    }

    /** A path on this site: leading slashes and backslashes collapse to one, so //evil.example cannot redirect off-site. */
    public static function safeLocalPath(string $path): string
    {
        return '/' . ltrim($path, '/\\');
    }

    /** HTML-escape like the Node.js middleware (& < > " '). */
    public static function htmlEncode(string $s): string
    {
        return strtr($s, ['&' => '&amp;', '<' => '&lt;', '>' => '&gt;', '"' => '&quot;', "'" => '&#39;']);
    }

    /** JavaScript's encodeURIComponent(). */
    public static function encodeUriComponent(string $s): string
    {
        return strtr(rawurlencode($s), ['%21' => '!', '%2A' => '*', '%27' => "'", '%28' => '(', '%29' => ')']);
    }

    /** JavaScript's decodeURIComponent(), or null where it would throw (a bad escape or invalid UTF-8). */
    public static function decodeUriComponent(string $s): ?string
    {
        if (preg_match('/%(?![0-9A-Fa-f]{2})/', $s) === 1) {
            return null;
        }
        $v = rawurldecode($s);

        return preg_match('//u', $v) === 1 ? $v : null;
    }

    /**
     * A query string as URLSearchParams parses it: '&'-separated, '+' is a space, percent escapes decoded.
     *
     * @return list<array{0: string, 1: string}>
     */
    public static function parseQuery(string $query): array
    {
        $out = [];
        foreach (explode('&', $query) as $part) {
            if ($part === '') {
                continue;
            }
            $eq = strpos($part, '=');
            $name = $eq === false ? $part : substr($part, 0, $eq);
            $value = $eq === false ? '' : substr($part, $eq + 1);
            $out[] = [self::formDecode($name), self::formDecode($value)];
        }

        return $out;
    }

    /**
     * Pairs serialised as URLSearchParams.toString() does (application/x-www-form-urlencoded).
     *
     * @param list<array{0: string, 1: string}> $pairs
     */
    public static function buildQuery(array $pairs): string
    {
        $parts = [];
        foreach ($pairs as [$name, $value]) {
            $parts[] = self::formEncode($name) . '=' . self::formEncode($value);
        }

        return implode('&', $parts);
    }

    private static function formDecode(string $s): string
    {
        // Valid escapes are decoded; a stray '%' stays literal, as in the URL standard.
        return (string) preg_replace_callback('/%([0-9A-Fa-f]{2})/', static fn (array $m): string => chr((int) hexdec($m[1])), str_replace('+', ' ', $s));
    }

    private static function formEncode(string $s): string
    {
        return strtr(rawurlencode($s), ['%20' => '+', '%2A' => '*', '~' => '%7E']);
    }
}
