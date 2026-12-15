// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/movement.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// PointerMovementAnalyzer: features 1–10, the geometry and dynamics of pointer movement.
//
// Movement is cut into SEQUENCES: consecutive pointermove samples less than `sequenceGapMs` apart.
// A press, a pointerleave or a longer pause ends one.
//
// Speed is measured over short WINDOWS (`velocityWindowMs`), not per sample. Per-sample speed is
// dominated by noise that has nothing to do with the hand: at 1000 Hz a step is 0–3 whole pixels
// in 1 ms, and a timer-driven script's 16 ms frames jitter by a few ms. Both would make a
// constant-speed path look variable. Acceleration and jerk are the changes between consecutive
// windows. All three are ROBUST spreads (median absolute deviation) over the most recent windows,
// divided by the median speed: dimensionless, comparable across mice, DPI settings and zoom levels,
// and not thrown by the rare stall where the page's main thread delays one event by 30 ms.
import { RunningStats, Ring, angleDiff, median, robustStd } from './stats.js'
import { feature, unavailable, distance } from './records.js'
import { SCORING_CONFIG } from './config.js'

export class PointerMovementAnalyzer {
  constructor(config = SCORING_CONFIG) {
    this.cfg = config.analysis
    this.totalDistance = 0
    this.movingMs = 0
    this.reset()
  }

  reset() {
    this.totalDistance = 0
    this.movingMs = 0
    this.speed = new RunningStats()      // px/ms per step
    this.dSpeed = new RunningStats()     // change of speed per step
    this.d2Speed = new RunningStats()    // change of that change (jerk proxy)
    // The most recent windows, for the robust spreads: bounded, so memory stays constant.
    this.recentSpeed = new Ring(this.cfg.recentWindowCapacity)
    this.recentDSpeed = new Ring(this.cfg.recentWindowCapacity)
    this.recentD2Speed = new Ring(this.cfg.recentWindowCapacity)
    this.turn = new RunningStats()       // |turning angle| per step, radians
    this.seqDuration = new RunningStats()
    this.straightRatio = new RunningStats()
    this.sequences = 0
    this.directionChanges = 0
    this.angledSteps = 0
    this.microCorrections = 0
    this.steps = 0
    this.seq = null
  }

  /** @param {import('./records.js').LabRecord} r */
  process(r) {
    if (r.type === 'pointermove') return this.move(r)
    if (r.type === 'pointerdown' || r.type === 'pointerleave' || r.type === 'pointercancel') this.endSequence()
    return null
  }

  /** @param {import('./records.js').LabRecord} r */
  move(r) {
    const p = { x: r.x ?? 0, y: r.y ?? 0, t: r.t }
    const s = this.seq
    if (!s || p.t - s.last.t > this.cfg.sequenceGapMs) {
      this.endSequence()
      this.seq = { start: p, last: p, path: 0, samples: 1, v: NaN, dv: NaN, angle: NaN, winD: 0, winT: 0 }
      return null
    }
    const d = distance(s.last, p)
    const dt = p.t - s.last.t
    s.samples++
    s.path += d
    this.totalDistance += d
    if (d > 0) this.steps++
    if (dt > 0) {
      this.movingMs += dt
      s.winD += d
      s.winT += dt
      if (s.winT >= this.cfg.velocityWindowMs) {
        const v = s.winD / s.winT
        s.winD = 0
        s.winT = 0
        this.speed.push(v)
        this.recentSpeed.push(v)
        if (Number.isFinite(s.v)) {
          const dv = v - s.v
          this.dSpeed.push(dv)
          this.recentDSpeed.push(dv)
          if (Number.isFinite(s.dv)) { this.d2Speed.push(dv - s.dv); this.recentD2Speed.push(dv - s.dv) }
          s.dv = dv
        }
        s.v = v
      }
    }
    if (d >= 1) {
      const angle = Math.atan2(p.y - s.last.y, p.x - s.last.x)
      if (Number.isFinite(s.angle)) {
        const turn = angleDiff(angle, s.angle)
        this.turn.push(turn)
        this.angledSteps++
        if (turn > this.cfg.directionChangeRad) this.directionChanges++
        // A short reversing step after real travel: the small fix at the end of a reach.
        if (turn > Math.PI / 2 && d <= this.cfg.correctionMaxStepPx && s.path >= this.cfg.correctionMinTravelPx) this.microCorrections++
      }
      s.angle = angle
    }
    s.last = p
    return d > 0 ? `+${d.toFixed(1)} px` : null
  }

  endSequence() {
    const s = this.seq
    if (!s) return
    this.sequences++
    this.seqDuration.push(s.last.t - s.start.t)
    if (s.path >= this.cfg.straightMinPathPx) this.straightRatio.push(Math.min(1, distance(s.start, s.last) / s.path))
    this.seq = null
  }

  /** @param {string} pointerType */
  features(pointerType) {
    const medSpeed = median(this.recentSpeed.toArray())
    const rel = (/** @type {Ring} */ ring) => (ring.length >= 2 && medSpeed > 1e-9 ? robustStd(ring.toArray()) / medSpeed : NaN)
    // The open sequence counts too, so the numbers move while the pointer is still moving.
    const open = this.seq
    const seqN = this.sequences + (open ? 1 : 0)
    const seqMean = open ? (this.seqDuration.mean * this.sequences + (open.last.t - open.start.t)) / Math.max(1, seqN) : this.seqDuration.mean
    const touch = pointerType === 'touch' ? 'Touch moves only while the finger is down; mouse thresholds do not apply' : undefined
    return [
      feature('movement_distance', this.totalDistance, this.steps),
      feature('movement_duration', seqN ? seqMean : NaN, seqN, { reason: touch }),
      feature('average_velocity', this.movingMs > 0 ? (this.totalDistance / this.movingMs) * 1000 : NaN, this.speed.n, { reason: touch }),
      feature('velocity_variance', rel(this.recentSpeed), this.speed.n, { reason: touch }),
      feature('acceleration_variance', rel(this.recentDSpeed), this.dSpeed.n, { reason: touch }),
      feature('jerk_variance', rel(this.recentD2Speed), this.d2Speed.n, { reason: touch }),
      feature('trajectory_smoothness', this.turn.n ? Math.exp(-this.turn.mean) : NaN, this.turn.n, { reason: touch }),
      feature('direction_changes', this.angledSteps ? (this.directionChanges / this.angledSteps) * 100 : NaN, this.angledSteps,
        { note: `${this.directionChanges} turns`, reason: touch }),
      feature('micro_corrections', seqN ? this.microCorrections / seqN : NaN, seqN, { note: `${this.microCorrections} total`, reason: touch }),
      this.straightRatio.n || !touch
        ? feature('straight_line_ratio', this.straightRatio.mean, this.straightRatio.n, { reason: touch })
        : unavailable('straight_line_ratio', touch),
    ]
  }
}
