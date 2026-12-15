// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/stats.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// Constant-memory statistics for the Human vs Robot lab (docs/HUMAN-OR-ROBOT-LAB.md).
//
// Every analyzer keeps running aggregates instead of the raw samples, so a session that lasts an
// hour costs the same memory as one that lasts ten seconds. Raw samples live only in the small
// bounded buffers an analyzer needs for a calculation (the last movement sequence, the last two
// seconds of pointer path), and are dropped once aggregated.

/** Welford's online mean and variance, plus min, max and the mean absolute value. */
export class RunningStats {
  constructor() { this.reset() }

  reset() {
    this.n = 0
    this.mean = 0
    this.m2 = 0
    this.absSum = 0
    this.min = Infinity
    this.max = -Infinity
  }

  /** @param {number} x */
  push(x) {
    if (!Number.isFinite(x)) return
    this.n++
    const d = x - this.mean
    this.mean += d / this.n
    this.m2 += d * (x - this.mean)
    this.absSum += Math.abs(x)
    if (x < this.min) this.min = x
    if (x > this.max) this.max = x
  }

  /** Population variance; NaN below two samples. */
  get variance() { return this.n >= 2 ? this.m2 / this.n : NaN }
  get std() { return Math.sqrt(this.variance) }
  get absMean() { return this.n ? this.absSum / this.n : NaN }
  /** Coefficient of variation (std / |mean|): a variance that does not depend on the unit or the scale. */
  get cv() {
    if (this.n < 2) return NaN
    const m = Math.abs(this.mean)
    return m > 1e-12 ? this.std / m : NaN
  }
}

/** A fixed-capacity ring buffer: pushing past capacity drops the oldest item. */
export class Ring {
  /** @param {number} capacity */
  constructor(capacity) {
    this.capacity = capacity
    /** @type {any[]} */
    this.items = []
    this.start = 0
  }

  /** @param {any} item */
  push(item) {
    if (this.items.length < this.capacity) this.items.push(item)
    else { this.items[this.start] = item; this.start = (this.start + 1) % this.capacity }
  }

  /** Items oldest first. */
  toArray() { return this.items.length < this.capacity ? this.items.slice() : [...this.items.slice(this.start), ...this.items.slice(0, this.start)] }

  get length() { return this.items.length }
  clear() { this.items = []; this.start = 0 }
}

/**
 * Shannon entropy of a histogram, normalised to 0..1 by the entropy of a uniform histogram with the
 * same number of bins. NaN when the histogram is empty.
 * @param {ArrayLike<number>} counts
 */
export function normalizedEntropy(counts) {
  let total = 0
  for (let i = 0; i < counts.length; i++) total += counts[i]
  if (!total || counts.length < 2) return NaN
  let h = 0
  for (let i = 0; i < counts.length; i++) {
    if (!counts[i]) continue
    const p = counts[i] / total
    h -= p * Math.log2(p)
  }
  return h / Math.log2(counts.length)
}

/** @param {number[]} xs */
export function median(xs) {
  if (!xs.length) return NaN
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/**
 * Robust spread: 1.4826 × the median absolute deviation, which equals the standard deviation for
 * normal data but ignores rare outliers (a stalled main thread, one dropped sample).
 * @param {number[]} xs
 */
export function robustStd(xs) {
  if (xs.length < 2) return NaN
  const m = median(xs)
  return 1.4826 * median(xs.map((x) => Math.abs(x - m)))
}

/** Smallest absolute difference between two angles, in radians (0..π). */
export function angleDiff(a, b) {
  let d = Math.abs(a - b) % (2 * Math.PI)
  return d > Math.PI ? 2 * Math.PI - d : d
}

/** @param {number} v @param {number} lo @param {number} hi */
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
