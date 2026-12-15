// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/timing.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// InteractionTimingAnalyzer: features 23–27, the rhythm of actions, typing and scrolling.
//
// An ACTION is a press, the start of a typing burst, or the start of a scroll gesture. Activity is
// anything at all: a pointer move, a wheel tick, a key. A "silent" idle gap is a long pause between
// two actions with no activity inside it. That pattern is how an LLM-driven agent waits for its
// model (docs/AI-AGENT-DETECTION.md §13); a person who is thinking keeps moving.
// Only timing and lengths are read from keyboard input: never a key, never a value.
import { RunningStats, Ring, median } from './stats.js'
import { feature, unavailable } from './records.js'
import { SCORING_CONFIG } from './config.js'

const CHAR_KEYS = new Set(['char'])
const TYPING_KEYS = new Set(['char', 'backspace', 'enter'])

export class InteractionTimingAnalyzer {
  constructor(config = SCORING_CONFIG) {
    this.cfg = config.analysis
    this.reset()
  }

  reset() {
    this.actions = 0
    this.lastActionT = NaN
    this.firstActivityAfterAction = NaN
    this.actionIntervals = new RunningStats()
    this.longGaps = 0
    this.silentGaps = 0
    this.lastTypingT = NaN
    this.lastCharKeyT = NaN
    this.keyIntervals = new RunningStats()
    this.keyIntervalRing = new Ring(256)
    /** keydown times of character keys still held, oldest first (paired with keyups in order) */
    /** @type {number[]} */
    this.heldKeys = []
    this.keyHolds = new Ring(256)
    this.charKeydowns = 0
    this.insertedChars = 0
    this.lastScrollT = NaN
    this.wheel = new RunningStats()
    /** @type {Set<number>} */
    this.wheelValues = new Set()
    this.wheelLineMode = false
  }

  /** @param {import('./records.js').LabRecord} r */
  process(r) {
    switch (r.type) {
      case 'pointermove': this.activity(r.t); return null
      case 'pointerdown': return this.action(r.t, 'press')
      case 'keydown': {
        this.activity(r.t)
        if (r.key && CHAR_KEYS.has(r.key)) {
          this.charKeydowns++
          if (Number.isFinite(this.lastCharKeyT) && r.t - this.lastCharKeyT < this.cfg.typingBurstGapMs) {
            this.keyIntervals.push(r.t - this.lastCharKeyT)
            this.keyIntervalRing.push(r.t - this.lastCharKeyT)
          }
          this.lastCharKeyT = r.t
          this.heldKeys = this.heldKeys.filter((d) => r.t - d < 2000).slice(-7)
          this.heldKeys.push(r.t)
        }
        if (r.key && TYPING_KEYS.has(r.key)) return this.typing(r.t)
        return null
      }
      case 'keyup': {
        if (r.key && CHAR_KEYS.has(r.key) && this.heldKeys.length) {
          const down = /** @type {number} */ (this.heldKeys.shift())
          if (r.t >= down) this.keyHolds.push(r.t - down)
        }
        return null
      }
      case 'input': {
        // Lengths only. insertFromPaste/drop are excluded: pasting is legitimate and has no keydowns.
        if ((r.inputType === 'insertText' || r.inputType === 'insertCompositionText' || r.inputType === 'insertReplacementText') && (r.dataLength ?? -1) > 0)
          this.insertedChars += r.dataLength ?? 0
        return this.typing(r.t)
      }
      case 'wheel': {
        const note = this.scroll(r.t)
        this.activity(r.t)
        const v = Math.abs(r.dy ?? 0) || Math.abs(r.dx ?? 0)
        if (v > 0) {
          this.wheel.push(v)
          if (this.wheelValues.size < 64) this.wheelValues.add(Math.round(v * 100) / 100)
          if (r.deltaMode === 1 || r.deltaMode === 2) this.wheelLineMode = true
        }
        return note
      }
      case 'scroll': return this.scroll(r.t)
      default: return null
    }
  }

  /** @param {number} t */
  activity(t) {
    if (Number.isFinite(this.lastActionT) && !Number.isFinite(this.firstActivityAfterAction) && t >= this.lastActionT + 300)
      this.firstActivityAfterAction = t
  }

  /** @param {number} t @param {string} kind */
  action(t, kind) {
    let note = kind
    if (Number.isFinite(this.lastActionT)) {
      const gap = t - this.lastActionT
      if (gap > 0 && gap <= this.cfg.actionIntervalMaxMs) this.actionIntervals.push(gap)
      if (gap >= this.cfg.idleGapMs) {
        this.longGaps++
        // Silent: nothing happened from 300 ms after the previous action until 600 ms before this
        // one. The 600 ms leaves room for a teleport's single move just before its click.
        const silent = !Number.isFinite(this.firstActivityAfterAction) || this.firstActivityAfterAction > t - 600
        if (silent) { this.silentGaps++; note += `, silent ${(gap / 1000).toFixed(1)} s gap` }
        else note += `, ${(gap / 1000).toFixed(1)} s gap`
      }
    }
    this.actions++
    this.lastActionT = t
    this.firstActivityAfterAction = NaN
    return note
  }

  /** @param {number} t */
  typing(t) {
    const start = !Number.isFinite(this.lastTypingT) || t - this.lastTypingT > 1000
    this.lastTypingT = t
    return start ? this.action(t, 'typing') : null
  }

  /** @param {number} t */
  scroll(t) {
    const start = !Number.isFinite(this.lastScrollT) || t - this.lastScrollT > this.cfg.scrollGestureGapMs
    this.lastScrollT = t
    return start ? this.action(t, 'scroll') : null
  }

  /** A notched wheel sends the same delta (or whole multiples of it) by design. */
  get notchedWheel() {
    if (this.wheelLineMode) return true
    const vals = [...this.wheelValues]
    if (vals.length < 1 || this.wheel.n < 3) return false
    const base = Math.min(...vals)
    return base >= 40 && vals.every((v) => Math.abs(v / base - Math.round(v / base)) < 0.01)
  }

  features() {
    const notched = this.notchedWheel
    return [
      feature('action_interval_variance', this.actionIntervals.cv, this.actionIntervals.n, { note: `${this.actions} actions` }),
      feature('idle_gap_count', this.silentGaps, this.longGaps, {
        scoreValue: this.longGaps ? this.silentGaps / this.longGaps : NaN,
        note: `${this.silentGaps} silent of ${this.longGaps} long pauses`,
      }),
      feature('typing_cadence_variance', this.keyIntervals.cv, this.keyIntervals.n),
      feature('typing_speed', this.keyIntervalRing.length ? median(this.keyIntervalRing.toArray()) : NaN, this.keyIntervalRing.length),
      feature('key_hold_time', this.keyHolds.length ? median(this.keyHolds.toArray()) : NaN, this.keyHolds.length),
      this.insertedChars
        ? feature('keyboard_event_coverage', this.charKeydowns / this.insertedChars, this.insertedChars, { note: `${this.charKeydowns} keydowns, ${this.insertedChars} chars` })
        : unavailable('keyboard_event_coverage', 'No typed characters yet'),
      notched
        ? unavailable('scroll_delta_variance', 'Notched mouse wheel: identical deltas are normal, not scored', this.wheel.n)
        : feature('scroll_delta_variance', this.wheel.cv, this.wheel.n),
    ]
  }
}
