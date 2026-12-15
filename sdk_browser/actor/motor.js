// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/motor.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// MotorBehaviorAnalyzer: features 11–17, the small-scale motion a hand produces.
//
// Pointer events are NOT a tremor sensor. What reaches the page has been through the mouse's polling
// rate, the OS pointer acceleration, trackpad filtering, the device pixel ratio, browser zoom and
// event coalescing. So these features measure "small, irregular motion as the browser reports it",
// and the jitter features refuse to report anything when sampling is too sparse to mean much.
import { RunningStats, Ring, angleDiff, median, normalizedEntropy } from './stats.js'
import { feature, unavailable, distance } from './records.js'
import { SCORING_CONFIG } from './config.js'

const DIRECTION_BINS = 8
const SPEED_EDGES = [0.1, 0.5, 1.5] // px/ms; four speed bins

export class MotorBehaviorAnalyzer {
  constructor(config = SCORING_CONFIG) {
    this.cfg = config.analysis
    this.reset()
  }

  reset() {
    this.steps = 0
    this.microSteps = 0
    this.intervals = new Ring(256)       // recent move-to-move intervals, for the sampling rate
    this.jitter = new RunningStats()     // sizes of small, slow steps
    this.slowMs = 0
    this.slowSteps = 0
    this.stationaryEpisodes = 0
    this.restGaps = 0
    this.anchor = null
    this.histogram = new Array(DIRECTION_BINS * (SPEED_EDGES.length + 1)).fill(0)
    this.histogramSteps = 0
    this.overshootClicks = 0
    this.overshoots = 0
    this.endpointClicks = 0
    this.endpointCorrections = 0
    this.prev = null
    this.prevAngle = NaN
    this.firstT = NaN
    this.lastT = NaN
    // Hardware batching: frame events (pointermove as dispatched) and how many carried > 1 sample.
    this.frames = 0
    this.batchedFrames = 0
    this.frameIntervals = new Ring(256)
    /** @type {{x:number,y:number,t:number} | null} */
    this.lastFrame = null
    this.reach = new RunningStats()
    this.reachRing = new Ring(128)
  }

  /** @param {import('./records.js').LabRecord} r */
  process(r) {
    if (r.type !== 'pointermove') return null
    if (r.frame !== undefined) {
      // Only frames of steady movement count: a slowly drifting mouse legitimately sends single reports.
      const lf = this.lastFrame
      if (lf && r.t > lf.t && r.t - lf.t <= this.cfg.batchingMaxFrameGapMs) {
        this.frameIntervals.push(r.t - lf.t)
        if (distance(lf, { x: r.x ?? 0, y: r.y ?? 0 }) >= this.cfg.batchingMinFrameStepPx) {
          this.frames++
          if (r.frame > 1) this.batchedFrames++
        }
      }
      this.lastFrame = { x: r.x ?? 0, y: r.y ?? 0, t: r.t }
    }
    const p = { x: r.x ?? 0, y: r.y ?? 0, t: r.t }
    if (!Number.isFinite(this.firstT)) this.firstT = p.t
    this.lastT = p.t
    const prev = this.prev
    this.prev = p
    if (!prev) { this.anchor = { ...p, n: 1, counted: false }; this.prevAngle = NaN; return null }
    const dt = p.t - prev.t
    if (dt > this.cfg.sequenceGapMs) {
      // The pointer rested: an opportunity for stationary jitter that did not show any.
      if (dt >= this.cfg.stationaryMinMs) this.restGaps++
      this.anchor = { ...p, n: 1, counted: false }
      this.prevAngle = NaN
      return null
    }
    const d = distance(prev, p)
    if (dt > 0) this.intervals.push(dt)
    if (d > 0) {
      this.steps++
      if (d < this.cfg.microStepPx) this.microSteps++
    }
    const speed = dt > 0 ? d / dt : NaN
    const angle = d > 0 ? Math.atan2(p.y - prev.y, p.x - prev.x) : NaN
    if (dt > 0 && speed < this.cfg.slowSpeedPxPerMs) {
      this.slowMs += dt
      if (d > 0) this.slowSteps++
      // Jitter is small motion that WOBBLES. The slow tail of an eased, generated reach is also
      // made of small steps, but they all point the same way, so they are not counted.
      if (d > 0 && d <= this.cfg.jitterStepPx && Number.isFinite(this.prevAngle) && angleDiff(angle, this.prevAngle) > this.cfg.directionChangeRad) this.jitter.push(d)
    }
    if (d > 0) this.prevAngle = angle
    if (d >= 1 && dt > 0) {
      const dir = Math.floor(((angle + Math.PI) / (2 * Math.PI)) * DIRECTION_BINS) % DIRECTION_BINS
      let sb = 0
      while (sb < SPEED_EDGES.length && speed >= SPEED_EDGES[sb]) sb++
      this.histogram[dir * (SPEED_EDGES.length + 1) + sb]++
      this.histogramSteps++
    }
    // Stationary jitter: staying within a small radius for a while, yet still moving.
    const a = this.anchor
    if (a && distance(a, p) <= this.cfg.stationaryRadiusPx) {
      a.n++
      if (!a.counted && p.t - a.t >= this.cfg.stationaryMinMs && a.n >= 3) { a.counted = true; this.stationaryEpisodes++; return 'stationary jitter episode' }
    } else this.anchor = { ...p, n: 1, counted: false }
    return d > 0 && d < this.cfg.microStepPx ? 'micro-movement' : null
  }

