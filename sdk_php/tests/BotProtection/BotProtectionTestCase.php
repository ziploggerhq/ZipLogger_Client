<?php

declare(strict_types=1);

namespace ZipLogger\Tests\BotProtection;

use PHPUnit\Framework\TestCase;
use Psr\Log\AbstractLogger;
use Stringable;
use ZipLogger\BotProtection\Guard;
use ZipLogger\BotProtection\Outcome;
use ZipLogger\BotProtection\Token;
use ZipLogger\Tests\Support\StubServer;

/**
 * Shared set-up for the middleware tests: a fake ZipLogger (tests/stub/bot-server.php under `php -S`), a fresh
 * cache directory per test, the conformance clock, and "requests" that are each a new Guard over a fresh
 * $_SERVER, exactly as PHP-FPM runs them.
 */
abstract class BotProtectionTestCase extends TestCase
{
    public const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    protected static ?StubServer $zl = null;
    /** @var array<string, mixed> */
    protected static array $vectors;
    protected static int $start;

    protected string $dir;
    protected int $now;
    /** @var list<array{0: string, 1: string}> */
    public array $logged = [];
    /** @var array<string, mixed> */
    private array $savedServer;

    public static function setUpBeforeClass(): void
    {
        self::$vectors = json_decode((string) file_get_contents(__DIR__ . '/../fixtures/bot-protection-conformance.json'), true, 512, JSON_THROW_ON_ERROR);
        self::$start = (int) Token::parseTime(self::$vectors['now']) * 1000;
        self::$zl = new StubServer('bot-server.php');
    }

    public static function tearDownAfterClass(): void
    {
        self::$zl?->stop();
        self::$zl = null;
    }

    protected function setUp(): void
    {
        self::$zl?->reset();
        foreach (['policy-status', 'policy-delay-ms', 'report-status'] as $f) {
            self::$zl?->setFile($f, null);
        }
        $this->dir = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'zl-bp-' . bin2hex(random_bytes(4));
        mkdir($this->dir, 0777, true);
        $this->now = self::$start;
        $this->logged = [];
        $this->savedServer = $_SERVER;
    }

    protected function tearDown(): void
    {
        $_SERVER = $this->savedServer;
        foreach (glob($this->dir . DIRECTORY_SEPARATOR . '*') ?: [] as $file) {
            @unlink($file);
        }
        @rmdir($this->dir);
    }

    protected static function token(string $name): string
    {
        return self::$vectors['tokens'][$name];
    }

    protected function cachePath(): string
    {
        return $this->dir . DIRECTORY_SEPARATOR . 'policy.json';
    }

    /**
     * @param array<string, mixed> $overrides
     * @return array<string, mixed>
     */
    protected function options(array $overrides = []): array
    {
        $test = $this;

        return $overrides + [
            'apiKey' => 'zk_botprotect',
            'endpoint' => self::$zl?->url(),
            'policyCachePath' => $this->cachePath(),
            'now' => fn (): int => $this->now,
            'diagnosticHeaders' => true,
            'verifyCrawlers' => false,
            'logger' => new class ($test) extends AbstractLogger {
                public function __construct(private readonly BotProtectionTestCase $test)
                {
                }

                public function log($level, string|Stringable $message, array $context = []): void
                {
                    $this->test->logged[] = [(string) $level, (string) $message];
                }
            },
        ];
    }

    /**
     * One request through Guard::fromGlobals with a fresh $_SERVER.
     *
     * @param array<string, mixed> $o method, ua, accept, token, session, cookie, ip, https, headers, options
     */
    protected function request(string $target, array $o = []): Outcome
    {
        $server = [
            'REQUEST_METHOD' => $o['method'] ?? 'GET',
            'REQUEST_URI' => $target,
            'REMOTE_ADDR' => $o['ip'] ?? '127.0.0.1',
            'HTTP_HOST' => 'shop.example',
            'HTTP_USER_AGENT' => $o['ua'] ?? self::UA,
            'HTTP_ACCEPT' => $o['accept'] ?? 'text/html',
        ];
        if (isset($o['token'])) {
            $server['HTTP_X_ZIPLOGGER_VERIFICATION'] = $o['token'];
            $session = array_key_exists('session', $o) ? $o['session'] : 'sess_conformance';
            if ($session !== null) {
                $server['HTTP_X_ZIPLOGGER_SESSION'] = $session;
            }
        }
        if (isset($o['cookie'])) {
            $server['HTTP_COOKIE'] = $o['cookie'];
        }
        if (!empty($o['https'])) {
            $server['HTTPS'] = 'on';
        }
        foreach ($o['headers'] ?? [] as $name => $value) {
            $server['HTTP_' . strtoupper(str_replace('-', '_', $name))] = $value;
        }
        $_SERVER = $server + ($o['server'] ?? []);
        $_POST = $o['post'] ?? [];
        $_GET = $o['get'] ?? [];
        $captured = null;
        $guard = Guard::fromGlobals($this->options($o['options'] ?? []), function (Outcome $outcome) use (&$captured): void {
            $captured = $outcome;
        });
        $continue = $guard->handle();
        self::assertInstanceOf(Outcome::class, $captured);
        self::assertSame($continue, !$captured->stops());

        return $captured;
    }

    /** @return list<array<string, mixed>> what the fake ZipLogger received on one path */
    protected function calls(string $path): array
    {
        return array_values(array_filter(self::$zl?->requests() ?? [], static fn (array $r): bool => $r['path'] === $path));
    }
}
