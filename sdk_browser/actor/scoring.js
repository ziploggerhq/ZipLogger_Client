// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/scoring.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// BehaviorScoringEngine: turns the 27 features into Human / Robot estimates (docs/HUMAN-OR-ROBOT-LAB.md).
//
// Transparent on purpose: every number on the dashboard can be traced to a range in config.js.
//
//  1. Evidence per feature, in -1 (robot) .. +1 (human): see `evidence()`. No single trait decides.
//     Smooth movement is not "robot" and jitter is not "human"; each rule only says which ranges
//     people and automation typically produce.
//  2. Confidence per feature: min(1, samples / minSamples). A feature that is unavailable, has no
//     samples, or does not apply to the pointer type is LEFT OUT. It is never counted as zero.
//  3. Group score: the confidence- and weight-weighted mean of its features' evidence. A feature
//     with `humanWeight` < 1 is ONE-SIDED: it detects a robot trait (teleporting, injected text,
//     motionless waits), and when that trait is absent its human evidence counts at that fraction
//     of its weight. Not teleporting does not make a visitor human.
//     Coverage: how much of the group's weight had data.
//  4. Overall: the group scores weighted by group weight × coverage, in -1 .. +1.
//     human% = 50 + 50 × overall, robot% = 100 − human%: they always sum to 100.
//  4b. Automation signatures (rules with `signature: true`): each robot-side one also pulls the
//     overall toward −1 by pullPerSignature × |evidence| × confidence, compounding. They are
//     mechanisms (one sample per event, instant key release), not shapes, so averaging them with the
//     shape features would let an agent that draws human-looking paths outvote them.
//  5. Data quality (0–100) gates the verdict. Below the minimum the dashboard says "Collecting data…".
//     Inside the uncertain band around 50 % it says "Uncertain".
// These are heuristic estimates, NOT calibrated probabilities.
import { SCORING_CONFIG } from './config.js'
import { clamp } from './stats.js'

/**
 * Evidence of one value against a feature's human and robot ranges, in -1..+1.
 * Inside the human range: +1. Inside the robot range: -1. Both (overlap): 0. Otherwise
 * (dRobot - dHuman) / (dRobot + dHuman), so the nearer range wins in proportion to how much nearer.
 * @param {number} value
 * @param {import('./config.js').FeatureRule} rule
 */
export function evidence(value, rule) {
  if (!Number.isFinite(value)) return NaN
  const log = rule.scale === 'log'
  const f = (/** @type {number} */ v) => (log ? Math.log10(Math.max(v, 1e-6)) : v)
  const dist = (/** @type {[number, number]} */ [lo, hi]) => {
    if (value >= lo && value <= hi) return 0
    const x = f(value)
    return value < lo ? f(lo) - x : x - f(hi)
  }
  const dh = dist(rule.human), dr = dist(rule.robot)
  if (dh === 0 && dr === 0) return 0
  if (dh === 0) return 1
  if (dr === 0) return -1
  return clamp((dr - dh) / (dr + dh), -1, 1)
}

/**
 * @typedef {object} ScoredFeature
 * @property {string} key
 * @property {string} label
 * @property {string} group
 * @property {string} unit
 * @property {number} value
 * @property {boolean} available
 * @property {boolean} scored
 * @property {number} evidence       -1..+1, NaN when not scored
 * @property {number} confidence     0..1
 * @property {number} samples
 * @property {string} [reason]
 * @property {string} [note]
 * @property {string} assumption
 * @property {[number, number]} human
 * @property {[number, number]} robot
 */

/**
 * @typedef {object} ScoreResult
 * @property {number} humanScore     0..100
 * @property {number} robotScore     0..100, humanScore + robotScore = 100
 * @property {number} dataQualityScore 0..100
 * @property {'collecting'|'uncertain'|'human'|'robot'} status
 * @property {string} statusText
 * @property {number} overall        -1..+1
 * @property {Record<string, {score:number, coverage:number, weight:number, features:number}>} groups
 * @property {ScoredFeature[]} features
 * @property {string|null} override  why the verdict was forced, if it was
 * @property {{ key: string, label: string, strength: number }[]} signatures  robot-side automation signatures found
 * @property {number} signaturePull  0..1, how far the signatures pulled the overall toward Robot
 */

export class BehaviorScoringEngine {
  constructor(config = SCORING_CONFIG) {
    this.config = config
  }