  /**
   * Overshoot and endpoint corrections, judged on the pointer path that led to a press.
   * @param {import('./records.js').LabRecord} down
   * @param {{x:number,y:number,t:number}[]} path  recent pointer samples, oldest first
   * @param {number} sinceT  the previous press: the approach starts after it
   */
  onPress(down, path, sinceT) {
    if (down.pointerType === 'touch') return null
    const end = { x: down.x ?? 0, y: down.y ?? 0, t: down.t }
    const approach = path.filter((q) => q.t > Math.max(sinceT, down.t - 1500) && q.t <= down.t)
    const notes = []
    if (approach.length >= 2) {
      const start = approach[0]
      const D = distance(start, end)
      if (D >= this.cfg.overshootMinApproachPx) {
        this.overshootClicks++
        const ux = (end.x - start.x) / D, uy = (end.y - start.y) / D
        let maxProj = -Infinity
        for (const q of approach) maxProj = Math.max(maxProj, (q.x - start.x) * ux + (q.y - start.y) * uy)
        if (maxProj > D + this.cfg.overshootMarginPx) { this.overshoots++; notes.push('overshoot') }
      }
    }
    // Endpoint corrections: small turning steps close to the click point just before it.
    this.endpointClicks++
    const near = approach.filter((q) => q.t >= down.t - this.cfg.endpointWindowMs && distance(q, end) <= this.cfg.endpointRadiusPx)
    let corrections = 0, prevAngle = NaN
    for (let i = 1; i < near.length; i++) {
      const d = distance(near[i - 1], near[i])
      if (d < 0.5) continue
      const angle = Math.atan2(near[i].y - near[i - 1].y, near[i].x - near[i - 1].x)
      if (Number.isFinite(prevAngle) && d <= this.cfg.correctionMaxStepPx && angleDiff(angle, prevAngle) > this.cfg.directionChangeRad) corrections++
      prevAngle = angle
    }
    this.endpointCorrections += corrections
    if (corrections) notes.push(`${corrections} endpoint correction${corrections > 1 ? 's' : ''}`)
    const ratio = this.reachRatio(down, path, sinceT)
    if (Number.isFinite(ratio)) { this.reach.push(ratio); this.reachRing.push(ratio); notes.push(`reach ${ratio.toFixed(2)}× Fitts`) }
    return notes.join(', ') || null
  }

  /**
   * The reach before a press, against Fitts' law. The recent path is cut into continuous segments
   * (no pause over the sequence gap, no jump); the segment with the largest net travel is the reach.
   * @param {import('./records.js').LabRecord} down
   * @param {{x:number,y:number,t:number}[]} path
   * @param {number} sinceT  the previous press: the reach starts after it
   */
  reachRatio(down, path, sinceT) {
    const c = this.cfg
    const pts = path.filter((q) => q.t > sinceT && q.t <= down.t)
    let best = null, bestD = 0, segStart = 0
    for (let i = 1; i <= pts.length; i++) {
      const brk = i === pts.length || (() => {
        const dt = pts[i].t - pts[i - 1].t, d = distance(pts[i - 1], pts[i])
        return dt > c.sequenceGapMs || (d > c.jitterStepPx && (dt <= 0 || d / dt > c.jumpSpeedPxPerMs))
      })()
      if (!brk) continue
      const a = pts[segStart], b = pts[i - 1]
      const D = distance(a, b)
      if (D > bestD) { bestD = D; best = { a, b } }
      segStart = i
    }
    if (!best || bestD < c.reachMinTravelPx) return NaN
    const W = Math.max(8, Math.min(200, down.target ? Math.min(down.target.w, down.target.h) : 24))
    const predicted = c.fittsA + c.fittsB * Math.log2(bestD / W + 1)
    return (best.b.t - best.a.t) / predicted
  }

