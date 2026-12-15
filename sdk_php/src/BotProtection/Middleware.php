<?php

declare(strict_types=1);

namespace ZipLogger\BotProtection;

use Psr\Http\Message\ResponseFactoryInterface;
use Psr\Http\Message\ResponseInterface;
use Psr\Http\Message\ServerRequestInterface;
use Psr\Http\Message\StreamFactoryInterface;
use Psr\Http\Server\MiddlewareInterface;
use Psr\Http\Server\RequestHandlerInterface;

/**
 * PSR-15 Bot Protection middleware (Slim, Mezzio, Laminas, any PSR-15 pipeline). Needs
 * psr/http-server-middleware and a PSR-17 factory (nyholm/psr7, guzzlehttp/psr7, slim/psr7, laminas-diactoros).
 *
 * The decision is passed on as the request attribute `zipLoggerProtection` (a Decision, or absent when no
 * decision was made).
 */
final class Middleware implements MiddlewareInterface
{
    public const ATTRIBUTE = 'zipLoggerProtection';

    private readonly Protection $protection;

    /** @param Options|array<string, mixed> $options */
    public function __construct(
        Options|array $options,
        private readonly ResponseFactoryInterface $responseFactory,
        private readonly StreamFactoryInterface $streamFactory,
    ) {
        $this->protection = new Protection(Options::from($options)->withDefaultKind('php-psr15'));
    }

    public function protection(): Protection
    {
        return $this->protection;
    }

    public function process(ServerRequestInterface $request, RequestHandlerInterface $handler): ResponseInterface
    {
        $outcome = $this->protection->handle(self::toProtectedRequest($request));
        if ($outcome->stops()) {
            $response = $this->responseFactory->createResponse((int) $outcome->status);
            foreach ($outcome->headers as [$name, $value]) {
                $response = $response->withAddedHeader($name, $value);
            }

            return $response->withBody($this->streamFactory->createStream($outcome->body));
        }
        if ($outcome->decision !== null) {
            $request = $request->withAttribute(self::ATTRIBUTE, $outcome->decision);
        }
        $response = $handler->handle($request);
        foreach ($outcome->headers as [$name, $value]) {
            $response = $response->withHeader($name, $value);
        }

        return $response;
    }

    public static function toProtectedRequest(ServerRequestInterface $request): ProtectedRequest
    {
        $headers = [];
        foreach (array_keys($request->getHeaders()) as $name) {
            $headers[(string) $name] = $request->getHeaderLine((string) $name);
        }
        $server = $request->getServerParams();
        $https = strtolower((string) ($server['HTTPS'] ?? ''));
        $secure = strtolower($request->getUri()->getScheme()) === 'https' || ($https !== '' && $https !== 'off');
        $remote = $server['REMOTE_ADDR'] ?? null;
        $target = ProtectedRequest::originForm($request->getRequestTarget());

        return new ProtectedRequest(
            $request->getMethod(),
            $target,
            $headers,
            is_string($remote) && $remote !== '' ? $remote : null,
            $secure,
            ProtectedRequest::routedPaths($target, $server),
            ProtectedRequest::methodFields($request->getParsedBody(), $request->getQueryParams()),
        );
    }
}
