// Seamless DJ beatmatch & tempo-glide engine.
// Pure math and planning (no DOM, no audio nodes):
//  - Wide-range tempo bridging (up to +/-16% via shared dual-deck tempo ramping, plus half/double-time)
//  - C2 smootherstep & C1-continuous cubic Hermite curves so tempo changes have zero audible corner/jerk
//  - Psychoacoustic return-to-native-tempo timing (imperceptible %/s rate, optionally bar-aligned)
//  - Silent pre-fade phase re-snap to cancel HTMLAudioElement.play() startup latency

import { tempoRatio, phaseError } from './beats.js';

export const BEATMATCH_STYLE = 'beatmatch';
export const BEATMATCH_MAX_SECONDS = 36;      // allows full 16-bar blends even at 110-128 BPM (32 s at 120 BPM)
export const BEATMATCH_LONG_SECONDS = 48;     // harmonic & close-tempo 32-bar ceiling
export const DEFAULT_MAX_BRIDGE = 'any';      // default: always beatmatch (using closest 1x/0.5x/2x octave) and glide back
export const MIN_BRIDGE_STRETCH = 0.08;
export const MAX_BRIDGE_STRETCH = 0.16;
export const ANY_BRIDGE_STRETCH = 1.0;        // covers all possible BPM pairs after octave folding (worst case is sqrt(2)-1 = 41.4%)
export const MAX_OUT_DRIFT = 0.06;            // never bend the outgoing song more than +/-6% so it always sounds natural
export const MAX_SINGLE_DECK_STRETCH = 0.095; // soft cap on initial incoming stretch before sharing the load with outgoing

export const BRIDGE_CHOICES = Object.freeze([
  { id: 'any', label: 'Any (default)' },
  { id: 0.16, label: '±16%' },
  { id: 0.12, label: '±12%' },
  { id: 0.08, label: '±8%' }
]);

export const GLIDE_PROFILES = Object.freeze({
  slow: Object.freeze({ id: 'slow', label: 'Ultra-smooth', ratePerSec: 0.0022, minSec: 6, maxSec: 32 }),
  balanced: Object.freeze({ id: 'balanced', label: 'Natural', ratePerSec: 0.0032, minSec: 5, maxSec: 24 }),
  brisk: Object.freeze({ id: 'brisk', label: 'Brisk', ratePerSec: 0.005, minSec: 3.5, maxSec: 16 })
});

export const OUT_HOLD_PROFILES = Object.freeze({
  short: Object.freeze({ id: 'short', label: 'Short', outStart: 0.50, maxSeconds: 32 }),
  balanced: Object.freeze({ id: 'balanced', label: 'Balanced', outStart: 0.60, maxSeconds: 36 }),
  long: Object.freeze({ id: 'long', label: 'Long (default)', outStart: 0.70, maxSeconds: 44 }),
  extended: Object.freeze({ id: 'extended', label: 'Extended', outStart: 0.78, maxSeconds: 52 })
});

export const DEFAULT_GLIDE_PROFILE = 'balanced';
export const DEFAULT_OUT_HOLD = 'long';

const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
const finite = (value) => Number.isFinite(value);

/** Normalize a saved glide profile name */
export function normalizeGlideProfile(value) {
  return typeof value === 'string' && Object.hasOwn(GLIDE_PROFILES, value) ? value : DEFAULT_GLIDE_PROFILE;
}

/** Normalize the outgoing-track hold profile ('short' | 'balanced' | 'long' | 'extended') */
export function normalizeOutHold(value) {
  return typeof value === 'string' && Object.hasOwn(OUT_HOLD_PROFILES, value) ? value : DEFAULT_OUT_HOLD;
}

/** Resolve the outgoing-track hold profile object */
export function outHoldProfile(value) {
  return OUT_HOLD_PROFILES[normalizeOutHold(value)];
}

/** Normalize the user's max tempo-bridge setting: 'any' or a numeric stretch clamped to [0.08, 0.16] */
export function normalizeBridgeStretch(value) {
  if (value === 'any' || value === Infinity || value === 'Infinity') return 'any';
  const n = Number(value);
  return finite(n) ? Math.round(clamp(n, MIN_BRIDGE_STRETCH, MAX_BRIDGE_STRETCH) * 100) / 100 : DEFAULT_MAX_BRIDGE;
}