  /** Median rate of pointermove frame events (as dispatched, before coalescing), Hz. */
  get frameHz() {
    const iv = this.frameIntervals.toArray()
    if (iv.length < 10) return NaN
    const m = median(iv)
    return m > 0 ? 1000 / m : NaN
  }

  /** Median sampling rate of pointermove, Hz; NaN before enough samples. */
  get sampleHz() {
    const iv = this.intervals.toArray()
    if (iv.length < 10) return NaN
    const m = median(iv)
    return m > 0 ? 1000 / m : NaN
  }

  /** @param {string} pointerType */
  features(pointerType) {
    const hz = this.sampleHz
    const touch = pointerType === 'touch' ? 'Not measured for touch: a finger only moves the pointer while pressed' : undefined
    const sparse = (/** @type {number} */ minHz) => (!Number.isFinite(hz) ? 'Not enough movement to know the sampling rate'
      : hz < minHz ? `Sampling ${hz.toFixed(0)} Hz is below ${minHz} Hz: too sparse for jitter` : undefined)
    const observedMin = Number.isFinite(this.firstT) ? (this.lastT - this.firstT) / 60000 : 0
    const opportunities = this.stationaryEpisodes + this.restGaps
    return [
      feature('micro_movement_ratio', this.steps ? this.microSteps / this.steps : NaN, this.steps, { reason: touch }),
      touch || sparse(this.cfg.jitterMinSampleHz)
        ? unavailable('jitter_intensity', touch || sparse(this.cfg.jitterMinSampleHz) || '', this.slowSteps)
        // Samples are the slow steps that COULD have wobbled: plenty of slow movement with no
        // wobble at all is evidence too (intensity 0), not missing data.
        : feature('jitter_intensity', this.jitter.n ? this.jitter.mean : 0, this.slowSteps, { note: `${this.jitter.n} wobble steps` }),
      touch || sparse(this.cfg.jitterFrequencyMinSampleHz)
        ? unavailable('jitter_frequency', touch || sparse(this.cfg.jitterFrequencyMinSampleHz) || '', this.slowSteps)
        : feature('jitter_frequency', this.slowMs > 0 ? this.jitter.n / (this.slowMs / 1000) : NaN, this.slowSteps),
      feature('stationary_jitter', observedMin > 0 ? this.stationaryEpisodes / Math.max(observedMin, 0.25) : NaN, opportunities,
        { reason: touch, note: `${this.stationaryEpisodes} episodes, ${this.restGaps} still rests` }),
      feature('overshoot_ratio', this.overshootClicks ? this.overshoots / this.overshootClicks : NaN, this.overshootClicks, { reason: touch }),
      feature('endpoint_correction_count', this.endpointClicks ? this.endpointCorrections / this.endpointClicks : NaN, this.endpointClicks,
        { reason: touch, note: `${this.endpointCorrections} total` }),
      feature('movement_entropy', normalizedEntropy(this.histogram), this.histogramSteps, { reason: touch }),
      this.batchingFeature(touch),
      feature('reach_time_ratio', this.reach.n ? median(this.reachValues()) : NaN, this.reach.n, { reason: touch }),
    ]
  }

  reachValues() { return this.reachRing.toArray() }

  /** @param {string|undefined} touch */
  batchingFeature(touch) {
    if (touch) return unavailable('hardware_batching', touch)
    if (!this.frames) return unavailable('hardware_batching', 'No coalesced-sample data: script-created events, or a browser without getCoalescedEvents')
    const share = this.batchedFrames / this.frames
    const fhz = this.frameHz
    const note = `${this.batchedFrames} of ${this.frames} moving frames batched${Number.isFinite(fhz) ? `, frames at ${fhz.toFixed(0)} Hz` : ''}`
    if (share < 0.05 && fhz >= this.cfg.highRefreshMinHz && fhz <= this.cfg.highRefreshMaxHz)
      return unavailable('hardware_batching', `One sample per frame at ${fhz.toFixed(0)} Hz: normal on a high-refresh display`, this.frames)
    return feature('hardware_batching', share, this.frames, { note })
  }
}