  /**
   * @param {import('./records.js').FeatureValue[]} values
   * @param {{ pointerType: string, counts: { moves: number, clicks: number, actions: number, seconds: number },
   *           sampleHz?: number, untrustedShare?: number, inputEvents?: number, mode?: 'live'|'simulation' }} context
   * @returns {ScoreResult}
   */
  score(values, context) {
    const cfg = this.config
    const byKey = new Map(values.map((v) => [v.key, v]))
    /** @type {ScoredFeature[]} */
    const features = []
    /** @type {Record<string, {num:number, den:number, cov:number, weight:number, features:number}>} */
    const acc = {}
    for (const g of Object.keys(cfg.groupWeights)) acc[g] = { num: 0, den: 0, cov: 0, weight: 0, features: 0 }

    for (const rule of cfg.features) {
      const v = byKey.get(rule.key) ?? { key: rule.key, value: NaN, samples: 0, available: false, reason: 'Not computed' }
      const appliesToPointer = !rule.pointerTypes || rule.pointerTypes.includes(context.pointerType)
      const scoreValue = v.scoreValue !== undefined ? v.scoreValue : v.value
      let reason = v.reason
      if (!reason && !appliesToPointer) reason = `Thresholds are for ${rule.pointerTypes?.join('/')}, not ${context.pointerType}`
      const scored = rule.weight > 0 && v.available && appliesToPointer && Number.isFinite(scoreValue) && !reason
      const confidence = scored ? clamp(v.samples / rule.minSamples, 0, 1) : 0
      const e = scored ? evidence(scoreValue, rule) : NaN
      const g = acc[rule.group]
      if (g && rule.weight > 0) {
        g.weight += rule.weight
        if (scored && confidence > 0) {
          // One-sided features (humanWeight < 1) detect a robot trait; its absence is weak evidence of a person.
          const w = rule.weight * confidence * (e > 0 ? rule.humanWeight ?? 1 : 1)
          g.num += w * e; g.den += w; g.cov += rule.weight * confidence; g.features++
        }
      }
      features.push({
        key: rule.key, label: rule.label, group: rule.group, unit: rule.unit, value: v.value, available: v.available,
        scored: scored && confidence > 0, evidence: e, confidence, samples: v.samples, reason, note: v.note,
        assumption: rule.assumption, human: rule.human, robot: rule.robot,
      })
    }

    /** @type {ScoreResult['groups']} */
    const groups = {}
    let num = 0, den = 0, coverageWeighted = 0, groupWeightTotal = 0
    for (const [g, w] of Object.entries(cfg.groupWeights)) {
      const a = acc[g]
      const score = a.den > 0 ? a.num / a.den : NaN
      // Coverage is how much of the group had data, whichever way it pointed.
      const coverage = a.weight > 0 ? a.cov / a.weight : 0
      groups[g] = { score, coverage, weight: w, features: a.features }
      groupWeightTotal += w
      coverageWeighted += w * coverage
      if (a.den > 0) { num += w * coverage * score; den += w * coverage }
    }
    const behaviour = den > 0 ? clamp(num / den, -1, 1) : 0
    /** @type {ScoreResult['signatures']} */
    const signatures = []
    let keep = 1
    for (const f of features) {
      const rule = cfg.features.find((x) => x.key === f.key)
      if (!rule?.signature || !f.scored || !(f.evidence < 0)) continue
      const strength = -f.evidence * f.confidence
      keep *= 1 - (cfg.signatures?.pullPerSignature ?? 0) * strength
      signatures.push({ key: f.key, label: f.label, strength })
    }
    const signaturePull = 1 - keep
    const overall = den > 0 || signatures.length ? clamp(behaviour * keep - signaturePull, -1, 1) : 0
    let humanScore = Math.round(50 + 50 * overall)
    let robotScore = 100 - humanScore

    // Data quality: how much evidence there is, not how strong it is.
    const q = cfg.verdict.quality, c = context.counts
    const volume = (Math.min(1, c.moves / q.moves) + Math.min(1, c.clicks / q.clicks) + Math.min(1, c.actions / q.actions) + Math.min(1, c.seconds / q.seconds)) / 4
    const coverage = groupWeightTotal > 0 ? coverageWeighted / groupWeightTotal : 0
    let dataQualityScore = Math.round(100 * (0.55 * coverage + 0.45 * volume))
    // Sparse pointer sampling makes the motor features weaker: cap quality rather than pretend.
    if (Number.isFinite(context.sampleHz) && (context.sampleHz ?? 0) < 30 && context.pointerType !== 'touch') dataQualityScore = Math.min(dataQualityScore, 60)

    /** @type {ScoreResult['status']} */
    let status
    let override = null
    const untrusted = context.untrustedShare ?? 0
    if (context.mode !== 'simulation' && (context.inputEvents ?? 0) >= cfg.trust.minInputEvents && untrusted >= cfg.trust.untrustedRobotShare) {
      override = `${Math.round(untrusted * 100)} % of input is script-generated (isTrusted = false)`
      humanScore = Math.min(humanScore, 5); robotScore = 100 - humanScore; status = 'robot'
    } else if (dataQualityScore < cfg.verdict.minDataQuality) status = 'collecting'
    else if (Math.abs(humanScore - 50) <= cfg.verdict.uncertainBand) status = 'uncertain'
    else status = humanScore > 50 ? 'human' : 'robot'

    const statusText = { collecting: 'Collecting data…', uncertain: 'Uncertain', human: 'Leaning human', robot: 'Leaning robot' }[status]
    return { humanScore, robotScore, dataQualityScore, status, statusText, overall, groups, features, override, signatures, signaturePull }
  }
}
