// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/session.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// BehaviorSession: one lab session. Routes collector records to the analyzers, keeps the counters,
// the live event feed and the trust bookkeeping, and produces the snapshot the dashboard renders.
//
// Real and simulated input never mix. A session is either LIVE (only isTrusted = true input is
// analysed; script-generated events are counted apart as a signal of their own) or SIMULATION
// (only the simulator's isTrusted = false events are analysed, under the profile's name; real
// hardware input arriving meanwhile is ignored and counted). Switching mode starts a new session.
import { Ring } from './stats.js'
import { distance } from './records.js'
import { SCORING_CONFIG } from './config.js'
import { PointerMovementAnalyzer } from './movement.js'
import { MotorBehaviorAnalyzer } from './motor.js'
import { ClickBehaviorAnalyzer } from './clicks.js'
import { InteractionTimingAnalyzer } from './timing.js'
import { BehaviorScoringEngine } from './scoring.js'

const FEED_SIZE = 50
const POINTER_TYPES = new Set(['pointermove', 'pointerdown', 'pointerup', 'pointerenter', 'pointerleave', 'pointercancel'])
const INPUT_TYPES = new Set(['pointermove', 'pointerdown', 'pointerup', 'click', 'dblclick', 'contextmenu', 'keydown', 'keyup', 'input', 'paste', 'wheel'])

/**
 * @typedef {object} FeedEntry
 * @property {number} t
 * @property {string} type
 * @property {string} [pointerType]
 * @property {number} [distance]
 * @property {number} [count]     consecutive moves folded into one row
 * @property {string} [note]
 * @property {boolean} trusted
 * @property {boolean} [ignored] counted but not analysed (wrong trust for the mode)
 */

export class BehaviorSession {
  /**
   * @param {{ mode?: 'live'|'simulation', profile?: string|null, config?: typeof SCORING_CONFIG, now?: () => number, wallClock?: () => number }} [options]
   */
  constructor(options = {}) {
    this.config = options.config ?? SCORING_CONFIG
    this.now = options.now ?? (() => performance.now())
    this.wallClock = options.wallClock ?? (() => Date.now())
    this.engine = new BehaviorScoringEngine(this.config)
    this.movement = new PointerMovementAnalyzer(this.config)
    this.motor = new MotorBehaviorAnalyzer(this.config)
    this.clicks = new ClickBehaviorAnalyzer(this.config)
    this.timing = new InteractionTimingAnalyzer(this.config)
    this.startT = 0
    this.reset(options.mode ?? 'live', options.profile ?? null)
  }

