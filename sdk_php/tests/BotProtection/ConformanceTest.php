<?php

declare(strict_types=1);

namespace ZipLogger\Tests\BotProtection;

use PHPUnit\Framework\TestCase;
use RuntimeException;
use ZipLogger\BotProtection\BotCatalog;
use ZipLogger\BotProtection\Cidr;
use ZipLogger\BotProtection\CrawlerVerifier;
use ZipLogger\BotProtection\Evaluator;
use ZipLogger\BotProtection\PathPattern;
use ZipLogger\BotProtection\Token;

/** The shared conformance vectors (the same file as the Node.js, .NET and WordPress tests) and the core rules. */
final class ConformanceTest extends TestCase
{
    /** @var array<string, mixed> */
    private static array $vectors;
    private static int $now;

    public static function setUpBeforeClass(): void
    {
        self::$vectors = json_decode((string) file_get_contents(__DIR__ . '/../fixtures/bot-protection-conformance.json'), true, 512, JSON_THROW_ON_ERROR);
        self::$now = (int) Token::parseTime(self::$vectors['now']) * 1000;
    }

    private static function tok(?string $name): ?string
    {
        return $name === null ? null : (self::$vectors['tokens'][$name] ?? $name);
    }

    public function testOpenSslIsAvailable(): void
    {
        self::assertTrue(Token::cryptoAvailable(), 'the token vectors need ext-openssl');
    }

    public function testPathNormalisation(): void
    {
        self::assertNotEmpty(self::$vectors['normalize']);
        foreach (self::$vectors['normalize'] as $c) {
            self::assertSame($c['expected'], PathPattern::normalize($c['input']), 'normalize ' . json_encode($c['input']));
        }
    }

    public function testPatternMatching(): void
    {
        self::assertNotEmpty(self::$vectors['matches']);
        foreach (self::$vectors['matches'] as $c) {
            self::assertSame($c['matches'], PathPattern::matches($c['pattern'], $c['path']), $c['pattern'] . ' ~ ' . $c['path']);
        }
    }

    public function testReadingsOfAPath(): void
    {
        self::assertNotEmpty(self::$vectors['views']);
        foreach (self::$vectors['views'] as $c) {
            self::assertSame(['all' => $c['views'], 'truncated' => $c['truncated']], PathPattern::views(...$c['targets']), 'views ' . json_encode($c['targets']));
        }
    }

    public function testFileTypePatterns(): void
    {
        self::assertNotEmpty(self::$vectors['fileTypes']);
        foreach (self::$vectors['fileTypes'] as $c) {
            self::assertSame($c['fileType'], PathPattern::isFileType($c['pattern']), $c['pattern']);
        }
    }

    /** The string-operation matcher against the textbook one, on random patterns and paths. */
    public function testTheMatcherAgreesWithAReferenceImplementation(): void
    {
        mt_srand(7);
        $reference = static function (string $p, string $t) use (&$reference): bool {
            if ($p === '') {
                return $t === '';
            }
            if ($p[0] !== '*') {
                return $t !== '' && $t[0] === $p[0] && $reference(substr($p, 1), substr($t, 1));
            }
            $any = str_starts_with($p, '**');
            $rest = substr($p, $any ? 2 : 1);
            for ($i = 0;; $i++) {
                if ($reference($rest, substr($t, $i))) {
                    return true;
                }
                if ($i >= strlen($t) || (!$any && $t[$i] === '/')) {
                    return false;
                }
            }
        };
        $random = static function (string $alphabet, int $max): string {
            $s = '/';
            for ($i = mt_rand(0, $max); $i > 0; $i--) {
                $s .= $alphabet[mt_rand(0, strlen($alphabet) - 1)];
            }

            return $s;
        };
        $wrong = [];
        for ($k = 0; $k < 20000; $k++) {
            // Ends in a letter: the "/x/**" and trailing-slash forms have their own vectors.
            $p = $random('ab/**', 8) . 'a';
            $t = PathPattern::normalize($random('ab/', 10));
            if ($reference($p, $t) !== PathPattern::matches($p, $t)) {
                $wrong[] = "{$p} ~ {$t}";
            }
        }
        self::assertSame([], $wrong);
    }

