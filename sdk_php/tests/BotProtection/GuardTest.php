<?php

declare(strict_types=1);

namespace ZipLogger\Tests\BotProtection;

use RuntimeException;
use ZipLogger\BotProtection\CrawlerVerifier;
use ZipLogger\BotProtection\Guard;
use ZipLogger\BotProtection\Outcome;
use ZipLogger\BotProtection\ProtectedRequest;
use ZipLogger\BotProtection\Protection;
use ZipLogger\BotProtection\Recorder;

/** Guard (plain PHP) against a fake ZipLogger; every request is a new Guard, as under PHP-FPM. */
final class GuardTest extends BotProtectionTestCase
{
    public function testFetchesThePolicyWithTheKeyAndRevalidatesWithTheEtag(): void
    {
        $first = $this->request('/checkout/pay');
        $calls = $this->calls('/bot/v1/policy');
        self::assertCount(1, $calls);
        self::assertSame('zk_botprotect', $calls[0]['apiKey']);
        self::assertNotEmpty($calls[0]['instance']);
        self::assertNull($calls[0]['ifNoneMatch']);
        self::assertSame(302, $first->status, 'the policy fetched by this request already applies to it');
        self::assertFileExists($this->cachePath());

        // Within refreshSeconds nobody asks again.
        $this->now += 10_000;
        $this->request('/checkout/pay');
        self::assertCount(1, $this->calls('/bot/v1/policy'));

        // After it, one request revalidates; an unchanged policy costs a 304.
        $this->now += 25_000;
        $this->request('/checkout/pay');
        $calls = $this->calls('/bot/v1/policy');
        self::assertCount(2, $calls);
        self::assertSame('"v7"', $calls[1]['ifNoneMatch']);
        $state = json_decode((string) file_get_contents($this->cachePath() . '.state.json'), true);
        self::assertSame($this->now, $state['lastSuccess']);
        self::assertSame('"v7"', $state['etag']);
    }

    public function testAllowsAValidHumanHeaderTokenWithItsSession(): void
    {
        $out = $this->request('/checkout/pay', ['token' => self::token('human')]);
        self::assertNull($out->status);
        self::assertSame('verified_human', $out->decision?->reason);
        self::assertSame('allowed; verified_human', $out->header('X-ZipLogger-Protection'));

        $bearer = $this->request('/checkout/pay', ['token' => 'Bearer ' . self::token('human')]);
        self::assertNull($bearer->status);

        $baggage = $this->request('/checkout/pay', ['token' => self::token('human'), 'session' => null, 'headers' => ['baggage' => 'foo=1,session.id=sess_conformance;prop']]);
        self::assertNull($baggage->status, 'the session can come from W3C baggage');
    }

    public function testAHeaderTokenIsOnlyAcceptedWithItsOwnSession(): void
    {
        $none = $this->request('/checkout/pay', ['token' => self::token('human'), 'session' => null]);
        self::assertSame(302, $none->status);
        self::assertSame('challenged; invalid_token', $none->header('X-ZipLogger-Protection'));
        self::assertSame(302, $this->request('/checkout/pay', ['token' => self::token('human'), 'session' => 'someone-else'])->status);
    }

    public function testChallengesAnHtmlGetWithARedirectToTheVerificationPage(): void
    {
        $out = $this->request('/checkout/pay?step=2');
        self::assertSame(302, $out->status);
        self::assertSame('https://app.ziplogger.ai/verify?site=zbs_conformance&return=http%3A%2F%2Fshop.example%2Fcheckout%2Fpay%3Fstep%3D2', $out->header('Location'));
        self::assertSame('no-store', $out->header('Cache-Control'));

        $secure = $this->request('/checkout/pay', ['https' => true]);
        self::assertStringContainsString('return=https%3A%2F%2Fshop.example', (string) $secure->header('Location'));

        $navigate = $this->request('/checkout/pay', ['accept' => '*/*', 'headers' => ['Sec-Fetch-Mode' => 'navigate']]);
        self::assertSame(302, $navigate->status);
    }

