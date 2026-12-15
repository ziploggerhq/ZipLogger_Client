<?php

/**
 * A plain-PHP site protected by Guard, run as a router script under `php -S` for the end-to-end tests: every
 * request is a fresh PHP request, as under PHP-FPM. Options come from `$ZL_STUB_DIR/site-options.json`
 * (`nowMs` pins the clock).
 */

declare(strict_types=1);

require dirname(__DIR__, 2) . '/vendor/autoload.php';

$options = json_decode((string) file_get_contents(getenv('ZL_STUB_DIR') . '/site-options.json'), true);
if (isset($options['nowMs'])) {
    $now = $options['nowMs'];
    $options['now'] = static fn (): int => $now;
}
unset($options['nowMs']);

$guard = ZipLogger\BotProtection\Guard::fromGlobals($options);
if (!$guard->handle()) {
    return true;
}

header('Content-Type: text/plain');
echo 'page ' . $_SERVER['REQUEST_URI'] . ' ' . ($guard->decision()?->reason ?? '-');

return true;
