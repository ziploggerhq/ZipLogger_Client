<?php

declare(strict_types=1);

namespace ZipLogger\Tests\BotProtection;

use PHPUnit\Framework\TestCase;
use ZipLogger\BotProtection\Decision;
use ZipLogger\BotProtection\Recorder;

final class RecorderTest extends TestCase
{
    private string $spool;

    protected function setUp(): void
    {
        $this->spool = sys_get_temp_dir() . '/zl-spool-' . bin2hex(random_bytes(4));
    }

    protected function tearDown(): void
    {
        @unlink($this->spool);
    }

    private static function decision(string $ruleId, string $outcome = 'challenged', string $status = 'missing'): Decision
    {
        return new Decision($outcome === 'allowed' ? 'allow' : 'challenge', 'challenge', ['id' => $ruleId], $outcome, 'unverified', $status, null, '/x');
    }

    public function testDrainAggregatesAndEmpties(): void
    {
        $r = new Recorder($this->spool);
        $now = 1_797_336_000_123;
        $r->record(self::decision('a'), 'GET', $now);
        $r->record(self::decision('a'), 'GET', $now + 1000);
        $r->record(self::decision('b', 'allowed', 'valid'), 'GET', $now);
        $r->record(new Decision('allow', 'allow', null, 'allowed', 'no_rule', 'missing', null, '/'), 'GET', $now);
        $r->error('policy fetch answered 500', $now);
        $report = $r->drain();
        self::assertSame([
            ['ruleId' => 'a', 'minute' => '2026-12-15T12:00:00.000Z', 'outcome' => 'challenged', 'reason' => 'unverified', 'count' => 2],
            ['ruleId' => 'b', 'minute' => '2026-12-15T12:00:00.000Z', 'outcome' => 'allowed', 'reason' => 'unverified', 'count' => 1],
            ['ruleId' => '', 'minute' => '2026-12-15T12:00:00.000Z', 'outcome' => 'allowed', 'reason' => 'no_rule', 'count' => 1],
        ], $report['counters']);
        self::assertSame(['missing' => 2, 'valid' => 1], $report['tokens'], 'token statuses only for decisions a rule applied to');
        self::assertCount(2, $report['samples']);
        self::assertSame('2026-12-15T12:00:00.123Z', $report['samples'][0]['at']);
        self::assertSame([['at' => '2026-12-15T12:00:00.123Z', 'message' => 'policy fetch answered 500']], $report['errors']);
        self::assertSame([], $r->drain()['counters']);
    }

    public function testCapsAndRestore(): void
    {
        $r = new Recorder($this->spool);
        for ($i = 0; $i < 230; $i++) {
            $r->record(self::decision('r' . $i), 'GET', 0);
        }
        for ($i = 0; $i < 25; $i++) {
            $r->error('e' . $i, 0);
        }
        $report = $r->drain();
        self::assertCount(200, $report['samples']);
        self::assertCount(20, $report['errors']);
        self::assertSame('e5', $report['errors'][0]['message'], 'the 20 most recent errors');

        $r->record(self::decision('r0'), 'GET', 0);
        $r->restore($report);
        $again = $r->drain();
        self::assertCount(230, $again['counters']);
        self::assertSame(2, $again['counters'][0]['count'], 'restored counts add to new ones');
        self::assertCount(200, $again['samples']);
        self::assertCount(20, $again['errors']);
    }

    public function testASampledPathNeverEndsInsideACharacter(): void
    {
        $r = new Recorder($this->spool);
        foreach ([0, 1] as $pad) {
            $path = '/' . str_repeat('a', $pad) . str_repeat('é', 200);
            $r->record(new Decision('challenge', 'challenge', ['id' => 'r'], 'challenged', 'unverified', 'missing', null, $path), 'GET', 0);
        }
        foreach ($r->drain()['samples'] as $s) {
            self::assertLessThanOrEqual(256, strlen($s['path']));
            self::assertStringEndsWith('é', $s['path']);
        }
    }

    public function testCounterKeysAreCapped(): void
    {
        $r = new Recorder($this->spool);
        $lines = '';
        for ($i = 0; $i < 5100; $i++) {
            $lines .= json_encode(['d' => ['r' . $i, 0, 'allowed', 'unverified']]) . "\n";
        }
        file_put_contents($this->spool, $lines);
        self::assertCount(5000, $r->drain()['counters']);
    }

    public function testTheSpoolIsCompactedWhenItGrows(): void
    {
        $r = new Recorder($this->spool);
        $line = json_encode(['d' => ['r', 0, 'challenged', 'unverified'], 't' => 'missing']) . "\n";
        file_put_contents($this->spool, str_repeat($line, (int) ceil(1_048_576 / strlen($line)) + 10));
        $r->record(self::decision('r'), 'GET', 0);
        clearstatcache();
        self::assertLessThan(10_000, filesize($this->spool));
        $report = $r->peek();
        self::assertSame((int) ceil(1_048_576 / strlen($line)) + 11, $report['counters'][0]['count']);
        self::assertSame((int) ceil(1_048_576 / strlen($line)) + 11, $report['tokens']['missing']);
    }

    public function testAnUnwritableSpoolNeverThrows(): void
    {
        $r = new Recorder('/nonexistent-dir-' . bin2hex(random_bytes(3)) . '/spool');
        $r->record(self::decision('a'), 'GET', 0);
        self::assertSame([], $r->drain()['counters']);
    }
}
