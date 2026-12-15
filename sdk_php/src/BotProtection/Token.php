<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

use stdClass;
use Throwable;

/**
 * Verification tokens: ES256 JWS of type "zlbv", issued by ZipLogger and checked locally against the public
 * P-256 keys in the site's protection policy with ext-openssl. Nothing on the request path asks ZipLogger.
 *
 * Statuses (shared with every other implementation): missing, valid, malformed, bad_signature, unknown_key,
 * expired, not_yet_valid, wrong_tenant, wrong_site, wrong_session, wrong_browser, revoked.
 */
final class Token
{
    public const ISSUER = 'ziplogger';
    public const TYPE = 'zlbv';
    public const SKEW_SECONDS = 60;
    public const MAX_LENGTH = 2048;

    /** DER prefix of a SubjectPublicKeyInfo for an uncompressed P-256 point (id-ecPublicKey, prime256v1). */
    private const P256_SPKI_PREFIX = '3059301306072a8648ce3d020106082a8648ce3d030107034200';

    /** @var array<string, mixed> parsed public keys by kid and coordinates */
    private static array $keys = [];

    /** Whether tokens can be verified on this server at all (ext-openssl). */
    public static function cryptoAvailable(): bool
    {
        return function_exists('openssl_verify') && function_exists('openssl_pkey_get_public') && defined('OPENSSL_ALGO_SHA256');
    }

    /** The token's browser binding: the first 16 bytes of SHA-256 of the User-Agent, base64url. */
    public static function hashUserAgent(?string $userAgent): string
    {
        return self::base64Url(substr(hash('sha256', $userAgent ?? '', true), 0, 16));
    }

    /**
     * Validates a token against a policy and the request it came with. Never throws.
     *
     * @param array<string, mixed> $policy
     * @param string|null $sessionId the session a header token must belong to ('' when none was sent), or
     *        null for a cookie token, which is not session-bound
     * @param int|float $nowMs Unix time in milliseconds
     * @return array{status: string, claims: array<string, mixed>|null}
     */
    public static function validate(mixed $token, array $policy, ?string $userAgent, ?string $sessionId, int|float $nowMs): array
    {
        if (!is_string($token) || trim($token) === '') {
            return self::result('missing');
        }
        if (strlen($token) > self::MAX_LENGTH) {
            return self::result('malformed');
        }
        $parts = explode('.', $token);
        if (count($parts) !== 3) {
            return self::result('malformed');
        }

        $headerJson = self::fromBase64Url($parts[0]);
        $header = $headerJson === null ? null : json_decode($headerJson);
        if (!$header instanceof stdClass) {
            return self::result('malformed');
        }
        // Only ES256: "none", HS256 with the public key as a secret and every other confusion stop here.
        if (($header->alg ?? null) !== 'ES256' || ($header->typ ?? null) !== self::TYPE) {
            return self::result('malformed');
        }
        if (property_exists($header, 'kid') && $header->kid !== null && !is_string($header->kid)) {
            return self::result('malformed');
        }
        $kid = $header->kid ?? null;

        $key = null;
        if ($kid !== null && isset($policy['keys']) && is_array($policy['keys'])) {
            foreach ($policy['keys'] as $k) {
                if (is_array($k) && ($k['kid'] ?? null) === $kid) {
                    $key = $k;
                    break;
                }
            }
        }
        if ($key === null) {
            return self::result('unknown_key');
        }

        $signature = self::fromBase64Url($parts[2]);
        if ($signature === null) {
            return self::result('malformed');
        }
        if (strlen($signature) !== 64) {
            return self::result('bad_signature');
        }
        if (!self::verify($parts[0] . '.' . $parts[1], $signature, $key)) {
            return self::result('bad_signature');
        }

        $claimsJson = self::fromBase64Url($parts[1]);
        $c = $claimsJson === null ? null : self::readClaims($claimsJson);
        if ($c === null) {
            return self::result('malformed');
        }
        if ($c['issuer'] !== self::ISSUER || $c['version'] !== 1) {
            return self::result('malformed');
        }

        $now = (int) floor($nowMs / 1000);
        if ($c['expiresAt'] + self::SKEW_SECONDS < $now) {
            return self::result('expired', $c);
        }
        if ($c['issuedAt'] - self::SKEW_SECONDS > $now) {
            return self::result('not_yet_valid', $c);
        }
        if (!self::fixedEquals($c['tenant'], $policy['tenant'] ?? null)) {
            return self::result('wrong_tenant', $c);
        }
        if (!self::fixedEquals($c['site'], $policy['site'] ?? null)) {
            return self::result('wrong_site', $c);
        }
        if (!empty($policy['revokedBefore']) && is_string($policy['revokedBefore'])) {
            $before = self::parseTime($policy['revokedBefore']);
            if ($before !== null && $c['issuedAt'] < $before) {
                return self::result('revoked', $c);
            }
        }
        if (isset($policy['revokedTokenIds']) && is_array($policy['revokedTokenIds']) && in_array($c['id'], $policy['revokedTokenIds'], true)) {
            return self::result('revoked', $c);
        }
        if (!self::fixedEquals($c['userAgentHash'], self::hashUserAgent($userAgent))) {
            return self::result('wrong_browser', $c);
        }
        // null: not session-bound (cookie). Anything else, '' included, must be the token's own session.
        if ($sessionId !== null && !self::fixedEquals($c['session'], $sessionId)) {
            return self::result('wrong_session', $c);
        }

        return self::result('valid', $c);
    }

    /** Constant-time string comparison (null counts as ''). */
    public static function fixedEquals(mixed $a, mixed $b): bool
    {
        return hash_equals(is_scalar($a) ? (string) $a : '', is_scalar($b) ? (string) $b : '');
    }