/** Convert a normalized bridge setting ('any' or number) into the numeric limit passed to tempoRatio() */
export function bridgeStretchLimit(value) {
  const norm = normalizeBridgeStretch(value);
  return norm === 'any' ? ANY_BRIDGE_STRETCH : norm;
}

/** Whether a transitionStyle id is our Seamless DJ mode */
export const isBeatmatchStyle = (style) => style === BEATMATCH_STYLE;

/**
 * Perlin's C2 smootherstep on [0, 1]: zero 1st and 2nd derivatives at both ends
 * so listeners never perceive a sudden start or stop of tempo acceleration.
 */
export function smootherstep(t) {
  const x = clamp(Number(t) || 0, 0, 1);
  return x * x * x * (x * (x * 6 - 15) + 10);
}

/** First derivative of smootherstep with respect to t in [0, 1] */
export function smootherstepDerivative(t) {
  const x = clamp(Number(t) || 0, 0, 1);
  return 30 * x * x * (1 - x) * (1 - x);
}

/**
 * Cubic Hermite interpolation on t in [0, 1] from `from` (with initial normalized slope `m0 = dy/dt`)
 * to `to` (with zero ending slope `m1 = 0`). Used when handing off from a running dual-deck ramp into
 * the post-mix tempo glide so the rate AND its slope are C1-continuous without overshoot.
 */
export function hermiteGlide(t, from, to, m0 = 0) {
  const x = clamp(Number(t) || 0, 0, 1);
  const delta = to - from;
  if (Math.abs(delta) < 1e-12) return to;
  // Limit initial slope to [0, 2.5 * delta] in the direction of `delta` so the curve stays strictly monotonic
  // (a cubic Hermite with m1 = 0 is monotone whenever m0 has the same sign as delta and |m0| <= 3 * |delta|).
  const sameSign = m0 * delta > 0;
  const slope = sameSign ? Math.sign(delta) * Math.min(Math.abs(m0), Math.abs(delta) * 2.5) : 0;
  const x2 = x * x;
  const x3 = x2 * x;
  const h00 = 2 * x3 - 3 * x2 + 1;
  const h10 = x3 - 2 * x2 + x;
  const h01 = -2 * x3 + 3 * x2;
  return h00 * from + h10 * slope + h01 * to;
}

/**
 * Plan a DJ beatmatch + tempo bridge between two beat grids.
 *
 * When `dualRamp` is enabled and the two tempos differ meaningfully (> 0.4%):
 *  - During the early part of the blend (`0 .. rampStart`), the incoming song enters strictly beatmatched
 *    to `bpmStart` (typically `bpmOut`, or slightly shifted toward `bpmIn` if the gap exceeds 9.5% so
 *    neither deck ever sounds unnaturally stretched).
 *  - Across `rampStart .. rampEnd` (centred around and after the bass swap), BOTH decks glide together
 *    on a C2 smootherstep curve from `bpmStart` to `bpmBridge` while keeping `rateIn / rateOut === ratio`
 *    constant at every millisecond — beats stay 100% locked throughout the ramp.
 *  - `bpmBridge` never bends the outgoing track beyond `maxOutDrift` (default 5.5%) and never overshoots `bpmIn`.
 *  - After the outgoing track leaves, the incoming track smoothly finishes gliding from `bpmBridge` to `bpmIn`
 *    at an imperceptible psychoacoustic rate.
 *
 * Returns null if either grid is missing or the tempo gap exceeds `maxStretch` (including half/double-time).
 */
