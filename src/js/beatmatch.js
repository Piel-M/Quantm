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
  slow: Object.freeze({ id: 'slow', label: 'Ultra-smooth', ratePerSec: 0.0007, calmRatePerSec: 0.0024, minSec: 10, maxSec: 65 }),
  balanced: Object.freeze({ id: 'balanced', label: 'Natural', ratePerSec: 0.0011, calmRatePerSec: 0.0032, minSec: 8, maxSec: 48 }),
  brisk: Object.freeze({ id: 'brisk', label: 'Brisk', ratePerSec: 0.0024, calmRatePerSec: 0.0050, minSec: 5, maxSec: 24 })
});

export const OUT_HOLD_PROFILES = Object.freeze({
  short: Object.freeze({ id: 'short', label: 'Short', outStart: 0.52, maxSeconds: 34, tailFrac: 0.48, fadeSec: 8 }),
  balanced: Object.freeze({ id: 'balanced', label: 'Balanced', outStart: 0.56, maxSeconds: 44, tailFrac: 0.56, fadeSec: 12 }),
  long: Object.freeze({ id: 'long', label: 'Long (default)', outStart: 0.58, maxSeconds: 54, tailFrac: 0.65, fadeSec: 16 }),
  extended: Object.freeze({ id: 'extended', label: 'Extended', outStart: 0.62, maxSeconds: 64, tailFrac: 0.72, fadeSec: 21 })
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

/**
 * Compute where the outgoing volume begins easing out (`0..1` of blend) so that:
 *  - Track A stays full through the bass swap and for a clean post-drop groove hold,
 *  - AND the audible fade-out ALWAYS spans a smooth, progressive `fadeSec` window (8-21 s)
 *    instead of chopping Track A abruptly in 2-3 seconds at the very end!
 */
export function computeOutStart(bassCenter, seconds, hold = outHoldProfile(DEFAULT_OUT_HOLD)) {
  const c = clamp(finite(bassCenter) ? bassCenter : 0.5, 0.12, 0.82);
  const sec = Math.max(4, finite(seconds) ? seconds : 24);
  const postSec = Math.max(2, sec * (1 - c));
  const desiredFade = Math.min(hold?.fadeSec ?? 14, postSec * 0.78);
  const dynamicStart = 1 - desiredFade / sec;
  return clamp(Math.max(c + 0.05, Math.min(0.76, dynamicStart)), c, 0.78);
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

/** Normalize an optional fixed numeric Master BPM lock (null = free/auto, or 60..220 BPM, 0.1 BPM precision) */
export function normalizeMasterBpm(value) {
  if (value == null || value === '' || value === false || value === 'auto' || value === 'smart') return null;
  const n = Number(value);
  if (!finite(n) || n < 60 || n > 220) return null;
  return Math.round(n * 10) / 10;
}

/** Normalize the persisted Master BPM mode: null ('Libre', default), 'smart' (Auto Smart Match), or 60..220 fixed BPM. */
export function normalizeMasterBpmSetting(value) {
  if (value === 'smart') return 'smart';
  return normalizeMasterBpm(value);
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
  history = null,
  farPenalty = 0
} = {}) {
  const rawLimit = maxStretch === 'any' || maxStretch === Infinity ? 0.14 : clamp(Number(maxStretch) || 0.12, 0.04, 0.25);
  // Smart Match's own clean-compatibility gate caps at +/-8% even when maxStretch === 'any' so a +/-18 BPM
  // track is never marked "ok" and left at queue[index + 1] when a genuinely close BPM match exists.
  const cleanLimit = Math.min(rawLimit, 0.08);
  const bpmA = currentFeat?.bpm;
  const bpmB = candFeat?.bpm;
  const fit = bpmA > 0 && bpmB > 0 ? tempoFit(bpmA, bpmB, rawLimit) : null;
  const halfOrDouble = !!(fit && Math.abs(fit.ratio - bpmA / bpmB) > 1e-6);

  let score = 0;
  let stretchPct = null;
  let ok = false;
  if (fit) {
    stretchPct = Math.round(fit.stretch * 1000) / 10;
    ok = fit.ok && fit.stretch <= cleanLimit + 1e-9;
    // BPM-dominant curve (0..82 pts): BPM proximity ALWAYS outranks harmonic key so a +/-7 BPM track
    // NEVER beats a +/-2.5 BPM track just because of Camelot key! Key cleanly breaks ties at close BPM.
    if (fit.stretch <= 0.015) score += 82;
    else if (fit.stretch <= 0.03) score += 82 - ((fit.stretch - 0.015) / 0.015) * 14;   // 82 -> 68
    else if (fit.stretch <= 0.05) score += 68 - ((fit.stretch - 0.03) / 0.02) * 26;    // 68 -> 42
    else if (fit.stretch <= 0.08) score += 42 - ((fit.stretch - 0.05) / 0.03) * 24;    // 42 -> 18
    else if (fit.stretch <= rawLimit) score += 18 - ((fit.stretch - 0.08) / Math.max(0.01, rawLimit - 0.08)) * 10; // 18 -> 8
    else score += Math.max(0, 8 - (fit.stretch - rawLimit) * 100);
    if (halfOrDouble) score -= 5;
  } else {
    score += 8;
  }

  // Camelot harmonic tie-breaker (-6 .. +10 pts — never overrides a large BPM gap!)
  const keyRel = currentFeat && candFeat ? keyRelation(currentFeat, candFeat) : { relation: 'unknown', confidence: 0 };
  if (keyRel.relation !== 'unknown') {
    const w = clamp((keyRel.confidence || 0) / 0.35, 0.25, 1);
    if (keyRel.relation === 'same') score += 10 * w;
    else if (keyRel.relation === 'relative') score += 9 * w;
    else if (keyRel.relation === 'neighbor') score += 7 * w;
    else if (keyRel.relation === 'energy-boost') score += 4 * w;
    else if (keyRel.relation === 'clash') score -= 6 * w;
  } else {
    score += 3;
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

  if (farPenalty > 0) score -= farPenalty;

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
 * Promotes another compatible candidate whenever `currentNext` is incompatible, unanalyzed, below a great match
 * threshold (< 78%), or beaten by at least `minGain` points.
 */
export function pickBestSmartCandidate(currentFeat, candidates, {
  maxStretch = 0.12,
  history = null,
  minGain = 3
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
      history,
      farPenalty: c.farPenalty || 0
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
    !currentNext.match.ok ||
    (!currentNext.analyzed && best.analyzed) ||
    (currentNext.match.score < 88 && best.match.score > currentNext.match.score) ||
    best.match.score >= currentNext.match.score + minGain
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

/**
 * Scan a track's 100 Hz LOW band (`bands.low`) to find quiet / breakdown / bassless moments where
 * a tempo adjustment can happen completely imperceptibly (zero kick reference for the ear!).
 * Returns `{ isCalmNow, nextCalmSec, calmDurationSec, threshold }` or null when bands aren't available.
 */
export function findCalmWindow(bands, nowSec, maxAheadSec = 45) {
  if (!bands?.low?.length || !(bands.rate > 0) || !finite(nowSec)) return null;
  const low = bands.low;
  const rate = bands.rate;
  const dur = bands.duration || (low.length / rate);
  if (nowSec < 0 || nowSec >= dur - 2) return null;

  // Estimate the track's energetic kick reference (80th percentile of non-zero low bins)
  const sample = [];
  const stride = Math.max(1, Math.floor(low.length / 400));
  for (let i = 0; i < low.length; i += stride) if (low[i] > 5) sample.push(low[i]);
  if (sample.length < 10) return null;
  sample.sort((a, b) => a - b);
  const kickRef = sample[Math.floor(sample.length * 0.80)] || 120;
  const thresh = Math.max(18, kickRef * 0.34);

  // Measure 1-second RMS/mean low-end blocks
  const blockBins = Math.max(10, Math.round(rate));
  const blockCalm = (sec) => {
    const a = Math.max(0, Math.floor(sec * rate));
    const b = Math.min(low.length, a + blockBins);
    if (b - a < 10) return false;
    let sum = 0;
    for (let i = a; i < b; i++) sum += low[i];
    return (sum / (b - a)) <= thresh;
  };

  const isCalmNow = blockCalm(nowSec) && (blockCalm(nowSec + 0.8) || blockCalm(Math.max(0, nowSec - 0.8)));
  const limitSec = Math.min(dur - 2, nowSec + Math.max(4, maxAheadSec));
  let nextCalmSec = null;
  let calmDurationSec = 0;
  let runStart = null;
  for (let s = Math.floor(nowSec); s <= limitSec; s += 1) {
    if (blockCalm(s)) {
      if (runStart == null) runStart = s;
      const len = s - runStart + 1;
      if (len >= 3) {
        if (nextCalmSec == null) nextCalmSec = Math.max(nowSec, runStart);
        calmDurationSec = len;
      }
    } else {
      if (nextCalmSec != null) break;
      runStart = null;
    }
  }
  return { isCalmNow, nextCalmSec, calmDurationSec, threshold: thresh };
}

/**
 * Automatically compute an optimal Master BPM for a Smart Match set from the current track and the
 * upcoming compatible cluster (folded to the current track's octave). Keeps 0.1 BPM precision and locks
 * onto the current track's exact native BPM when the cluster sits within +/-0.6 BPM so solo playback
 * runs at exact 1.000x (zero resampling / zero WSOLA!).
 */
export function computeSmartMasterBpm(currentFeat, upcomingFeats = [], { maxSpread = 0.08, maxShift = 0.03 } = {}) {
  const baseBpm = currentFeat?.bpm;
  if (!(baseBpm >= 60 && baseBpm <= 220)) return null;
  const round1 = (x) => Math.round(x * 10) / 10;
  const values = [{ bpm: baseBpm, w: 2.0 }];
  for (const f of upcomingFeats.slice(0, 6)) {
    if (!(f?.bpm > 0)) continue;
    const fit = tempoFit(baseBpm, f.bpm, maxSpread);
    if (!fit || !fit.ok) continue;
    // Fold candidate BPM onto baseBpm's octave
    let folded = f.bpm;
    for (const k of [2, 0.5]) {
      if (Math.abs(f.bpm * k - baseBpm) < Math.abs(folded - baseBpm)) folded = f.bpm * k;
    }
    if (folded >= 60 && folded <= 220) values.push({ bpm: folded, w: 1.0 });
  }
  if (values.length === 1) return round1(baseBpm);
  // Weighted median is immune to outliers and stays comfortably close to the cluster center
  values.sort((a, b) => a.bpm - b.bpm);
  const halfW = values.reduce((s, v) => s + v.w, 0) / 2;
  let acc = 0;
  let median = baseBpm;
  for (const v of values) {
    acc += v.w;
    if (acc >= halfW) { median = v.bpm; break; }
  }
  if (Math.abs(median - baseBpm) <= 0.6) return round1(baseBpm);
  // seamless27 (ROADMAP H1.7): never pull the set more than ±maxShift away from the song playing now
  // (Neurotribe 175.1 BPM was slowed to a 165.3 queue median, then Darkness Symphony 179 BPM played at -7.7 %)
  return round1(Math.max(baseBpm * (1 - maxShift), Math.min(baseBpm * (1 + maxShift), median)));
}

/**
 * Organize an entire upcoming playlist (`items = [{ id, origPos, feat, hasDrop, analyzed }]`) into the
 * highest-transition-quality DJ set starting from `currentFeat`.
 *  - `shuffle = true`: completely ignores original playlist order (pure transition-quality TSP via greedy + 2-opt).
 *  - `shuffle = false`: prioritizes transition quality while adding a gentle original-order anchor so nearby
 *    compatible tracks flow together without completely scrambling the playlist's narrative arc.
 * Unanalyzed / no-BPM tracks are placed cleanly at the end in their original order.
 * Returns `{ ordered, avgScore, smartMasterBpm }`.
 */
export function planSmartPlaylistOrder(currentFeat, items, {
  shuffle = false,
  maxStretch = 0.10,
  history = null
} = {}) {
  if (!Array.isArray(items) || !items.length) {
    return { ordered: [], avgScore: null, smartMasterBpm: computeSmartMasterBpm(currentFeat, []) };
  }
  const withBpm = [];
  const withoutBpm = [];
  items.forEach((it, origPos) => {
    const entry = { ...it, origPos };
    if (it?.feat?.bpm > 0) withBpm.push(entry);
    else withoutBpm.push(entry);
  });
  if (withBpm.length <= 1) {
    const ordered = [...withBpm, ...withoutBpm];
    return { ordered, avgScore: null, smartMasterBpm: computeSmartMasterBpm(currentFeat, ordered.map(x => x.feat)) };
  }

  const n = withBpm.length;
  const pairScore = (aFeat, bItem) => {
    if (!aFeat?.bpm || !bItem?.feat?.bpm) return 20;
    const s = scoreSmartMatch(aFeat, bItem.feat, {
      maxStretch,
      hasDrop: !!bItem.hasDrop,
      analyzed: !!bItem.analyzed,
      history
    });
    return s.score + (s.ok ? 10 : -18);
  };
  const startScores = withBpm.map(item => (currentFeat?.bpm > 0 ? pairScore(currentFeat, item) : 50));

  // Gentle positional gravity when shuffle is OFF (max ~14 pts penalty across full playlist span,
  // so a great BPM/key match (+30..60 pts) still wins, while equal matches preserve original order!)
  const posPenalty = (origPos, slot) => (shuffle ? 0 : (Math.abs(origPos - slot) / Math.max(1, n)) * 14);

  // 1) Greedy chain construction: fast O(N^2) without allocating a huge N*N matrix for 800+ track libraries
  const used = new Uint8Array(n);
  const path = [];
  for (let slot = 0; slot < n; slot++) {
    let bestIdx = -1;
    let bestVal = -Infinity;
    const prevFeat = slot > 0 ? withBpm[path[slot - 1]].feat : null;
    for (let j = 0; j < n; j++) {
      if (used[j]) continue;
      const base = prevFeat ? pairScore(prevFeat, withBpm[j]) : startScores[j];
      const val = base - posPenalty(withBpm[j].origPos, slot);
      if (val > bestVal) { bestVal = val; bestIdx = j; }
    }
    used[bestIdx] = 1;
    path.push(bestIdx);
  }

  // 2) Fast 2-opt local optimization on the leading set window (up to 70 tracks -> < 4 ms even on 850-track libraries!)
  const optN = Math.min(n, 70);
  if (optN >= 3) {
    const subIdx = path.slice(0, optN);
    const subMat = Array.from({ length: optN }, (_, i) =>
      Array.from({ length: optN }, (__, j) => (i === j ? -Infinity : pairScore(withBpm[subIdx[i]].feat, withBpm[subIdx[j]])))
    );
    const subStart = subIdx.map(idx => startScores[idx]);
    const perm = Array.from({ length: optN }, (_, i) => i);
    const subObj = (p) => {
      let total = subStart[p[0]] - posPenalty(withBpm[subIdx[p[0]]].origPos, 0);
      for (let k = 1; k < optN; k++) {
        total += subMat[p[k - 1]][p[k]] - posPenalty(withBpm[subIdx[p[k]]].origPos, k);
      }
      return total;
    };
    let bestObj = subObj(perm);
    let improved = true;
    let passes = 0;
    while (improved && passes < 6) {
      improved = false;
      passes++;
      for (let i = 0; i < optN - 1; i++) {
        for (let j = i + 1; j < optN; j++) {
          const cand = perm.slice();
          for (let l = i, r = j; l < r; l++, r--) {
            const tmp = cand[l]; cand[l] = cand[r]; cand[r] = tmp;
          }
          const obj = subObj(cand);
          if (obj > bestObj + 0.5) {
            for (let k = i; k <= j; k++) perm[k] = cand[k];
            bestObj = obj;
            improved = true;
          }
        }
      }
    }
    for (let k = 0; k < optN; k++) path[k] = subIdx[perm[k]];
  }

  const orderedBpm = path.map(i => withBpm[i]);
  let scoreSum = 0;
  let scoreCnt = 0;
  if (currentFeat?.bpm > 0 && orderedBpm[0]) {
    scoreSum += scoreSmartMatch(currentFeat, orderedBpm[0].feat, { maxStretch, hasDrop: !!orderedBpm[0].hasDrop, analyzed: !!orderedBpm[0].analyzed, history }).score;
    scoreCnt++;
  }
  for (let k = 1; k < orderedBpm.length; k++) {
    scoreSum += scoreSmartMatch(orderedBpm[k - 1].feat, orderedBpm[k].feat, { maxStretch, hasDrop: !!orderedBpm[k].hasDrop, analyzed: !!orderedBpm[k].analyzed, history }).score;
    scoreCnt++;
  }

  const ordered = [...orderedBpm, ...withoutBpm];
  return {
    ordered,
    avgScore: scoreCnt > 0 ? Math.round(scoreSum / scoreCnt) : null,
    smartMasterBpm: computeSmartMasterBpm(currentFeat, orderedBpm.map(x => x.feat))
  };
}