  /** Start over, optionally in another mode. @param {'live'|'simulation'} [mode] @param {string|null} [profile] */
  reset(mode = this.mode, profile = mode === 'simulation' ? this.profile : null) {
    this.mode = mode
    this.profile = mode === 'simulation' ? profile : null
    this.id = `lab_${this.wallClock().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    this.startedAtWall = this.wallClock()
    this.startT = this.now()
    this.firstEventT = NaN
    this.lastEventT = NaN
    this.movement.reset(); this.motor.reset(); this.clicks.reset(); this.timing.reset()
    this.counts = { pointer: 0, moves: 0, clicks: 0, presses: 0, keyboard: 0, scroll: 0, wheel: 0, input: 0, focus: 0, other: 0 }
    /** @type {Record<string, number>} */
    this.pointerTypes = {}
    this.trust = { trustedInput: 0, untrustedInput: 0, ignored: 0 }
    this.path = new Ring(this.config.analysis.recentPathCapacity)
    this.lastPressT = -Infinity
    this.feed = new Ring(FEED_SIZE)
    this.wheelFractional = 0
    this.wheelEvents = 0
    /** @type {FeedEntry|null} */
    this.openMoveRow = null
  }

  /** @param {import('./records.js').LabRecord} r */
  process(r) {
    if (INPUT_TYPES.has(r.type)) {
      if (r.trusted) this.trust.trustedInput++; else this.trust.untrustedInput++
    }
    const wanted = this.mode === 'simulation' ? !r.trusted : r.trusted
    // focus/blur/visibility/scroll are dispatched by the browser either way; keep them in both modes.
    const neutral = r.type === 'focus' || r.type === 'blur' || r.type === 'visibilitychange' || r.type === 'scroll'
    if (!wanted && !neutral) {
      this.trust.ignored++
      if (r.type !== 'pointermove') this.addFeed({ t: r.t, type: r.type, pointerType: r.pointerType, trusted: r.trusted, ignored: true,
        note: this.mode === 'simulation' ? 'real input ignored during simulation' : 'script-generated: kept out of the features' })
      return
    }
    if (!Number.isFinite(this.firstEventT)) this.firstEventT = r.t
    this.lastEventT = r.t
    this.count(r)
    const notes = []
    const add = (/** @type {string|null|undefined} */ n) => { if (n) notes.push(n) }

    if (r.type === 'pointermove') {
      const prev = this.path.length ? this.path.items[(this.path.start + this.path.length - 1) % this.path.length] : null
      const step = prev && r.t - prev.t <= this.config.analysis.sequenceGapMs ? distance(prev, { x: r.x ?? 0, y: r.y ?? 0 }) : 0
      this.path.push({ x: r.x ?? 0, y: r.y ?? 0, t: r.t })
      add(this.movement.process(r)); add(this.motor.process(r)); this.clicks.onMove(r); this.timing.process(r)
      this.foldMove(r, step, notes)
      return
    }
    if (r.type === 'pointerdown') {
      add(this.movement.process(r))
      const recent = this.path.toArray().filter((q) => q.t >= r.t - this.config.analysis.recentPathMs)
      add(this.clicks.onPress(r, recent))
      add(this.motor.onPress(r, recent, this.lastPressT))
      this.lastPressT = r.t
      add(this.timing.process(r))
    } else if (r.type === 'pointerup') this.clicks.onRelease(r)
    else if (r.type === 'pointerleave' || r.type === 'pointercancel') add(this.movement.process(r))
    else add(this.timing.process(r))
    this.closeMoveRow()
    this.addFeed({ t: r.t, type: r.type, pointerType: r.pointerType, trusted: r.trusted, note: notes.join(' · ') || undefined })
  }

  /** @param {import('./records.js').LabRecord} r */
  count(r) {
    const c = this.counts
    if (POINTER_TYPES.has(r.type)) {
      c.pointer++
      if (r.pointerType) this.pointerTypes[r.pointerType] = (this.pointerTypes[r.pointerType] ?? 0) + 1
    }
    if (r.type === 'pointermove') c.moves++
    else if (r.type === 'pointerdown') c.presses++
    else if (r.type === 'click' || r.type === 'dblclick' || r.type === 'contextmenu') c.clicks++
    else if (r.type === 'keydown' || r.type === 'keyup') c.keyboard++
    else if (r.type === 'wheel') {
      c.wheel++; c.scroll++; this.wheelEvents++
      if (r.deltaMode === 0 && ((r.dy ?? 0) % 1 !== 0 || Math.abs(r.dy ?? 0) < 40)) this.wheelFractional++
    } else if (r.type === 'scroll') c.scroll++
    else if (r.type === 'input' || r.type === 'paste') c.input++
    else if (r.type === 'focus' || r.type === 'blur' || r.type === 'visibilitychange') c.focus++
    else c.other++
  }

  /** Consecutive moves become one feed row, so the feed shows events rather than a wall of moves. */
  foldMove(r, step, notes) {
    const row = this.openMoveRow
    if (row && r.t - row.t < 1000) {
      row.count = (row.count ?? 1) + 1
      row.distance = (row.distance ?? 0) + step
      if (notes.length) row.note = [...new Set([...(row.note ? row.note.split(' · ') : []), ...notes.filter((n) => !n.startsWith('+'))])].join(' · ') || undefined
      return
    }
    this.openMoveRow = { t: r.t, type: 'pointermove', pointerType: r.pointerType, trusted: r.trusted, count: 1, distance: step,
      note: notes.filter((n) => !n.startsWith('+')).join(' · ') || undefined }
    this.addFeed(this.openMoveRow)
  }

  closeMoveRow() { this.openMoveRow = null }

  /** @param {FeedEntry} e */
  addFeed(e) { this.feed.push(e) }

  /** The pointer type with the most events; trackpads report "mouse", so it is flagged separately. */
  get dominantPointerType() {
    let best = 'mouse', n = -1
    for (const [k, v] of Object.entries(this.pointerTypes)) if (v > n) { best = k; n = v }
    return best
  }

  get trackpadLikely() { return this.wheelEvents >= 10 && this.wheelFractional / this.wheelEvents > 0.5 }

  /** Everything the dashboard and the exporter need, computed now. */
  snapshot() {
    const now = this.now()
    this.clicks.closePost(now)
    const pointerType = this.dominantPointerType
    const values = [
      ...this.movement.features(pointerType),
      ...this.motor.features(pointerType),
      ...this.clicks.features(),
      ...this.timing.features(),
    ]
    const seconds = Number.isFinite(this.firstEventT) ? (this.lastEventT - this.firstEventT) / 1000 : 0
    const inputEvents = this.trust.trustedInput + this.trust.untrustedInput
    const score = this.engine.score(values, {
      pointerType,
      counts: { moves: this.counts.moves, clicks: this.counts.presses, actions: this.timing.actions, seconds },
      sampleHz: this.motor.sampleHz,
      untrustedShare: inputEvents ? this.trust.untrustedInput / inputEvents : 0,
      inputEvents,
      mode: this.mode,
    })
    const totalDistance = this.movement.totalDistance
    return {
      id: this.id,
      mode: this.mode,
      profile: this.profile,
      startedAtWall: this.startedAtWall,
      startT: this.startT,
      durationMs: now - this.startT,
      pointerType,
      pointerTypes: { ...this.pointerTypes },
      trackpadLikely: this.trackpadLikely,
      sampling: { sampleHz: this.motor.sampleHz },
      trust: { ...this.trust, untrustedShare: inputEvents ? this.trust.untrustedInput / inputEvents : 0 },
      stats: {
        durationMs: now - this.startT,
        pointerEvents: this.counts.pointer,
        moves: this.counts.moves,
        presses: this.counts.presses,
        clicks: this.counts.clicks,
        keyboardEvents: this.counts.keyboard,
        scrollEvents: this.counts.scroll,
        inputEvents: this.counts.input,
        totalDistance,
        averageSpeed: this.movement.movingMs > 0 ? (totalDistance / this.movement.movingMs) * 1000 : NaN,
        movementSequences: this.movement.sequences + (this.movement.seq ? 1 : 0),
        meaningfulMovements: this.movement.steps,
        featuresAvailable: score.features.filter((f) => f.available).length,
        actions: this.timing.actions,
        teleportPresses: this.clicks.teleports,
        activeSeconds: seconds,
      },
      score,
      feed: this.feed.toArray().reverse(),
    }
  }
}
