// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/config.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// Scoring configuration for the Human vs Robot lab (docs/HUMAN-OR-ROBOT-LAB.md).
//
// EVERY weight and threshold the scoring engine uses lives here, so an experiment changes numbers
// in one object and nothing else. The values are first guesses, informed by the Phase 0 lab
// (docs/AI-AGENT-DETECTION.md §13) and by common pointer-dynamics findings. They are NOT fitted and
// the scores they produce are heuristic estimates, not calibrated probabilities.
//
// How a feature turns into evidence (see scoring.js):
//   `human` is the range a person typically produces, `robot` the range automation typically
//   produces. A value inside `human` is +1 (human evidence), inside `robot` is -1, and in between
//   it is interpolated by distance to each range. Where the ranges overlap the evidence is 0.
//   `minSamples` is how many observations the feature needs for full confidence; fewer scale its
//   influence down, and zero makes it "unavailable", which is left out rather than counted as 0.
//   `scale: 'log'` compares distances on a log scale (for values spanning orders of magnitude).
//   `humanWeight` < 1 marks a ONE-SIDED feature: it detects a robot trait, and its absence is only
//   weak evidence of a person, so human-side evidence counts at that fraction of the weight.
//   `pointerTypes` lists the pointer types the thresholds were written for; on any other pointer
//   type the feature is shown but not scored (touch and pen are not judged by mouse rules).

/** @typedef {'motor'|'movement'|'click'|'timing'} FeatureGroup */

/**
 * @typedef {object} FeatureRule
 * @property {string} key
 * @property {string} label
 * @property {FeatureGroup} group
 * @property {string} unit
 * @property {number} weight            relative weight inside its group; 0 = shown, never scored
 * @property {[number, number]} human   typical human range
 * @property {[number, number]} robot   typical automation range
 * @property {number} minSamples
 * @property {'linear'|'log'} [scale]
 * @property {string[]} [pointerTypes]
 * @property {number} [humanWeight]     0..1: share of the weight that human-side evidence gets (one-sided features)
 * @property {boolean} [signature]      an automation signature: a mechanism hand-driven input does not produce (see `signatures`)
 * @property {string} assumption        why the ranges are what they are, and the known caveats
 */