    /** Strict base64url: only the URL alphabet, no padding, no impossible length. Null when invalid. */
    public static function fromBase64Url(mixed $s): ?string
    {
        if (!is_string($s) || preg_match('/^[A-Za-z0-9_-]*$/', $s) !== 1 || strlen($s) % 4 === 1) {
            return null;
        }
        $pad = strlen($s) % 4;
        $out = base64_decode(strtr($s, '-_', '+/') . ($pad ? str_repeat('=', 4 - $pad) : ''), true);

        return $out === false ? null : $out;
    }

    /** Base64url without padding. */
    public static function base64Url(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    /** Unix seconds of an ISO-8601 time (fractional seconds of any length allowed), or null. */
    public static function parseTime(string $iso): ?int
    {
        $clean = (string) preg_replace('/(\d{2}:\d{2}:\d{2})\.\d+/', '$1', trim($iso));
        $t = strtotime($clean);

        return $t === false ? null : $t;
    }

    /** Raw r||s (32 + 32 bytes) to the DER SEQUENCE OpenSSL expects. */
    public static function derSignature(string $raw): string
    {
        $int = static function (string $bytes): string {
            $bytes = ltrim($bytes, "\0");
            if ($bytes === '') {
                $bytes = "\0";
            }
            if (ord($bytes[0]) > 0x7f) {
                $bytes = "\0" . $bytes;
            }

            return "\x02" . chr(strlen($bytes)) . $bytes;
        };
        $body = $int(substr($raw, 0, 32)) . $int(substr($raw, 32, 32));

        return "\x30" . chr(strlen($body)) . $body;
    }

    /** @param array<string, mixed> $key kid, x, y */
    private static function verify(string $data, string $signature, array $key): bool
    {
        if (!self::cryptoAvailable()) {
            return false;
        }
        $public = self::publicKey($key);
        if ($public === false) {
            return false;
        }
        try {
            return openssl_verify($data, self::derSignature($signature), $public, OPENSSL_ALGO_SHA256) === 1;
        } catch (Throwable) {
            return false;
        } finally {
            // A failed verification leaves an entry in OpenSSL's error queue; never let it leak into the app.
            while (openssl_error_string() !== false) {
            }
        }
    }

    /**
     * The OpenSSL public key for a policy key, or false when the coordinates are not a P-256 point.
     *
     * @param array<string, mixed> $key
     */
    private static function publicKey(array $key): mixed
    {
        $x = is_string($key['x'] ?? null) ? $key['x'] : '';
        $y = is_string($key['y'] ?? null) ? $key['y'] : '';
        $id = (is_string($key['kid'] ?? null) ? $key['kid'] : '') . ':' . $x . ':' . $y;
        if (array_key_exists($id, self::$keys)) {
            return self::$keys[$id];
        }
        $xb = self::fromBase64Url($x);
        $yb = self::fromBase64Url($y);
        $pk = false;
        if ($xb !== null && $yb !== null && strlen($xb) === 32 && strlen($yb) === 32) {
            $der = (string) hex2bin(self::P256_SPKI_PREFIX) . "\x04" . $xb . $yb;
            $pem = "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($der), 64, "\n") . "-----END PUBLIC KEY-----\n";
            try {
                $pk = @openssl_pkey_get_public($pem);
            } catch (Throwable) {
                $pk = false;
            }
        }
        if (count(self::$keys) > 64) {
            self::$keys = [];
        }
        self::$keys[$id] = $pk;

        return $pk;
    }

    /**
     * Parses and type-checks the claims (the same checks as the Node.js readClaims). Null when any claim has
     * the wrong type.
     *
     * @return array<string, mixed>|null
     */
    private static function readClaims(string $json): ?array
    {
        $c = json_decode($json);
        if (!$c instanceof stdClass) {
            return null;
        }
        foreach (['iss', 'tid', 'site', 'sid', 'cls', 'cat', 'uah', 'jti'] as $f) {
            if (property_exists($c, $f) && $c->$f !== null && !is_string($c->$f)) {
                return null;
            }
        }
        foreach (['v', 'iat', 'exp'] as $f) {
            if (property_exists($c, $f) && !self::isIntegerNumber($c->$f)) {
                return null;
            }
        }
        if (property_exists($c, 'hs') && !is_int($c->hs) && !is_float($c->hs)) {
            return null;
        }

        return [
            'version' => property_exists($c, 'v') ? (int) $c->v : 1,
            'issuer' => property_exists($c, 'iss') ? $c->iss : self::ISSUER,
            'tenant' => $c->tid ?? '',
            'site' => $c->site ?? '',
            'session' => $c->sid ?? '',
            'classification' => property_exists($c, 'cls') ? $c->cls : 'unknown',
            'humanScore' => property_exists($c, 'hs') ? $c->hs : 0,
            'category' => $c->cat ?? null,
            'userAgentHash' => $c->uah ?? '',
            'issuedAt' => property_exists($c, 'iat') ? (int) $c->iat : 0,
            'expiresAt' => property_exists($c, 'exp') ? (int) $c->exp : 0,
            'id' => $c->jti ?? '',
        ];
    }

    /** A JSON number with no fractional part (JavaScript's Number.isInteger()). */
    private static function isIntegerNumber(mixed $v): bool
    {
        return is_int($v) || (is_float($v) && is_finite($v) && floor($v) === $v);
    }

    /**
     * @param array<string, mixed>|null $claims
     * @return array{status: string, claims: array<string, mixed>|null}
     */
    private static function result(string $status, ?array $claims = null): array
    {
        return ['status' => $status, 'claims' => $claims];
    }
}