    public function testChallengesAnApiCallWith401Json(): void
    {
        $out = $this->request('/api/orders/1', ['method' => 'POST', 'accept' => 'application/json', 'ua' => 'python-requests/2.32']);
        self::assertSame(401, $out->status);
        self::assertSame('ZipLogger-Verification', $out->header('WWW-Authenticate'));
        self::assertSame('application/json; charset=utf-8', $out->header('Content-Type'));
        self::assertSame('no-store', $out->header('Cache-Control'));
        $body = json_decode($out->body, true);
        self::assertSame('bot_verification_required', $body['error']);
        self::assertStringStartsWith('https://app.ziplogger.ai/verify?site=zbs_conformance&return=', $body['verifyUrl']);

        // An HTML POST to a page rule is not redirected either: only GETs are.
        self::assertSame(401, $this->request('/checkout/pay', ['method' => 'POST'])->status);
    }

    public function testBlocksABotWithTheBlockPage(): void
    {
        $out = $this->request('/checkout/pay', ['token' => self::token('bot')]);
        self::assertSame(403, $out->status);
        self::assertSame("default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'", $out->header('Content-Security-Policy'));
        self::assertSame('nosniff', $out->header('X-Content-Type-Options'));
        self::assertSame('no-store', $out->header('Cache-Control'));
        self::assertSame('text/html; charset=utf-8', $out->header('Content-Type'));
        self::assertStringContainsString('href="https://app.ziplogger.ai/verify?site=zbs_conformance&amp;return=http%3A%2F%2Fshop.example%2Fcheckout%2Fpay"', $out->body);
        self::assertStringNotContainsStringIgnoringCase('<script', $out->body);

        $json = $this->request('/checkout/pay', ['token' => self::token('bot'), 'accept' => 'application/json']);
        self::assertSame(403, $json->status);
        self::assertSame(['error' => 'automated_traffic_blocked'], json_decode($json->body, true));
    }

    public function testApiScopeBlocksWithJsonEvenForABrowser(): void
    {
        $out = $this->request('/api/orders/1', ['method' => 'POST', 'token' => self::token('bot_weak')]);
        self::assertSame(403, $out->status);
        self::assertSame('application/json; charset=utf-8', $out->header('Content-Type'));
        self::assertSame(['error' => 'automated_traffic_blocked'], json_decode($out->body, true));
    }

    public function testMonitorModeNeverBlocks(): void
    {
        $bot = $this->request('/account/orders', ['token' => self::token('bot')]);
        self::assertNull($bot->status);
        self::assertSame('would_block', $bot->decision?->outcome);
        $unverified = $this->request('/account/orders', ['ua' => 'curl/8.4.0']);
        self::assertNull($unverified->status);
        self::assertSame('would_challenge', $unverified->decision?->outcome);
    }

    public function testTheVerificationReturnMovesAHumanTokenIntoAnHttpOnlyCookie(): void
    {
        $back = $this->request('/checkout/pay?step=2&__zlbv=' . rawurlencode(self::token('human')));
        self::assertSame(302, $back->status);
        self::assertSame('/checkout/pay?step=2', $back->header('Location'));
        self::assertSame('no-store', $back->header('Cache-Control'));
        $cookie = (string) $back->header('Set-Cookie');
        self::assertSame('__zl_bv=' . self::token('human') . '; Path=/; Max-Age=600; HttpOnly; SameSite=Lax', $cookie);

        $page = $this->request('/checkout/pay?step=2', ['cookie' => 'other=1; ' . explode(';', $cookie)[0]]);
        self::assertNull($page->status, 'a cookie token is not session-bound');
        self::assertSame('verified_human', $page->decision?->reason);

        $secure = $this->request('/checkout/pay?__zlbv=' . self::token('human'), ['https' => true]);
        self::assertStringEndsWith('; HttpOnly; SameSite=Lax; Secure', (string) $secure->header('Set-Cookie'));
        $proxied = $this->request('/checkout/pay?__zlbv=' . self::token('human'), ['headers' => ['X-Forwarded-Proto' => 'https'], 'options' => ['trustProxy' => true]]);
        self::assertStringEndsWith('; Secure', (string) $proxied->header('Set-Cookie'));
    }

