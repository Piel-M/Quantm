// Seamless DJ beatmatch & tempo-glide engine.
// Pure math and planning (no DOM, no audio nodes):
//  - Wide-range tempo bridging (up to +/-16% via shared dual-deck tempo ramping, plus half/double-time)
//  - C2 smootherstep & C1-continuous cubic Hermite curves so tempo changes have zero audible corner/jerk
//  - Psychoacoustic return-to-native-tempo timing (imperceptible %/s rate, optionally bar-aligned)
//  - Silent pre-fade phase re-snap to cancel HTMLAudioElement.play() startup latency

import { tempoRatio, phaseError } from './beats.js';
import { tempoFit, keyRelation } from './mixorder.js';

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
  slow: Object.freeze({ id: 'slow', label: 'Ultra-smooth', ratePerSec: 0.0014, minSec: 8, maxSec: 45 }),
  balanced: Object.freeze({ id: 'balanced', label: 'Natural', ratePerSec: 0.0024, minSec: 6, maxSec: 34 }),
  brisk: Object.freeze({ id: 'brisk', label: 'Brisk', ratePerSec: 0.0045, minSec: 4, maxSec: 18 })
});

export const OUT_HOLD_PROFILES = Object.freeze({
  short: Object.freeze({ id: 'short', label: 'Short', outStart: 0.62, maxSeconds: 32, tailFrac: 0.44 }),
  balanced: Object.freeze({ id: 'balanced', label: 'Balanced', outStart: 0.72, maxSeconds: 38, tailFrac: 0.50 }),
  long: Object.freeze({ id: 'long', label: 'Long (default)', outStart: 0.84, maxSeconds: 48, tailFrac: 0.58 }),
  extended: Object.freeze({ id: 'extended', label: 'Extended', outStart: 0.89, maxSeconds: 58, tailFrac: 0.64 })
});

export const DROP_MODE_PROFILES = Object.freeze({
  last: Object.freeze({
    id: 'last',
    label: 'Last drop (default)',
    shortLabel: 'Dernier drop',
    minFrac: 0.45,
    maxFrac: 0.93,
    useSoftDrops: true,
    usePhraseDrops: true,
    preferEarlier: false
  }),
  aggressive: Object.freeze({
    id: 'aggressive',
    label: 'Aggressive drop',
    shortLabel: 'Agressif',
    minFrac: 0.32,
    maxFrac: 0.90,
    useSoftDrops: true,
    usePhraseDrops: true,
    preferEarlier: true
  }),
  outro: Object.freeze({
    id: 'outro',
    label: 'End / Outro',
    shortLabel: 'Outro',
    minFrac: 1,
    maxFrac: 1,
    useSoftDrops: false,
    usePhraseDrops: false,
    preferEarlier: false
  })
});

export const DEFAULT_GLIDE_PROFILE = 'balanced';
export const DEFAULT_OUT_HOLD = 'long';
export const DEFAULT_DROP_MODE = 'last';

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

/** Normalize the Seamless DJ drop targeting mode ('last' | 'aggressive' | 'outro') */
export function normalizeDropMode(value) {
  return typeof value === 'string' && Object.hasOwn(DROP_MODE_PROFILES, value) ? value : DEFAULT_DROP_MODE;
}

/** Resolve the Seamless DJ drop targeting profile object */
export function dropModeProfile(value) {
  return DROP_MODE_PROFILES[normalizeDropMode(value)];
}

/**
 * Pick the best upcoming drop-out point on the outgoing track so Seamless DJ transitions hit ON the drop
 * instead of drifting into a late outro fade-out.
 *
 * Priority order (when mode !== 'outro'):
 *  1. Hard breakdown -> drop (`analysis.bassReturns`) inside `[minFrac, maxFrac]` (and before `outroStart`).
 *  2. Soft / short break drop (`analysis.softDrops`) inside `[minFrac, maxFrac]`.
 *  3. Strong 8/16-bar phrase lift (`analysis.phraseDrops`) in the last third (or mid-track in `aggressive` mode)
 *     when the song has continuous kicks with no silent breakdown.
 *  4. In `aggressive` mode with a known grid but no detected lifts: a clean 8-bar phrase anchor around 72-80%.
 *
 * Returns `{ time, kind, contrast }` or `null` if past all eligible drops (or mode === 'outro').
 */