export function planTempoBridge(gridOut, gridIn, {
  maxStretch = DEFAULT_MAX_BRIDGE,
  dualRamp = true,
  maxOutDrift = MAX_OUT_DRIFT,
  rampStart = 0.4,
  rampEnd = 0.96
} = {}) {
  if (!gridOut || !gridIn || !(gridOut.bpm > 0) || !(gridIn.bpm > 0)) return null;
  const limit = maxStretch === 'any' || maxStretch === Infinity ? ANY_BRIDGE_STRETCH : maxStretch;
  const match = tempoRatio(gridOut.bpm, gridIn.bpm, limit);
  if (!match) return null;
  // Keep incoming playbackRate inside browser time-stretch safety range [0.55, 1.85]
  if (match.ratio < 0.55 || match.ratio > 1.85) return null;

  const bpmOut = gridOut.bpm;
  const bpmIn = match.bpmIn; // effective incoming BPM (already half/double-time resolved)
  const ratio = match.ratio; // bpmOut / bpmIn
  const delta = Math.abs(ratio - 1);

  const gridIn2 = Object.assign({}, gridIn, {
    bpm: bpmIn,
    period: 60 / bpmIn,
    offset: gridIn.downbeat ?? gridIn.offset
  });
  const bars = !!(gridOut.phrase && gridIn.phrase && finite(gridOut.downbeat) && finite(gridIn.downbeat) &&
    Math.abs(gridIn2.period / gridIn.period - 1) < 0.02);

  // Determine dual-deck ramp endpoints.
  // Always start at bpmOut (outStart = 1.0) so the playing outgoing track NEVER has a sudden
  // speed step when the mix begins; for wide tempo gaps (> 9.5%), start the shared C2 ramp
  // earlier in the blend (while incoming is still quiet) so both decks share the stretch smoothly.
  const canRamp = !!dualRamp && delta > 0.004;
  const bpmStart = bpmOut;
  let bpmBridge = bpmOut;
  let effectiveRampStart = rampStart;

  if (canRamp) {
    if (delta > MAX_SINGLE_DECK_STRETCH) {
      // Wait until the incoming track is well-established (~25%) before starting the dual-deck ramp
      // so initial kick lock is rock-solid first
      effectiveRampStart = Math.min(rampStart, 0.25);
    }

    // Target tempo reached by the end of the blend:
    // - Small gaps (<= 3.5%): go all the way to bpmIn during the blend so the incoming track lands at native tempo!
    // - Larger gaps: advance as far toward bpmIn as `maxOutDrift` on the outgoing deck allows (up to 65% of the gap
    //   or maxOutDrift, whichever is smaller), leaving the rest for the silky post-mix glide.
    const maxOutBpm = bpmIn > bpmOut ? bpmOut * (1 + maxOutDrift) : bpmOut * (1 - maxOutDrift);
    const shareTarget = delta <= 0.035 ? bpmIn : bpmOut + (bpmIn - bpmOut) * 0.65;
    bpmBridge = bpmIn > bpmOut
      ? Math.min(bpmIn, maxOutBpm, shareTarget)
      : Math.max(bpmIn, maxOutBpm, shareTarget);
    if (bpmIn > bpmOut && bpmBridge < bpmStart) bpmBridge = bpmStart;
    if (bpmIn < bpmOut && bpmBridge > bpmStart) bpmBridge = bpmStart;
  }

  const outStart = 1;
  const outEnd = bpmBridge / bpmOut;
  const inStart = ratio;
  const inEnd = bpmBridge / bpmIn;
  const rampActive = canRamp && Math.abs(outEnd - outStart) > 0.001;

  return {
    ratio,
    delta,
    bpmOut,
    bpmIn,
    nativeBpmIn: gridIn.bpm,
    gridOut,
    gridIn: gridIn2,
    ...(bars ? { bars: true } : {}),
    dualRamp: rampActive,
    bpmStart,
    bpmBridge,
    outStart,
    outEnd,
    inStart,
    inEnd,
    rampStart: clamp(effectiveRampStart, 0, 0.8),
    rampEnd: clamp(Math.max(effectiveRampStart + 0.1, rampEnd), 0.2, 1),
    remainingDelta: Math.abs(inEnd - 1),
    halfOrDouble: Math.abs(gridIn2.period / gridIn.period - 1) >= 0.02
  };
}

/**
 * Evaluate exact dual-deck playback rates at blend progress `p` in [0, 1].
 * Invariant: `inRate / outRate === bridge.ratio` at every instant so beat phase never drifts during the ramp.
 */
export function bridgeRatesAt(bridge, progress, baseRate = 1, blendSeconds = 16) {
  const p = clamp(Number(progress) || 0, 0, 1);
  const rate = finite(baseRate) && baseRate > 0 ? baseRate : 1;
  if (!bridge) return { outRate: rate, inRate: rate, masterBpm: null, rampProgress: 0, slopeInPerSec: 0 };

  if (!bridge.dualRamp) {
    return {
      outRate: rate * bridge.outStart,
      inRate: rate * bridge.inStart,
      masterBpm: bridge.bpmStart * rate,
      rampProgress: 0,
      slopeInPerSec: 0
    };
  }

  const span = Math.max(1e-4, bridge.rampEnd - bridge.rampStart);
  const u = clamp((p - bridge.rampStart) / span, 0, 1);
  const s = smootherstep(u);
  const master = bridge.bpmStart + (bridge.bpmBridge - bridge.bpmStart) * s;
  const outFactor = master / bridge.bpmOut;
  const inFactor = master / bridge.bpmIn;

  // Derivative d(inRate)/dt in rate-units per real second (for C1 handoff to post-mix glide)
  const rampRealSec = Math.max(0.5, (finite(blendSeconds) && blendSeconds > 0 ? blendSeconds : 16) * span);
  const dMasterDu = (bridge.bpmBridge - bridge.bpmStart) * smootherstepDerivative(u);
  const slopeInPerSec = rate * (dMasterDu / bridge.bpmIn) / rampRealSec;

  return {
    outRate: rate * outFactor,
    inRate: rate * inFactor,
    masterBpm: master * rate,
    rampProgress: u,
    slopeInPerSec
  };
}

