import type { ZipLoggerBrowser } from './index'

export interface ActorVerdict {
  classification: 'human' | 'bot' | 'unknown'
  /** 0..1: how sure ZipLogger is of the classification. */
  confidence: number
  /** 0..1 behavioural human score (the robot score is 1 − this). */
  humanScore: number
  /** pending | observing | verified | inconclusive | declared */
  status: string
  category: string | null
  /** 0..100: how much evidence the verdict rests on. */
  dataQuality: number
}

export interface ActorDetectorOptions {
  /** Default true. */
  enabled?: boolean
  /** First report after this many ms (default 4000); the server paces the rest. */
  firstReportMs?: number
  minReportMs?: number
  maxReportMs?: number
  /** Stop measuring a page after this long when nothing was decided (default 5 minutes). */
  maxObserveMs?: number
  /** Keep the verification token in a first-party cookie for server middleware (default true). */
  cookie?: boolean
  cookieName?: string
  /** Path prefixes or patterns where the detector never runs. */
  excludePaths?: (string | RegExp)[]
  /** Presses, keys and input inside matching elements are not measured. Default '[data-zl-no-track],[data-lab-ignore]'. */
  ignoreSelector?: string
  onVerdict?: (verdict: ActorVerdict) => void
  /**
   * When Bot Protection refuses a request this page made (fetch or XMLHttpRequest), show a popup with a "verify" button
   * (default true). Its look and texts are set in ZipLogger: Bot Protection → Block page.
   */
  blockPopup?: boolean
  /** Called for every refused request. Return false to keep the popup from opening this time. */
  onBlocked?: (block: ActorBlock) => boolean | void
  /** Called right before the visitor leaves for the verification page. */
  onVerify?: () => void
  /** Where the detector runs, reported with each measurement: 'web' (default) or an integration's name such as 'wordpress'. */
  platform?: string
  /** Overrides the client name and version sent with each report, e.g. 'wordpress/1.3.0'. */
  sdk?: string
}

export interface ActorBlock {
  code: 'automated_traffic_blocked' | 'bot_verification_required'
  /** Method of the refused request, upper case. */
  method: string
}

export interface ActorDetector {
  verdict(): ActorVerdict | null
  /** The current verification token (Bot Protection on and visitor verified), or null. */
  token(): string | null
  /** X-ZipLogger-Verification and X-ZipLogger-Session for your own API calls. */
  headers(): Record<string, string>
  onVerdict(listener: (verdict: ActorVerdict) => void): () => void
  /** Sends the visitor to the verification page and back to this one. False when the site is not known yet. */
  verify(): boolean
  /** Opens the block popup yourself, for a refusal the detector cannot see (a blocked page load). */
  showBlocked(): void
  stop(): void
}

export declare const ACTOR_SDK_VERSION: string
export declare function attachActorDetector(client: ZipLoggerBrowser, options?: ActorDetectorOptions): ActorDetector
export declare function isExcluded(path: string, rules: (string | RegExp)[]): boolean
