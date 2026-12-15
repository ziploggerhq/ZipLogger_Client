<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

/**
 * Declared bots: name, user-agent token, category, and the domains its reverse DNS must end in to be
 * verified. The same list, in the same order, as the Node.js, .NET and WordPress implementations.
 */
final class BotCatalog
{
    /** @var list<array{0: string, 1: string, 2: string, 3: list<string>}> */
    public const BOTS = [
        // Not googleusercontent.com: every Google Cloud VM has a matching *.bc.googleusercontent.com PTR record.
        ['Googlebot', 'Googlebot', 'search_engine', ['googlebot.com', 'google.com']],
        ['Google-InspectionTool', 'Google-InspectionTool', 'search_engine', ['google.com']],
        ['AdsBot-Google', 'AdsBot-Google', 'search_engine', ['google.com']],
        ['Bingbot', 'bingbot', 'search_engine', ['search.msn.com']],
        ['Applebot', 'Applebot', 'search_engine', ['applebot.apple.com']],
        ['YandexBot', 'YandexBot', 'search_engine', ['yandex.ru', 'yandex.net', 'yandex.com']],
        ['Baiduspider', 'Baiduspider', 'search_engine', ['baidu.com', 'baidu.jp']],
        ['Yahoo Slurp', 'Slurp', 'search_engine', ['crawl.yahoo.net']],
        ['DuckDuckBot', 'DuckDuckBot', 'search_engine', []],
        ['PetalBot', 'PetalBot', 'search_engine', ['petalsearch.com']],
        ['SeznamBot', 'SeznamBot', 'search_engine', ['seznam.cz']],
        ['GPTBot', 'GPTBot', 'ai_crawler', []],
        ['OAI-SearchBot', 'OAI-SearchBot', 'ai_crawler', []],
        ['ChatGPT-User', 'ChatGPT-User', 'ai_crawler', []],
        ['ClaudeBot', 'ClaudeBot', 'ai_crawler', []],
        ['Claude-User', 'Claude-User', 'ai_crawler', []],
        ['Claude-SearchBot', 'Claude-SearchBot', 'ai_crawler', []],
        ['anthropic-ai', 'anthropic-ai', 'ai_crawler', []],
        ['PerplexityBot', 'PerplexityBot', 'ai_crawler', []],
        ['Perplexity-User', 'Perplexity-User', 'ai_crawler', []],
        ['Amazonbot', 'Amazonbot', 'ai_crawler', ['crawl.amazonbot.amazon']],
        ['CCBot', 'CCBot', 'ai_crawler', []],
        ['Bytespider', 'Bytespider', 'ai_crawler', []],
        ['Meta-ExternalAgent', 'meta-externalagent', 'ai_crawler', []],
        ['cohere-ai', 'cohere-ai', 'ai_crawler', []],
        ['Diffbot', 'Diffbot', 'ai_crawler', []],
        ['YouBot', 'YouBot', 'ai_crawler', []],
        ['UptimeRobot', 'UptimeRobot', 'monitoring', []],
        ['Pingdom', 'Pingdom', 'monitoring', []],
        ['StatusCake', 'StatusCake', 'monitoring', []],
        ['Site24x7', 'Site24x7', 'monitoring', []],
        ['Better Stack', 'Better Uptime', 'monitoring', []],
        ['Datadog Synthetics', 'DatadogSynthetics', 'monitoring', []],
        ['New Relic Synthetics', 'NewRelicSynthetics', 'monitoring', []],
        ['Checkly', 'Checkly', 'monitoring', []],
        ['ZipLogger Synthetics', 'ZipLogger-Synthetics', 'monitoring', []],
        ['Lighthouse', 'Lighthouse', 'monitoring', []],
        ['GTmetrix', 'GTmetrix', 'monitoring', []],
        ['Facebook preview', 'facebookexternalhit', 'link_preview', []],
        ['Twitterbot', 'Twitterbot', 'link_preview', []],
        ['LinkedInBot', 'LinkedInBot', 'link_preview', []],
        ['Slackbot', 'Slackbot', 'link_preview', []],
        ['Discordbot', 'Discordbot', 'link_preview', []],
        ['WhatsApp', 'WhatsApp/', 'link_preview', []],
        ['TelegramBot', 'TelegramBot', 'link_preview', []],
        ['Headless Chrome', 'HeadlessChrome', 'automated_browser', []],
        ['PhantomJS', 'PhantomJS', 'automated_browser', []],
        ['Scrapy', 'Scrapy', 'scraper', []],
        ['curl', 'curl/', 'scraper', []],
        ['Wget', 'Wget/', 'scraper', []],
        ['python-requests', 'python-requests', 'scraper', []],
        ['python-httpx', 'python-httpx', 'scraper', []],
        ['aiohttp', 'aiohttp', 'scraper', []],
        ['urllib', 'Python-urllib', 'scraper', []],
        ['Go http client', 'Go-http-client', 'scraper', []],
        ['Java http client', 'Java/', 'scraper', []],
        ['Apache HttpClient', 'Apache-HttpClient', 'scraper', []],
        ['OkHttp', 'okhttp', 'scraper', []],
        ['axios', 'axios/', 'scraper', []],
        ['node-fetch', 'node-fetch', 'scraper', []],
        ['undici', 'undici', 'scraper', []],
        ['libwww-perl', 'libwww-perl', 'scraper', []],
    ];

    /**
     * The bot a user agent names, if any. A user agent is a label, never proof.
     *
     * @return array{name: string, token: string, category: string, verifyDomains: list<string>}|null
     */
    public static function identify(?string $userAgent): ?array
    {
        if ($userAgent === null || trim($userAgent) === '') {
            return null;
        }
        $ua = strtolower($userAgent);
        foreach (self::BOTS as [$name, $token, $category, $domains]) {
            if (str_contains($ua, strtolower($token))) {
                return ['name' => $name, 'token' => $token, 'category' => $category, 'verifyDomains' => $domains];
            }
        }

        return null;
    }
}
