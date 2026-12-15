<?php

declare(strict_types=1);

namespace ZipLogger\Tests\BotProtection;

use ZipLogger\Tests\Support\StubServer;

/**
 * Guard in a real front controller (tests/stub/bot-site.php under `php -S`): real header() output, and the
 * policy cache shared across separate PHP requests.
 */
final class FrontControllerTest extends BotProtectionTestCase
{
    private static ?StubServer $site = null;

    public static function setUpBeforeClass(): void
    {
        parent::setUpBeforeClass();
        self::$site = new StubServer('bot-site.php');
    }

    public static function tearDownAfterClass(): void
    {
        self::$site?->stop();
        self::$site = null;
        parent::tearDownAfterClass();
    }

    /** @param array<string, mixed> $overrides */
    private function configure(array $overrides = []): void
    {
        self::$site?->setFile('site-options.json', (string) json_encode($overrides + [
            'apiKey' => 'zk_botprotect',
            'endpoint' => self::$zl?->url(),
            'policyCachePath' => $this->cachePath(),
            'diagnosticHeaders' => true,
            'verifyCrawlers' => false,
            'nowMs' => $this->now,
        ]));
    }

    /**
     * @param list<string> $headers
     * @return array{status: int, headers: array<string, list<string>>, body: string}
     */
    private function fetch(string $path, array $headers = [], string $method = 'GET'): array
    {
        $ch = curl_init((string) self::$site?->url() . $path);
        self::assertNotFalse($ch);
        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HEADER => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_TIMEOUT => 15,
            CURLOPT_HTTPHEADER => array_merge(['User-Agent: ' . self::UA, 'Accept: text/html'], $headers),
        ]);
        $raw = (string) curl_exec($ch);
        $headerSize = (int) curl_getinfo($ch, CURLINFO_HEADER_SIZE);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $out = [];
        foreach (explode("\r\n", substr($raw, 0, $headerSize)) as $line) {
            $colon = strpos($line, ':');
            if ($colon !== false) {
                $out[strtolower(substr($line, 0, $colon))][] = trim(substr($line, $colon + 1));
            }
        }

        return ['status' => $status, 'headers' => $out, 'body' => substr($raw, $headerSize)];
    }

    public function testRealResponsesFromAFrontController(): void
    {
        $this->configure();
        $challenge = $this->fetch('/checkout/pay');
        self::assertSame(302, $challenge['status']);
        self::assertStringStartsWith('https://app.ziplogger.ai/verify?site=zbs_conformance&return=http%3A%2F%2F127.0.0.1', $challenge['headers']['location'][0]);
        self::assertContains('no-store', $challenge['headers']['cache-control']);
        self::assertSame(['challenged; unverified'], $challenge['headers']['x-ziplogger-protection']);

        $human = $this->fetch('/checkout/pay', ['X-ZipLogger-Verification: ' . self::token('human'), 'X-ZipLogger-Session: sess_conformance']);
        self::assertSame(200, $human['status']);
        self::assertSame('page /checkout/pay verified_human', $human['body']);
        self::assertSame(['allowed; verified_human'], $human['headers']['x-ziplogger-protection']);

        $bot = $this->fetch('/checkout/pay', ['X-ZipLogger-Verification: ' . self::token('bot'), 'X-ZipLogger-Session: sess_conformance']);
        self::assertSame(403, $bot['status']);
        self::assertSame(["default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"], $bot['headers']['content-security-policy']);
        self::assertSame(['nosniff'], $bot['headers']['x-content-type-options']);
        self::assertStringContainsString('&amp;return=http%3A%2F%2F127.0.0.1', $bot['body']);

        $api = $this->fetch('/api/orders/1', ['Accept: application/json'], 'POST');
        self::assertSame(401, $api['status']);
        self::assertSame(['ZipLogger-Verification'], $api['headers']['www-authenticate']);

        $back = $this->fetch('/checkout/pay?step=2&__zlbv=' . self::token('human'));
        self::assertSame(302, $back['status']);
        self::assertSame(['/checkout/pay?step=2'], $back['headers']['location']);
        self::assertSame(['__zl_bv=' . self::token('human') . '; Path=/; Max-Age=600; HttpOnly; SameSite=Lax'], $back['headers']['set-cookie']);

        $withCookie = $this->fetch('/checkout/pay?step=2', ['Cookie: __zl_bv=' . self::token('human')]);
        self::assertSame(200, $withCookie['status']);

        self::assertSame(200, $this->fetch('/healthz', ['User-Agent: curl/8.4.0'])['status']);
        // One policy fetch for all of those separate PHP requests: the cache file carried it.
        self::assertCount(1, $this->calls('/bot/v1/policy'));
    }

    public function testFailClosedWithoutAPolicy(): void
    {
        $this->configure(['endpoint' => 'http://127.0.0.1:9', 'failModeWithoutPolicy' => 'closed']);
        $r = $this->fetch('/checkout/pay');
        self::assertSame(503, $r['status']);
        self::assertSame(['30'], $r['headers']['retry-after']);
        self::assertSame(['error' => 'verification_unavailable'], json_decode($r['body'], true));
    }
}