    public function testTheTokenHandOverTakesOnlyHumanTokensAndNeverRedirectsOffSite(): void
    {
        $forged = $this->request('/checkout/pay?__zlbv=' . rawurlencode(self::token('tampered')));
        self::assertSame(302, $forged->status);
        self::assertNull($forged->header('Set-Cookie'));

        // A bot token in a link would let anyone lock a visitor out: it is stripped, never stored.
        $bot = $this->request('/checkout/pay?__zlbv=' . self::token('bot'));
        self::assertSame('/checkout/pay', $bot->header('Location'));
        self::assertNull($bot->header('Set-Cookie'));

        self::assertSame('/evil.example/', $this->request('//evil.example/?__zlbv=x')->header('Location'));
        $backslash = (string) $this->request('/%5C/evil.example/?a=1&__zlbv=x')->header('Location');
        self::assertDoesNotMatchRegularExpression('#^/[/\\\\]#', $backslash);
        self::assertSame('/evil.example/', $this->request('/\\\\evil.example/?__zlbv=x')->header('Location'));

        // Any letter case of the parameter is removed, so the clean URL cannot loop; other parameters are kept.
        self::assertSame('/checkout/pay', $this->request('/checkout/pay?__ZLBV=x')->header('Location'));
        self::assertSame('/checkout/pay?x=1&q=a+b', $this->request('/checkout/pay?__zlbv=' . self::token('human') . '&x=1&q=a%20b')->header('Location'));

        // Two values, or a POST: no hand-over, the request is evaluated as usual.
        $two = $this->request('/checkout/pay?__zlbv=a&__zlbv=b');
        self::assertSame('challenged', $two->decision?->outcome);
        self::assertSame(401, $this->request('/checkout/pay?__zlbv=' . self::token('human'), ['method' => 'POST'])->status);
    }

    public function testFailsClosedWithoutAPolicyWhenConfiguredTo(): void
    {
        $dead = ['endpoint' => 'http://127.0.0.1:9'];
        $open = $this->request('/checkout/pay', ['options' => $dead]);
        self::assertNull($open->status);
        self::assertNull($open->decision);

        $closed = $this->request('/checkout/pay', ['options' => $dead + ['failModeWithoutPolicy' => 'closed']]);
        self::assertSame(503, $closed->status);
        self::assertSame('30', $closed->header('Retry-After'));
        self::assertSame('no-store', $closed->header('Cache-Control'));
        self::assertSame(['error' => 'verification_unavailable'], json_decode($closed->body, true));

        // Health checks are never evaluated.
        self::assertNull($this->request('/healthz', ['options' => $dead + ['failModeWithoutPolicy' => 'closed']])->status);
    }

    public function testAlwaysAllowPathsAreNeverEvaluated(): void
    {
        foreach (['/health', '/healthz', '/favicon.ico', '/robots.txt', '/HEALTH/'] as $path) {
            $out = $this->request($path, ['ua' => 'curl/8.4.0', 'options' => ['failModeWithoutPolicy' => 'closed']]);
            self::assertNull($out->status, $path);
            self::assertNull($out->decision, $path);
        }
        self::assertSame([], $this->calls('/bot/v1/policy'), 'an always-allowed request does no background work either');

        $custom = $this->request('/checkout/pay', ['options' => ['alwaysAllowPaths' => ['/checkout/**']]]);
        self::assertNull($custom->decision);
    }

    public function testAnotherSpellingOfAPathDoesNotGetAroundARule(): void
    {
        $json = ['accept' => 'application/json'];
        foreach (['/checkout%2Fpay', '/assets/..%2Fcheckout%2Fpay', '/checkout;x=1/pay', '/health/../checkout/pay', '/health/..%2fcheckout/pay',
            'http://shop.example/checkout/pay', '/assets/' . str_repeat('a', 2100)] as $target) {
            self::assertContains($this->request($target, $json)->status, [401, 403], $target);
        }
        self::assertSame(401, $this->request('/index.php/checkout/pay', $json + ['server' => ['SCRIPT_NAME' => '/index.php']])->status);
        self::assertSame('excluded', $this->request('/assets/app.js', $json)->decision?->reason);
        self::assertSame(401, $this->request('/checkout/pay.js', $json + ['method' => 'POST'])->status);
    }

