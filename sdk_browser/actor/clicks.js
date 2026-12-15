// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/clicks.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// ClickBehaviorAnalyzer: features 18–22, where and when presses land, and the movement around them.
//
// Offsets are measured against the clicked element's box (the closest interactive ancestor of the
// event target), in half-widths and half-heights, so a 20 px button and a 300 px card compare.
// Keyboard-activated clicks (detail 0, no pointer position) are counted for timing only.
import { RunningStats, Ring, median } from './stats.js'
import { feature, distance } from './records.js'
import { SCORING_CONFIG } from './config.js'

export class ClickBehaviorAnalyzer {
  constructor(config = SCORING_CONFIG) {
    this.cfg = config.analysis
    this.reset()
  }

  reset() {
    this.intervals = new RunningStats()
    this.offsetX = new RunningStats()
    this.offsetY = new RunningStats()
    this.centerDistance = new RunningStats()
    this.pre = new RunningStats()
    this.post = new RunningStats()
    this.presses = 0
    this.lastPressT = NaN
    /** @type {{x:number,y:number} | null} */
    this.lastPressPos = null
    this.teleports = 0
    this.judgedPresses = 0
    this.holds = new Ring(128)
    this.pendingDownT = NaN
    /** @type {{ t: number, last: {x:number,y:number}, length: number } | null} */
    this.postWindow = null
  }

  /**
   * @param {import('./records.js').LabRecord} down  a pointerdown
   * @param {{x:number,y:number,t:number}[]} path    recent pointer samples, oldest first
   */
  onPress(down, path) {
    this.closePost(down.t)
    this.presses++
    const notes = []
    if (Number.isFinite(this.lastPressT)) {
      const gap = down.t - this.lastPressT
      if (gap > 0 && gap <= this.cfg.clickIntervalMaxMs) this.intervals.push(gap)
    }
    this.lastPressT = down.t
    if (down.pointerType === 'touch') { this.pendingDownT = down.t; return 'touch press' }
    const b = down.target
    if (b && b.w >= 4 && b.h >= 4) {
      const nx = ((down.x ?? 0) - b.cx) / (b.w / 2), ny = ((down.y ?? 0) - b.cy) / (b.h / 2)
      this.offsetX.push(nx); this.offsetY.push(ny)
      const c = Math.min(2, Math.hypot(nx, ny))
      this.centerDistance.push(c)
      notes.push(`centre ${c.toFixed(2)}`)
    }
    const { length, jump, judged } = this.approach(down, path)
    this.pre.push(length)
    notes.push(`pre-move ${length.toFixed(0)} px`)
    if (judged) {
      this.judgedPresses++
      if (length < 3 && jump >= this.cfg.teleportMinJumpPx) { this.teleports++; notes.push(`teleport ${jump.toFixed(0)} px`) }
    }
    this.lastPressPos = { x: down.x ?? 0, y: down.y ?? 0 }
    this.pendingDownT = down.t
    return notes.join(', ')
  }

  /**
   * The movement that brought the pointer to a press, walking back from the press point.
   * Steps count as movement when they are small (≤ jitter size, any pause) or continuous (within the
   * sequence gap and slower than a jump). The walk stops at the first jump or at the window's start.
   * @param {import('./records.js').LabRecord} down
   * @param {{x:number,y:number,t:number}[]} path
   * @returns {{ length: number, jump: number, judged: boolean }}
   */
  approach(down, path) {
    const c = this.cfg
    const pts = path.filter((q) => q.t <= down.t)
    pts.push({ x: down.x ?? 0, y: down.y ?? 0, t: down.t })
    const from = down.t - c.preClickWindowMs
    let length = 0, i = pts.length - 1
    for (; i > 0; i--) {
      const a = pts[i - 1], b = pts[i]
      if (b.t < from) return { length, jump: 0, judged: true }
      const d = distance(a, b), dt = b.t - a.t
      if (d <= c.jitterStepPx || (dt > 0 && dt <= c.sequenceGapMs && d / dt <= c.jumpSpeedPxPerMs)) { length += d; continue }
      return { length, jump: d, judged: true }
    }
    // Walked back to the oldest known sample: where was the pointer before that? The last press.
    if (this.lastPressPos && pts[0].t >= from) return { length, jump: distance(this.lastPressPos, pts[0]), judged: true }
    return { length, jump: 0, judged: !!this.lastPressPos }
  }

  /** @param {import('./records.js').LabRecord} up */
  onRelease(up) {
    if (Number.isFinite(this.pendingDownT) && up.t >= this.pendingDownT && up.t - this.pendingDownT < 5000) this.holds.push(up.t - this.pendingDownT)
    this.pendingDownT = NaN
    if (up.pointerType === 'touch') return
    this.postWindow = { t: up.t, last: { x: up.x ?? 0, y: up.y ?? 0 }, length: 0 }
  }

  /** @param {import('./records.js').LabRecord} move */
  onMove(move) {
    const w = this.postWindow
    if (!w) return
    if (move.t - w.t > this.cfg.postClickWindowMs) { this.closePost(move.t); return }
    const p = { x: move.x ?? 0, y: move.y ?? 0 }
    w.length += distance(w.last, p)
    w.last = p
  }

  /** Close the post-click window once it has elapsed. Called on new input and on every snapshot. */
  closePost(now) {
    const w = this.postWindow
    if (w && now - w.t >= this.cfg.postClickWindowMs) { this.post.push(w.length); this.postWindow = null }
    else if (w && now < w.t) this.postWindow = null
  }

  features() {
    const posVar = this.offsetX.n >= 2 ? (this.offsetX.variance + this.offsetY.variance) / 2 : NaN
    return [
      feature('click_interval_variance', this.intervals.cv, this.intervals.n, { note: `${this.presses} presses` }),
      feature('click_position_variance', posVar, this.offsetX.n),
      feature('click_center_distance', this.centerDistance.mean, this.centerDistance.n),
      feature('pre_click_movement', this.pre.mean, this.pre.n),
      feature('post_click_movement', this.post.mean, this.post.n),
      feature('teleport_presses', this.judgedPresses ? this.teleports / this.judgedPresses : NaN, this.judgedPresses, { note: `${this.teleports} of ${this.judgedPresses} presses` }),
      feature('click_hold_time', this.holds.length ? median(this.holds.toArray()) : NaN, this.holds.length),
    ]
  }
}
