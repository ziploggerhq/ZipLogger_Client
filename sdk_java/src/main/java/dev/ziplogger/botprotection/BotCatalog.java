package dev.ziplogger.botprotection;

import java.util.List;

/** The declared bots ZipLogger recognises by user agent. A user agent is a label, never proof. */
public final class BotCatalog {
    private BotCatalog() {}

    /** A declared bot: display name, the user-agent token that names it, its category and the DNS domains that verify it. */
    public record Bot(String name, String token, String category, List<String> verifyDomains) {
        String lower() { return Js.lower(token); }
    }

    private static Bot b(String name, String token, String category, String... domains) {
        return new Bot(name, token, category, List.of(domains));
    }

    /** Same order and entries as the Node, .NET and WordPress catalogues: the first match wins. */
    public static final List<Bot> BOTS = List.of(
            // Not googleusercontent.com: every Google Cloud VM has a matching *.bc.googleusercontent.com PTR record.
            b("Googlebot", "Googlebot", "search_engine", "googlebot.com", "google.com"),
            b("Google-InspectionTool", "Google-InspectionTool", "search_engine", "google.com"),
            b("AdsBot-Google", "AdsBot-Google", "search_engine", "google.com"),
            b("Bingbot", "bingbot", "search_engine", "search.msn.com"),
            b("Applebot", "Applebot", "search_engine", "applebot.apple.com"),
            b("YandexBot", "YandexBot", "search_engine", "yandex.ru", "yandex.net", "yandex.com"),
            b("Baiduspider", "Baiduspider", "search_engine", "baidu.com", "baidu.jp"),
            b("Yahoo Slurp", "Slurp", "search_engine", "crawl.yahoo.net"),
            b("DuckDuckBot", "DuckDuckBot", "search_engine"),
            b("PetalBot", "PetalBot", "search_engine", "petalsearch.com"),
            b("SeznamBot", "SeznamBot", "search_engine", "seznam.cz"),
            b("GPTBot", "GPTBot", "ai_crawler"),
            b("OAI-SearchBot", "OAI-SearchBot", "ai_crawler"),
            b("ChatGPT-User", "ChatGPT-User", "ai_crawler"),
            b("ClaudeBot", "ClaudeBot", "ai_crawler"),
            b("Claude-User", "Claude-User", "ai_crawler"),
            b("Claude-SearchBot", "Claude-SearchBot", "ai_crawler"),
            b("anthropic-ai", "anthropic-ai", "ai_crawler"),
            b("PerplexityBot", "PerplexityBot", "ai_crawler"),
            b("Perplexity-User", "Perplexity-User", "ai_crawler"),
            b("Amazonbot", "Amazonbot", "ai_crawler", "crawl.amazonbot.amazon"),
            b("CCBot", "CCBot", "ai_crawler"),
            b("Bytespider", "Bytespider", "ai_crawler"),
            b("Meta-ExternalAgent", "meta-externalagent", "ai_crawler"),
            b("cohere-ai", "cohere-ai", "ai_crawler"),
            b("Diffbot", "Diffbot", "ai_crawler"),
            b("YouBot", "YouBot", "ai_crawler"),
            b("UptimeRobot", "UptimeRobot", "monitoring"),
            b("Pingdom", "Pingdom", "monitoring"),
            b("StatusCake", "StatusCake", "monitoring"),
            b("Site24x7", "Site24x7", "monitoring"),
            b("Better Stack", "Better Uptime", "monitoring"),
            b("Datadog Synthetics", "DatadogSynthetics", "monitoring"),
            b("New Relic Synthetics", "NewRelicSynthetics", "monitoring"),
            b("Checkly", "Checkly", "monitoring"),
            b("ZipLogger Synthetics", "ZipLogger-Synthetics", "monitoring"),
            b("Lighthouse", "Lighthouse", "monitoring"),
            b("GTmetrix", "GTmetrix", "monitoring"),
            b("Facebook preview", "facebookexternalhit", "link_preview"),
            b("Twitterbot", "Twitterbot", "link_preview"),
            b("LinkedInBot", "LinkedInBot", "link_preview"),
            b("Slackbot", "Slackbot", "link_preview"),
            b("Discordbot", "Discordbot", "link_preview"),
            b("WhatsApp", "WhatsApp/", "link_preview"),
            b("TelegramBot", "TelegramBot", "link_preview"),
            b("Headless Chrome", "HeadlessChrome", "automated_browser"),
            b("PhantomJS", "PhantomJS", "automated_browser"),
            b("Scrapy", "Scrapy", "scraper"),
            b("curl", "curl/", "scraper"),
            b("Wget", "Wget/", "scraper"),
            b("python-requests", "python-requests", "scraper"),
            b("python-httpx", "python-httpx", "scraper"),
            b("aiohttp", "aiohttp", "scraper"),
            b("urllib", "Python-urllib", "scraper"),
            b("Go http client", "Go-http-client", "scraper"),
            b("Java http client", "Java/", "scraper"),
            b("Apache HttpClient", "Apache-HttpClient", "scraper"),
            b("OkHttp", "okhttp", "scraper"),
            b("axios", "axios/", "scraper"),
            b("node-fetch", "node-fetch", "scraper"),
            b("undici", "undici", "scraper"),
            b("libwww-perl", "libwww-perl", "scraper"));

    private static final String[] LOWER = BOTS.stream().map(Bot::lower).toArray(String[]::new);

    /** The bot a user agent names, or {@code null}. */
    public static Bot identifyBot(String userAgent) {
        if (userAgent == null || Js.trim(userAgent).isEmpty()) return null;
        String ua = Js.lower(userAgent);
        for (int i = 0; i < LOWER.length; i++) if (ua.contains(LOWER[i])) return BOTS.get(i);
        return null;
    }
}