    public function testThePathBelowIndexPhp(): void
    {
        self::assertSame('/checkout/pay', PathPattern::belowIndex('/index.php/checkout/pay?x=1', '/index.php'));
        self::assertSame('/checkout%2Fpay', PathPattern::belowIndex('/%69ndex.php/checkout%2Fpay', '/index.php'));
        self::assertSame('/shop/checkout', PathPattern::belowIndex('/shop/index.php/checkout', '/shop/index.php'));
        self::assertSame('/', PathPattern::belowIndex('/index.php', '/index.php'));
        self::assertNull(PathPattern::belowIndex('/index.phpx/checkout', '/index.php'));
        self::assertNull(PathPattern::belowIndex('/checkout', '/index.php'));
        self::assertNull(PathPattern::belowIndex('/checkout', null));
        self::assertNull(PathPattern::belowIndex('/webhook.php/orders', '/webhook.php'), 'a script of its own is not a front controller');
    }

    public function testDeclaredBotIdentification(): void
    {
        self::assertNotEmpty(self::$vectors['identify']);
        foreach (self::$vectors['identify'] as $c) {
            self::assertSame($c['category'] ?? null, BotCatalog::identify($c['userAgent'])['category'] ?? null, (string) $c['userAgent']);
        }
    }

    public function testTokenValidation(): void
    {
        self::assertNotEmpty(self::$vectors['tokenStatus']);
        foreach (self::$vectors['tokenStatus'] as $v) {
            $result = Token::validate(self::tok($v['token']), self::$vectors['policy'], $v['userAgent'], $v['sessionId'], self::$now);
            self::assertSame($v['expected'], $result['status'], $v['name']);
        }
    }

    public function testDecisions(): void
    {
        self::assertNotEmpty(self::$vectors['decisions']);
        foreach (self::$vectors['decisions'] as $v) {
            $r = $v['request'];
            $d = Evaluator::evaluate(self::$vectors['policy'], [
                'method' => $r['method'], 'path' => $r['path'], 'userAgent' => $r['userAgent'], 'clientIp' => $r['clientIp'],
                'token' => self::tok($r['token']), 'sessionId' => $r['sessionId'], 'automationSecret' => $r['automationSecret'],
                'otherPaths' => $r['otherPaths'] ?? [], 'otherMethods' => $r['otherMethods'] ?? [],
            ], self::$now, $v['verificationAvailable'] ?? true, $v['verifiedCrawlerCategory'] ?? null);
            $got = sprintf('%s %s %s %s', $d->action, $d->outcome, $d->reason, $d->ruleId() ?? '-');
            $want = sprintf('%s %s %s %s', $v['expect']['action'], $v['expect']['outcome'], $v['expect']['reason'], $v['expect']['rule'] ?? '-');
            self::assertSame($want, $got, $v['name']);
        }
    }

    public function testIpv4MappedNetworkNotation(): void
    {
        self::assertTrue(Cidr::contains('::ffff:203.0.113.0/120', '203.0.113.7'));
        self::assertFalse(Cidr::contains('::ffff:203.0.113.0/120', '203.0.114.7'));
        self::assertFalse(Cidr::contains('10.0.0.0/33', '10.0.0.1'));
        self::assertFalse(Cidr::contains('not-an-ip/8', '10.0.0.1'));
        self::assertTrue(Cidr::contains('0.0.0.0/0', '10.0.0.1'));
        self::assertTrue(Cidr::contains('10.0.0.1', '[::ffff:10.0.0.1]'));
    }

    public function testGetRuleCoversHead(): void
    {
        $policy = ['enabled' => true, 'rules' => [['id' => 'g', 'scope' => 'page', 'patterns' => ['/x/**'], 'methods' => ['GET'], 'mode' => 'enforce', 'priority' => 1, 'order' => 0]]];
        self::assertSame('g', Evaluator::selectRule($policy, 'HEAD', '/x/1')['id'] ?? null);
        self::assertNull(Evaluator::selectRule($policy, 'POST', '/x/1'));
    }

    public function testWebsiteScopeWithoutPatternsCoversEverything(): void
    {
        $policy = ['enabled' => true, 'rules' => [['id' => 'w', 'scope' => 'website', 'patterns' => [], 'mode' => 'monitor', 'priority' => 1, 'order' => 0]]];
        self::assertSame('w', Evaluator::selectRule($policy, 'GET', '/anything/at/all')['id'] ?? null);
    }