export function pickTargetDropOut(analysis, {
  duration,
  now = 0,
  rate = 1,
  mode = DEFAULT_DROP_MODE,
  grid = null,
  outroStart = null
} = {}) {
  const prof = dropModeProfile(mode);
  if (prof.id === 'outro' || !(duration > 40)) return null;
  const g = grid || analysis?.grid || null;
  const bar = g?.period > 0 ? 4 * g.period : 2 * rate;
  const minLead = Math.min(6 * rate, Math.max(2 * rate, bar));
  const ceiling = outroStart != null && outroStart > duration * 0.5
    ? Math.min(duration * prof.maxFrac, outroStart - bar * 0.5)
    : duration * prof.maxFrac;
  const floor = Math.max(duration * prof.minFrac, now + minLead);
  if (!(ceiling > floor)) return null;

  const eligible = list => (Array.isArray(list) ? list : [])
    .filter(d => finite(d?.time) && d.time >= floor && d.time <= ceiling);

  const pickFrom = (list, { preferEarly = false } = {}) => {
    if (!list.length) return null;
    if (preferEarly && duration >= 180 && list.length >= 2) {
      // Aggressive mode on longer tracks (>= 3 min): prefer a strong drop in the 45-78% zone rather than waiting until 88%
      const sweet = list.filter(d => d.time <= duration * 0.78);
      if (sweet.length) return sweet.at(-1);
    }
    return list.at(-1); // Last drop in the track!
  };

  // 1) True breakdown -> drop (highest priority)
  const hard = eligible(analysis?.bassReturns);
  if (hard.length) {
    const picked = pickFrom(hard, { preferEarly: prof.preferEarlier });
    return { time: picked.time, kind: picked.kind || 'breakdown', contrast: picked.contrast ?? 2 };
  }

  // 2) Short / partial-bass break -> drop
  if (prof.useSoftDrops) {
    const soft = eligible(analysis?.softDrops);
    if (soft.length) {
      const picked = pickFrom(soft, { preferEarly: prof.preferEarlier });
      return { time: picked.time, kind: 'soft', contrast: picked.contrast ?? 1.35 };
    }
  }

  // 3) 8/16-bar energetic phrase lift (for continuous-kick tracks with no breakdown)
  if (prof.usePhraseDrops) {
    const phraseFloor = Math.max(floor, duration * (prof.id === 'aggressive' ? 0.52 : 0.62));
    const phrases = (Array.isArray(analysis?.phraseDrops) ? analysis.phraseDrops : [])
      .filter(d => finite(d?.time) && d.time >= phraseFloor && d.time <= ceiling);
    if (phrases.length) {
      // Pick the strongest phrase lift in the target window (tie-break toward the later phrase)
      let best = phrases[0];
      for (const p of phrases) {
        if ((p.contrast || 1) >= (best.contrast || 1) - 0.04) best = p;
      }
      if (prof.id === 'aggressive' || (best.contrast || 1) >= 1.03) {
        return { time: best.time, kind: 'phrase', contrast: best.contrast ?? 1.05 };
      }
    }
  }

  // 4) Aggressive fallback when track has a solid beatgrid (full analysis done) but flat energy:
  //    anchor a crisp 8-bar phrase swap around 74% instead of riding into an outro fade.
  if (prof.id === 'aggressive' && analysis?.full && g?.period > 0) {
    const origin = finite(g.downbeat) ? g.downbeat : (g.offset || 0);
    const phraseStep = 8 * bar;
    const target = Math.min(ceiling, Math.max(floor, duration * 0.74));
    const snapped = origin + Math.round((target - origin) / phraseStep) * phraseStep;
    if (snapped >= floor && snapped <= ceiling) {
      return { time: snapped, kind: 'phrase-grid', contrast: 1 };
    }
  }

  return null;
}

/**
 * Plan rhythmic DJ bass recalls (call-and-response / bass teasing) locked to the bar grid of a blend:
 *  - Pre-swap tease(s): brief 2-beat bass flicks where incoming B punches through on the tail of a phrase
 *    (4 bars and/or 2 bars before the main swap), announcing the incoming groove before snapping back to A.
 *  - Post-swap recall: 4 bars after the main swap (while outgoing A still rides in mids/highs), a short
 *    2-beat musical recall lets A answer briefly before handing the low-end permanently to B.
 *
 * Returns an array of `{ start, end, target, edge, kind }` in normalized blend progress [0, 1],
 * where `target` is B's bass share during the recall (0..1; near 1 = B tease, near 0.35 = A recall).
 */
