<?php

/**
 * One "request" for the concurrent-refresh test: waits for a shared start time, then asks the policy store to
 * refresh. Prints "fetched" when this process did the fetch, "skipped" when another one was doing it.
 *
 *   php bot-refresh-child.php <endpoint> <policyCachePath> <startAt (unix seconds, float)>
 */

declare(strict_types=1);

require dirname(__DIR__, 2) . '/vendor/autoload.php';

[, $endpoint, $cache, $startAt] = $argv;

$protection = new ZipLogger\BotProtection\Protection([
    'apiKey' => 'zk_botprotect',
    'endpoint' => $endpoint,
    'policyCachePath' => $cache,
    'verifyCrawlers' => false,
]);
$store = $protection->store();

$wait = (float) $startAt - microtime(true);
if ($wait > 0) {
    usleep((int) ($wait * 1_000_000));
}
$store->load();
echo $store->maybeRefresh() ? 'fetched' : 'skipped';
