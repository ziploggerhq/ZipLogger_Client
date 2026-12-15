import type { IncomingMessage, ServerResponse } from 'node:http'

export type ProtectionAction = 'allow' | 'challenge' | 'block' | 'unavailable'
export type ProtectionOutcome = 'allowed' | 'blocked' | 'challenged' | 'would_block' | 'would_challenge' | 'unavailable'
export type TokenStatus = 'missing' | 'valid' | 'malformed' | 'bad_signature' | 'unknown_key' | 'expired' | 'not_yet_valid'
  | 'wrong_tenant' | 'wrong_site' | 'wrong_session' | 'wrong_browser' | 'revoked'

export interface PolicyRule {
  id: string
  name: string
  scope: 'website' | 'page' | 'api'
  patterns: string[]
  exclusions: string[]
  methods: string[]
  mode: 'disabled' | 'monitor' | 'enforce'
  humanThreshold: number
  botThreshold: number
  unknownPolicy: 'allow' | 'challenge' | 'block'
  failMode: 'open' | 'closed'
  allowCategories: string[]
  priority: number
  order: number
}

export interface ProtectionPolicy {
  format: number
  version: number
  tenant: string
  site: string
  enabled: boolean
  verifyUrl: string
  cookieName: string
  headerName: string
  tokenParam: string
  keys: { kid: string; x: string; y: string }[]
  revokedBefore?: string | null
  revokedTokenIds: string[]
  exclusions: string[]
  trustedAutomation: { name: string; secretHash?: string | null; cidrs: string[]; userAgentContains?: string | null }[]
  rules: PolicyRule[]
  blockPageHtml: string
  refreshSeconds: number
  reportSeconds: number
  unavailableAfterSeconds: number
}

export interface VerificationClaims {
  version: number
  issuer: string
  tenant: string
  site: string
  session: string
  classification: 'human' | 'bot' | 'unknown'
  humanScore: number
  category: string | null
  userAgentHash: string
  issuedAt: number
  expiresAt: number
  id: string
}

export interface ProtectionDecision {
  action: ProtectionAction
  intended: ProtectionAction
  rule: PolicyRule | null
  outcome: ProtectionOutcome
  reason: string
  tokenStatus: TokenStatus
  claims: VerificationClaims | null
  normalizedPath: string
}

export interface BotProtectionOptions {
  /** A workspace API key with the `botprotect` scope. Secret: server-side only. */
  apiKey: string
  /** ZipLogger base URL. Default https://app.ziplogger.ai. */
  endpoint?: string
  /** File for the last good policy, so a restart while ZipLogger is unreachable still enforces it. */
  policyCachePath?: string
  /** Before any policy was ever loaded: 'open' (default) serves everything, 'closed' answers 503. */
  failModeWithoutPolicy?: 'open' | 'closed'
  /** Never evaluated. Default /health, /healthz, /favicon.ico, /robots.txt. */
  alwaysAllowPaths?: string[]
  /** Verify crawlers by reverse + forward DNS. Default true. */
  verifyCrawlers?: boolean
  /** Adds `X-ZipLogger-Protection: outcome; reason`. For troubleshooting. */
  diagnosticHeaders?: boolean
  /** Read X-Forwarded-For / -Proto / -Host. Only behind a proxy you control. Default false. */
  /** false (default): socket address. true: one trusted proxy hop. n: n hops. X-Forwarded-For is read from the right. */
  trustProxy?: boolean | number
  /** Identifies this process in Protection Health. */
  instanceId?: string
  logger?: { warn(...args: unknown[]): void; error(...args: unknown[]): void }
}

export interface BotProtectionMiddleware {
  (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void): void
  /** Resolves after the first policy fetch (whether or not it succeeded). */
  readonly ready: Promise<void>
  readonly client: { policy: ProtectionPolicy | null; verificationAvailable: boolean; lastError: string | null; refresh(): Promise<void>; report(): Promise<void> }
  /** Stops polling and sends the last report. */
  close(): Promise<void>
}

/** Express / Connect / plain-http middleware enforcing the site's ZipLogger Bot Protection policy. */
export declare function botProtection(options: BotProtectionOptions): BotProtectionMiddleware

export declare function evaluate(policy: ProtectionPolicy, request: {
  method?: string; path: string; userAgent?: string | null; clientIp?: string | null; token?: string | null
  sessionId?: string | null; automationSecret?: string | null
}, nowMs: number, verificationAvailable?: boolean, verifiedCrawlerCategory?: string | null): ProtectionDecision

export declare function validateToken(token: string | null | undefined, policy: ProtectionPolicy, userAgent: string | null | undefined,
  sessionId: string | null | undefined, nowMs: number): { status: TokenStatus; claims: VerificationClaims | null }
export declare function normalizePath(path: string | null | undefined): string
export declare function matchesPattern(pattern: string, normalizedPath: string): boolean
export declare function identifyBot(userAgent: string | null | undefined): { name: string; category: string; verifyDomains: string[] } | null
export declare function hashUserAgent(userAgent: string | null | undefined): string
export declare function cidrContains(cidr: string, ip: string): boolean