/**
 * Psychoacoustic return-to-native-tempo duration in seconds.
 * Scales smoothly with the remaining speed difference so large gaps never feel rushed and tiny gaps
 * don't linger needlessly. When `gridIn` is provided and `snapBars` is true, aligns the end to an
 * even number of bars (2-bar phrase step) within [minSec, maxSec].
 */
export function glideDuration(rateDelta, { profile = DEFAULT_GLIDE_PROFILE, gridIn = null, baseRate = 1, snapBars = false } = {}) {
  const delta = Math.abs(Number(rateDelta) || 0);
  if (delta < 1e-4) return 0;
  const cfg = GLIDE_PROFILES[normalizeGlideProfile(profile)];
  let sec = clamp(delta / cfg.ratePerSec, cfg.minSec, cfg.maxSec);
  if (snapBars && gridIn?.period > 0) {
    const rate = finite(baseRate) && baseRate > 0 ? baseRate : 1;
    const twoBars = (8 * gridIn.period) / rate;
    if (twoBars > 0.5 && twoBars <= cfg.maxSec) {
      const snapped = Math.max(1, Math.round(sec / twoBars)) * twoBars;
      if (snapped >= cfg.minSec * 0.8 && snapped <= cfg.maxSec * 1.15) sec = snapped;
    }
  }
  return sec;
}

/**
 * Compute a silent pre-fade seek target for the incoming deck to cancel HTMLAudioElement.play() startup latency.
 * Only triggers when the deck is still silent (gain = 0), phase error exceeds `thresholdSec` (default 15 ms),
 * and the adjusted target sits safely inside an already-buffered range (never triggering an HLS re-fetch).
 */
export function computePhaseResnap(match, outTime, inTime, {
  outRate = 1,
  buffered = null,
  duration = Infinity,
  thresholdSec = 0.015,
  maxShiftBeats = 0.48
} = {}) {
  if (!match?.gridOut || !match?.gridIn || !finite(outTime) || !finite(inTime)) return null;
  const aheadBeats = phaseError(match.gridOut, outTime, match.gridIn, inTime);
  if (!finite(aheadBeats)) return null;
  const rate = finite(outRate) && outRate > 0 ? outRate : 1;
  const errorSec = aheadBeats * match.gridOut.period / rate;
  if (Math.abs(errorSec) < thresholdSec || Math.abs(aheadBeats) > maxShiftBeats) return null;

  // If incoming is ahead by `aheadBeats` beats, move its playhead back by that amount in its own media seconds
  const target = inTime - aheadBeats * match.gridIn.period;
  const maxTime = finite(duration) && duration > 1 ? duration - 1 : Infinity;
  if (!(target >= 0) || target > maxTime) return null;

  // When buffer info is supplied, only seek inside an existing buffered range
  if (buffered && typeof buffered.length === 'number') {
    let covered = false;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= target + 0.02 && buffered.end(i) >= target + 0.25) {
        covered = true;
        break;
      }
    }
    if (!covered) return null;
  }

  return { target, errorMs: errorSec * 1000, shiftSec: target - inTime };
}

/** Human-readable summary of a tempo bridge for logs and the live monitor */
export function describeBridge(bridge) {
  if (!bridge) return '';
  const a = bridge.bpmOut.toFixed(1);
  const b = bridge.nativeBpmIn.toFixed(1);
  if (Math.abs(bridge.ratio - 1) < 0.004) return `locked at ${a} BPM`;
  const kind = bridge.halfOrDouble ? ' (half/double-time)' : '';
  if (bridge.dualRamp) return `${a} → ${b} BPM dual-deck bridge${kind}`;
  return `${a} → ${b} BPM beatmatch${kind}`;
}