    public function testWildcardPrefixesMatchLongPathsInLinearTime(): void
    {
        $longPath = str_repeat('/a', 4000);
        $started = microtime(true);
        self::assertFalse(PathPattern::matches('/api/*/admin/**', $longPath));
        self::assertTrue(PathPattern::matches('/a/*/a/**', $longPath));
        self::assertTrue(PathPattern::matches('/x*/y/**', '/xa/y'));
        self::assertTrue(PathPattern::matches('/x*/y/**', '/xa/y/z/w'));
        self::assertFalse(PathPattern::matches('/x*/y/**', '/xa/yz'));
        self::assertLessThan(2.0, microtime(true) - $started, 'took too long');
    }

    public function testGooglebotIsVerifiedOnlyThroughItsDomains(): void
    {
        $g = BotCatalog::identify('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)');
        self::assertSame(['googlebot.com', 'google.com'], $g['verifyDomains'] ?? null);
        self::assertCount(62, BotCatalog::BOTS);
    }

    public function testTokenBindingHash(): void
    {
        $expected = rtrim(strtr(base64_encode(substr(hash('sha256', '', true), 0, 16)), '+/', '-_'), '=');
        self::assertSame($expected, Token::hashUserAgent(''));
        self::assertSame(Token::hashUserAgent(''), Token::hashUserAgent(null));
    }

    public function testCrawlerVerificationNeedsReverseAndForwardDnsToAgree(): void
    {
        $googlebot = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
        $good = new CrawlerVerifier(null, fn () => 'crawl-66-249-66-1.googlebot.com.', fn () => ['66.249.66.1'], useApcu: false);
        self::assertSame('search_engine', $good->verify($googlebot, '66.249.66.1'));
        $spoofedPtr = new CrawlerVerifier(null, fn () => 'crawl.googlebot.com.evil.net', fn () => ['1.2.3.4'], useApcu: false);
        self::assertNull($spoofedPtr->verify($googlebot, '1.2.3.4'));
        $noForward = new CrawlerVerifier(null, fn () => 'x.googlebot.com', fn () => ['9.9.9.9'], useApcu: false);
        self::assertNull($noForward->verify($googlebot, '1.2.3.4'));
        $unverifiable = new CrawlerVerifier(null, fn () => throw new RuntimeException('should not be called'), useApcu: false);
        self::assertNull($unverifiable->verify('GPTBot/1.0', '1.2.3.4'));
    }

    public function testADnsFailureIsAskedAgainAfterAMinute(): void
    {
        $file = sys_get_temp_dir() . '/zl-crawlers-' . bin2hex(random_bytes(4)) . '.json';
        $now = 1_000_000;
        $down = true;
        $v = new CrawlerVerifier($file, function (string $ip) use (&$down) {
            return $down ? $ip : 'crawl-1.googlebot.com'; // gethostbyaddr() answers the address itself on failure
        }, fn () => ['66.249.66.1'], function () use (&$now) {
            return $now;
        }, false);
        try {
            self::assertNull($v->verify('Googlebot/2.1', '66.249.66.1'));
            $down = false;
            self::assertNull($v->verify('Googlebot/2.1', '66.249.66.1'), 'remembered for a minute');
            $now += 60_001;
            self::assertSame('search_engine', $v->verify('Googlebot/2.1', '66.249.66.1'));
        } finally {
            @unlink($file);
        }
    }

    public function testCrawlerAnswersAreCachedInAFile(): void
    {
        $file = sys_get_temp_dir() . '/zl-crawlers-' . bin2hex(random_bytes(4)) . '.json';
        $calls = 0;
        $now = 1_000_000;
        $make = function () use ($file, &$calls, &$now): CrawlerVerifier {
            return new CrawlerVerifier($file, function () use (&$calls) {
                $calls++;

                return 'crawl-1.googlebot.com';
            }, fn () => ['66.249.66.1'], function () use (&$now) {
                return $now;
            }, false);
        };
        try {
            $ua = 'Googlebot/2.1';
            self::assertSame('search_engine', $make()->verify($ua, '66.249.66.1'));
            self::assertSame('search_engine', $make()->verify($ua, '66.249.66.1'), 'a new verifier (a new request) reads the file');
            self::assertSame(1, $calls);
            $now += 12 * 3600 * 1000 + 1;
            self::assertSame('search_engine', $make()->verify($ua, '66.249.66.1'));
            self::assertSame(2, $calls, 'verified answers expire after 12 hours');
        } finally {
            @unlink($file);
        }
    }
}
