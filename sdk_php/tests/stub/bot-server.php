<?php

/**
 * A fake ZipLogger for the Bot Protection tests, run as a router script under `php -S`:
 *
 *   GET  /bot/v1/policy  needs X-Api-Key: zk_botprotect; serves tests/fixtures/bot-protection-conformance.json's
 *                        policy with ETag "v<version>", or 304 when If-None-Match matches
 *   POST /bot/v1/report  records the body
 *
 * Every request is appended to `$ZL_STUB_DIR/requests.ndjson` (path, method, apiKey, instance, ifNoneMatch,
 * body). Optional files in `$ZL_STUB_DIR` script it: `policy-status` (a status code to answer the policy with),
 * `policy-delay-ms` (sleep first), `report-status` (status for reports, default 202).
 */

declare(strict_types=1);

$dir = getenv('ZL_STUB_DIR') ?: sys_get_temp_dir();
$path = (string) parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);

if ($path === '/__health') {
    echo 'ok';

    return true;
}

$read = static function (string $name) use ($dir): ?string {
    $file = $dir . DIRECTORY_SEPARATOR . $name;

    return is_file($file) ? trim((string) file_get_contents($file)) : null;
};

$raw = (string) file_get_contents('php://input');
$record = [
    'path' => $path,
    'method' => $_SERVER['REQUEST_METHOD'] ?? null,
    'apiKey' => $_SERVER['HTTP_X_API_KEY'] ?? null,
    'instance' => $_SERVER['HTTP_X_ZIPLOGGER_INSTANCE'] ?? null,
    'ifNoneMatch' => $_SERVER['HTTP_IF_NONE_MATCH'] ?? null,
    'contentType' => $_SERVER['CONTENT_TYPE'] ?? ($_SERVER['HTTP_CONTENT_TYPE'] ?? null),
    'body' => $raw === '' ? null : json_decode($raw, true),
    'at' => microtime(true),
];
file_put_contents($dir . DIRECTORY_SEPARATOR . 'requests.ndjson', json_encode($record) . "\n", FILE_APPEND | LOCK_EX);

header('Content-Type: application/json');
if (($_SERVER['HTTP_X_API_KEY'] ?? null) !== 'zk_botprotect') {
    http_response_code(401);
    echo '{}';

    return true;
}

if ($path === '/bot/v1/policy') {
    $delay = $read('policy-delay-ms');
    if ($delay !== null) {
        usleep((int) $delay * 1000);
    }
    $status = (int) ($read('policy-status') ?? 200);
    $vectors = json_decode((string) file_get_contents(dirname(__DIR__) . '/fixtures/bot-protection-conformance.json'), true);
    $policy = $vectors['policy'];
    $etag = '"v' . $policy['version'] . '"';
    if ($status === 200 && ($_SERVER['HTTP_IF_NONE_MATCH'] ?? null) === $etag) {
        http_response_code(304);

        return true;
    }
    http_response_code($status);
    if ($status === 200) {
        header('ETag: ' . $etag);
        echo json_encode($policy, JSON_UNESCAPED_SLASHES);
    } else {
        echo '{}';
    }

    return true;
}

if ($path === '/bot/v1/report') {
    http_response_code((int) ($read('report-status') ?? 202));
    echo '{}';

    return true;
}

http_response_code(404);
echo '{}';

return true;