export function planBassRecalls({ seconds, barSec, bassCenter = 0.5, outStart = 0.78, enabled = true } = {}) {
  if (!enabled || !(seconds >= 12) || !(barSec > 0.4)) return [];
  const beatFrac = (barSec / 4) / seconds;
  const barFrac = barSec / seconds;
  const edge = clamp(beatFrac * 0.18, 0.004, 0.025);
  const recalls = [];

  // Pre-swap tease windows (incoming B teases its kick/bass for 2 beats at phrase endings before the swap)
  const barsBeforeSwap = (bassCenter * seconds) / barSec;
  if (barsBeforeSwap >= 6) {
    // 4 bars before swap: beats 3-4 of that bar
    const s1 = bassCenter - 3.5 * barFrac;
    const e1 = bassCenter - 3.0 * barFrac;
    if (s1 > 0.08 && e1 < bassCenter - barFrac) {
      recalls.push({ start: s1, end: e1, target: 0.82, edge, kind: 'tease' });
    }
  }
  if (barsBeforeSwap >= 3.5) {
    // 2 bars before swap: beats 3-4 right before the final build bar
    const s2 = bassCenter - 1.5 * barFrac;
    const e2 = bassCenter - 1.0 * barFrac;
    if (s2 > 0.12 && e2 < bassCenter - 0.5 * barFrac) {
      recalls.push({ start: s2, end: e2, target: 0.92, edge, kind: 'tease' });
    }
  }

  // Post-swap recall (outgoing A briefly recalls on beats 3-4 of bar +4 while still at full volume)
  const holdEnd = Math.max(bassCenter, Math.min(0.92, outStart ?? 0.78));
  const barsAfterSwapHeld = ((holdEnd - bassCenter) * seconds) / barSec;
  if (barsAfterSwapHeld >= 4.5) {
    const s3 = bassCenter + 3.5 * barFrac;
    const e3 = bassCenter + 4.0 * barFrac;
    if (e3 < holdEnd - 0.25 * barFrac) {
      recalls.push({ start: s3, end: e3, target: 0.35, edge, kind: 'recall' });
    }
  }

  return recalls;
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

/** Normalize an optional fixed Master BPM lock (null = free/auto, or 60..220 BPM) */
export function normalizeMasterBpm(value) {
  if (value == null || value === '' || value === false || value === 'auto') return null;
  const n = Number(value);
  if (!finite(n) || n < 60 || n > 220) return null;
  return Math.round(n * 2) / 2;
}

/** Compute the playbackRate required for a track at `nativeBpm` to play at `masterBpm` (octave-folded cleanly). */
export function masterRateFor(nativeBpm, masterBpm, baseRate = 1) {
  const bRate = finite(baseRate) && baseRate > 0 ? baseRate : 1;
  const target = normalizeMasterBpm(masterBpm);
  if (!target || !(nativeBpm > 0)) return bRate;
  const fit = tempoRatio(target, nativeBpm, ANY_BRIDGE_STRETCH);
  if (!fit) return bRate;
  return clamp(bRate * fit.ratio, 0.55, 1.85);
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
  rampEnd = 0.96,
  masterBpm = null
} = {}) {
  if (!gridOut || !gridIn || !(gridOut.bpm > 0) || !(gridIn.bpm > 0)) return null;
  const limit = maxStretch === 'any' || maxStretch === Infinity ? ANY_BRIDGE_STRETCH : maxStretch;
  const lockedMaster = normalizeMasterBpm(masterBpm);
  if (lockedMaster) {
    const outFit = tempoRatio(lockedMaster, gridOut.bpm, ANY_BRIDGE_STRETCH);
    const inFit = tempoRatio(lockedMaster, gridIn.bpm, ANY_BRIDGE_STRETCH);
    if (outFit && inFit && outFit.ratio >= 0.55 && outFit.ratio <= 1.85 && inFit.ratio >= 0.55 && inFit.ratio <= 1.85) {
      const ratio = inFit.ratio / outFit.ratio;
      // Preserve beat-phase invariant: inRate / gridIn2.period === outRate / gridOut.period
      const alignedBpmIn = gridOut.bpm * (inFit.bpmIn / outFit.bpmIn);
      const gridIn2 = Object.assign({}, gridIn, {
        bpm: alignedBpmIn,
        period: 60 / alignedBpmIn,
        offset: gridIn.downbeat ?? gridIn.offset
      });
      const bars = !!(gridOut.phrase && gridIn.phrase && finite(gridOut.downbeat) && finite(gridIn.downbeat) &&
        Math.abs(gridIn2.period / gridIn.period - 1) < 0.02);
      return {
        ratio,
        delta: Math.abs(ratio - 1),
        bpmOut: gridOut.bpm,
        bpmIn: alignedBpmIn,
        nativeBpmIn: gridIn.bpm,
        gridOut,
        gridIn: gridIn2,
        ...(bars ? { bars: true } : {}),
        dualRamp: false,
        lockedMaster,
        bpmStart: lockedMaster,
        bpmBridge: lockedMaster,
        outStart: outFit.ratio,
        outEnd: outFit.ratio,
        inStart: inFit.ratio,
        inEnd: inFit.ratio,
        rampStart: 0.4,
        rampEnd: 0.96,
        remainingDelta: 0,
        halfOrDouble: Math.abs(gridIn2.period / gridIn.period - 1) >= 0.02
      };
    }
  }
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
  if (bridge.lockedMaster) return `locked at ${bridge.lockedMaster.toFixed(1)} BPM (Master)`;
  const a = bridge.bpmOut.toFixed(1);
  const b = bridge.nativeBpmIn.toFixed(1);
  if (Math.abs(bridge.ratio - 1) < 0.004) return `locked at ${a} BPM`;
  const kind = bridge.halfOrDouble ? ' (half/double-time)' : '';
  if (bridge.dualRamp) return `${a} → ${b} BPM dual-deck bridge${kind}`;
  return `${a} → ${b} BPM beatmatch${kind}`;
}

