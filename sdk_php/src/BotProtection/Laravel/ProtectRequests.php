<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection\Laravel;

use Closure;
use ZipLogger\BotProtection\Decision;
use ZipLogger\BotProtection\Options;
use ZipLogger\BotProtection\Outcome;
use ZipLogger\BotProtection\ProtectedRequest;
use ZipLogger\BotProtection\Protection;

/**
 * Laravel Bot Protection middleware. Register it globally and first, so its own responses never pass through
 * cookie encryption or sessions (bootstrap/app.php):
 *
 *     ->withMiddleware(function (Middleware $middleware) {
 *         $middleware->prepend(\ZipLogger\BotProtection\Laravel\ProtectRequests::class);
 *     })
 *
 * Options come from, in order: the constructor, ProtectRequests::configure([...]) (e.g. in a service provider),
 * config('services.ziplogger.bot_protection'), then the ZIPLOGGER_BOTPROTECT_KEY, ZIPLOGGER_ENDPOINT and
 * ZIPLOGGER_BOTPROTECT_CACHE environment variables.
 *
 * The policy refresh and the report run in terminate(), after the response was sent. The decision is
 * available as `$request->attributes->get('zipLoggerProtection')`.
 *
 * Illuminate and Symfony HttpFoundation classes are used at runtime only; this package does not require them.
 */
final class ProtectRequests
{
    public const ATTRIBUTE = 'zipLoggerProtection';

    /** @var Options|array<string, mixed>|null */
    private static Options|array|null $configured = null;

    private ?Protection $protection = null;

    /** @param Options|array<string, mixed>|null $options */
    public function __construct(private readonly Options|array|null $options = null)
    {
    }

    /** @param Options|array<string, mixed>|null $options used by every instance the container builds */
    public static function configure(Options|array|null $options): void
    {
        self::$configured = $options;
    }

    public function protection(): Protection
    {
        return $this->protection ??= new Protection(
            Options::from($this->options ?? self::$configured ?? self::fromEnvironment())->withDefaultKind('php-laravel'),
            Protection::DEFER_CALLER,
        );
    }

    /**
     * @param \Illuminate\Http\Request|\Symfony\Component\HttpFoundation\Request $request
     * @return mixed the response
     */
    public function handle($request, Closure $next)
    {
        $outcome = $this->protection()->handle(self::toProtectedRequest($request));
        if ($outcome->stops()) {
            return self::toResponse($outcome);
        }
        if ($outcome->decision instanceof Decision) {
            $request->attributes->set(self::ATTRIBUTE, $outcome->decision);
        }
        $response = $next($request);
        if ($outcome->headers !== [] && is_object($response) && isset($response->headers) && is_object($response->headers)) {
            foreach ($outcome->headers as [$name, $value]) {
                $response->headers->set($name, $value);
            }
        }

        return $response;
    }

    /** Runs after the response was sent: refresh the policy and send the report when they are due. */
    public function terminate($request, $response): void
    {
        $this->protection()->afterResponse();
    }

    /** @param \Symfony\Component\HttpFoundation\Request $request */
    public static function toProtectedRequest($request): ProtectedRequest
    {
        // The raw server values, not getClientIp()/isSecure()/getMethod(): the trustProxy option decides about
        // proxies, and a _method override must not turn a POST into something a rule does not cover. The method it
        // asks for is judged as well, so it cannot hide a PUT or DELETE behind a POST either.
        return ProtectedRequest::fromServer($request->server->all(), $request->request->all(), $request->query->all());
    }

    /** @return \Symfony\Component\HttpFoundation\Response */
    public static function toResponse(Outcome $outcome)
    {
        $headers = [];
        foreach ($outcome->headers as [$name, $value]) {
            $headers[$name] = $value;
        }
        $class = class_exists(\Illuminate\Http\Response::class) ? \Illuminate\Http\Response::class : \Symfony\Component\HttpFoundation\Response::class;

        return new $class($outcome->body, (int) $outcome->status, $headers);
    }

    /** @return array<string, mixed> */
    private static function fromEnvironment(): array
    {
        if (function_exists('config')) {
            try {
                $configured = config('services.ziplogger.bot_protection');
                if (is_array($configured) && $configured !== []) {
                    return $configured;
                }
            } catch (\Throwable) {
                // No application container (tests, scripts): fall through to the environment.
            }
        }
        $options = ['apiKey' => self::env('ZIPLOGGER_BOTPROTECT_KEY')];
        $endpoint = self::env('ZIPLOGGER_ENDPOINT');
        if ($endpoint !== null) {
            $options['endpoint'] = $endpoint;
        }
        $cache = self::env('ZIPLOGGER_BOTPROTECT_CACHE');
        if ($cache !== null) {
            $options['policyCachePath'] = $cache;
        }

        return $options;
    }

    private static function env(string $name): ?string
    {
        $v = $_ENV[$name] ?? $_SERVER[$name] ?? getenv($name);

        return is_string($v) && $v !== '' ? $v : null;
    }
}
