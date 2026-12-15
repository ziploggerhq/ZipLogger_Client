// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/report.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// The actor report: what a page sends to ZipLogger (POST /ingest/v1/actor from the browser SDK,
// POST /bot/v1/verify from the hosted verification page) for the server to score.
//
// Only aggregates leave the page: feature values, counters and a few coarse browser facts. No
// coordinates, no keys, no typed text, no form values, no element content, no query string.
// The server re-scores the features with its own copy of the rules (detection-rules.json) and never
// trusts a score, a classification or an "actor.type" the page claims.

/** Report format the server understands. */
export const REPORT_SDK = 'zl-actor/1'

/** @param {number} n */
const num = (n) => (Number.isFinite(n) ? n : null)

/** The page address without query string or fragment (they may carry personal data or tokens). */
export function pageUrl(loc = typeof location !== 'undefined' ? location : null) {
  if (!loc) return null
  return `${loc.origin}${loc.pathname}`.slice(0, 512)
}

/** Coarse browser facts: automation flags and, for bots only, part of a salted identity. Nothing unique on its own. */
export function environment(nav = typeof navigator !== 'undefined' ? navigator : null, win = typeof window !== 'undefined' ? window : null) {
  if (!nav) return null
  let timezone = null
  try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null } catch { timezone = null }
  return {
    webdriver: nav.webdriver === true,
    languages: Array.isArray(nav.languages) ? nav.languages.length : null,
    hardwareConcurrency: Number.isFinite(nav.hardwareConcurrency) ? nav.hardwareConcurrency : null,
    platform: typeof nav.platform === 'string' ? nav.platform.slice(0, 32) : null,
    timezone: timezone ? timezone.slice(0, 64) : null,
    screen: win && win.screen ? `${win.screen.width}x${win.screen.height}` : null,
    touchPoints: Number.isFinite(nav.maxTouchPoints) ? nav.maxTouchPoints : null,
  }
}

/**
 * Builds the report from a BehaviorSession snapshot.
 * @param {ReturnType<import('./session.js').BehaviorSession['snapshot']>} snap
 * @param {{ sessionId: string, anonymousId?: string|null, sequence: number, final?: boolean, nonce?: string|null,
 *           url?: string|null, returnUrl?: string|null, sdk?: string, platform?: string, env?: object|null }} ctx
 */
export function buildReport(snap, ctx) {
  const s = snap.stats
  return {
    sessionId: ctx.sessionId,
    anonymousId: ctx.anonymousId ?? null,
    url: ctx.url ?? pageUrl(),
    sequence: ctx.sequence,
    final: !!ctx.final,
    nonce: ctx.nonce ?? null,
    pointerType: snap.pointerType,
    sampleHz: num(snap.sampling?.sampleHz),
    counts: {
      moves: s.moves,
      presses: s.presses,
      clicks: s.clicks,
      keyboard: s.keyboardEvents,
      scroll: s.scrollEvents,
      actions: s.actions,
      seconds: num(s.activeSeconds) ?? 0,
      movementSequences: s.movementSequences,
      teleportPresses: s.teleportPresses,
      inputEvents: snap.trust.trustedInput + snap.trust.untrustedInput,
      untrustedInput: snap.trust.untrustedInput,
    },
    features: snap.score.features.map((f) => ({
      key: f.key,
      value: num(f.value),
      scoreValue: num(f.scoreValue),
      samples: f.samples,
      available: !!f.available,
      reason: f.reason ?? null,
    })),
    environment: ctx.env === undefined ? environment() : ctx.env,
    sdk: ctx.sdk ?? REPORT_SDK,
    // Where the detector runs: web (any site), wordpress (the ZipLogger plugin) or verify (the hosted page).
    platform: ctx.platform ?? 'web',
    return: ctx.returnUrl ?? null,
  }
}
