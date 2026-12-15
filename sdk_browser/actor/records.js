// GENERATED from ziplogger web_ziplogger/src/lib/behaviorLab/records.js by tools/agent-detection/sync-browser-sdk.mjs.
// Do not edit here: change the lab, run the script, and the server rules (export-detection-rules.mjs) with it.
// The plain records the collector produces and every analyzer consumes (docs/HUMAN-OR-ROBOT-LAB.md).
// Analyzers never touch the DOM, which is what lets `node --test` drive them with made-up input.

/**
 * @typedef {object} TargetBox  the clicked element's box, in viewport pixels
 * @property {number} cx
 * @property {number} cy
 * @property {number} w
 * @property {number} h
 */

/**
 * @typedef {object} LabRecord
 * @property {string} type        pointermove | pointerdown | pointerup | pointerenter | pointerleave |
 *                                pointercancel | click | dblclick | contextmenu | keydown | keyup | input |
 *                                paste | wheel | scroll | focus | blur | visibilitychange
 * @property {number} t           ms, performance.now() timebase
 * @property {boolean} trusted    Event.isTrusted: false for anything a script dispatched
 * @property {string} [pointerType] mouse | pen | touch
 * @property {number} [x]
 * @property {number} [y]
 * @property {number} [frame]   on the last sample of a pointermove event: how many samples the browser
 *                                delivered in that event (getCoalescedEvents). Absent for script events.
 * @property {TargetBox} [target]
 * @property {string} [key]       a key CATEGORY (char, backspace, enter, nav, modifier, other), never the key
 * @property {string} [inputType] InputEvent.inputType
 * @property {number} [dataLength] InputEvent.data length; -1 when there is no data. Never the data.
 * @property {number} [dy]        wheel delta in pixels (deltaMode normalised)
 * @property {number} [dx]
 * @property {number} [deltaMode] the wheel's original deltaMode
 * @property {number} [scrollY]
 * @property {boolean} [hidden]   document was hidden when the event arrived
 * @property {boolean} [coalesced] this sample came from getCoalescedEvents()
 */

/**
 * @typedef {object} FeatureValue
 * @property {string} key
 * @property {number} value          NaN when unavailable
 * @property {number} samples        observations behind the value
 * @property {boolean} available
 * @property {string} [reason]       why it is unavailable or not scored
 * @property {number} [scoreValue]   the number the scorer compares, when it is not `value`
 * @property {string} [note]         extra context shown in the dashboard
 */

/**
 * @param {string} key @param {number} value @param {number} samples
 * @param {{ reason?: string, scoreValue?: number, note?: string }} [extra]
 * @returns {FeatureValue}
 */
export function feature(key, value, samples, extra = {}) {
  // No observations means no value, whatever a running mean happens to hold before its first sample.
  const v = samples > 0 && Number.isFinite(value) ? value : NaN
  const available = Number.isFinite(v) && !extra.reason
  return { key, value: v, samples, available, ...extra }
}

/** @param {string} key @param {string} reason @returns {FeatureValue} */
export function unavailable(key, reason, samples = 0) {
  return { key, value: NaN, samples, available: false, reason }
}

/** @param {{x:number,y:number}} a @param {{x:number,y:number}} b */
export const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