export const PRECUE_LEAD_SEC = 15; // Start synchronized virtual pre-cue & negative count-in 15 s before transition

/**
 * Score how cleanly `candFeat` matches `currentFeat` for an easy, accurate Auto-DJ mix (0..100).
 * Prioritizes tight BPM match (including half/double-time), Camelot harmonic compatibility,
 * real analyzed beat/drop presence, and user transition history.
 */
export function scoreSmartMatch(currentFeat, candFeat, {
  maxStretch = 0.12,
  hasDrop = false,
  analyzed = false,
  history = null
} = {}) {
  const limit = maxStretch === 'any' || maxStretch === Infinity ? 0.14 : clamp(Number(maxStretch) || 0.12, 0.04, 0.25);
  const bpmA = currentFeat?.bpm;
  const bpmB = candFeat?.bpm;
  const fit = bpmA > 0 && bpmB > 0 ? tempoFit(bpmA, bpmB, limit) : null;
  const halfOrDouble = !!(fit && Math.abs(fit.ratio - bpmA / bpmB) > 1e-6);

  let score = 0;
  let stretchPct = null;
  let ok = false;
  if (fit) {
    stretchPct = Math.round(fit.stretch * 1000) / 10;
    ok = fit.ok;
    if (fit.stretch <= 0.015) score += 65;
    else if (fit.stretch <= 0.04) score += 65 - (fit.stretch - 0.015) * 400;
    else if (fit.stretch <= limit) score += 55 - ((fit.stretch - 0.04) / Math.max(0.01, limit - 0.04)) * 25;
    else score += Math.max(0, 20 - (fit.stretch - limit) * 140);
    if (halfOrDouble) score -= 6;
  } else {
    score += 12;
  }

  // Camelot harmonic compatibility (-12 .. +25 pts)
  const keyRel = currentFeat && candFeat ? keyRelation(currentFeat, candFeat) : { relation: 'unknown', confidence: 0 };
  if (keyRel.relation !== 'unknown') {
    const w = clamp((keyRel.confidence || 0) / 0.35, 0.25, 1);
    if (keyRel.relation === 'same') score += 25 * w;
    else if (keyRel.relation === 'relative') score += 22 * w;
    else if (keyRel.relation === 'neighbor') score += 18 * w;
    else if (keyRel.relation === 'energy-boost') score += 10 * w;
    else if (keyRel.relation === 'clash') score -= 12 * w;
  } else {
    score += 8;
  }

  // Reliability & structure bonuses (real analyzed beatgrid + detected drop/drums)
  if (analyzed || (candFeat?.bpmConfidence >= 0.55)) score += 6;
  if (hasDrop || candFeat?.structure?.drop || (finite(candFeat?.structure?.drumsIn) && candFeat.structure.drumsIn <= 12)) score += 4;

  // Same genre subtle bonus
  if (currentFeat?.genre && candFeat?.genre && currentFeat.genre === candFeat.genre) score += 3;

  // Respect learned user ratings
  if (history && currentFeat?.id != null && candFeat?.id != null) {
    const pair = history.pair?.(currentFeat.id, candFeat.id);
    if (pair && pair.good + pair.bad > 0) {
      const lean = (pair.good - pair.bad) / (pair.good + pair.bad + 1);
      score += lean >= 0 ? lean * 8 : lean * 22;
    }
  }

  const finalScore = Math.round(clamp(score, 0, 100));
  return {
    score: finalScore,
    ok,
    fit,
    stretchPct,
    halfOrDouble,
    keyRel,
    label: `${finalScore}%`
  };
}