    public function testAMethodOverrideIsJudgedAsTheMethodItAsksFor(): void
    {
        $post = ['accept' => 'application/json', 'method' => 'POST'];
        self::assertNull($this->request('/reports/q4', $post)->status);
        self::assertSame(401, $this->request('/reports/q4', $post + ['headers' => ['X-HTTP-Method-Override' => 'get']])->status);
        self::assertSame(401, $this->request('/reports/q4', $post + ['post' => ['_method' => 'GET']])->status);
        self::assertSame(401, $this->request('/reports/q4?_method=GET', $post + ['get' => ['_method' => 'GET']])->status);
        self::assertNull($this->request('/reports/q4', $post + ['post' => ['_method' => ['GET']]])->status);
    }

    public function testFreshnessCountsFromWhenThePolicyWasAskedFor(): void
    {
        // The answer arrives 170 s after the question.
        $later = 0;
        $now = function () use (&$later): int {
            return $this->now + ($this->calls('/bot/v1/policy') === [] ? 0 : 170_000 + $later);
        };
        $store = (new Protection($this->options(['now' => $now])))->store();
        $store->refresh();
        self::assertTrue($store->verificationAvailable());
        $later = 11_000;
        self::assertFalse($store->verificationAvailable());
    }

    public function testTrustedAutomationSecret(): void
    {
        $out = $this->request('/checkout/pay', ['ua' => 'curl/8.4.0', 'headers' => ['X-ZipLogger-Automation' => 'zla_conformance_secret_value']]);
        self::assertNull($out->status);
        self::assertSame('trusted_automation', $out->decision?->reason);
        self::assertSame(302, $this->request('/checkout/pay', ['headers' => ['X-ZipLogger-Automation' => 'zla_wrong']])->status);
    }

    public function testBehindAProxyTheClientIpIsTheRightMostForwardedAddress(): void
    {
        $proxy = ['trustProxy' => true];
        $spoofed = $this->request('/checkout/pay', ['ua' => 'DeployCheck/1', 'headers' => ['X-Forwarded-For' => '203.0.113.9, 198.51.100.7'], 'options' => $proxy]);
        self::assertSame(302, $spoofed->status, 'a client-supplied left-most entry is not trusted');
        $real = $this->request('/checkout/pay', ['ua' => 'DeployCheck/1', 'headers' => ['X-Forwarded-For' => '198.51.100.7, 203.0.113.9'], 'options' => $proxy]);
        self::assertNull($real->status);
        self::assertSame('allowed; trusted_automation', $real->header('X-ZipLogger-Protection'));

        $twoHops = $this->request('/checkout/pay', ['ua' => 'DeployCheck/1', 'headers' => ['X-Forwarded-For' => '203.0.113.9, 10.0.0.2'], 'options' => ['trustProxy' => 2]]);
        self::assertNull($twoHops->status, 'two trusted hops: the second entry from the right');

        // Without trustProxy the header is ignored: REMOTE_ADDR decides.
        $ignored = $this->request('/checkout/pay', ['ua' => 'DeployCheck/1', 'headers' => ['X-Forwarded-For' => '203.0.113.9']]);
        self::assertSame(302, $ignored->status);
        self::assertNull($this->request('/checkout/pay', ['ua' => 'DeployCheck/1', 'ip' => '203.0.113.9'])->status);
    }

    public function testAThrowableDuringEvaluationLetsTheRequestThrough(): void
    {
        $throwing = new class () extends CrawlerVerifier {
            public function verify(?string $userAgent, ?string $ip): ?string
            {
                throw new RuntimeException('resolver exploded');
            }
        };
        $out = $this->request('/account/orders', ['ua' => 'Googlebot/2.1', 'options' => ['crawlerVerifier' => $throwing, 'verifyCrawlers' => true]]);
        self::assertNull($out->status);
        self::assertNull($out->decision);
        self::assertTrue((bool) array_filter($this->logged, static fn (array $l): bool => $l[0] === 'error' && str_contains($l[1], 'could not evaluate /account/orders')));
        $errors = (new Recorder($this->cachePath() . '.spool'))->peek()['errors'];
        self::assertSame('evaluation failed: RuntimeException', end($errors)['message']);
    }

