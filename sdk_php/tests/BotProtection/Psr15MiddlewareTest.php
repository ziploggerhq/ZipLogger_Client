<?php

declare(strict_types=1);

namespace ZipLogger\Tests\BotProtection;

use Nyholm\Psr7\Factory\Psr17Factory;
use Psr\Http\Message\ResponseInterface;
use Psr\Http\Message\ServerRequestInterface;
use Psr\Http\Server\RequestHandlerInterface;
use ZipLogger\BotProtection\Decision;
use ZipLogger\BotProtection\Middleware;

/** The PSR-15 middleware with nyholm/psr7. */
final class Psr15MiddlewareTest extends BotProtectionTestCase
{
    private Psr17Factory $factory;
    private ?ServerRequestInterface $seen = null;

    protected function setUp(): void
    {
        parent::setUp();
        $this->factory = new Psr17Factory();
        $this->seen = null;
    }

    /** @param array<string, string> $headers */
    private function process(string $method, string $uri, array $headers = [], array $options = []): ResponseInterface
    {
        $request = $this->factory->createServerRequest($method, $uri, ['REMOTE_ADDR' => '127.0.0.1']);
        foreach (['User-Agent' => self::UA, 'Accept' => 'text/html'] + $headers as $name => $value) {
            $request = $request->withHeader($name, $value);
        }
        $handler = new class ($this) implements RequestHandlerInterface {
            public function __construct(private readonly Psr15MiddlewareTest $test)
            {
            }

            public function handle(ServerRequestInterface $request): ResponseInterface
            {
                $this->test->handled($request);

                return (new Psr17Factory())->createResponse(200)->withBody((new Psr17Factory())->createStream('page'));
            }
        };

        return (new Middleware($this->options($options), $this->factory, $this->factory))->process($request, $handler);
    }

    public function handled(ServerRequestInterface $request): void
    {
        $this->seen = $request;
    }

    public function testChallengesWithARedirect(): void
    {
        $response = $this->process('GET', 'http://shop.example/checkout/pay?step=2');
        self::assertSame(302, $response->getStatusCode());
        self::assertSame('https://app.ziplogger.ai/verify?site=zbs_conformance&return=http%3A%2F%2Fshop.example%2Fcheckout%2Fpay%3Fstep%3D2', $response->getHeaderLine('Location'));
        self::assertSame('no-store', $response->getHeaderLine('Cache-Control'));
        self::assertSame('challenged; unverified', $response->getHeaderLine('X-ZipLogger-Protection'));
        self::assertNull($this->seen, 'the application did not run');
    }

    public function testLetsAHumanThroughWithTheDecisionAsAnAttribute(): void
    {
        $response = $this->process('GET', 'https://shop.example/checkout/pay', ['X-ZipLogger-Verification' => self::token('human'), 'X-ZipLogger-Session' => 'sess_conformance']);
        self::assertSame(200, $response->getStatusCode());
        self::assertSame('page', (string) $response->getBody());
        self::assertSame('allowed; verified_human', $response->getHeaderLine('X-ZipLogger-Protection'));
        $decision = $this->seen?->getAttribute(Middleware::ATTRIBUTE);
        self::assertInstanceOf(Decision::class, $decision);
        self::assertSame('r_checkout', $decision->ruleId());
    }

    public function testBlockPageAndApiJson(): void
    {
        $page = $this->process('GET', 'http://shop.example/checkout/pay', ['X-ZipLogger-Verification' => self::token('bot'), 'X-ZipLogger-Session' => 'sess_conformance']);
        self::assertSame(403, $page->getStatusCode());
        self::assertStringContainsString("default-src 'none'", $page->getHeaderLine('Content-Security-Policy'));
        self::assertStringContainsString('&amp;return=http%3A%2F%2Fshop.example%2Fcheckout%2Fpay', (string) $page->getBody());

        $api = $this->process('POST', 'http://shop.example/api/orders/1', ['Accept' => 'application/json']);
        self::assertSame(401, $api->getStatusCode());
        self::assertSame('ZipLogger-Verification', $api->getHeaderLine('WWW-Authenticate'));
        self::assertSame('bot_verification_required', json_decode((string) $api->getBody(), true)['error']);
    }

    public function testVerificationReturnSetsTheCookie(): void
    {
        $response = $this->process('GET', 'https://shop.example/checkout/pay?__zlbv=' . self::token('human') . '&x=1');
        self::assertSame(302, $response->getStatusCode());
        self::assertSame('/checkout/pay?x=1', $response->getHeaderLine('Location'));
        self::assertStringEndsWith('; HttpOnly; SameSite=Lax; Secure', $response->getHeaderLine('Set-Cookie'));
    }

    public function testReportsAsPsr15(): void
    {
        $this->process('GET', 'http://shop.example/checkout/pay');
        $this->now += 61_000;
        $this->process('GET', 'http://shop.example/about');
        $reports = $this->calls('/bot/v1/report');
        self::assertCount(1, $reports);
        self::assertSame('php-psr15', $reports[0]['body']['kind']);
    }
}