/**
 * Choose the best-matching upcoming track among `candidates` (`[{ idx, feat, hasDrop, analyzed }]`).
 * Candidate 0 is assumed to be the track currently lined up next (`queue[index + 1]`).
 * Promotes another candidate only when it is strictly better by `minGain` points (or replaces a non-matching track).
 */
export function pickBestSmartCandidate(currentFeat, candidates, {
  maxStretch = 0.12,
  history = null,
  minGain = 6
} = {}) {
  if (!currentFeat || !Array.isArray(candidates) || !candidates.length) {
    return { best: null, currentNext: null, shouldPromote: false, scored: [] };
  }
  const scored = candidates.map((c, order) => ({
    ...c,
    order,
    match: scoreSmartMatch(currentFeat, c.feat, {
      maxStretch,
      hasDrop: !!c.hasDrop,
      analyzed: !!c.analyzed,
      history
    })
  }));
  const currentNext = scored[0];
  let best = currentNext;
  for (let i = 1; i < scored.length; i++) {
    const s = scored[i];
    if (s.match.score > best.match.score || (s.match.score === best.match.score && s.match.ok && !best.match.ok)) {
      best = s;
    }
  }
  const shouldPromote = best !== currentNext && best.match.ok && (
    !currentNext.match.ok || best.match.score >= currentNext.match.score + minGain
  );
  return { best, currentNext, shouldPromote, scored };
}

/**
 * Compute synchronized pre-cue virtual playhead state for the incoming deck inside the final `leadSec` (default 15 s)
 * before the planned transition starts at `mixAt`.
 * Produces negative `virtualTime` (count-in negative bars `-4, -3, -2, -1`) when the track's mix start point is
 * closer than `remSec * inRate` to 0:00, and aligns beats/drops seamlessly with `startCrossfade()`.
 */
export function computePreCueState({
  outTime,
  mixAt,
  outRate = 1,
  baseRate = 1,
  gridOut = null,
  gridIn = null,
  baseStartAt = 0,
  nextDropOutTime = null,
  dropInTime = null,
  maxStretch = DEFAULT_MAX_BRIDGE,
  dualRamp = true,
  masterBpm = null,
  leadSec = PRECUE_LEAD_SEC,
  alignFn = null
} = {}) {
  if (!finite(outTime) || !finite(mixAt)) return null;
  const rOut = finite(outRate) && outRate > 0 ? outRate : 1;
  const rBase = finite(baseRate) && baseRate > 0 ? baseRate : 1;
  const remSec = (mixAt - outTime) / rOut;
  if (!(remSec > 0) || remSec > leadSec) return null;

  const bridge = gridOut?.bpm > 0 && gridIn?.bpm > 0
    ? planTempoBridge(gridOut, gridIn, { maxStretch, dualRamp, masterBpm })
    : null;
  const ratio = bridge ? bridge.ratio : 1;
  const inRate = bridge ? (bridge.lockedMaster ? rBase * bridge.inStart : rOut * ratio) : rBase;

  let startAt = Math.max(0, finite(baseStartAt) ? baseStartAt : 0);
  if (finite(nextDropOutTime) && finite(dropInTime) && dropInTime >= 1 && nextDropOutTime > mixAt + 1 * rOut) {
    const dropOffsetSec = (nextDropOutTime - mixAt) / rOut;
    const rawStartB = dropInTime - dropOffsetSec * rOut * ratio;
    const candidateStart = Math.max(0, rawStartB);
    if (dropInTime - candidateStart >= 1.5) startAt = candidateStart;
  }

  // Phase-lock `startAt` onto the outgoing beatgrid at `mixAt` so approaching kicks & barlines line up!
  if (bridge?.gridOut && bridge?.gridIn) {
    if (typeof alignFn === 'function') {
      const aligned = alignFn(bridge, mixAt, startAt);
      if (finite(aligned) && aligned >= 0) startAt = aligned;
    } else {
      const errBeats = phaseError(bridge.gridOut, mixAt, bridge.gridIn, startAt);
      if (finite(errBeats)) {
        const shifted = startAt - errBeats * bridge.gridIn.period;
        if (shifted >= 0) startAt = shifted;
      }
    }
  }

  const virtualTime = startAt - remSec * inRate;
  const periodIn = bridge?.gridIn?.period || gridIn?.period || 0;
  const negativeBars = virtualTime < 0 && periodIn > 0 ? Math.ceil(-virtualTime / (4 * periodIn)) : 0;

  return {
    active: true,
    remSec,
    startAt,
    virtualTime,
    inRate,
    ratio,
    bridge,
    negativeBars
  };
}