    public function testCrawlerDnsRunsOnlyWhenItCanChangeTheOutcome(): void
    {
        $asked = 0;
        $verifier = new CrawlerVerifier(null, function () use (&$asked) {
            $asked++;

            return 'crawl-66-249-66-1.googlebot.com';
        }, fn () => ['66.249.66.1'], useApcu: false);
        $options = ['crawlerVerifier' => $verifier, 'verifyCrawlers' => true];
        // /checkout lets no category through: no lookup.
        $this->request('/checkout/pay', ['ua' => 'Googlebot/2.1', 'ip' => '66.249.66.1', 'options' => $options]);
        self::assertSame(0, $asked);
        // /account/* allows search engines: verified, allowed.
        $out = $this->request('/account/orders', ['ua' => 'Googlebot/2.1', 'ip' => '66.249.66.1', 'options' => $options]);
        self::assertSame(1, $asked);
        self::assertSame('verified_crawler', $out->decision?->reason);
    }

    public function testTheCachedPolicySurvivesAcrossRequestsWhileZipLoggerIsDown(): void
    {
        $this->request('/checkout/pay');
        self::assertFileExists($this->cachePath());
        $dead = ['endpoint' => 'http://127.0.0.1:9'];

        // A new request, ZipLogger unreachable, 100 s after the last success: still enforced and still available.
        $this->now += 100_000;
        $within = $this->request('/checkout/pay', ['options' => $dead]);
        self::assertSame(302, $within->status);
        self::assertSame('challenged', $within->decision?->outcome);

        // Past unavailableAfterSeconds (180 s): enforced, but verification counts as unavailable.
        $this->now += 100_000;
        self::assertSame('fail_open', $this->request('/checkout/pay', ['options' => $dead])->decision?->reason);
        self::assertSame(503, $this->request('/login', ['method' => 'POST', 'options' => $dead])->status);
        self::assertSame(403, $this->request('/checkout/pay', ['token' => self::token('bot'), 'options' => $dead])->status);
        $state = json_decode((string) file_get_contents($this->cachePath() . '.state.json'), true);
        self::assertStringContainsString('policy fetch failed', (string) $state['lastError']);
        self::assertTrue((bool) array_filter($this->logged, static fn (array $l): bool => $l[0] === 'warning' && str_contains($l[1], 'The last known policy stays in force')));
    }

    public function testLoadingTheCacheAloneIsNotProofZipLoggerIsReachable(): void
    {
        $this->request('/checkout/pay');
        unlink($this->cachePath() . '.state.json');
        $protection = new Protection($this->options(['endpoint' => 'http://127.0.0.1:9']));
        $protection->store()->load();
        self::assertNotNull($protection->store()->policy());
        self::assertFalse($protection->store()->verificationAvailable());
    }

    public function testARejectedKeyIsRecordedAndNothingIsEnforced(): void
    {
        $out = $this->request('/checkout/pay', ['options' => ['apiKey' => 'zk_wrong']]);
        self::assertNull($out->status);
        $protection = new Protection($this->options(['apiKey' => 'zk_wrong']));
        $protection->store()->load();
        self::assertNull($protection->store()->policy());
        self::assertSame('policy fetch answered 401', $protection->store()->lastError());
    }

    public function testReportsCountersAndSamplesNeverTheToken(): void
    {
        $this->request('/checkout/pay', ['token' => self::token('bot')]);
        $this->request('/account/orders');
        $this->request('/checkout/pay', ['token' => self::token('human')]);
        self::assertSame([], $this->calls('/bot/v1/report'), 'the first report waits reportSeconds');

        $this->now += 61_000;
        $this->request('/robots.txt'); // always-allowed: does nothing at all
        self::assertSame([], $this->calls('/bot/v1/report'));
        $this->request('/about');
        $reports = $this->calls('/bot/v1/report');
        self::assertCount(1, $reports);
        self::assertSame('zk_botprotect', $reports[0]['apiKey']);
        self::assertSame('application/json', $reports[0]['contentType']);
        $report = $reports[0]['body'];
        self::assertSame('php', $report['kind']);
        self::assertSame(7, $report['policyVersion']);
        self::assertNotEmpty($report['instanceId']);
        self::assertNotEmpty($report['host']);
        self::assertArrayHasKey('version', $report);
        self::assertSame(3, array_sum(array_column($report['counters'], 'count')));
        self::assertContains(['ruleId' => 'r_checkout', 'minute' => '2026-12-15T12:00:00.000Z', 'outcome' => 'blocked', 'reason' => 'bot', 'count' => 1], $report['counters']);
        self::assertTrue((bool) array_filter($report['counters'], static fn (array $c): bool => $c['ruleId'] === 'r_account' && $c['outcome'] === 'would_challenge'));
        self::assertCount(2, $report['samples']);
        self::assertSame(['valid' => 2, 'missing' => 1], $report['tokens']);
        self::assertSame('sess_conformance', $report['samples'][0]['sessionId']);
        self::assertSame('/checkout/pay', $report['samples'][0]['path']);
        self::assertStringNotContainsString(explode('.', self::token('bot'))[2], json_encode($report));

        // The request that sent the report counted its own decision for the next one.
        self::assertSame(1, array_sum(array_column((new Recorder($this->cachePath() . '.spool'))->peek()['counters'], 'count')));
    }