export const SCORING_CONFIG = {
  version: 1,

  /** Share of the overall score per feature group. Normalised by their sum, so any scale works. */
  groupWeights: { motor: 40, movement: 30, click: 15, timing: 15 },

  /** Movement segmentation and geometry thresholds used by the analyzers. */
  analysis: {
    sequenceGapMs: 120,          // a pause longer than this ends a movement sequence
    velocityWindowMs: 40,        // speed is measured over windows at least this long (see movement.js)
    recentWindowCapacity: 600,   // speed windows kept for the robust spreads (≈ 25 s of movement)
    microStepPx: 2,              // a step shorter than this is a micro-movement
    jitterStepPx: 3,             // steps up to this size count toward jitter
    slowSpeedPxPerMs: 0.05,      // below this the pointer is "nearly stationary"
    directionChangeRad: Math.PI / 4,
    correctionMaxStepPx: 8,      // a reversing step up to this size is a micro-correction
    correctionMinTravelPx: 30,   // ...after at least this much travel in the sequence
    straightMinPathPx: 50,       // straight-line ratio only for sequences at least this long
    stationaryRadiusPx: 5,
    stationaryMinMs: 250,
    preClickWindowMs: 500,
    postClickWindowMs: 500,
    endpointWindowMs: 400,
    endpointRadiusPx: 40,
    overshootMinApproachPx: 30,
    overshootMarginPx: 4,
    clickIntervalMaxMs: 10000,
    actionIntervalMaxMs: 30000,
    idleGapMs: 2000,
    typingBurstGapMs: 1500,
    scrollGestureGapMs: 400,
    recentPathMs: 2000,
    recentPathCapacity: 600,
    sequenceCapacity: 2048,
    /** Jitter needs dense sampling: below these rates it is reported as unavailable. */
    jitterMinSampleHz: 40,
    jitterFrequencyMinSampleHz: 60,
    /** A step faster than this (px/ms, 10 000 px/s) is a jump, not hand movement. */
    jumpSpeedPxPerMs: 10,
    /** A press reached by a jump of at least this many px, with no movement before it, is a teleport. */
    teleportMinJumpPx: 30,
    /** Reach-time ratio: only reaches with at least this much net travel are judged. */
    reachMinTravelPx: 40,
    /** Fitts' law prediction of a reach, MT = a + b·log2(D/W + 1) ms; deliberately fast constants. */
    fittsA: 50,
    fittsB: 100,
    /** One sample per frame is normal at these frame rates (high-refresh displays). */
    highRefreshMinHz: 85,
    highRefreshMaxHz: 250,
    /** Hardware batching counts only frames of steady movement: at most this far apart... */
    batchingMaxFrameGapMs: 50,
    /** ...and moving at least this many px since the previous frame. */
    batchingMinFrameStepPx: 3,
  },

  /** Thresholds for the overall verdict and the data-quality gate. */
  verdict: {
    minDataQuality: 35,          // below: "Collecting data…", no classification
    uncertainBand: 10,           // human% within 50 ± this: "Uncertain"
    /** What counts as "enough" for data quality. */
    quality: { moves: 300, clicks: 4, actions: 8, seconds: 15 },
  },

  /**
   * Script-generated (isTrusted = false) input is not hardware input. In live mode it is kept out of
   * the 27 behavioural features and reported as its own signal; `untrustedRobotShare` is the share
   * of untrusted input above which the live verdict is forced to Robot. Simulation mode scores the
   * behaviour only, because every simulated event is untrusted by construction.
   */
  trust: { untrustedRobotShare: 0.2, minInputEvents: 10 },

  /**
   * Automation signatures (rules marked `signature: true`) are not shapes an agent can draw better;
   * they are mechanisms: moves delivered one per event, keys released within milliseconds, keys typed
   * faster than fingers, a pointer that jumps onto what it clicks. Averaged with 20+ shape features
   * they would be outvoted by an agent that imitates shapes, so each one ALSO pulls the overall score
   * toward Robot: by `pullPerSignature` × its robot evidence × confidence, compounding.
   * One signature moves a perfect human score to about 60 % (uncertain, never blocked); two or
   * three are needed to reach the robot side. Human-side evidence from a signature is not pulled.
   */
  signatures: { pullPerSignature: 0.4 },

  /** @type {FeatureRule[]} */
  features: [
    // ---- A. Mouse movement ----------------------------------------------------------------------
    { key: 'movement_distance', label: 'Movement distance', group: 'movement', unit: 'px', weight: 0, human: [0, Infinity], robot: [0, Infinity], minSamples: 1,
      assumption: 'Context only: how far the pointer travelled says nothing about who moved it.' },
    { key: 'movement_duration', label: 'Movement duration', group: 'movement', unit: 'ms', weight: 0.5, human: [150, 3000], robot: [0, 40], humanWeight: 0.25, minSamples: 5, scale: 'log', pointerTypes: ['mouse', 'pen'],
      assumption: 'Mean length of a movement sequence. A teleporting automation produces sequences of one sample (≈0 ms); people take 150 ms or more to reach a target.' },
    { key: 'average_velocity', label: 'Average velocity', group: 'movement', unit: 'px/s', weight: 0.5, human: [80, 3500], robot: [8000, 1e7], humanWeight: 0.25, minSamples: 20, scale: 'log', pointerTypes: ['mouse', 'pen'],
      assumption: 'Very high speeds mean the pointer jumped. Slow speeds are not evidence of automation.' },
    { key: 'velocity_variance', label: 'Velocity variance (CV)', group: 'movement', unit: '', weight: 1, human: [0.45, 3], robot: [0, 0.12], minSamples: 15, pointerTypes: ['mouse', 'pen'],
      assumption: 'Robust coefficient of variation (MAD-based) of speed over 40 ms windows. Hands accelerate and decelerate on every reach; a constant-speed path is mechanical. A smooth agent with eased speed lands in between.' },
    { key: 'acceleration_variance', label: 'Acceleration variance', group: 'movement', unit: '', weight: 1, human: [0.3, 5], robot: [0, 0.12], minSamples: 15, scale: 'log', pointerTypes: ['mouse', 'pen'],
      assumption: 'Robust spread (MAD) of the speed change between 40 ms windows relative to median speed (dimensionless). OS pointer acceleration and polling rate shift it; that is why the human range is wide. Scripted input is delivered with a few ms of timer jitter, which alone gives a constant-speed path up to ≈0.1, so the robot range allows for it.' },
    { key: 'jerk_variance', label: 'Jerk variance', group: 'movement', unit: '', weight: 0.75, human: [0.4, 8], robot: [0, 0.2], minSamples: 15, scale: 'log', pointerTypes: ['mouse', 'pen'],
      assumption: 'Robust spread (MAD) of the change of acceleration relative to median speed. A second difference amplifies delivery jitter, so a constant-speed script reaches ≈0.2 on jitter alone; eased bot paths sit near the human floor, so this feature carries less weight.' },
    { key: 'trajectory_smoothness', label: 'Trajectory smoothness', group: 'movement', unit: '0–1', weight: 0.75, human: [0.3, 0.92], robot: [0.985, 1], minSamples: 30, pointerTypes: ['mouse', 'pen'],
      assumption: 'exp(−mean turning per step). Smooth alone is NOT robot: only perfectly straight paths (≈1) are. Curved bot paths land in the human range, so other features must carry them.' },
    { key: 'direction_changes', label: 'Direction changes', group: 'movement', unit: 'per 100 steps', weight: 0.75, human: [1.5, 40], robot: [0, 0.3], minSamples: 40, pointerTypes: ['mouse', 'pen'],
      assumption: 'Turns over 45° between consecutive steps of at least 1 px, per 100 steps.' },
    { key: 'micro_corrections', label: 'Micro-corrections', group: 'movement', unit: 'per sequence', weight: 1, human: [0.08, 4], robot: [0, 0.01], minSamples: 5, pointerTypes: ['mouse', 'pen'],
      assumption: 'Short reversing steps after real travel: the small "fix" at the end of a reach.' },
    { key: 'straight_line_ratio', label: 'Straight-line ratio', group: 'movement', unit: '0–1', weight: 0.75, human: [0.55, 0.985], robot: [0.997, 1], minSamples: 4, pointerTypes: ['mouse', 'pen'],
      assumption: 'Direct distance ÷ travelled distance per sequence. Exactly 1 is a ruler-straight line; curved bots look human here on purpose.' },
    { key: 'teleport_presses', label: 'Teleporting presses', group: 'movement', unit: '0–1', weight: 1.5, human: [0, 0.15], robot: [0.5, 1], humanWeight: 0.3, signature: true, minSamples: 3, pointerTypes: ['mouse'],
      assumption: 'Share of presses whose pointer arrived by a jump of 30 px or more (no samples in between) with no movement before the press. A hand always travels; agents that click by coordinates jump. A person clicking the same spot again is not a jump. Mouse only: a pen re-entering hover range lands somewhere new. Remote-desktop control can jump too.' },

    // ---- B. Human motor behaviour -----------------------------------------------------------------
    { key: 'micro_movement_ratio', label: 'Micro-movement ratio', group: 'motor', unit: '0–1', weight: 0.5, human: [0.08, 0.75], robot: [0, 0.01], minSamples: 50, pointerTypes: ['mouse', 'pen'],
      assumption: 'Share of steps under 2 px. Depends on sampling, and an eased generated path also ends in tiny steps, so it carries half weight.' },
    { key: 'jitter_intensity', label: 'Jitter intensity', group: 'motor', unit: 'px', weight: 0.75, human: [0.4, 2.6], robot: [0, 0.1], minSamples: 20, pointerTypes: ['mouse', 'pen'],
      assumption: 'Mean size of small (≤ 3 px), direction-changing steps while the pointer is slow: wobble, not the eased tail of a reach. NOT a tremor measurement: pointer acceleration, DPI and zoom all change it. Unavailable below 40 Hz sampling.' },
    { key: 'jitter_frequency', label: 'Jitter frequency', group: 'motor', unit: 'Hz', weight: 0.75, human: [2, 60], robot: [0, 0.2], minSamples: 20, pointerTypes: ['mouse', 'pen'],
      assumption: 'Small direction-changing steps per second of slow movement. Unavailable below 60 Hz sampling, where it would only measure the polling rate.' },
    { key: 'stationary_jitter', label: 'Stationary jitter', group: 'motor', unit: 'per min', weight: 1, human: [1, 400], robot: [0, 0.1], minSamples: 3, scale: 'log', pointerTypes: ['mouse', 'pen'],
      assumption: 'Episodes per minute where the pointer stays within 5 px for 250 ms yet still moves. A resting hand drifts; an idle script sends nothing.' },
    { key: 'overshoot_ratio', label: 'Overshoot ratio', group: 'motor', unit: '0–1', weight: 0.75, human: [0.05, 0.7], robot: [0, 0.01], minSamples: 4, pointerTypes: ['mouse', 'pen'],
      assumption: 'Share of clicks whose approach passed the target and came back. Fast human reaches overshoot often; careful ones rarely, so a low value is weak evidence.' },
    { key: 'endpoint_correction_count', label: 'Endpoint corrections', group: 'motor', unit: 'per click', weight: 1, human: [0.3, 10], robot: [0, 0.05], minSamples: 3, pointerTypes: ['mouse', 'pen'],
      assumption: 'Small direction-changing steps within 40 px of the click in the 400 ms before it.' },
    { key: 'movement_entropy', label: 'Movement entropy', group: 'motor', unit: '0–1', weight: 1, human: [0.5, 0.97], robot: [0, 0.3], minSamples: 60, pointerTypes: ['mouse', 'pen'],
      assumption: 'Normalised entropy of a direction (8 bins) × speed (4 bins) histogram. Straight constant-speed paths fill one or two bins.' },
    { key: 'hardware_batching', label: 'Hardware sample batching', group: 'motor', unit: '0–1', weight: 1.5, human: [0.5, 1], robot: [0, 0.25], signature: true, minSamples: 40, pointerTypes: ['mouse', 'pen'],
      assumption: 'Share of pointermove events, while the pointer moves steadily (frames ≤ 50 ms apart, ≥ 3 px), that carry more than one coalesced sample (getCoalescedEvents). A real mouse reports at 125–1000 Hz and Chrome batches several reports into nearly every frame; moves injected through automation (CDP, WebDriver, Playwright) arrive one at a time, and only now and then do two injected moves share a frame (≈ 17 % seen from Claude in Chrome). Not measured for script-created events, in browsers without getCoalescedEvents, or when frames arrive at 85–250 Hz with one sample each (a high-refresh display with a matching device).' },
    { key: 'reach_time_ratio', label: 'Reach time vs Fitts', group: 'motor', unit: '× predicted', weight: 1.25, human: [0.5, 10], robot: [0, 0.25], humanWeight: 0.4, minSamples: 3, scale: 'log', pointerTypes: ['mouse', 'pen'],
      assumption: 'Duration of the reach before a press divided by a Fitts law prediction, 50 + 100·log2(distance / target size + 1) ms, with constants faster than most people. A path drawn by a program crosses the screen in a fraction of the time a hand needs to aim at a small target. One-sided: a slow reach proves little, a script can always wait.' },

    // ---- C. Click behaviour -----------------------------------------------------------------------
    { key: 'click_interval_variance', label: 'Click interval variance (CV)', group: 'click', unit: '', weight: 1, human: [0.25, 3], robot: [0, 0.05], humanWeight: 0.5, minSamples: 3,
      assumption: 'CV of time between clicks (gaps up to 10 s). Fixed-interval automation is ≈0; randomised bots are not caught here.' },
    { key: 'click_position_variance', label: 'Click position variance', group: 'click', unit: '', weight: 1, human: [0.01, 0.5], robot: [0, 0.0004], minSamples: 3, scale: 'log', pointerTypes: ['mouse', 'pen'],
      assumption: 'Variance of the click offset from the target centre, in half-sizes of the target. Exact-centre clicking has none.' },
    { key: 'click_center_distance', label: 'Click centre distance', group: 'click', unit: '0–1', weight: 1, human: [0.12, 0.9], robot: [0, 0.03], minSamples: 3, pointerTypes: ['mouse', 'pen'],
      assumption: 'Mean distance from the target centre (0 = centre, 1 = edge). Touch is excluded: fingers are scored by different rules.' },
    { key: 'pre_click_movement', label: 'Pre-click movement', group: 'click', unit: 'px', weight: 1.25, human: [25, 4000], robot: [0, 3], humanWeight: 0.25, minSamples: 3, scale: 'log', pointerTypes: ['mouse', 'pen'],
      assumption: 'Continuous path length in the 500 ms before pointerdown: jumps (faster than 10 000 px/s, or across a pause) are not movement. A teleporting pointer has none (Phase 0: every agent product did this). Keyboard-only users click with no movement too.' },
    { key: 'post_click_movement', label: 'Post-click movement', group: 'click', unit: 'px', weight: 0.75, human: [1, 3000], robot: [0, 0.3], minSamples: 3, scale: 'log', pointerTypes: ['mouse', 'pen'],
      assumption: 'Path length in the 500 ms after pointerup. People move on; a script waits for its next step.' },
    { key: 'click_hold_time', label: 'Click hold time', group: 'click', unit: 'ms', weight: 1.25, human: [40, 600], robot: [0, 15], humanWeight: 0.4, minSamples: 3, scale: 'log',
      assumption: 'Median time from pointerdown to pointerup. A finger holds a button for 50–150 ms; automation usually sends the release straight after the press. NOT a signature: tap-to-click on a touchpad also produces near-instant releases.' },

    // ---- D. Interaction timing --------------------------------------------------------------------
    { key: 'action_interval_variance', label: 'Action interval variance (CV)', group: 'timing', unit: '', weight: 1, human: [0.4, 4], robot: [0, 0.08], humanWeight: 0.5, minSamples: 5,
      assumption: 'CV of time between actions (click, typing burst, scroll gesture).' },
    { key: 'idle_gap_count', label: 'Silent idle gaps', group: 'timing', unit: 'count', weight: 1, human: [0, 0.3], robot: [0.8, 1], humanWeight: 0.4, minSamples: 2,
      assumption: 'Pauses ≥ 2 s between actions with no pointer, wheel or key activity inside them. Scored on their share of all long pauses: an LLM agent waits motionless for its model; a person thinking still moves.' },
    { key: 'typing_cadence_variance', label: 'Typing cadence variance (CV)', group: 'timing', unit: '', weight: 1, human: [0.25, 2], robot: [0, 0.08], minSamples: 8,
      assumption: 'CV of keydown intervals inside typing bursts. Only timing is used, never the keys.' },
    { key: 'typing_speed', label: 'Typing interval (median)', group: 'timing', unit: 'ms', weight: 1, human: [50, 3000], robot: [0, 25], humanWeight: 0.4, signature: true, minSamples: 6, scale: 'log',
      assumption: 'Median time between character keydowns inside typing bursts. Even very fast typists stay around 80–120 ms; keys a few ms apart are generated. Irregular but superhuman typing is caught here, not by the variance.' },
    { key: 'key_hold_time', label: 'Key hold time', group: 'timing', unit: 'ms', weight: 1.25, human: [35, 400], robot: [0, 15], humanWeight: 0.4, signature: true, minSamples: 5, scale: 'log', pointerTypes: ['mouse', 'pen'],
      assumption: 'Median time from a character keydown to its keyup, paired in order (the key itself is never read). Fingers hold keys 60–150 ms; automation releases them within a few ms. Soft keyboards and some assistive tools also release instantly; touch sessions are not scored.' },
    { key: 'keyboard_event_coverage', label: 'Keyboard event coverage', group: 'timing', unit: 'keydowns / char', weight: 1, human: [0.8, 1.6], robot: [0, 0.2], humanWeight: 0.4, minSamples: 5,
      assumption: 'Character keydowns ÷ characters inserted (lengths only, from InputEvent.data). Injected text has no keydowns. Autofill, paste, IME and voice input are legitimate low values.' },
    { key: 'scroll_delta_variance', label: 'Scroll delta variance (CV)', group: 'timing', unit: '', weight: 0.5, human: [0.2, 4], robot: [0, 0.02], minSamples: 6,
      assumption: 'CV of wheel deltas. A notched mouse wheel sends identical deltas by design, so uniform multiples of a notch are reported as "notched wheel" and not scored.' },
  ],
}

