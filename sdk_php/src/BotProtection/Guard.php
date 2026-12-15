<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

use Closure;

/**
 * Bot Protection for plain PHP and any framework's front controller:
 *
 *     $guard = ZipLogger\BotProtection\Guard::fromGlobals(['apiKey' => getenv('ZIPLOGGER_BOTPROTECT_KEY')]);
 *     if (!$guard->handle()) {
 *         exit; // the guard answered: a redirect to the verification page, the block page or a JSON error
 *     }
 *
 * handle() sends that response itself (status, headers, body) and returns false when the request must stop;
 * otherwise it adds its headers (diagnosticHeaders) and returns true.
 */
final class Guard
{
    private ?Outcome $outcome = null;
    private readonly Closure $emitter;

    /**
     * @param callable(Outcome): void|null $emitter replaces header()/echo (tests, or a framework's response object)
     */
    public function __construct(
        private readonly Protection $protection,
        private readonly ProtectedRequest $request,
        ?callable $emitter = null,
    ) {
        $this->emitter = Closure::fromCallable($emitter ?? [self::class, 'emit']);
    }

    /**
     * A guard for the current request ($_SERVER).
     *
     * @param Options|array<string, mixed> $options
     * @param callable(Outcome): void|null $emitter
     */
    public static function fromGlobals(Options|array $options, ?callable $emitter = null): self
    {
        return new self(new Protection(Options::from($options)->withDefaultKind('php')), ProtectedRequest::fromServer($_SERVER, $_POST, $_GET), $emitter);
    }

    /** Decides the request and sends the middleware's own response if there is one. True: carry on. */
    public function handle(): bool
    {
        $this->outcome = $this->protection->handle($this->request);
        ($this->emitter)($this->outcome);

        return !$this->outcome->stops();
    }

    /** The decision for this request (null before handle(), for always-allowed paths and without a policy). */
    public function decision(): ?Decision
    {
        return $this->outcome?->decision;
    }

    public function outcome(): ?Outcome
    {
        return $this->outcome;
    }

    public function protection(): Protection
    {
        return $this->protection;
    }

    /** The default emitter: header() and echo. */
    public static function emit(Outcome $outcome): void
    {
        if (!headers_sent()) {
            if ($outcome->status !== null) {
                http_response_code($outcome->status);
            }
            foreach ($outcome->headers as [$name, $value]) {
                header($name . ': ' . str_replace(["\r", "\n"], '', $value), strcasecmp($name, 'Set-Cookie') !== 0);
            }
        }
        if ($outcome->status !== null) {
            echo $outcome->body;
        }
    }
}