    public function testAReportThatFailsWith5xxIsRestoredForTheNextOne(): void
    {
        $this->request('/checkout/pay');
        self::$zl?->setFile('report-status', '503');
        $this->now += 61_000;
        $this->request('/checkout/pay');
        self::assertCount(1, $this->calls('/bot/v1/report'));
        self::$zl?->setFile('report-status', null);
        $this->now += 61_000;
        $this->request('/about');
        $reports = $this->calls('/bot/v1/report');
        self::assertCount(2, $reports);
        self::assertSame(2, array_sum(array_column($reports[1]['body']['counters'], 'count')), 'the restored count plus the one recorded since');
    }

    public function testAnotherRequestHoldingTheRefreshLockIsNotJoined(): void
    {
        $lock = fopen($this->cachePath() . '.lock', 'c');
        self::assertNotFalse($lock);
        self::assertTrue(flock($lock, LOCK_EX | LOCK_NB));
        try {
            $out = $this->request('/checkout/pay', ['options' => ['failModeWithoutPolicy' => 'closed']]);
            self::assertSame(503, $out->status, 'no policy yet, someone else is fetching it: fail mode applies');
            self::assertSame([], $this->calls('/bot/v1/policy'));
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
        self::assertSame(302, $this->request('/checkout/pay')->status);
        self::assertCount(1, $this->calls('/bot/v1/policy'));
    }

    public function testConcurrentRequestsRefreshThePolicyOnce(): void
    {
        self::$zl?->setFile('policy-delay-ms', '700');
        $startAt = microtime(true) + 1.0;
        $children = [];
        for ($i = 0; $i < 6; $i++) {
            $process = proc_open(
                [PHP_BINARY, __DIR__ . '/../stub/bot-refresh-child.php', (string) self::$zl?->url(), $this->cachePath(), (string) $startAt],
                [1 => ['pipe', 'w'], 2 => ['pipe', 'w']],
                $pipes,
            );
            self::assertIsResource($process);
            $children[] = [$process, $pipes];
        }
        $results = [];
        foreach ($children as [$process, $pipes]) {
            $results[] = trim((string) stream_get_contents($pipes[1])) . trim((string) stream_get_contents($pipes[2]));
            proc_close($process);
        }
        sort($results);
        self::assertSame(['fetched', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped'], $results);
        self::assertCount(1, $this->calls('/bot/v1/policy'));
    }

    public function testGuardEmitsAndReportsWhetherToContinue(): void
    {
        $protection = new Protection($this->options());
        $request = new ProtectedRequest('GET', '/checkout/pay', ['Host' => 'shop.example', 'Accept' => 'text/html', 'User-Agent' => self::UA], '127.0.0.1', false);
        $emitted = [];
        $guard = new Guard($protection, $request, function (Outcome $o) use (&$emitted): void {
            $emitted[] = $o;
        });
        self::assertFalse($guard->handle());
        self::assertSame('challenged', $guard->decision()?->outcome);
        self::assertCount(1, $emitted);

        // The default emitter writes the body (headers are not observable in the CLI).
        ob_start();
        Guard::emit(new Outcome(null, 403, [['Content-Type', 'application/json']], '{"error":"automated_traffic_blocked"}'));
        self::assertSame('{"error":"automated_traffic_blocked"}', ob_get_clean());
    }
}
