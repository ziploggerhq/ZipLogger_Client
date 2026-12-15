<?php

declare(strict_types=1);

namespace ZipLogger\Tests\BotProtection;

use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use ZipLogger\BotProtection\Decision;
use ZipLogger\BotProtection\Laravel\ProtectRequests;

/**
 * The Laravel middleware against Symfony HttpFoundation (Illuminate\Http\Request and Response extend it;
 * laravel/framework itself is not installed for the tests).
 */
final class LaravelMiddlewareTest extends BotProtectionTestCase
{
    protected function tearDown(): void
    {
        ProtectRequests::configure(null);
        parent::tearDown();
    }

    /** @param array<string, string> $server */
    private static function laravelRequest(string $uri, string $method = 'GET', array $server = []): Request
    {
        return Request::create($uri, $method, [], [], [], $server + ['HTTP_ACCEPT' => 'text/html', 'HTTP_USER_AGENT' => self::UA, 'REMOTE_ADDR' => '127.0.0.1']);
    }

    public function testChallengesWithARedirectAndPassesHumansThrough(): void
    {
        $middleware = new ProtectRequests($this->options());
        $called = false;
        $next = function (Request $r) use (&$called): Response {
            $called = true;

            return new Response('page');
        };

        $challenge = $middleware->handle(self::laravelRequest('http://shop.example/checkout/pay'), $next);
        self::assertInstanceOf(Response::class, $challenge);
        self::assertSame(302, $challenge->getStatusCode());
        self::assertStringStartsWith('https://app.ziplogger.ai/verify?site=zbs_conformance&return=http%3A%2F%2Fshop.example%2Fcheckout%2Fpay', (string) $challenge->headers->get('Location'));
        self::assertFalse($called);

        $request = self::laravelRequest('http://shop.example/checkout/pay', 'GET', ['HTTP_X_ZIPLOGGER_VERIFICATION' => self::token('human'), 'HTTP_X_ZIPLOGGER_SESSION' => 'sess_conformance']);
        $response = $middleware->handle($request, $next);
        self::assertTrue($called);
        self::assertSame('page', $response->getContent());
        self::assertSame('allowed; verified_human', $response->headers->get('X-ZipLogger-Protection'));
        self::assertInstanceOf(Decision::class, $request->attributes->get(ProtectRequests::ATTRIBUTE));
    }

    public function testUsesTheRawMethodNotAMethodOverride(): void
    {
        Request::enableHttpMethodParameterOverride();
        try {
            // A form POST with _method=PUT is still a POST (as the web server saw it) for the rules.
            $request = self::laravelRequest('http://shop.example/api/orders/public/list', 'POST', ['HTTP_ACCEPT' => 'application/json']);
            $request->request->set('_method', 'GET');
            $out = (new ProtectRequests($this->options()))->handle($request, fn () => new Response('ok'));
            self::assertSame('allowed; unverified', $out->headers->get('X-ZipLogger-Protection'));
            $blocked = self::laravelRequest('http://shop.example/api/orders/1', 'POST', ['HTTP_ACCEPT' => 'application/json']);
            $blocked->request->set('_method', 'GET');
            self::assertSame(401, (new ProtectRequests($this->options()))->handle($blocked, fn () => new Response('ok'))->getStatusCode());
        } finally {
            (new \ReflectionProperty(Request::class, 'httpMethodParameterOverride'))->setValue(null, false);
        }
    }

    public function testVerificationReturnSetsAnHttpOnlyCookieOnTheResponse(): void
    {
        ProtectRequests::configure($this->options());
        $response = (new ProtectRequests())->handle(self::laravelRequest('https://shop.example/checkout/pay?__zlbv=' . self::token('human')), fn () => new Response('page'));
        self::assertSame(302, $response->getStatusCode());
        self::assertSame('/checkout/pay', $response->headers->get('Location'));
        $cookies = $response->headers->getCookies();
        self::assertCount(1, $cookies);
        self::assertSame('__zl_bv', $cookies[0]->getName());
        self::assertSame(self::token('human'), $cookies[0]->getValue());
        self::assertTrue($cookies[0]->isHttpOnly());
        self::assertTrue($cookies[0]->isSecure());
        self::assertSame('lax', strtolower((string) $cookies[0]->getSameSite()));
    }

    public function testTerminateRefreshesAndReports(): void
    {
        ProtectRequests::configure($this->options());
        $middleware = new ProtectRequests();
        $middleware->handle(self::laravelRequest('http://shop.example/checkout/pay'), fn () => new Response('page'));
        self::assertCount(1, $this->calls('/bot/v1/policy'));
        $middleware->terminate(null, null);

        $this->now += 61_000;
        $middleware = new ProtectRequests();
        $middleware->handle(self::laravelRequest('http://shop.example/about'), fn () => new Response('page'));
        self::assertCount(1, $this->calls('/bot/v1/policy'), 'handle() leaves the refresh to terminate()');
        (new ProtectRequests())->terminate(null, null); // Laravel resolves a fresh instance for terminate()
        self::assertCount(2, $this->calls('/bot/v1/policy'));
        $reports = $this->calls('/bot/v1/report');
        self::assertCount(1, $reports);
        self::assertSame('php-laravel', $reports[0]['body']['kind']);
    }
}