/** @param {string} key */
export function featureRule(key, config = SCORING_CONFIG) {
  return config.features.find((f) => f.key === key)
}

/**
 * The initial observation window and the decision taken at its end (observation.js). Everything an
 * administrator may change lives here; the lab page lets you change it per session.
 */
export const OBSERVATION_CONFIG = {
  /** Length of the initial observation, seconds. The lab offers 10, 30 and 60. */
  observationWindowSeconds: 30,
  /** Robot score (0–100) at or above which a session with sufficient data is blocked (simulated). */
  blockingThreshold: 85,
  /** When the first evaluation is uncertain, observe for another `extensionSeconds`... */
  extendOnUncertain: true,
  extensionSeconds: 30,
  /** ...but never beyond this many seconds of observation in total. */
  maxObservationSeconds: 60,
  /**
   * What must have been collected before a session may be classified at all. Reaching the end of the
   * window is not enough. An inactive visitor fails these and is UNCERTAIN, never a robot.
   */
  requirements: {
    minPointerSamples: 150,     // pointermove samples analysed
    minMovementSequences: 5,    // separate movements (reaches)
    minInteractions: 3,         // presses, typing bursts and scroll gestures
    minFeatureGroups: 3,        // of the 4 groups, how many need scored measurements
    minGroupCoverage: 0.3,      // ...where a group counts if this share of its weight has data
    minDataQuality: 50,
    /**
     * Presses the pointer reached by jumping. An agent that clicks by coordinates never produces the
     * movement the first two requirements ask for; this many teleports stand in for them, so it is
     * judged instead of waiting for movement that will never come.
     */
    teleportPressesForMovement: 4,
  },
}
