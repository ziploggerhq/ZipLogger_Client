<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

use RuntimeException;

/**
 * The two calls Bot Protection makes to ZipLogger (policy fetch, report), over ext-curl with short timeouts:
 * they can run inside a request.
 *
 * @internal
 */
final class Http
{
    public function __construct(
        private readonly float $connectTimeout = 2.0,
        private readonly float $timeout = 3.0,
    ) {
    }

    /**
     * @param array<string, string> $headers
     * @return array{status: int, headers: array<string, string>, body: string}
     * @throws RuntimeException when no HTTP response arrived
     */
    public function request(string $method, string $url, array $headers, ?string $body = null): array
    {
        $handle = curl_init();
        if ($handle === false) {
            throw new RuntimeException('curl_init() failed');
        }
        $lines = ['Expect:'];
        foreach ($headers as $name => $value) {
            $lines[] = $name . ': ' . $value;
        }
        $responseHeaders = [];
        $options = [
            CURLOPT_URL => $url,
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_HTTPHEADER => $lines,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_TIMEOUT_MS => max(1, (int) round($this->timeout * 1000)),
            CURLOPT_CONNECTTIMEOUT_MS => max(1, (int) round($this->connectTimeout * 1000)),
            CURLOPT_NOSIGNAL => true,
            CURLOPT_HEADERFUNCTION => static function ($curl, string $line) use (&$responseHeaders): int {
                $colon = strpos($line, ':');
                if ($colon !== false) {
                    $responseHeaders[strtolower(trim(substr($line, 0, $colon)))] = trim(substr($line, $colon + 1));
                }

                return strlen($line);
            },
        ];
        if ($body !== null) {
            $options[CURLOPT_POSTFIELDS] = $body;
        }
        // The handle is freed when it goes out of scope (CurlHandle is an object since PHP 8.0).
        if (!curl_setopt_array($handle, $options)) {
            throw new RuntimeException('curl_setopt_array() failed');
        }
        $result = curl_exec($handle);
        if ($result === false) {
            throw new RuntimeException(curl_error($handle) ?: 'cURL error ' . curl_errno($handle));
        }
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
        if ($status === 0) {
            throw new RuntimeException('no HTTP status in response');
        }

        return ['status' => $status, 'headers' => $responseHeaders, 'body' => (string) $result];
    }
}
