import type { ZipLoggerBrowser } from './index.js'
export interface HeatmapOptions {
  /** Default false. */
  enabled?: boolean
  /** Default false. Nothing is listened to until consent is true. */
  hasConsent?: boolean
  /** Share of sessions recorded, 0..1, the same answer for a whole session. Default 0.25. Each click is one product event. */
  sampleRate?: number
  /** Clicks recorded per page of a visit. Default 30; maximum 200. */
  maxClicksPerPage?: number
  /** The page's name, e.g. /orders/:id. Default: the path, with numbers, UUIDs and long ids replaced by :id. */
  getRoute?: () => string
  /** Clicks inside elements matching this are never recorded, on top of what session replay masks and blocks. */
  ignoreSelector?: string
  /**
   * Mark a click on a button or link after which nothing at all happened for a second. A heuristic, default false:
   * something this page cannot see (a sound, a canvas, a copy to the clipboard) looks like nothing.
   */
  deadClicks?: boolean
}
export interface HeatmapController {
  setConsent(value: boolean): void
  stop(): void
  readonly state: 'stopped' | 'disabled' | 'no_consent' | 'not_sampled' | 'collecting'
  /** Clicks recorded since the page loaded. */
  readonly recorded: number
}
export declare function attachHeatmap(client: ZipLoggerBrowser, options?: HeatmapOptions): HeatmapController
/** Where an element is on the page, without its text, classes or other attributes. */
export declare function elementSelector(element: Element, document?: Document): string
export declare const PRIVATE_SELECTORS: readonly string[]
