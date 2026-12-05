// Live Serato-style DJ Deck & Booth visualizer.
// Shares one real-time hardware console component between:
//  - Option A: a slide-up DJ Dock above the player bar (toggle with DJ button or key D; optional auto-open on transitions)
//  - Option B: the full-screen DJ Booth page (#/dj) with spinning jog platters and live queue crate
//
// Everything is driven by real Web Audio telemetry (player.djSnapshot() + normalizer.deckTelemetry()):
// dual parallel scrolling waveforms with beatgrids, animated EQ (HI/MID/LOW) & LPF rotary knobs,
// motorized channel & pitch faders, crossfader, segmented VU meters, and Serato-style phase alignment meter.

import { h, artwork, duration } from './dom.js';
import { icon } from './icons.js';
import { settings, saveSettings, store } from './store.js';
import { FILTER_OPEN, FILTER_END } from './transitions.js';
import { go } from './ui.js';
import * as cues from './cues.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const SCOPE_WINDOW_SEC = 12; // +-6 s visible around the centered playhead
const VU_SEGMENTS = 10;
const AUTO_CLOSE_MS = 2600;
export const WAVE_STYLES = [
  { id: 'serato', label: 'Serato' },
  { id: 'rekordbox', label: 'Rekordbox' },
  { id: 'minimeters', label: 'MiniMeters' },
  { id: 'overlay', label: 'Overlay' }
];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const finite = (v) => Number.isFinite(v);

// ---- Pure instrument math (exported for unit tests) -----------------------------------------

/** Map an EQ gain in dB (minDb..0) to rotary knob angle (-135 deg = cut/kill, 0 deg = 12 o'clock flat) */
export function knobAngle(db, minDb = -26) {
  const value = finite(db) ? db : 0;
  const norm = clamp((value - minDb) / (0 - minDb), 0, 1);
  return -135 + norm * 135;
}

/** Map low-pass filter cutoff (FILTER_END..FILTER_OPEN Hz) logarithmically to knob angle (-135..0 deg) */
export function lowpassKnobAngle(hz) {
  const f = finite(hz) && hz > 0 ? clamp(hz, FILTER_END, FILTER_OPEN) : FILTER_OPEN;
  const norm = Math.log(f / FILTER_END) / Math.log(FILTER_OPEN / FILTER_END);
  return -135 + clamp(norm, 0, 1) * 135;
}

/** Format playbackRate as DJ pitch percentage ("+2.4%", "-5.1%", "0.0%") */
export function formatPitch(rate) {
  const pct = ((finite(rate) ? rate : 1) - 1) * 100;
  if (Math.abs(pct) < 0.05) return '0.0%';
  return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

/**
 * Technics/Pioneer-style vertical pitch fader handle position (0 = top / slowest, 0.5 = center 0%, 1 = bottom / fastest).
 * Pushing up slows down (-), pulling down speeds up (+).
 */
export function pitchHandlePos(rate, maxPct = 16) {
  const pct = ((finite(rate) ? rate : 1) - 1) * 100;
  return clamp(0.5 + pct / (maxPct * 2), 0, 1);
}

/** Format live BPM cleanly ("128.0" or "---.-") */
export function formatBpm(bpm) {
  return finite(bpm) && bpm > 0 ? bpm.toFixed(1) : '---.-';
}

/** Normalized phase bar offset (-1..1) for the Serato phase meter */
export function phaseOffsetFrac(phaseMs, maxMs = 40) {
  if (!finite(phaseMs)) return 0;
  return clamp(phaseMs / maxMs, -1, 1);
}

/** SVG arc path for a rotary knob indicator from -135 deg to `angleDeg` */
export function knobArcPath(angleDeg, r = 14, cx = 18, cy = 18) {
  const start = (-135 - 90) * Math.PI / 180;
  const end = (clamp(angleDeg, -135, 135) - 90) * Math.PI / 180;
  if (Math.abs(end - start) < 0.02) return '';
  const x1 = cx + r * Math.cos(start);
  const y1 = cy + r * Math.sin(start);
  const x2 = cx + r * Math.cos(end);
  const y2 = cy + r * Math.sin(end);
  const large = Math.abs(end - start) > Math.PI ? 1 : 0;
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

// ---- Serato Parallel Dual-Waveform Canvas Renderer ------------------------------------------

function sampleWaveAt(wave, durationSec, mediaTime) {
  if (!Array.isArray(wave) || !wave.length || !(durationSec > 0) || mediaTime < 0 || mediaTime > durationSec) return null;
  const idx = (mediaTime / durationSec) * (wave.length - 1);
  const i = Math.floor(idx);
  const frac = idx - i;
  const a = wave[i] ?? 0;
  const b = wave[Math.min(wave.length - 1, i + 1)] ?? a;
  return clamp(a + (b - a) * frac, 0, 1);
}

/** Synthesize a clean rhythmic pulse envelope when SoundCloud waveform data isn't available */
function fallbackWaveAt(grid, mediaTime, vu = 0.45) {
  if (mediaTime < 0) return 0;
  if (grid?.period > 0) {
    const phase = (((mediaTime - (grid.downbeat ?? grid.offset ?? 0)) / grid.period) % 1 + 1) % 1;
    const kick = Math.exp(-phase * 7);
    const body = 0.28 + 0.14 * Math.sin(mediaTime * 9.5);
    return clamp(body + kick * 0.55, 0.08, 0.95) * Math.max(0.35, vu);
  }
  return clamp(0.25 + 0.18 * Math.sin(mediaTime * 4.2) + 0.12 * Math.cos(mediaTime * 11.3), 0.1, 0.85) * Math.max(0.35, vu);
}

/** Sample 3-band + Peak/RMS values from offline analysis (`deck.bands`) at `mediaTime`, or null if out of range. */
function sampleBandsAt(bands, mediaTime) {
  if (!bands || !(bands.rate > 0) || !bands.low?.length || mediaTime < 0 || mediaTime > bands.duration) return null;
  const idx = mediaTime * bands.rate;
  const i = Math.min(bands.low.length - 1, Math.max(0, Math.floor(idx)));
  const j = Math.min(bands.low.length - 1, i + 1);
  const f = idx - i;
  const lerp = arr => ((arr[i] + (arr[j] - arr[i]) * f) / 255);
  return {
    low: lerp(bands.low),
    mid: lerp(bands.mid),
    high: lerp(bands.high),
    peak: lerp(bands.peak),
    rms: lerp(bands.rms)
  };
}

/** Snap a candidate drop timestamp (seconds) to the nearest < 200 Hz kick attack (or beat line) within +/- 120 ms, with sub-sample ms precision. */
export function snapToNearestKick(t, deck, windowSec = 0.12) {
  if (!Number.isFinite(t) || t < 0) return 0;
  const b = deck?.bands;
  if (b?.low?.length > 4 && b.rate > 0) {
    const look = Math.max(2, Math.round(0.045 * b.rate));
    const i0 = Math.max(look, Math.floor((t - windowSec) * b.rate));
    const i1 = Math.min(b.low.length - 2, Math.ceil((t + windowSec) * b.rate));
    let bestIdx = -1, bestScore = 0;
    for (let i = i0; i <= i1; i++) {
      const curr = b.low[i];
      let prev = b.low[i - 1];
      for (let k = 2; k <= look; k++) if (b.low[i - k] < prev) prev = b.low[i - k];
      const rise = curr - prev;
      if (curr >= 50 && rise >= 16 && curr >= b.low[i - 1] && curr >= b.low[i + 1]) {
        const dist = Math.abs(i / b.rate - t);
        const score = (rise + curr * 0.35) / (1 + dist * 6);
        if (score > bestScore) { bestScore = score; bestIdx = i; }
      }
    }
    if (bestIdx >= 0) {
      // Parabolic sub-sample peak interpolation between [i-1, i, i+1] for millisecond precision
      const y0 = b.low[bestIdx - 1], y1 = b.low[bestIdx], y2 = b.low[bestIdx + 1];
      const denom = 2 * (y0 - 2 * y1 + y2);
      const frac = Math.abs(denom) > 1e-6 ? clamp((y0 - y2) / denom, -0.5, 0.5) : 0;
      const peakSec = Math.max(0, (bestIdx + frac) / b.rate);
      return Math.round(peakSec * 1000) / 1000;
    }
  }
  if (deck?.grid?.period > 0) {
    const origin = finite(deck.grid.downbeat) ? deck.grid.downbeat : (deck.grid.offset || 0);
    const nearest = origin + Math.round((t - origin) / deck.grid.period) * deck.grid.period;
    if (Math.abs(nearest - t) <= windowSec && nearest >= 0) return Math.round(nearest * 1000) / 1000;
  }
  return Math.round(t * 1000) / 1000;
}

const formatPreciseTime = sec => {
  if (!Number.isFinite(sec) || sec < 0) return '--:--.---';
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(3)}`;
};

/** Authentic Serato DJ Pro RGB frequency color: Red = Lows/Kicks, Green = Mids/Vocals, Blue = Highs/Hats. */
function seratoRgbColor(low, mid, high) {
  const rRaw = low * 1.25;
  const gRaw = mid * 1.15;
  const bRaw = high * 1.2;
  const max = Math.max(rRaw, gRaw, bRaw, 0.001);
  const r = Math.min(255, Math.round(35 + (rRaw / max) * 220));
  const g = Math.min(255, Math.round(30 + (gRaw / max) * 210));
  const b = Math.min(255, Math.round(38 + (bRaw / max) * 217));
  return `rgb(${r},${g},${b})`;
}

/** Authentic MiniMeters spectral frequency tint (magenta-red lows -> amber/emerald mids -> ice-cyan highs). */
function miniMetersSpectral(low, mid, high) {
  const sum = low + mid + high + 1e-5;
  const centroid = (0 * low + 0.5 * mid + 1.0 * high) / sum; // 0 = bass/kick, 0.5 = mid, 1 = bright high
  if (centroid < 0.45) {
    const t = centroid / 0.45;
    const r = Math.round(255 - t * 10);
    const g = Math.round(38 + t * 145);
    const b = Math.round(105 - t * 65);
    return `rgb(${r},${g},${b})`;
  }
  const t = (centroid - 0.45) / 0.55;
  const r = Math.round(245 - t * 195);
  const g = Math.round(183 + t * 45);
  const b = Math.round(40 + t * 215);
  return `rgb(${r},${g},${b})`;
}

/**
 * Draw scrolling waveforms for Deck A and Deck B with authentic official DJ/metering styles:
 *  - 'serato':     Serato DJ Pro RGB (Red = Lows/Kicks, Green = Mids, Blue = Highs) + downbeat flags
 *  - 'rekordbox':  Pioneer CDJ-3000 3Band (Blue = Lows/Kicks, Amber = Mids, White = Highs) + CDJ beat markers
 *  - 'minimeters': MiniMeters Peak + RMS dual-envelope with spectral color & dB scale
 *  - 'overlay':    Deck A (cyan) & Deck B (orange) superposed on one center axis with live & future kicks
 */
export function drawDualWaveforms(canvas, snap, style = settings.djWaveStyle || 'serato', smooth = null) {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const rect = canvas.getBoundingClientRect?.() || { width: 640, height: 84 };
  const cssW = Math.max(120, Math.round(rect.width || 640));
  const cssH = Math.max(60, Math.round(rect.height || 84));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const mode = WAVE_STYLES.some(s => s.id === style) ? style : 'serato';
  ctx.save();
  ctx.scale(dpr, dpr);

  // Authentic dark well backgrounds per official style
  ctx.fillStyle = mode === 'rekordbox' ? '#000000' : mode === 'minimeters' ? '#07070b' : mode === 'overlay' ? '#080b12' : '#0b0c10';
  ctx.fillRect(0, 0, cssW, cssH);

  const midY = cssH / 2;
  const playheadX = cssW / 2;
  const pxPerSec = cssW / SCOPE_WINDOW_SEC;
  const halfWin = SCOPE_WINDOW_SEC / 2;

  // Smooth-interpolated media times & phase bias eliminate HTMLAudioElement currentTime step jitter
  const timeOf = (deck, isDeckB) => {
    if (smooth) {
      const t = isDeckB ? smooth.timeB : smooth.timeA;
      if (finite(t)) return t;
    }
    return deck?.time || 0;
  };
  // Decoded 100 Hz bands media time includes each deck's measured HLS/MP3 decode offset (`t_bands = speakerTime + decodeOffset`)
  // so RGB waveforms, blue/yellow kick curves, white/yellow pins and drop pins match exact speaker timing!
  const bandsTimeOf = (deck, isDeckB) => timeOf(deck, isDeckB) + (finite(deck?.decodeOffset) ? deck.decodeOffset : 0);
  const activeBias = snap.state === 'mixing'
    ? (smooth && finite(smooth.bias) ? smooth.bias : (snap.audioPhaseBiasSec || 0))
    : 0;
  const biasA = snap.incomingSide === 'A' ? activeBias : 0;
  const biasB = snap.incomingSide !== 'A' ? activeBias : 0;

  if (mode === 'minimeters') {
    // MiniMeters dB gridlines (0, -6, -12 dB) + subtle 1-second time markers
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let sec = -Math.floor(halfWin); sec <= Math.floor(halfWin); sec++) {
      if (sec === 0) continue;
      const gx = playheadX + sec * pxPerSec;
      ctx.moveTo(gx, 0); ctx.lineTo(gx, cssH);
    }
    for (const cy of [midY * 0.5, midY * 1.5]) {
      for (const frac of [0.22, 0.44]) {
        ctx.moveTo(0, cy - midY * frac); ctx.lineTo(cssW, cy - midY * frac);
        ctx.moveTo(0, cy + midY * frac); ctx.lineTo(cssW, cy + midY * frac);
      }
    }
    ctx.stroke();
  } else if (mode === 'serato') {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.015)';
    ctx.fillRect(0, 0, cssW, midY);
  }

  // Bass swap & rhythmic recall highlight zones on future side of playhead when mixing
  if (snap.state === 'mixing' && snap.seconds > 0) {
    if (Array.isArray(snap.bassRecalls) && snap.bassRecalls.length) {
      for (const r of snap.bassRecalls) {
        const x0 = playheadX + (r.start - snap.progress) * snap.seconds * pxPerSec;
        const x1 = playheadX + (r.end - snap.progress) * snap.seconds * pxPerSec;
        if (x1 < 0 || x0 > cssW) continue;
        const isTease = r.kind === 'tease';
        ctx.fillStyle = isTease ? 'rgba(192, 132, 252, 0.16)' : 'rgba(56, 189, 248, 0.14)';
        ctx.fillRect(x0, 0, Math.max(3, x1 - x0), cssH);
        ctx.strokeStyle = isTease ? 'rgba(216, 180, 254, 0.72)' : 'rgba(125, 211, 252, 0.72)';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(x0, 0);
        ctx.lineTo(x0, cssH);
        ctx.stroke();
      }
    }
    const swapDelta = (snap.bassSwapCenter - snap.progress) * snap.seconds;
    const swapX = playheadX + swapDelta * pxPerSec;
    if (swapX >= 0 && swapX <= cssW) {
      ctx.fillStyle = 'rgba(34, 197, 94, 0.14)';
      ctx.fillRect(swapX - 8, 0, 16, cssH);
      ctx.strokeStyle = 'rgba(34, 197, 94, 0.78)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(swapX, 0);
      ctx.lineTo(swapX, cssH);
      ctx.stroke();
    }
  }

  // Drop markers on both decks (manual DROP IN / DROP OUT + auto-detected target drop)
  const drawDropPin = (deck, isDeckB, dropTime, label, color, top, laneH, shiftRealSec) => {
    if (!deck?.track || !finite(dropTime)) return;
    const rate = deck.rate || 1;
    const dtDrop = (dropTime - bandsTimeOf(deck, isDeckB)) / rate - shiftRealSec;
    if (dtDrop < -halfWin || dtDrop > halfWin) return;
    const dx = playheadX + dtDrop * pxPerSec;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(dx, top);
    ctx.lineTo(dx, top + laneH);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.font = '700 8px system-ui, -apple-system, sans-serif';
    ctx.fillText(label, dx + 3, top + 10);
    ctx.restore();
  };
  const topA = 0, hA = mode === 'overlay' ? cssH : midY - 1;
  const topB = mode === 'overlay' ? 0 : midY + 1, hB = mode === 'overlay' ? cssH : midY - 1;
  const outDropA = snap.deckA && !snap.deckA.isIncoming ? (snap.deckA.dropOut ?? (snap.deckA.autoDropKind ? snap.deckA.autoDropOut : null)) : null;
  const outDropB = snap.deckB && !snap.deckB.isIncoming ? (snap.deckB.dropOut ?? (snap.deckB.autoDropKind ? snap.deckB.autoDropOut : null)) : null;
  if (finite(outDropA)) drawDropPin(snap.deckA, false, outDropA, snap.deckA.dropOut != null ? 'DROP OUT' : 'AUTO DROP OUT', snap.deckA.dropOut != null ? '#fb7185' : 'rgba(251, 113, 133, 0.78)', topA, hA, 0);
  if (finite(outDropB)) drawDropPin(snap.deckB, true, outDropB, snap.deckB.dropOut != null ? 'DROP OUT' : 'AUTO DROP OUT', snap.deckB.dropOut != null ? '#fb7185' : 'rgba(251, 113, 133, 0.78)', topB, hB, 0);
  if (snap.deckA?.isIncoming && finite(snap.deckA.firstDrop)) drawDropPin(snap.deckA, false, snap.deckA.firstDrop, snap.deckA.dropIn != null ? 'DROP IN' : 'AUTO DROP', '#facc15', topA, hA, 0);
  if (snap.deckB?.isIncoming && finite(snap.deckB.firstDrop)) drawDropPin(snap.deckB, true, snap.deckB.firstDrop, snap.deckB.dropIn != null ? 'DROP IN' : 'AUTO DROP', '#facc15', topB, hB, 0);

  // Sample pre-rolled kick envelope (media-time indexed) at mediaTime for fallback
  const sampleKickEnv = (samples, mediaTime, maxVal) => {
    if (!samples || !samples.length || !(maxVal > 1e-7)) return null;
    if (mediaTime < samples[0].t || mediaTime > samples[samples.length - 1].t) return null;
    let lo = 0, hi = samples.length - 1;
    while (lo < hi - 1) {
      const m = (lo + hi) >> 1;
      if (samples[m].t <= mediaTime) lo = m; else hi = m;
    }
    const a = samples[lo], b = samples[hi];
    const span = b.t - a.t;
    const v = span > 1e-6 && span <= 0.25 ? a.v + (b.v - a.v) * ((mediaTime - a.t) / span) : a.v;
    return clamp(Math.sqrt(Math.max(0, v) / maxVal), 0, 1);
  };

  const kickSamplesInfo = samples => {
    if (!Array.isArray(samples) || samples.length < 4) return { samples: null, max: 0 };
    let max = 0;
    for (let i = 0; i < samples.length; i++) if (samples[i].v > max) max = samples[i].v;
    return { samples, max };
  };
  const preA = kickSamplesInfo(snap.deckA?.kickSamples);
  const preB = kickSamplesInfo(snap.deckB?.kickSamples);

  // Beatgrid helper styled authentically for Serato / Rekordbox CDJ-3000 / MiniMeters
  // Supports negative count-in measures (-4, -3, -2, -1 -> 0:00) during 15 s synchronized Pre-Cue!
  const drawBeatgrid = (deck, isDeckB, topY, laneH, shiftRealSec = 0) => {
    if (!deck.track || !(deck.grid?.period > 0)) return;
    const rate = deck.rate || 1;
    const nowTime = timeOf(deck, isDeckB);
    const period = deck.grid.period;
    const origin = finite(deck.grid.downbeat) ? deck.grid.downbeat : (deck.grid.offset || 0);
    const allowNegative = !!deck.preCue || nowTime < 0;
    const xZero = allowNegative ? playheadX + (((0 - nowTime) / rate) - shiftRealSec) * pxPerSec : -1;
    if (allowNegative && xZero > 0) {
      ctx.fillStyle = 'rgba(250, 204, 21, 0.045)';
      ctx.fillRect(0, topY, Math.min(cssW, xZero), laneH);
    }
    const halfMedia = (halfWin + Math.abs(shiftRealSec)) * rate;
    const firstBeat = Math.floor((nowTime - halfMedia - origin) / period);
    const lastBeat = Math.ceil((nowTime + halfMedia - origin) / period);
    const hasBars = !!deck.grid.phrase && finite(deck.grid.downbeat);
    const firstNonNegBar = Math.ceil((0 - origin) / (4 * period)) * 4;
    for (let b = firstBeat; b <= lastBeat; b++) {
      const beatMedia = origin + b * period;
      if (beatMedia < 0 && !allowNegative) continue;
      if (deck.duration > 0 && beatMedia > deck.duration) continue;
      const x = playheadX + (((beatMedia - nowTime) / rate) - shiftRealSec) * pxPerSec;
      if (x < -2 || x > cssW + 2) continue;
      const isNeg = beatMedia < -1e-4;
      const isBar = isNeg
        ? (((b - firstNonNegBar) % 4) + 4) % 4 === 0
        : hasBars && ((b % 4) + 4) % 4 === 0;
      ctx.strokeStyle = isNeg
        ? (isBar ? 'rgba(250, 204, 21, 0.72)' : 'rgba(250, 204, 21, 0.20)')
        : isBar ? (mode === 'rekordbox' ? '#ef4444' : 'rgba(239, 68, 68, 0.92)')
          : mode === 'rekordbox' ? 'rgba(255, 255, 255, 0.28)' : 'rgba(255, 255, 255, 0.16)';
      ctx.lineWidth = isBar ? (mode === 'rekordbox' ? 1.8 : 1.5) : 1;
      ctx.beginPath();
      ctx.moveTo(x, topY + 2);
      ctx.lineTo(x, topY + laneH - 2);
      ctx.stroke();
      if (isBar) {
        if (isNeg) {
          const barNum = Math.round((b - firstNonNegBar) / 4);
          ctx.fillStyle = 'rgba(250, 204, 21, 0.88)';
          ctx.font = '700 8px ui-monospace, SFMono-Regular, monospace';
          ctx.fillText(String(barNum), x + 3, topY + 10);
        } else {
          ctx.fillStyle = '#ef4444';
          if (mode === 'rekordbox') {
            ctx.beginPath();
            ctx.moveTo(x - 3.5, topY + 1);
            ctx.lineTo(x + 3.5, topY + 1);
            ctx.lineTo(x, topY + 6.5);
            ctx.closePath();
            ctx.fill();
          } else {
            ctx.fillRect(x, topY + 1, 7, 3.5);
          }
        }
      }
    }
    if (allowNegative && xZero >= -2 && xZero <= cssW + 2) {
      ctx.save();
      ctx.strokeStyle = '#fde047';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(xZero, topY + 1);
      ctx.lineTo(xZero, topY + laneH - 1);
      ctx.stroke();
      ctx.fillStyle = '#fde047';
      ctx.font = '700 8px ui-monospace, SFMono-Regular, monospace';
      ctx.fillText('0:00', xZero + 3, topY + 10);
      ctx.restore();
    }
  };

  // --- Style 1: Serato DJ Pro RGB | Style 2: Pioneer Rekordbox 3Band | Style 3: MiniMeters Peak+RMS ---
  // Media-time-anchored bin rendering:
  //  - Default (`djWaveSmooth === false`): crisp 100 Hz media-anchored bars (0% flicker)
  //  - Optional Smooth mode (`djWaveSmooth === true`): organic Bezier envelopes with media-anchored gradient stops
  const waveSmooth = settings.djWaveSmooth === true && typeof ctx.clip === 'function' && typeof ctx.quadraticCurveTo === 'function';

  const traceSmoothEnvelope = (pts, centerY, getH) => {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, centerY - getH(pts[0]));
    for (let i = 1; i < pts.length - 1; i++) {
      const xc = (pts[i].x + pts[i + 1].x) * 0.5;
      const yc = centerY - (getH(pts[i]) + getH(pts[i + 1])) * 0.5;
      ctx.quadraticCurveTo(pts[i].x, centerY - getH(pts[i]), xc, yc);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x, centerY - getH(last));
    ctx.lineTo(last.x, centerY + getH(last));
    for (let i = pts.length - 2; i >= 1; i--) {
      const xc = (pts[i].x + pts[i - 1].x) * 0.5;
      const yc = centerY + (getH(pts[i]) + getH(pts[i - 1])) * 0.5;
      ctx.quadraticCurveTo(pts[i].x, centerY + getH(pts[i]), xc, yc);
    }
    ctx.lineTo(pts[0].x, centerY + getH(pts[0]));
    ctx.closePath();
  };

  const makeSpectrumGradient = (pts, colorOf, fixedStep = 1) => {
    const x0 = pts[0].x;
    const x1 = pts[pts.length - 1].x;
    const span = Math.max(1, x1 - x0);
    const grad = ctx.createLinearGradient(x0, 0, x1, 0);
    // Anchor color stops to absolute media bin multiples so gradient colors never shimmer while scrolling!
    const step = Math.max(1, fixedStep);
    grad.addColorStop(0, colorOf(pts[0]));
    for (let i = 1; i < pts.length - 1; i++) {
      const bin = pts[i].bin != null ? pts[i].bin : i;
      if (bin % step !== 0) continue;
      grad.addColorStop(clamp((pts[i].x - x0) / span, 0, 1), colorOf(pts[i]));
    }
    grad.addColorStop(1, colorOf(pts[pts.length - 1]));
    return grad;
  };

  const drawLaneBar = (x, barW, centerY, maxAmp, a, low, mid, high, peak, rms, bassGain, midGain, highGain) => {
    if (mode === 'rekordbox') {
      const hHigh = Math.max(1.2, Math.max(peak * 0.55, high) * (0.35 + 0.65 * highGain) * maxAmp);
      const hMid = Math.max(1.2, mid * (0.3 + 0.7 * midGain) * maxAmp * 0.94);
      const hLow = low * (0.08 + 0.92 * bassGain) * maxAmp * 0.92;
      ctx.globalAlpha = a * 0.9;
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(x, centerY - hHigh, barW, hHigh * 2);
      ctx.globalAlpha = a * 0.95;
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(x, centerY - hMid, barW, hMid * 2);
      if (hLow > 1) {
        ctx.globalAlpha = a;
        ctx.fillStyle = '#2563eb';
        ctx.fillRect(x, centerY - hLow, barW, hLow * 2);
      }
    } else if (mode === 'minimeters') {
      const col = miniMetersSpectral(low * (0.15 + 0.85 * bassGain), mid * (0.3 + 0.7 * midGain), high * (0.35 + 0.65 * highGain));
      const hPeak = Math.max(1.5, peak * maxAmp);
      const hRms = Math.max(1, Math.min(hPeak, rms * maxAmp * 1.15));
      ctx.fillStyle = col;
      ctx.globalAlpha = a * 0.36;
      ctx.fillRect(x, centerY - hPeak, barW, hPeak * 2);
      ctx.globalAlpha = a * 0.96;
      ctx.fillRect(x, centerY - hRms, barW, hRms * 2);
    } else {
      const hBar = Math.max(2, peak * maxAmp);
      ctx.globalAlpha = a;
      ctx.fillStyle = seratoRgbColor(low * (0.12 + 0.88 * bassGain), mid * (0.28 + 0.72 * midGain), high * (0.35 + 0.65 * highGain));
      ctx.fillRect(x, centerY - hBar, barW, hBar * 2);
    }
  };

  const drawSmoothLane = (pts, topY, laneH, centerY, maxAmp, alpha, bassGain, midGain, highGain, gradStep = 1) => {
    if (pts.length < 3) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, topY, cssW, laneH);
    ctx.clip();

    if (mode === 'rekordbox') {
      // Smooth CDJ-3000 3Band: layered White High -> Amber Mid -> Blue Low Bezier envelopes
      ctx.globalAlpha = alpha * 0.9;
      ctx.fillStyle = '#f8fafc';
      traceSmoothEnvelope(pts, centerY, p => Math.max(1.2, Math.max(p.peak * 0.55, p.high) * (0.35 + 0.65 * highGain) * maxAmp));
      ctx.fill();

      ctx.globalAlpha = alpha * 0.95;
      ctx.fillStyle = '#f59e0b';
      traceSmoothEnvelope(pts, centerY, p => Math.max(1.2, p.mid * (0.3 + 0.7 * midGain) * maxAmp * 0.94));
      ctx.fill();

      ctx.globalAlpha = alpha;
      ctx.fillStyle = '#2563eb';
      traceSmoothEnvelope(pts, centerY, p => p.low * (0.08 + 0.92 * bassGain) * maxAmp * 0.92);
      ctx.fill();
    } else if (mode === 'minimeters') {
      const grad = makeSpectrumGradient(pts, p =>
        miniMetersSpectral(p.low * (0.15 + 0.85 * bassGain), p.mid * (0.3 + 0.7 * midGain), p.high * (0.35 + 0.65 * highGain)), gradStep);
      ctx.fillStyle = grad;
      ctx.globalAlpha = alpha * 0.36;
      traceSmoothEnvelope(pts, centerY, p => Math.max(1.5, p.peak * maxAmp));
      ctx.fill();
      ctx.globalAlpha = alpha * 0.96;
      traceSmoothEnvelope(pts, centerY, p => Math.max(1, Math.min(p.peak * maxAmp, p.rms * maxAmp * 1.15)));
      ctx.fill();
    } else {
      // Smooth Serato DJ Pro RGB: clipped Bezier envelope filled with continuous media-anchored RGB gradient
      const grad = makeSpectrumGradient(pts, p =>
        seratoRgbColor(p.low * (0.12 + 0.88 * bassGain), p.mid * (0.28 + 0.72 * midGain), p.high * (0.35 + 0.65 * highGain)), gradStep);
      ctx.globalAlpha = alpha;
      traceSmoothEnvelope(pts, centerY, p => Math.max(2, p.peak * maxAmp));
      ctx.fillStyle = grad;
      ctx.fill();
    }

    // Dim the already-played left half uniformly so the transition across playhead stays seamless
    ctx.globalAlpha = 0.36;
    ctx.fillStyle = mode === 'rekordbox' ? '#000000' : mode === 'minimeters' ? '#07070b' : '#0b0c10';
    ctx.fillRect(0, topY, playheadX, laneH);
    ctx.restore();
  };

  const drawOfficialLane = (deck, topY, laneH, isDeckB) => {
    const centerY = topY + laneH / 2;
    const maxAmp = laneH * 0.44;
    const active = !!deck.track;
    const alpha = !active ? 0.15 : deck.preCue ? 0.86 : deck.isIncoming && snap.state === 'standby' ? 0.62 : 0.52 + 0.48 * clamp(deck.telemetry?.fade ?? 1, 0, 1);
    const gridShift = isDeckB ? biasB : biasA;
    // Decoded 100 Hz bands & SoundCloud waveforms are already in real media time at speakerTime (which includes
    // DelayNode phase steps); never subtract beatgrid error (`audioPhaseBias`) from real audio waveforms!
    const shift = 0;
    const rate = deck.rate || 1;
    const nowTime = bandsTimeOf(deck, isDeckB);

    drawBeatgrid(deck, isDeckB, topY, laneH, gridShift);

    if (active) {
      const bassGain = Math.pow(10, clamp(deck.telemetry?.bass ?? 0, -26, 0) / 20);
      const midGain = Math.pow(10, clamp(deck.telemetry?.mid ?? 0, -12, 0) / 20);
      const highGain = Math.pow(10, clamp(deck.telemetry?.high ?? 0, -14, 0) / 20);
      const bands = deck.bands;
      const startMedia = nowTime + (-halfWin + shift) * rate;
      const endMedia = nowTime + (halfWin + shift) * rate;

      const bandsDur = bands?.low?.length && bands.rate > 0 ? (bands.duration || bands.low.length / bands.rate) : 0;
      const hasBandsInWin = bandsDur > 0 && startMedia < bandsDur;
      const fullBandsCover = hasBandsInWin && (endMedia <= bandsDur + 0.5 || bandsDur >= (deck.duration || 0) - 2 || !deck.waveform?.length);
      if (hasBandsInWin) {
        const i0 = Math.max(0, Math.floor(startMedia * bands.rate) - 2);
        const i1 = Math.min(bands.low.length - 1, Math.ceil(Math.min(endMedia, bandsDur) * bands.rate) + 2);
        const binPx = pxPerSec / (bands.rate * rate);
        const stride = binPx < 1.3 ? Math.max(1, Math.round(1.6 / binPx)) : 1;
        const firstIdx = Math.max(0, i0 - (i0 % stride));
        if (waveSmooth) {
          const pts = [];
          for (let i = firstIdx; i <= i1; i += stride) {
            const x = playheadX + ((i / bands.rate - nowTime) / rate - shift) * pxPerSec;
            pts.push({
              x,
              bin: i,
              low: bands.low[i] / 255,
              mid: bands.mid[i] / 255,
              high: bands.high[i] / 255,
              peak: bands.peak[i] / 255,
              rms: bands.rms[i] / 255
            });
          }
          // Gentle [0.25, 0.5, 0.25] visual smoothing on dense 100 Hz bins so waveforms flow organically without square steps
          const smoothPts = pts.length >= 3 ? pts.map((p, idx) => {
            const a = pts[Math.max(0, idx - 1)];
            const c = pts[Math.min(pts.length - 1, idx + 1)];
            return {
              x: p.x,
              bin: p.bin,
              low: a.low * 0.25 + p.low * 0.5 + c.low * 0.25,
              mid: a.mid * 0.25 + p.mid * 0.5 + c.mid * 0.25,
              high: a.high * 0.25 + p.high * 0.5 + c.high * 0.25,
              peak: a.peak * 0.25 + p.peak * 0.5 + c.peak * 0.25,
              rms: a.rms * 0.25 + p.rms * 0.5 + c.rms * 0.25
            };
          }) : pts;
          const gradStep = Math.max(stride, Math.round(((halfWin * 2) / 110) * bands.rate / stride) * stride);
          drawSmoothLane(smoothPts, topY, laneH, centerY, maxAmp, alpha, bassGain, midGain, highGain, gradStep);
        } else {
          const barW = Math.max(1.4, binPx * stride + 0.35);
          for (let i = firstIdx; i <= i1; i += stride) {
            const mediaT = i / bands.rate;
            const x = playheadX + ((mediaT - nowTime) / rate - shift) * pxPerSec;
            if (x + barW < 0 || x > cssW) continue;
            const a = x < playheadX ? alpha * 0.62 : alpha;
            drawLaneBar(
              x, barW, centerY, maxAmp, a,
              bands.low[i] / 255, bands.mid[i] / 255, bands.high[i] / 255,
              bands.peak[i] / 255, bands.rms[i] / 255,
              bassGain, midGain, highGain
            );
          }
        }
      }
      if (!fullBandsCover && Array.isArray(deck.waveform) && deck.waveform.length > 1 && deck.duration > 0) {
        // SoundCloud waveform fallback (DRM tracks, initial 1 s load, or beyond a partial quick-scan):
        // Sub-sample linearly at crisp <= 32 ms steps (~3 px bars) so giant 25 px blocky squares NEVER appear!
        const wave = deck.waveform;
        const dur = deck.duration;
        const preInfo = isDeckB ? preB : preA;
        const secPerIdx = dur / (wave.length - 1);
        const stepSec = Math.max(0.018, Math.min(secPerIdx, 0.032 * rate));
        const regionStart = hasBandsInWin ? Math.max(startMedia, bandsDur) : Math.max(0, startMedia);
        const regionEnd = Math.min(dur, endMedia);
        const k0 = Math.max(0, Math.floor(regionStart / stepSec) - 1);
        const k1 = Math.ceil(regionEnd / stepSec) + 1;
        const period = deck.grid?.period || 0;
        const origin = finite(deck.grid?.downbeat) ? deck.grid.downbeat : (deck.grid?.offset || 0);
        const sampleFallback = (mediaT) => {
          const base = sampleWaveAt(wave, dur, mediaT) ?? 0;
          let kickBoost = 0.45;
          let pulse = 1;
          if (preInfo.max > 1e-7) {
            const pk = sampleKickEnv(preInfo.samples, mediaT, preInfo.max);
            if (pk != null) { kickBoost = 0.14 + pk * 0.86; pulse = 0.72 + pk * 0.32; }
          } else if (period > 0) {
            const ph = (((mediaT - origin) / period) % 1 + 1) % 1;
            const env = Math.exp(-ph * 8.5);
            kickBoost = 0.22 + env * 0.74;
            pulse = 0.76 + env * 0.28;
          }
          const shaped = clamp(base * pulse, 0, 1);
          return {
            low: clamp(shaped * kickBoost, 0, 1),
            mid: clamp(shaped * 0.70, 0, 1),
            high: clamp(shaped * (0.32 + (1 - kickBoost) * 0.48), 0, 1),
            peak: shaped,
            rms: shaped * 0.62
          };
        };
        if (waveSmooth) {
          const pts = [];
          for (let k = k0; k <= k1; k++) {
            const mediaT = k * stepSec;
            if (mediaT < regionStart - stepSec || mediaT > dur) continue;
            const x = playheadX + ((mediaT - nowTime) / rate - shift) * pxPerSec;
            pts.push({ x, bin: k, ...sampleFallback(mediaT) });
          }
          drawSmoothLane(pts, topY, laneH, centerY, maxAmp, alpha, bassGain, midGain, highGain, 3);
        } else {
          const barW = Math.max(1.6, (stepSec / rate) * pxPerSec + 0.3);
          for (let k = k0; k <= k1; k++) {
            const mediaT = k * stepSec;
            if (mediaT < regionStart - stepSec * 0.5 || mediaT > dur) continue;
            const x = playheadX + ((mediaT - nowTime) / rate - shift) * pxPerSec;
            if (x + barW < 0 || x > cssW) continue;
            const s = sampleFallback(mediaT);
            const a = x < playheadX ? alpha * 0.62 : alpha;
            drawLaneBar(x, barW, centerY, maxAmp, a, s.low, s.mid, s.high, s.peak, s.rms, bassGain, midGain, highGain);
          }
        }
      } else if (!hasBandsInWin) {
        // Synthetic rhythmic pulse fallback when neither bands nor waveform exist yet
        const stepSec = 0.04;
        const k0 = Math.floor(startMedia / stepSec);
        const k1 = Math.ceil(endMedia / stepSec);
        if (waveSmooth) {
          const pts = [];
          for (let k = k0; k <= k1; k++) {
            const mediaT = k * stepSec;
            if (mediaT < 0 || (deck.duration > 0 && mediaT > deck.duration)) continue;
            const x = playheadX + ((mediaT - nowTime) / rate - shift) * pxPerSec;
            const raw = fallbackWaveAt(deck.grid, mediaT, deck.telemetry?.vu || 0.45);
            pts.push({ x, bin: k, low: raw * 0.6, mid: raw * 0.72, high: raw * 0.5, peak: raw, rms: raw * 0.62 });
          }
          drawSmoothLane(pts, topY, laneH, centerY, maxAmp, alpha, bassGain, midGain, highGain, 3);
        } else {
          const barW = Math.max(1.6, (stepSec / rate) * pxPerSec + 0.35);
          for (let k = k0; k <= k1; k++) {
            const mediaT = k * stepSec;
            if (mediaT < 0 || (deck.duration > 0 && mediaT > deck.duration)) continue;
            const x = playheadX + ((mediaT - nowTime) / rate - shift) * pxPerSec;
            if (x + barW < 0 || x > cssW) continue;
            const raw = fallbackWaveAt(deck.grid, mediaT, deck.telemetry?.vu || 0.45);
            const a = x < playheadX ? alpha * 0.62 : alpha;
            drawLaneBar(x, barW, centerY, maxAmp, a, raw * 0.6, raw * 0.72, raw * 0.5, raw, raw * 0.62, bassGain, midGain, highGain);
          }
        }
      }
      ctx.globalAlpha = 1;
    }

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, centerY);
    ctx.lineTo(cssW, centerY);
    ctx.stroke();
  };

  // --- Style 4: Overlay (Deck A cyan + Deck B orange superposed on one center axis, media-anchored) ---
  const drawOverlayWave = (deck, strokeCol, fillCol, isDeckB, fullAlpha) => {
    if (!deck.track) return;
    const shift = 0;
    const rate = deck.rate || 1;
    const nowTime = bandsTimeOf(deck, isDeckB);
    const maxAmp = cssH * 0.42;
    const startMedia = nowTime + (-halfWin + shift) * rate;
    const endMedia = nowTime + (halfWin + shift) * rate;
    const pts = [];
    const bands = deck.bands;
    if (bands?.peak?.length && bands.rate > 0) {
      const i0 = Math.max(0, Math.floor(startMedia * bands.rate) - 1);
      const i1 = Math.min(bands.peak.length - 1, Math.ceil(endMedia * bands.rate) + 1);
      for (let i = i0; i <= i1; i++) {
        const x = playheadX + ((i / bands.rate - nowTime) / rate - shift) * pxPerSec;
        pts.push({ x, h: Math.max(1.2, (bands.peak[i] / 255) * maxAmp) });
      }
    } else if (Array.isArray(deck.waveform) && deck.waveform.length > 1 && deck.duration > 0) {
      const secPerIdx = deck.duration / (deck.waveform.length - 1);
      const i0 = Math.max(0, Math.floor(startMedia / secPerIdx) - 1);
      const i1 = Math.min(deck.waveform.length - 1, Math.ceil(endMedia / secPerIdx) + 1);
      for (let i = i0; i <= i1; i++) {
        const x = playheadX + ((i * secPerIdx - nowTime) / rate - shift) * pxPerSec;
        pts.push({ x, h: Math.max(1.2, clamp(deck.waveform[i] ?? 0, 0, 1) * maxAmp) });
      }
    } else {
      for (let x = 0; x <= cssW; x += 3) {
        const mediaT = nowTime + ((x - playheadX) / pxPerSec + shift) * rate;
        if (mediaT < 0 || (deck.duration > 0 && mediaT > deck.duration)) continue;
        pts.push({ x, h: Math.max(1.2, fallbackWaveAt(deck.grid, mediaT, deck.telemetry?.vu || 0.45) * maxAmp) });
      }
    }
    if (pts.length < 2) return;
    ctx.save();
    ctx.globalAlpha = fullAlpha;
    if (waveSmooth && pts.length >= 3) {
      traceSmoothEnvelope(pts, midY, p => p.h);
    } else {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, midY - pts[0].h);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, midY - pts[i].h);
      for (let i = pts.length - 1; i >= 0; i--) ctx.lineTo(pts[i].x, midY + pts[i].h);
      ctx.closePath();
    }
    ctx.fillStyle = fillCol;
    ctx.fill();
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.restore();
  };

  if (mode === 'overlay') {
    drawBeatgrid(snap.deckA, false, 0, cssH, biasA);
    if (snap.deckB.track && snap.state === 'mixing') drawBeatgrid(snap.deckB, true, midY, midY, biasB);
    const aAlpha = 0.55 + 0.45 * clamp(snap.deckA.telemetry?.fade ?? 1, 0, 1);
    const bAlpha = snap.state === 'standby' ? 0.55 : 0.45 + 0.55 * clamp(snap.deckB.telemetry?.fade ?? 0.6, 0, 1);
    drawOverlayWave(snap.deckA, 'rgba(56, 189, 248, 0.92)', 'rgba(56, 189, 248, 0.28)', false, aAlpha);
    drawOverlayWave(snap.deckB, 'rgba(255, 138, 61, 0.92)', 'rgba(255, 107, 43, 0.30)', true, bAlpha);
  } else {
    drawOfficialLane(snap.deckA, 0, midY - 1, false);
    drawOfficialLane(snap.deckB, midY + 1, midY - 1, true);
  }

  // MiniMeters dB scale labels on right edge
  if (mode === 'minimeters') {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.36)';
    ctx.font = '600 8px ui-monospace, SFMono-Regular, monospace';
    ctx.fillText('0 dB', cssW - 24, 11);
    ctx.fillText('-6', cssW - 14, midY * 0.5 + 3);
    ctx.fillText('-6', cssW - 14, midY * 1.5 + 3);
  }

  // --- Center Kick Alignment Strip (Flicker-Free Global-Scale Offline Bands + Smooth Live Fallback) ---
  const maxKickH = Math.min(42, Math.max(11, midY * 0.28));
  const traceKickContour = (pts, closeToMid) => {
    ctx.beginPath();
    if (closeToMid) {
      ctx.moveTo(pts[0].x, midY);
      ctx.lineTo(pts[0].x, pts[0].y);
    } else {
      ctx.moveTo(pts[0].x, pts[0].y);
    }
    if (waveSmooth && pts.length >= 3) {
      for (let i = 1; i < pts.length - 1; i++) {
        const xc = (pts[i].x + pts[i + 1].x) * 0.5;
        const yc = (pts[i].y + pts[i + 1].y) * 0.5;
        ctx.quadraticCurveTo(pts[i].x, pts[i].y, xc, yc);
      }
      ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
    } else {
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    }
    if (closeToMid) {
      ctx.lineTo(pts[pts.length - 1].x, midY);
      ctx.closePath();
    }
  };
  const drawKickPeaks = (series, maxVal, dir, fillCol, strokeCol, tickCol, minX, maxX) => {
    if (!series || series.length < 3 || !(maxVal > 1e-7)) return;
    const scale = 1 / Math.sqrt(maxVal);
    const pts = [];
    for (let i = 0; i < series.length; i++) {
      const x = playheadX + series[i].dt * pxPerSec;
      if (x < minX - 4 || x > maxX + 4) continue;
      const amp = Math.min(1, Math.sqrt(Math.max(0, series[i].v)) * scale);
      pts.push({ x, y: midY + dir * (1 + amp * maxKickH) });
    }
    if (pts.length < 2) return;
    traceKickContour(pts, true);
    ctx.fillStyle = fillCol;
    ctx.fill();

    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 1.25;
    traceKickContour(pts, false);
    ctx.stroke();

    // Sharp vertical spike + dot at each real kick attack
    let lastPeakDt = -99;
    ctx.strokeStyle = tickCol;
    ctx.fillStyle = tickCol;
    ctx.lineWidth = 1.9;
    for (let i = 2; i < series.length - 1; i++) {
      const curr = Math.sqrt(Math.max(0, series[i].v)) * scale;
      const prev = Math.sqrt(Math.max(0, series[i - 1].v)) * scale;
      const prev2 = Math.sqrt(Math.max(0, series[i - 2].v)) * scale;
      const next = Math.sqrt(Math.max(0, series[i + 1].v)) * scale;
      const rise = curr - Math.min(prev, prev2);
      if (curr >= 0.45 && rise >= 0.14 && curr >= prev && curr >= next && series[i].dt - lastPeakDt >= 0.18) {
        lastPeakDt = series[i].dt;
        const x = playheadX + series[i].dt * pxPerSec;
        if (x < minX || x > maxX) continue;
        const tickH = Math.max(7, curr * maxKickH * 0.9);
        ctx.beginPath();
        ctx.moveTo(x, midY);
        ctx.lineTo(x, midY + dir * tickH);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x, midY + dir * 2.3, 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  };

  // Continuous, globally-normalized < 200 Hz kick strip from `deck.bands.low` across [-halfWin..+halfWin]:
  // Zero window renormalization, zero left/right seam at playhead, and pure shift-invariant local-max peak ticks (0% flicker!)
  const drawStableBandKicks = (deck, isDeckB, dir, shiftRealSec, fillCol, strokeCol, tickCol) => {
    const b = deck?.bands;
    if (!deck?.track || !b?.low?.length || !(b.rate > 0)) return false;
    const rate = deck.rate || 1;
    const nowT = bandsTimeOf(deck, isDeckB);
    const startT = Math.max(0, nowT + (-halfWin - 0.35 + shiftRealSec) * rate);
    const endT = Math.min(b.duration, nowT + (halfWin + 0.35 + shiftRealSec) * rate);
    if (!(endT > startT)) return false;
    const i0 = Math.max(0, Math.floor(startT * b.rate));
    const i1 = Math.min(b.low.length - 1, Math.ceil(endT * b.rate));
    if (i1 - i0 < 4) return false;

    ctx.save();
    const pts = [];
    for (let i = i0; i <= i1; i++) {
      const dt = (i / b.rate - nowT) / rate - shiftRealSec;
      const x = playheadX + dt * pxPerSec;
      const amp = b.low[i] / 255; // Globally normalized (98.5th pct) -> 100% rock-steady vertical scale
      pts.push({ x, y: midY + dir * (1 + amp * maxKickH) });
    }
    if (pts.length >= 2) {
      traceKickContour(pts, true);
      ctx.fillStyle = fillCol;
      ctx.fill();

      ctx.strokeStyle = strokeCol;
      ctx.lineWidth = 1.25;
      traceKickContour(pts, false);
      ctx.stroke();

      // Pure shift-invariant symmetric local-maximum kick peaks (never flicker as window scrolls!)
      const rad = Math.max(2, Math.round(0.15 * b.rate));
      const look = Math.max(2, Math.round(0.045 * b.rate));
      ctx.strokeStyle = tickCol;
      ctx.fillStyle = tickCol;
      ctx.lineWidth = 1.85;
      const p0 = Math.max(look, i0);
      const p1 = Math.min(b.low.length - 2, i1);
      for (let i = p0; i <= p1; i++) {
        const v = b.low[i];
        if (v < 105) continue;
        let prev = b.low[i - 1];
        for (let k = 2; k <= look; k++) if (b.low[i - k] < prev) prev = b.low[i - k];
        if (v - prev < 32) continue;
        let isMax = true;
        const lo = Math.max(0, i - rad);
        const hi = Math.min(b.low.length - 1, i + rad);
        for (let j = lo; j <= hi; j++) {
          if (j < i && b.low[j] > v) { isMax = false; break; }
          if (j > i && b.low[j] >= v) { isMax = false; break; }
        }
        if (!isMax) continue;
        const dt = (i / b.rate - nowT) / rate - shiftRealSec;
        const x = playheadX + dt * pxPerSec;
        if (x < 0 || x > cssW) continue;
        const tickH = Math.max(7, (v / 255) * maxKickH * 0.9);
        ctx.beginPath();
        ctx.moveTo(x, midY);
        ctx.lineTo(x, midY + dir * tickH);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x, midY + dir * 2.3, 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
    return true;
  };

  const drawFutureProjectedKicks = (deck, isDeckB, dir, color, shiftRealSec, skipUntilDt = 0) => {
    if (!deck.track || !(deck.grid?.period > 0)) return;
    const rate = deck.rate || 1;
    const nowTime = timeOf(deck, isDeckB);
    const period = deck.grid.period;
    const origin = finite(deck.grid.downbeat) ? deck.grid.downbeat : (deck.grid.offset || 0);
    const startMedia = nowTime + (Math.max(0, skipUntilDt) + shiftRealSec) * rate;
    const endMedia = nowTime + (halfWin + shiftRealSec + 0.2) * rate;
    const first = Math.ceil((startMedia - origin) / period);
    const last = Math.floor((endMedia - origin) / period);
    ctx.save();
    for (let b = first; b <= last; b++) {
      const beatMedia = origin + b * period;
      if (beatMedia < 0 || (deck.duration > 0 && beatMedia > deck.duration)) continue;
      const dt = (beatMedia - nowTime) / rate - shiftRealSec;
      if (dt <= Math.max(0.01, skipUntilDt) || dt > halfWin) continue;
      const w = deck.waveform ? sampleWaveAt(deck.waveform, deck.duration, beatMedia) : 0.72;
      if (w != null && w < 0.08) continue;
      const strength = w != null ? clamp(0.35 + w * 0.65, 0.35, 1) : 0.75;
      const x = playheadX + dt * pxPerSec;
      const tickH = Math.max(6, strength * maxKickH * 0.75);
      ctx.globalAlpha = 0.78;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, midY);
      ctx.lineTo(x, midY + dir * tickH);
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(x, midY + dir * 1.5);
      ctx.lineTo(x - 2.4, midY + dir * 5.4);
      ctx.lineTo(x + 2.4, midY + dir * 5.4);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  };

  // Primary flicker-free continuous kicks across [-6 s .. +6 s] when decoded bands exist:
  // rendered at true speakerTime (shift = 0) so Deck A blue & Deck B yellow kicks reflect exact speaker alignment!
  const bandsDoneA = drawStableBandKicks(snap.deckA, false, -1, 0, 'rgba(56, 189, 248, 0.20)', 'rgba(186, 230, 253, 0.78)', '#e0f2fe');
  const bandsDoneB = drawStableBandKicks(snap.deckB, true, +1, 0, 'rgba(251, 146, 60, 0.22)', 'rgba(254, 240, 138, 0.82)', '#fde047');

  const kicks = snap.kickTrace;
  let hasLiveA = false, hasLiveB = false;
  if ((!bandsDoneA || !bandsDoneB) && Array.isArray(kicks) && kicks.length >= 4) {
    let maxA = 0, maxB = 0;
    const serA = [], serB = [];
    for (let i = 0; i < kicks.length; i++) {
      const s = kicks[i];
      if (s.a > maxA) maxA = s.a;
      if (s.b > maxB) maxB = s.b;
      serA.push({ dt: s.dt, v: s.a });
      serB.push({ dt: s.dt, v: s.b });
    }
    if (smooth) {
      smooth.liveMaxA = maxA > smooth.liveMaxA ? maxA : smooth.liveMaxA * 0.996 + maxA * 0.004;
      smooth.liveMaxB = maxB > smooth.liveMaxB ? maxB : smooth.liveMaxB * 0.996 + maxB * 0.004;
      maxA = Math.max(maxA, smooth.liveMaxA);
      maxB = Math.max(maxB, smooth.liveMaxB);
    }
    hasLiveA = !bandsDoneA && maxA > 1e-7;
    hasLiveB = !bandsDoneB && maxB > 1e-7;
    if (hasLiveA) drawKickPeaks(serA, maxA, -1, 'rgba(56, 189, 248, 0.24)', 'rgba(186, 230, 253, 0.85)', '#e0f2fe', 0, playheadX + 1);
    if (hasLiveB) drawKickPeaks(serB, maxB, +1, 'rgba(251, 146, 60, 0.26)', 'rgba(254, 240, 138, 0.88)', '#fef08a', 0, playheadX + 1);
  }

  let futureCoveredA = bandsDoneA ? halfWin : 0;
  let futureCoveredB = bandsDoneB ? halfWin : 0;
  const drawPreKicksFallback = (deck, isDeckB, preInfo, dir, bias, fillCol, strokeCol, tickCol) => {
    if (!deck.track || !preInfo.samples || !(preInfo.max > 1e-7)) return 0;
    const rate = deck.rate || 1;
    const now = timeOf(deck, isDeckB);
    const fut = [];
    let covered = 0;
    for (let i = 0; i < preInfo.samples.length; i++) {
      const dt = (preInfo.samples[i].t - now) / rate - bias;
      if (dt >= -0.02 && dt <= halfWin + 0.1) {
        fut.push({ dt, v: preInfo.samples[i].v });
        if (dt > covered) covered = dt;
      }
    }
    if (fut.length >= 4) drawKickPeaks(fut, preInfo.max, dir, fillCol, strokeCol, tickCol, playheadX, cssW);
    return covered;
  };
  if (!bandsDoneA) {
    futureCoveredA = drawPreKicksFallback(snap.deckA, false, preA, -1, 0, 'rgba(56, 189, 248, 0.18)', 'rgba(186, 230, 253, 0.72)', '#bae6fd');
    drawFutureProjectedKicks(snap.deckA, false, -1, '#7dd3fc', biasA, futureCoveredA);
  }
  if (!bandsDoneB) {
    futureCoveredB = drawPreKicksFallback(snap.deckB, true, preB, +1, 0, 'rgba(251, 146, 60, 0.20)', 'rgba(254, 240, 138, 0.78)', '#fde047');
    drawFutureProjectedKicks(snap.deckB, true, +1, '#fde047', biasB, futureCoveredB);
  }

  if (bandsDoneA || bandsDoneB || hasLiveA || hasLiveB || futureCoveredA > 0 || futureCoveredB > 0 || snap.deckA.grid?.period > 0 || snap.deckB.grid?.period > 0) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.56)';
    ctx.font = '600 9px system-ui, -apple-system, sans-serif';
    const label = bandsDoneB || hasLiveB || futureCoveredB > 0 || (snap.deckB.track && snap.deckB.grid?.period > 0) ? 'KICKS A / B' : 'KICKS A';
    ctx.fillText(label, 6, midY - 4);
  }

  // Horizontal deck separator
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(cssW, midY);
  ctx.stroke();

  // Center playhead with Serato-style glow & triangles
  ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.fillRect(playheadX - 2.5, 0, 5, cssH);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(playheadX - 0.75, 0, 1.5, cssH);
  // Top & bottom chevron needles
  ctx.beginPath();
  ctx.moveTo(playheadX - 5, 0);
  ctx.lineTo(playheadX + 5, 0);
  ctx.lineTo(playheadX, 6);
  ctx.closePath();
  ctx.moveTo(playheadX - 5, cssH);
  ctx.lineTo(playheadX + 5, cssH);
  ctx.lineTo(playheadX, cssH - 6);
  ctx.closePath();
  ctx.fill();

  ctx.restore();
}

// ---- Reusable SVG Rotary Knob & Hardware Widgets --------------------------------------------

function svgEl(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  el.append(...children);
  return el;
}

function makeKnob(label, colorClass = '') {
  const track = svgEl('path', { class: 'dj-knob-track', d: knobArcPath(0) });
  const fill = svgEl('path', { class: 'dj-knob-arc', d: knobArcPath(0) });
  const body = svgEl('circle', { class: 'dj-knob-body', cx: 18, cy: 18, r: 10 });
  const pointer = svgEl('line', { class: 'dj-knob-ptr', x1: 18, y1: 18, x2: 18, y2: 9.5 });
  const dialGroup = svgEl('g', { class: 'dj-knob-dial' }, body, pointer);
  const svg = svgEl('svg', { class: 'dj-knob-svg', viewBox: '0 0 36 36', 'aria-hidden': 'true' }, track, fill, dialGroup);
  const el = h('div.dj-knob' + (colorClass ? '.' + colorClass : ''),
    svg,
    h('span.dj-knob-label', label));
  let lastAngle = null;
  let lastKilled = null;
  return {
    el,
    set(angleDeg, killed = false) {
      const rounded = Math.round(angleDeg * 2) / 2;
      if (rounded !== lastAngle) {
        lastAngle = rounded;
        fill.setAttribute('d', knobArcPath(rounded));
        dialGroup.setAttribute('transform', `rotate(${rounded} 18 18)`);
      }
      if (killed !== lastKilled) {
        lastKilled = killed;
        el.classList.toggle('killed', killed);
      }
    }
  };
}

function makeVuMeter() {
  const leds = Array.from({ length: VU_SEGMENTS }, (_, i) => {
    const tier = i >= VU_SEGMENTS - 2 ? 'red' : i >= VU_SEGMENTS - 4 ? 'amber' : 'green';
    return h(`span.dj-vu-led.${tier}`);
  });
  // Top-down visually, index 0 = bottom LED
  const el = h('div.dj-vu', { 'aria-hidden': 'true' }, leds.slice().reverse());
  let lastLit = -1;
  return {
    el,
    set(level) {
      const lit = Math.round(clamp(level || 0, 0, 1) * VU_SEGMENTS);
      if (lit === lastLit) return;
      lastLit = lit;
      for (let i = 0; i < VU_SEGMENTS; i++) leds[i].classList.toggle('on', i < lit);
    }
  };
}

function makeVerticalFader(label, kind, deckClass) {
  const fill = h('div.dj-vfader-fill');
  const cap = h('div.dj-vfader-cap');
  const value = h('span.dj-vfader-val');
  const rail = h('div.dj-vfader-rail',
    kind === 'pitch' ? h('span.dj-vfader-zero') : null,
    fill,
    cap);
  const el = h(`div.dj-vfader.dj-vfader-${kind}.${deckClass}`,
    h('span.dj-vfader-label', label),
    rail,
    value);
  let lastPos = -1;
  let lastText = '';
  return {
    el,
    set(pos01, text = '') {
      const p = clamp(pos01, 0, 1);
      const rounded = Math.round(p * 400) / 400;
      if (rounded !== lastPos) {
        lastPos = rounded;
        if (kind === 'pitch') {
          cap.style.top = (rounded * 100) + '%';
          const top = Math.min(50, rounded * 100);
          const height = Math.abs(rounded * 100 - 50);
          fill.style.top = top + '%';
          fill.style.height = height + '%';
          fill.style.bottom = 'auto';
        } else {
          // Volume fader: 1 = top, 0 = bottom
          cap.style.bottom = (rounded * 100) + '%';
          fill.style.height = (rounded * 100) + '%';
        }
      }
      if (text !== lastText) {
        lastText = text;
        value.textContent = text;
      }
    }
  };
}

function makePlatter(letter, deckClass) {
  const img = h('img.dj-platter-img', { alt: '', draggable: false, hidden: true });
  const fallback = h('span.dj-platter-letter', letter);
  const disc = h('div.dj-platter-disc',
    h('div.dj-platter-grooves'),
    h('div.dj-platter-marker'),
    h('div.dj-platter-center', fallback, img, h('span.dj-platter-spindle')));
  const beats = h('div.dj-phrase-leds', { 'aria-hidden': 'true' }, [1, 2, 3, 4].map(n => h('span', String(n))));
  const role = h('span.dj-platter-role');
  const el = h(`div.dj-platter-wrap.${deckClass}`,
    h('div.dj-platter-ring', disc),
    h('div.dj-platter-foot', role, beats));
  let angle = 0;
  let lastTrackKey = '';
  let lastBeat = -1;
  return {
    el,
    update(deck, dtSec, canAnimate) {
      const key = `${deck.track?.id || ''}:${deck.track?.artwork_url || ''}`;
      if (key !== lastTrackKey) {
        lastTrackKey = key;
        const src = artwork(deck.track?.artwork_url || deck.track?.user?.avatar_url, 't300x300');
        if (src) {
          img.src = src;
          img.hidden = false;
          fallback.hidden = true;
        } else {
          img.hidden = true;
          fallback.hidden = false;
        }
      }
      role.textContent = deck.role === 'on-air' ? 'On air' : deck.role === 'outgoing' ? 'Outgoing' :
        deck.role === 'incoming' ? 'Incoming' : deck.role === 'precue' ? `Cue -${Math.max(1, Math.ceil(deck.preCueSec || 0))}s` :
          deck.role === 'preroll' ? 'Pre-roll' : deck.role === 'queued' ? 'Up next' : 'Empty';
      el.classList.toggle('active', deck.playing);
      if (deck.playing && canAnimate) {
        // 33 1/3 RPM = 200 deg/sec, scaled by real playbackRate
        angle = (angle + 200 * (deck.rate || 1) * dtSec) % 360;
        disc.style.transform = `rotate(${angle.toFixed(1)}deg)`;
      }
      // 4-beat phrase LED indicator computed directly from media time & grid
      let beatIdx = -1;
      if (deck.playing && deck.grid?.period > 0) {
        const origin = finite(deck.grid.downbeat) ? deck.grid.downbeat : (deck.grid.offset || 0);
        const raw = Math.floor((deck.time - origin) / deck.grid.period);
        beatIdx = ((raw % 4) + 4) % 4;
      }
      if (beatIdx !== lastBeat) {
        lastBeat = beatIdx;
        Array.from(beats.children).forEach((dot, i) => dot.classList.toggle('on', i === beatIdx));
      }
    }
  };
}

// ---- Interactive Manual Drop Editor (Overview + Zoomed Kick-Aligned Waveform + Precision Nudges) ----

function makeDropEditor(player) {
  let targetKind = 'in'; // 'out' = active outgoing track's DROP OUT, 'in' = next incoming track's DROP IN
  let snapKick = true;
  let lastSnap = null;
  let viewCenter = null; // media seconds centered in zoomed waveform
  let lastTargetTrackId = null;
  const ZOOM_WINDOWS = [10, 3, 1]; // +/- 5 s, +/- 1.5 s, +/- 0.5 s (sub-ms visual precision!)
  let zoomIdx = 0;

  const btnOut = h('button.dj-drop-tab', { type: 'button', onclick: () => selectTarget('out') }, 'Sortante · DROP OUT');
  const btnIn = h('button.dj-drop-tab.active', { type: 'button', onclick: () => selectTarget('in') }, 'Suivante · DROP IN');
  const trackLabel = h('span.dj-drop-track');
  const timeBadge = h('span.dj-drop-time', '--:--.---');
  const modePill = h('span.dj-drop-pill', 'Auto');
  const overviewCanvas = h('canvas.dj-drop-overview', { title: 'Cliquer ou glisser pour naviguer dans tout le morceau' });
  const zoomCanvas = h('canvas.dj-drop-zoom', { title: 'Cliquer/glisser pour placer le jalon · Molette: ±5ms (Shift: ±1ms)' });

  const getDeck = snap => {
    if (!snap) return null;
    const outDeck = snap.activeSide === 'B' ? snap.deckB : snap.deckA;
    const inDeck = snap.activeSide === 'B' ? snap.deckA : snap.deckB;
    return targetKind === 'out' ? outDeck : inDeck;
  };

  const getSavedDrop = deck => {
    if (!deck?.track) return null;
    const saved = cues.getCues(deck.track.id);
    return targetKind === 'out' ? saved.dropOut : saved.dropIn;
  };

  const getEffectiveDrop = deck => {
    const manual = getSavedDrop(deck);
    if (manual != null) return { t: manual, manual: true };
    if (targetKind === 'out') {
      const auto = deck?.autoDropOut ?? (deck?.duration > 30 ? Math.max(0, deck.duration - 24) : null);
      return auto != null ? { t: auto, manual: false } : { t: deck?.time || 0, manual: false };
    }
    const auto = deck?.firstDrop ?? (deck?.duration > 20 ? Math.min(30, deck.duration * 0.18) : 0);
    return { t: auto, manual: false };
  };

  const commitDrop = (t, { useSnap = snapKick, recenter = true } = {}) => {
    const deck = getDeck(lastSnap);
    if (!deck?.track || !(deck.duration > 0)) return;
    let clamped = clamp(t, 0, Math.max(0, deck.duration - 0.5));
    if (useSnap) clamped = snapToNearestKick(clamped, deck);
    if (targetKind === 'out') cues.setDropOut(deck.track.id, clamped);
    else cues.setDropIn(deck.track.id, clamped);
    if (recenter) viewCenter = clamped;
    player.mixPlan = null;
    player.emit('automix');
    draw();
  };

  const nudgeDrop = deltaSec => {
    const deck = getDeck(lastSnap);
    if (!deck?.track) return;
    const cur = getEffectiveDrop(deck).t;
    commitDrop(cur + deltaSec, { useSnap: false, recenter: true });
  };

  const clearDrop = () => {
    const deck = getDeck(lastSnap);
    if (!deck?.track) return;
    if (targetKind === 'out') cues.setDropOut(deck.track.id, null);
    else cues.setDropIn(deck.track.id, null);
    viewCenter = null;
    player.mixPlan = null;
    player.emit('automix');
    draw();
  };

  const selectTarget = kind => {
    targetKind = kind;
    viewCenter = null;
    btnOut.classList.toggle('active', kind === 'out');
    btnIn.classList.toggle('active', kind === 'in');
    draw();
  };

  const zoomBtn = h('button.dj-drop-btn', {
    type: 'button',
    title: 'Changer le niveau de zoom du waveform détaillé (±5s / ±1.5s / ±0.5s)',
    onclick: () => {
      zoomIdx = (zoomIdx + 1) % ZOOM_WINDOWS.length;
      zoomBtn.textContent = `Zoom ±${ZOOM_WINDOWS[zoomIdx] / 2}s`;
      draw();
    }
  }, 'Zoom ±5s');

  const snapBtn = h('button.dj-drop-btn.active', {
    type: 'button',
    title: 'Aimante automatiquement le jalon sur le kick le plus proche',
    onclick: () => {
      snapKick = !snapKick;
      snapBtn.classList.toggle('active', snapKick);
      snapBtn.setAttribute('aria-pressed', String(snapKick));
    }
  }, 'Snap kick');

  const previewBtn = h('button.dj-drop-btn', {
    type: 'button',
    title: 'Écouter 2 s avant ce point sur le morceau en cours',
    onclick: () => {
      const deck = getDeck(lastSnap);
      if (!deck?.track || targetKind !== 'out') return;
      const t = Math.max(0, getEffectiveDrop(deck).t - 2);
      player.seek(t);
    }
  }, 'Écouter -2s');

  const controls = h('div.dj-drop-controls',
    h('div.dj-drop-nudge-group',
      h('button.dj-drop-btn', { type: 'button', onclick: () => { const d = getDeck(lastSnap); nudgeDrop(-(d?.grid?.period ? d.grid.period * 4 : 2)); } }, '-1 bar'),
      h('button.dj-drop-btn', { type: 'button', onclick: () => { const d = getDeck(lastSnap); nudgeDrop(-(d?.grid?.period || 0.5)); } }, '-1 beat'),
      h('button.dj-drop-btn', { type: 'button', onclick: () => nudgeDrop(-0.025) }, '-25ms'),
      h('button.dj-drop-btn', { type: 'button', onclick: () => nudgeDrop(-0.005) }, '-5ms'),
      h('button.dj-drop-btn', { type: 'button', onclick: () => nudgeDrop(-0.001) }, '-1ms'),
      timeBadge,
      modePill,
      h('button.dj-drop-btn', { type: 'button', onclick: () => nudgeDrop(0.001) }, '+1ms'),
      h('button.dj-drop-btn', { type: 'button', onclick: () => nudgeDrop(0.005) }, '+5ms'),
      h('button.dj-drop-btn', { type: 'button', onclick: () => nudgeDrop(0.025) }, '+25ms'),
      h('button.dj-drop-btn', { type: 'button', onclick: () => { const d = getDeck(lastSnap); nudgeDrop(d?.grid?.period || 0.5); } }, '+1 beat'),
      h('button.dj-drop-btn', { type: 'button', onclick: () => { const d = getDeck(lastSnap); nudgeDrop(d?.grid?.period ? d.grid.period * 4 : 2); } }, '+1 bar')),
    h('div.dj-drop-act-group',
      h('button.dj-drop-btn.primary', {
        type: 'button',
        title: 'Poser le jalon à la position de lecture actuelle',
        onclick: () => { const d = getDeck(lastSnap); if (d?.track) commitDrop(d.time || 0); }
      }, 'Poser ici'),
      zoomBtn,
      snapBtn,
      previewBtn,
      h('button.dj-drop-btn', { type: 'button', title: 'Effacer le drop manuel et revenir en détection auto', onclick: clearDrop }, 'Auto')));

  const el = h('div.dj-drop-editor', { hidden: true },
    h('div.dj-drop-head',
      h('div.dj-drop-tabs', btnOut, btnIn),
      trackLabel,
      h('span.dj-drop-hint', 'Glisser sur les kicks · Molette ±5ms (Shift ±1ms)')),
    overviewCanvas,
    zoomCanvas,
    controls);

  // Pointer drag helpers: keep zoomCanvas viewCenter frozen during drag so the waveform never runs away under the cursor!
  const bindDrag = (canvas, toTime, { freezeCenter = false } = {}) => {
    let dragging = false;
    let dragCenter = null;
    const handle = ev => {
      const rect = canvas.getBoundingClientRect();
      if (!(rect.width > 0)) return;
      const frac = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
      const t = toTime(frac, dragCenter);
      if (t != null) commitDrop(t, { recenter: !freezeCenter });
    };
    canvas.addEventListener('pointerdown', ev => {
      dragging = true;
      const deck = getDeck(lastSnap);
      dragCenter = viewCenter ?? (deck ? getEffectiveDrop(deck).t : 0);
      canvas.setPointerCapture?.(ev.pointerId);
      handle(ev);
    });
    canvas.addEventListener('pointermove', ev => { if (dragging) handle(ev); });
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      if (freezeCenter) {
        const deck = getDeck(lastSnap);
        if (deck?.track) { viewCenter = getEffectiveDrop(deck).t; draw(); }
      }
      dragCenter = null;
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
  };

  bindDrag(overviewCanvas, frac => {
    const deck = getDeck(lastSnap);
    return deck?.duration > 0 ? frac * deck.duration : null;
  });
  bindDrag(zoomCanvas, (frac, dragCenter) => {
    const deck = getDeck(lastSnap);
    if (!deck?.duration) return null;
    const center = dragCenter ?? viewCenter ?? getEffectiveDrop(deck).t;
    const win = ZOOM_WINDOWS[zoomIdx];
    return clamp(center + (frac - 0.5) * win, 0, deck.duration);
  }, { freezeCenter: true });
  zoomCanvas.addEventListener('wheel', ev => {
    ev.preventDefault();
    const step = ev.shiftKey ? 0.001 : 0.005;
    nudgeDrop(ev.deltaY > 0 ? step : -step);
  }, { passive: false });

  function draw() {
    if (el.hidden) return;
    const deck = getDeck(lastSnap);
    previewBtn.hidden = targetKind !== 'out';
    if (!deck?.track) {
      trackLabel.textContent = targetKind === 'out' ? 'Aucune track en cours' : 'Aucune track suivante';
      timeBadge.textContent = '--:--.---';
      modePill.textContent = '—';
      modePill.dataset.manual = 'false';
      return;
    }
    const key = `${targetKind}:${deck.track.id}`;
    if (key !== lastTargetTrackId) {
      lastTargetTrackId = key;
      viewCenter = null;
    }
    const eff = getEffectiveDrop(deck);
    if (viewCenter == null) viewCenter = eff.t;
    const win = ZOOM_WINDOWS[zoomIdx];
    const halfW = win / 2;
    trackLabel.textContent = `${deck.track.title || 'Track'} (${deck.nativeBpm ? Math.round(deck.nativeBpm) + ' BPM' : 'BPM…'})`;
    timeBadge.textContent = formatPreciseTime(eff.t);
    modePill.textContent = eff.manual ? 'Manuel' : 'Auto';
    modePill.dataset.manual = String(eff.manual);

    const accent = targetKind === 'out' ? '#fb7185' : '#facc15';
    const dur = Math.max(1, deck.duration || 1);

    // 1) Overview canvas (full track)
    if (typeof overviewCanvas.getContext === 'function') {
      const rect = overviewCanvas.getBoundingClientRect?.() || { width: 640, height: 24 };
      const w = Math.max(120, Math.round(rect.width || 640));
      const hh = Math.max(20, Math.round(rect.height || 24));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (overviewCanvas.width !== w * dpr || overviewCanvas.height !== hh * dpr) {
        overviewCanvas.width = w * dpr; overviewCanvas.height = hh * dpr;
      }
      const ctx = overviewCanvas.getContext('2d');
      if (ctx) {
        ctx.save(); ctx.scale(dpr, dpr);
        ctx.fillStyle = '#070a10'; ctx.fillRect(0, 0, w, hh);
        const cy = hh / 2;
        for (let x = 0; x < w; x += 2) {
          const mt = (x / w) * dur;
          const b = sampleBandsAt(deck.bands, mt);
          const amp = b ? b.peak : (sampleWaveAt(deck.waveform, dur, mt) ?? 0.25);
          const bh = Math.max(1.5, amp * (hh * 0.44));
          ctx.fillStyle = b ? seratoRgbColor(b.low, b.mid, b.high) : 'rgba(148, 163, 184, 0.55)';
          ctx.globalAlpha = 0.72;
          ctx.fillRect(x, cy - bh, 1.6, bh * 2);
        }
        ctx.globalAlpha = 1;
        // Zoomed viewport highlight box
        const zL = clamp(((viewCenter - halfW) / dur) * w, 0, w);
        const zR = clamp(((viewCenter + halfW) / dur) * w, 0, w);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.10)';
        ctx.fillRect(zL, 0, Math.max(4, zR - zL), hh);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
        ctx.strokeRect(zL + 0.5, 0.5, Math.max(3, zR - zL - 1), hh - 1);
        // Playhead line
        const px = clamp(((deck.time || 0) / dur) * w, 0, w);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
        ctx.fillRect(px - 0.75, 0, 1.5, hh);
        // Drop pin
        const dx = clamp((eff.t / dur) * w, 0, w);
        ctx.fillStyle = accent;
        ctx.fillRect(dx - 1.25, 0, 2.5, hh);
        ctx.restore();
      }
    }

    // 2) Detailed zoomed kick-aligned canvas (+/- halfW around viewCenter)
    if (typeof zoomCanvas.getContext === 'function') {
      const rect = zoomCanvas.getBoundingClientRect?.() || { width: 640, height: 76 };
      const w = Math.max(120, Math.round(rect.width || 640));
      const hh = Math.max(54, Math.round(rect.height || 76));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (zoomCanvas.width !== w * dpr || zoomCanvas.height !== hh * dpr) {
        zoomCanvas.width = w * dpr; zoomCanvas.height = hh * dpr;
      }
      const ctx = zoomCanvas.getContext('2d');
      if (ctx) {
        ctx.save(); ctx.scale(dpr, dpr);
        ctx.fillStyle = '#06080d'; ctx.fillRect(0, 0, w, hh);
        const tStart = viewCenter - halfW;
        const pxPerSec = w / win;
        const cy = hh * 0.54;
        const maxH = hh * 0.40;

        // Beatgrid lines + red bar-1 markers
        if (deck.grid?.period > 0) {
          const period = deck.grid.period;
          const origin = finite(deck.grid.downbeat) ? deck.grid.downbeat : (deck.grid.offset || 0);
          const b0 = Math.floor((tStart - origin) / period);
          const b1 = Math.ceil((tStart + win - origin) / period);
          const hasBars = !!deck.grid.phrase && finite(deck.grid.downbeat);
          for (let b = b0; b <= b1; b++) {
            const bt = origin + b * period;
            if (bt < 0 || bt > dur) continue;
            const x = (bt - tStart) * pxPerSec;
            const isBar = hasBars && ((b % 4) + 4) % 4 === 0;
            ctx.strokeStyle = isBar ? 'rgba(239, 68, 68, 0.85)' : 'rgba(255, 255, 255, 0.16)';
            ctx.lineWidth = isBar ? 1.5 : 1;
            ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, hh); ctx.stroke();
          }
        }

        // 3-band RGB waveform + highlighted <200 Hz kick spikes along the bottom!
        for (let x = 0; x < w; x += 2) {
          const mt = tStart + x / pxPerSec;
          if (mt < 0 || mt > dur) continue;
          const b = sampleBandsAt(deck.bands, mt);
          const amp = b ? b.peak : (sampleWaveAt(deck.waveform, dur, mt) ?? 0.2);
          const bh = Math.max(1.5, amp * maxH);
          ctx.fillStyle = b ? seratoRgbColor(b.low, b.mid, b.high) : '#38bdf8';
          ctx.globalAlpha = 0.78;
          ctx.fillRect(x, cy - bh, 1.7, bh * 2);
        }
        ctx.globalAlpha = 1;

        // Crisp < 200 Hz kick attack markers (vertical bright ticks + dots) so user sees every exact kick!
        if (deck.bands?.low?.length > 4) {
          const b = deck.bands;
          const look = Math.max(2, Math.round(0.045 * b.rate));
          const i0 = Math.max(look, Math.floor(Math.max(0, tStart) * b.rate));
          const i1 = Math.min(b.low.length - 2, Math.ceil(Math.min(dur, tStart + win) * b.rate));
          let lastKt = -99;
          ctx.strokeStyle = '#ff3355';
          ctx.fillStyle = '#ffe4e6';
          ctx.lineWidth = 1.8;
          for (let i = i0; i <= i1; i++) {
            const curr = b.low[i];
            let prev = b.low[i - 1];
            for (let k = 2; k <= look; k++) if (b.low[i - k] < prev) prev = b.low[i - k];
            const mt = i / b.rate;
            if (curr >= 60 && curr - prev >= 18 && curr >= b.low[i - 1] && curr >= b.low[i + 1] && mt - lastKt >= 0.18) {
              lastKt = mt;
              const x = (mt - tStart) * pxPerSec;
              const kh = Math.max(10, (curr / 255) * (hh * 0.45));
              ctx.beginPath(); ctx.moveTo(x, hh); ctx.lineTo(x, hh - kh); ctx.stroke();
              ctx.beginPath(); ctx.arc(x, hh - kh, 2.3, 0, Math.PI * 2); ctx.fill();
            }
          }
        }

        // Current playhead position if inside zoomed window
        const curX = ((deck.time || 0) - tStart) * pxPerSec;
        if (curX >= 0 && curX <= w) {
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
          ctx.lineWidth = 1.2;
          ctx.beginPath(); ctx.moveTo(curX, 0); ctx.lineTo(curX, hh); ctx.stroke();
        }

        // Draggable Drop Marker Pin (jalon)
        const dx = (eff.t - tStart) * pxPerSec;
        if (dx >= -2 && dx <= w + 2) {
          ctx.fillStyle = accent;
          ctx.fillRect(dx - 1.25, 0, 2.5, hh);
          ctx.beginPath();
          ctx.moveTo(dx - 6, 0); ctx.lineTo(dx + 6, 0); ctx.lineTo(dx, 9);
          ctx.closePath(); ctx.fill();
          ctx.font = '700 9px system-ui, -apple-system, sans-serif';
          ctx.fillText(targetKind === 'out' ? 'DROP OUT' : 'DROP IN', Math.min(w - 58, dx + 6), 12);
        }

        ctx.fillStyle = 'rgba(255, 255, 255, 0.48)';
        ctx.font = '600 8px ui-monospace, SFMono-Regular, monospace';
        ctx.fillText(formatPreciseTime(Math.max(0, tStart)), 5, 10);
        ctx.fillText(formatPreciseTime(Math.min(dur, tStart + win)), w - 42, 10);
        ctx.restore();
      }
    }
  }

  return {
    el,
    isOpen: () => !el.hidden,
    toggle(force) {
      el.hidden = typeof force === 'boolean' ? !force : !el.hidden;
      if (!el.hidden) draw();
      return !el.hidden;
    },
    update(snap) {
      lastSnap = snap;
      if (!el.hidden) draw();
    }
  };
}

// ---- Main Shared Serato Console Component (Dock & Full Booth) -------------------------------

const KEY_LABELS = {
  same: 'Same key',
  relative: 'Relative key',
  neighbor: 'Harmonic',
  'energy-boost': 'Energy lift',
  clash: 'Key clash'
};

export function createDjConsole(player, { mode = 'dock', onExpand = null, onClose = null, sidePanel = null } = {}) {
  const isBooth = mode === 'booth';
  const cleanups = [];
  let alive = true;
  let rafId = 0;
  let lastFrameTs = 0;

  // --- Header strip: Deck A meta | Serato Phase Meter | Deck B meta + actions ---
  const titleA = h('span.dj-track-title', 'No track loaded');
  const bpmA = h('span.dj-bpm.deck-a', '---.-');
  const keyA = h('span.dj-key-pill', { hidden: true });
  const rolePillA = h('span.dj-side-pill.deck-a', 'ON AIR');
  const deckAHead = h('div.dj-head-deck.deck-a',
    h('span.dj-badge.deck-a', 'A'),
    h('div.dj-head-meta', titleA, h('div.dj-head-sub', rolePillA, bpmA, h('span.dj-bpm-unit', 'BPM'), keyA)));

  const titleB = h('span.dj-track-title', 'Queue empty');
  const bpmB = h('span.dj-bpm.deck-b', '---.-');
  const keyB = h('span.dj-key-pill', { hidden: true });
  const rolePillB = h('span.dj-side-pill.deck-b', 'NEXT');
  const keyRelPill = h('span.dj-rel-pill', { hidden: true });
  const deckBHead = h('div.dj-head-deck.deck-b',
    h('div.dj-head-meta', titleB, h('div.dj-head-sub', keyRelPill, keyB, bpmB, h('span.dj-bpm-unit', 'BPM'), rolePillB)),
    h('span.dj-badge.deck-b', 'B'));

  // Serato phase meter (center)
  const phaseLeftBar = h('span.dj-phase-fill.left');
  const phaseRightBar = h('span.dj-phase-fill.right');
  const phaseState = h('span.dj-phase-state', 'Standby');
  const phaseMsEl = h('span.dj-phase-ms');
  const glideBar = h('div.dj-glide-bar', { hidden: true }, h('span'));
  const phaseBox = h('div.dj-phase-box',
    h('div.dj-phase-top', phaseState, phaseMsEl),
    h('div.dj-phase-track', { 'aria-hidden': 'true' },
      h('span.dj-phase-half.left', phaseLeftBar),
      h('span.dj-phase-center'),
      h('span.dj-phase-half.right', phaseRightBar)),
    glideBar);

  // Action buttons
  const jumpTransiBtn = h('button.dj-action-btn.dj-jump-btn', {
    type: 'button',
    title: 'Aller juste avant la transition (raccourci : T)',
    onclick: () => player.jumpToTransition()
  }, '→ Transi');

  const mixNowBtn = h('button.dj-action-btn.dj-mix-now', {
    type: 'button',
    title: 'Start beatmatched transition into the next song now',
    onclick: () => player.triggerMixNow()
  }, 'Mix now');

  const autoBtn = h('button.dj-icon-btn', {
    type: 'button',
    title: 'Auto-open DJ Deck during transitions',
    onclick: () => saveSettings({ djDockAuto: settings.djDockAuto === false })
  }, 'Auto');
  const syncAutoBtn = () => {
    const on = settings.djDockAuto !== false;
    autoBtn.classList.toggle('active', on);
    autoBtn.setAttribute('aria-pressed', String(on));
    autoBtn.title = on ? 'Auto-open during transitions: On' : 'Auto-open during transitions: Off';
  };
  syncAutoBtn();
  cleanups.push(store.on('settings', syncAutoBtn));

  const dropEditor = makeDropEditor(player);
  let root = null;
  const dropsBtn = h('button.dj-action-btn.dj-drops-btn', {
    type: 'button',
    title: 'Mode manuel : placer précisément le DROP OUT et le DROP IN sur les kicks',
    onclick: () => {
      const open = dropEditor.toggle();
      dropsBtn.classList.toggle('active', open);
      dropsBtn.setAttribute('aria-pressed', String(open));
      root?.classList.toggle('drops-open', open);
      if (open) dropEditor.update(player.djSnapshot());
    }
  }, 'Drops');

  const expandBtn = onExpand ? h('button.dj-icon-btn', { type: 'button', title: 'Open full DJ Booth', 'aria-label': 'Open full DJ Booth', onclick: onExpand }, icon('expand', 15)) : null;
  const closeBtn = onClose ? h('button.dj-icon-btn', { type: 'button', title: 'Close DJ Deck (D)', 'aria-label': 'Close DJ Deck', onclick: onClose }, icon('close', 15)) : null;

  const actions = h('div.dj-head-actions', jumpTransiBtn, mixNowBtn, dropsBtn, !isBooth ? autoBtn : null, expandBtn, closeBtn);
  const header = h('header.dj-head', deckAHead, phaseBox, deckBHead, actions);

  // --- Parallel Dual Waveform Scope ---
  const scopeCanvas = h('canvas.dj-scope', { 'aria-label': 'Dual deck scrolling waveforms and beatgrids' });
  const scopeTagA = h('span.dj-scope-tag.deck-a', 'DECK A');
  const scopeTagB = h('span.dj-scope-tag.deck-b', 'DECK B');
  const scopeOverlay = h('div.dj-scope-tags', scopeTagA, scopeTagB);
  const waveStyleBtns = WAVE_STYLES.map(st => h('button.dj-wave-pill', {
    type: 'button',
    dataset: { style: st.id },
    title: `Waveform style: ${st.label}`,
    onclick: () => saveSettings({ djWaveStyle: st.id })
  }, st.label));
  const waveSmoothBtn = h('button.dj-wave-pill.dj-wave-smooth', {
    type: 'button',
    title: 'Lisser les courbes des ondes (optionnel — barres 100 Hz par défaut)',
    onclick: () => saveSettings({ djWaveSmooth: settings.djWaveSmooth !== true, djWaveSmoothChosen: true })
  }, 'Lisse');
  const syncWaveStyle = () => {
    const activeStyle = settings.djWaveStyle || 'serato';
    waveStyleBtns.forEach(btn => {
      const on = btn.dataset.style === activeStyle;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    const smoothOn = settings.djWaveSmooth === true;
    waveSmoothBtn.classList.toggle('active', smoothOn);
    waveSmoothBtn.setAttribute('aria-pressed', String(smoothOn));
  };
  syncWaveStyle();
  cleanups.push(store.on('settings', syncWaveStyle));
  const scopeStyleBar = h('div.dj-scope-styles', { role: 'group', 'aria-label': 'Waveform style' }, ...waveStyleBtns, h('span.dj-wave-sep', { 'aria-hidden': 'true' }), waveSmoothBtn);
  const scopeWrap = h('div.dj-scope-wrap', scopeCanvas, scopeOverlay, scopeStyleBar);

  // --- Hardware Mixer & Deck Strips ---
  const platterA = isBooth ? makePlatter('A', 'deck-a') : null;
  const platterB = isBooth ? makePlatter('B', 'deck-b') : null;
  const pitchA = makeVerticalFader('Pitch A', 'pitch', 'deck-a');
  const pitchB = makeVerticalFader('Pitch B', 'pitch', 'deck-b');

  // Channel A knobs + fader + VU
  const hiA = makeKnob('HI', 'deck-a');
  const midA = makeKnob('MID', 'deck-a');
  const lowA = makeKnob('LOW', 'deck-a');
  const lpfA = makeKnob('LPF', 'deck-a');
  const volA = makeVerticalFader('Vol A', 'vol', 'deck-a');
  const vuA = makeVuMeter();

  // Channel B knobs + fader + VU
  const hiB = makeKnob('HI', 'deck-b');
  const midB = makeKnob('MID', 'deck-b');
  const lowB = makeKnob('LOW', 'deck-b');
  const lpfB = makeKnob('LPF', 'deck-b');
  const volB = makeVerticalFader('Vol B', 'vol', 'deck-b');
  const vuB = makeVuMeter();

  // Crossfader & center telemetry
  const xfadeHandle = h('div.dj-xfade-handle');
  const xfadeTrack = h('div.dj-xfade-track', h('div.dj-xfade-ticks'), xfadeHandle);
  const xfadeDir = h('span.dj-xfade-dir', 'A ▶ B');
  const styleBadge = h('span.dj-style-badge', 'Seamless DJ');
  const countdownEl = h('span.dj-countdown');
  const rateGroup = h('div.dj-rate-group', { hidden: true },
    h('button.dj-rate-btn', { type: 'button', title: 'Good transition', onclick: () => player.rateMix('good') }, icon('thumbsUp', 14)),
    h('button.dj-rate-btn', { type: 'button', title: 'Bad transition', onclick: () => player.rateMix('bad') }, icon('thumbsDown', 14)));
  const centerCol = h('div.dj-center-col',
    styleBadge,
    countdownEl,
    h('div.dj-xfade-wrap',
      h('div.dj-xfade-labels', h('span.deck-a', 'A'), xfadeDir, h('span.deck-b', 'B')),
      xfadeTrack),
    rateGroup);

  const eqColA = h('div.dj-eq-col.deck-a', hiA.el, midA.el, lowA.el, lpfA.el);
  const eqColB = h('div.dj-eq-col.deck-b', hiB.el, midB.el, lowB.el, lpfB.el);

  const mixer = h('div.dj-mixer',
    platterA?.el || null,
    pitchA.el,
    eqColA,
    h('div.dj-fader-pair', volA.el, vuA.el),
    centerCol,
    h('div.dj-fader-pair', vuB.el, volB.el),
    eqColB,
    pitchB.el,
    platterB?.el || null);

  const mixerShell = h('div.dj-mixer-shell', mixer);
  const lower = sidePanel ? h('div.dj-booth-lower', mixerShell, sidePanel) : mixerShell;

  root = h(`section.dj-console.dj-mode-${mode}`, { 'aria-label': 'Live DJ mixer console' },
    header, scopeWrap, dropEditor.el, lower);

  // --- Frame Render Loop (with smooth playhead interpolation for 60 fps zero-jitter scrolling) ---
  const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
    document.documentElement.hasAttribute('data-perf');
  const smoothState = { idA: null, timeA: 0, idB: null, timeB: 0, bias: 0, liveMaxA: 0, liveMaxB: 0 };
  const stepSmoothClock = (idKey, timeKey, deck, dt) => {
    const id = deck?.track?.id ?? null;
    const raw = deck?.time || 0;
    if (!deck?.track || id !== smoothState[idKey] || !deck.playing || !(dt > 0) || Math.abs(raw - smoothState[timeKey]) > 0.14) {
      smoothState[idKey] = id;
      smoothState[timeKey] = raw;
      return raw;
    }
    const predicted = smoothState[timeKey] + dt * (deck.rate || 1);
    smoothState[timeKey] = predicted + (raw - predicted) * Math.min(1, dt * 10);
    return smoothState[timeKey];
  };

  function updateUI(dtSec) {
    const snap = player.djSnapshot();
    stepSmoothClock('idA', 'timeA', snap.deckA, dtSec);
    stepSmoothClock('idB', 'timeB', snap.deckB, dtSec);
    const rawBias = snap.state === 'mixing' && finite(snap.audioPhaseBiasSec) ? snap.audioPhaseBiasSec : 0;
    if (Math.abs(rawBias - smoothState.bias) > 0.12 || snap.state !== 'mixing' || !(dtSec > 0)) smoothState.bias = rawBias;
    else smoothState.bias += (rawBias - smoothState.bias) * Math.min(1, dtSec * 8);
    root.dataset.state = snap.state;
    const canAnimate = !reducedMotion();

    // Deck headers + ultra-clear active side indicators (ON AIR / OUTGOING / INCOMING / CUE / NEXT)
    const roleLabel = d => d.role === 'on-air' ? '● ON AIR' : d.role === 'outgoing' ? 'OUT' :
      d.role === 'incoming' ? 'IN' : d.role === 'precue' ? `CUE -${Math.max(1, Math.ceil(d.preCueSec || 0))}s` :
        d.role === 'preroll' ? 'SCAN' : d.role === 'queued' ? 'NEXT' : 'EMPTY';
    const isActiveA = snap.activeSide !== 'B';
    root.dataset.activeSide = snap.activeSide || 'A';
    deckAHead.classList.toggle('on-air', isActiveA || snap.deckA.role === 'incoming');
    deckBHead.classList.toggle('on-air', !isActiveA || snap.deckB.role === 'incoming');
    rolePillA.textContent = roleLabel(snap.deckA);
    rolePillA.dataset.role = snap.deckA.role || 'empty';
    rolePillB.textContent = roleLabel(snap.deckB);
    rolePillB.dataset.role = snap.deckB.role || 'empty';
    scopeTagA.textContent = `DECK A · ${roleLabel(snap.deckA)}`;
    scopeTagB.textContent = `DECK B · ${roleLabel(snap.deckB)}`;
    scopeTagA.classList.toggle('on-air', isActiveA);
    scopeTagB.classList.toggle('on-air', !isActiveA);

    titleA.textContent = snap.deckA.track?.title || (isActiveA ? 'No track playing' : 'Queue empty');
    titleA.title = titleA.textContent;
    bpmA.textContent = formatBpm(snap.deckA.liveBpm);
    if (snap.deckA.key?.camelot) {
      keyA.textContent = snap.deckA.key.camelot;
      keyA.hidden = false;
    } else keyA.hidden = true;

    titleB.textContent = snap.deckB.track?.title || (!isActiveA ? 'No track playing' : 'Queue empty');
    titleB.title = titleB.textContent;
    bpmB.textContent = formatBpm(snap.deckB.liveBpm);
    if (snap.deckB.key?.camelot) {
      keyB.textContent = snap.deckB.key.camelot;
      keyB.hidden = false;
    } else keyB.hidden = true;

    if (snap.keyRelation && KEY_LABELS[snap.keyRelation.relation]) {
      keyRelPill.textContent = KEY_LABELS[snap.keyRelation.relation];
      keyRelPill.dataset.tone = snap.keyRelation.clash ? 'clash' : 'good';
      keyRelPill.hidden = false;
    } else keyRelPill.hidden = true;

    // Phase meter & state pill
    let tone = 'idle';
    if (snap.state === 'mixing') {
      const recentSnap = snap.hardSnap && (performance.now() - snap.hardSnap.at) < 2600;
      if (snap.prelocking) {
        phaseState.textContent = 'Pre-locking kicks…';
        tone = 'warn';
      } else if (recentSnap) {
        const s = snap.hardSnap.leadMs > 0 ? '+' : '';
        phaseState.textContent = `Recalage net (${s}${snap.hardSnap.leadMs} ms)`;
        tone = 'good';
      } else if (snap.bridging && snap.bridge) {
        phaseState.textContent = `Bridging ${snap.bridge.bpmOut.toFixed(0)} → ${snap.bridge.nativeBpmIn.toFixed(0)} BPM`;
        tone = snap.locked ? 'good' : 'warn';
      } else if (snap.locked) {
        phaseState.textContent = snap.audioLocked ? 'Audio kick locked' : 'Beat locked';
        tone = 'good';
      } else if (snap.phaseMs != null) {
        phaseState.textContent = 'Aligning';
        tone = Math.abs(snap.phaseMs) < 25 ? 'warn' : 'bad';
      } else {
        phaseState.textContent = 'Blending';
        tone = 'good';
      }
      phaseMsEl.textContent = snap.phaseMs != null ? `${snap.phaseMs >= 0 ? '+' : ''}${snap.phaseMs.toFixed(1)} ms` : `${Math.round(snap.progress * 100)}%`;
    } else if (snap.state === 'gliding' && snap.glide) {
      const target = snap.glide.targetBpm ? `${snap.glide.targetBpm.toFixed(1)} BPM` : 'tempo natif';
      phaseState.textContent = snap.glide.waitingForCalm
        ? `Attente temps calme → ${target}`
        : snap.glide.calmActive
          ? `Glide temps calme → ${target}`
          : `Glide doux → ${target}`;
      phaseMsEl.textContent = `${Math.max(1, Math.ceil(snap.glide.remainingSec || 0))}s`;
      tone = 'good';
    } else if (snap.preCue?.active) {
      const sec = Math.max(1, Math.ceil(snap.preCue.remSec || 0));
      phaseState.textContent = snap.preCue.negativeBars > 0
        ? `Pre-cue · -${snap.preCue.negativeBars} mes.`
        : `Pre-cue sync · -${sec}s`;
      phaseMsEl.textContent = `-${sec}s`;
      tone = 'good';
    } else if (snap.state === 'preroll') {
      phaseState.textContent = 'Pre-rolling next';
      phaseMsEl.textContent = 'Analyzing';
      tone = 'warn';
    } else if (snap.state === 'standby') {
      const outDeck = isActiveA ? snap.deckA : snap.deckB;
      const inDeck = isActiveA ? snap.deckB : snap.deckA;
      phaseState.textContent = snap.mixInSec != null ? `Mix in ${Math.ceil(snap.mixInSec)}s` : 'Auto mix ready';
      phaseMsEl.textContent = outDeck.liveBpm && inDeck.nativeBpm ? `${Math.round(outDeck.liveBpm)} → ${Math.round(inDeck.nativeBpm)}` : '';
    } else {
      phaseState.textContent = 'Auto mix off';
      phaseMsEl.textContent = '';
    }
    const outSideDeck = isActiveA ? snap.deckA : snap.deckB;
    const inSideDeck = isActiveA ? snap.deckB : snap.deckA;
    dropsBtn.classList.toggle('has-drops', outSideDeck?.dropOut != null || inSideDeck?.dropIn != null);
    phaseBox.dataset.tone = tone;

    const pFrac = snap.phaseMs != null ? phaseOffsetFrac(snap.phaseMs) : 0;
    phaseLeftBar.style.width = pFrac < 0 ? `${Math.abs(pFrac) * 100}%` : '0%';
    phaseRightBar.style.width = pFrac > 0 ? `${pFrac * 100}%` : '0%';

    if (snap.state === 'gliding' && snap.glide) {
      glideBar.hidden = false;
      glideBar.firstChild.style.width = `${Math.round(snap.glide.progress * 100)}%`;
    } else {
      glideBar.hidden = true;
    }

    // Jump to transition & Mix now button states
    jumpTransiBtn.disabled = !snap.canJumpToTransition;
    mixNowBtn.disabled = !snap.canMixNow;
    mixNowBtn.textContent = snap.mixNowPending ? 'Preparing…' : snap.state === 'mixing' ? 'Mixing' : 'Mix now';

    // Knobs (real Web Audio dB & Hz values!)
    const tA = snap.deckA.telemetry;
    const tB = snap.deckB.telemetry;
    hiA.set(knobAngle(tA.high, -14));
    midA.set(knobAngle(tA.mid, -12));
    lowA.set(knobAngle(tA.bass, -26), tA.bass <= -18);
    lpfA.set(lowpassKnobAngle(tA.lowpass), tA.lowpass < 12000);

    hiB.set(knobAngle(tB.high, -14));
    midB.set(knobAngle(tB.mid, -12));
    lowB.set(knobAngle(tB.bass, -26), tB.bass <= -18);
    lpfB.set(lowpassKnobAngle(tB.lowpass), tB.lowpass < 12000);

    // Faders & VU meters
    volA.set(tA.fade, `${Math.round(tA.fade * 100)}%`);
    volB.set(tB.fade, `${Math.round(tB.fade * 100)}%`);
    vuA.set(tA.vu);
    vuB.set(tB.vu);
    pitchA.set(pitchHandlePos(snap.deckA.rate), formatPitch(snap.deckA.rate));
    pitchB.set(pitchHandlePos(snap.deckB.rate), formatPitch(snap.deckB.rate));

    // Crossfader & center telemetry (with live Left <-> Right direction!)
    xfadeHandle.style.left = `${(clamp(snap.crossfader, 0, 1) * 100).toFixed(1)}%`;
    xfadeDir.textContent = snap.mixDirection === 'B->A' ? 'A ◀ B' : 'A ▶ B';
    xfadeDir.dataset.dir = snap.mixDirection || 'A->B';
    styleBadge.textContent = snap.styleLabel;
    const bassSide = snap.bassSwapped ? (snap.incomingSide || 'B') : (snap.activeSide || 'A');
    if (snap.state === 'mixing') {
      countdownEl.textContent = `${snap.remainingSec.toFixed(1)}s · Bass on ${bassSide}`;
    } else if (snap.state === 'gliding' && snap.glide) {
      countdownEl.textContent = `Tempo return · ${snap.glide.remainingSec.toFixed(1)}s`;
    } else if (snap.mixInSec != null) {
      countdownEl.textContent = `Next mix in ${duration(snap.mixInSec * 1000)}`;
    } else {
      countdownEl.textContent = snap.autoMix ? `On air: Deck ${snap.activeSide || 'A'}` : 'Manual';
    }
    rateGroup.hidden = !snap.rateable;

    // Spinning jog platters in full booth mode
    if (platterA) platterA.update(snap.deckA, dtSec, canAnimate);
    if (platterB) platterB.update(snap.deckB, dtSec, canAnimate);

    // Parallel dual waveforms (flicker-free, smooth-clocked) + optional manual drop editor
    drawDualWaveforms(scopeCanvas, snap, settings.djWaveStyle || 'serato', smoothState);
    if (dropEditor.isOpen()) dropEditor.update(snap);
  }

  let running = false;
  function tick(ts) {
    rafId = 0;
    if (!alive || !running) return;
    const now = finite(ts) ? ts : performance.now();
    const dt = lastFrameTs ? Math.min(0.1, Math.max(0.004, (now - lastFrameTs) / 1000)) : 0.016;
    const busy = !!(player.playing || player.fading || player.tempoRelease);
    // Throttle when paused/idle so it costs virtually zero CPU
    if (busy || !lastFrameTs || now - lastFrameTs >= 250) {
      lastFrameTs = now;
      updateUI(dt);
    }
    rafId = requestAnimationFrame(tick);
  }

  function start() {
    if (running || !alive) return;
    running = true;
    lastFrameTs = 0;
    updateUI(0.016);
    rafId = requestAnimationFrame(tick);
  }

  function stop() {
    running = false;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }

  // React immediately to discrete events even while throttled
  for (const ev of ['track', 'state', 'queue', 'automix', 'transition', 'speed', 'mixrate']) {
    cleanups.push(player.on(ev, () => { if (running) updateUI(0); }));
  }

  return {
    el: root,
    start,
    stop,
    renderNow: () => updateUI(0),
    destroy() {
      alive = false;
      stop();
      cleanups.forEach(fn => fn());
    }
  };
}

// ---- Option A: Slide-up DJ Dock Singleton ---------------------------------------------------

const dockListeners = new Set();
let dockApi = null;

function notifyDock() {
  dockListeners.forEach(fn => { try { fn(dockApi); } catch { /* ignore */ } });
}

export function getDjDock() {
  return dockApi;
}

export function onDjDockChange(fn) {
  dockListeners.add(fn);
  return () => dockListeners.delete(fn);
}

/** True when either the DJ Dock is open OR the user is viewing the full #/dj Booth */
export function isDjVisualOpen() {
  return !!(dockApi?.isOpen?.() || document.documentElement.hasAttribute('data-dj-booth'));
}

export function initDjDock(player) {
  if (dockApi) return dockApi;
  let openState = false;
  let manualOpen = false;
  let closeTimer = null;

  const consoleView = createDjConsole(player, {
    mode: 'dock',
    onExpand: () => { close(true); go('#/dj'); },
    onClose: () => close(true)
  });

  const wrapper = h('aside.dj-dock', { hidden: true, 'aria-label': 'DJ Mixer Dock' }, consoleView.el);
  document.body.appendChild(wrapper);

  const allowed = () => !document.documentElement.hasAttribute('data-perf') &&
    !document.documentElement.hasAttribute('data-hidden') &&
    !document.documentElement.hasAttribute('data-dj-booth');

  function setOpen(next, { manual = false } = {}) {
    clearTimeout(closeTimer);
    closeTimer = null;
    if (next && !allowed()) return;
    if (next) manualOpen = manualOpen || manual;
    else manualOpen = false;
    if (next === openState) { notifyDock(); return; }
    openState = next;
    document.documentElement.toggleAttribute('data-dj-dock', openState);
    if (openState) {
      wrapper.hidden = false;
      void wrapper.offsetWidth;
      wrapper.classList.add('open');
      consoleView.start();
    } else {
      wrapper.classList.remove('open');
      consoleView.stop();
      const reduce = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (reduce) wrapper.hidden = true;
      else setTimeout(() => { if (!openState) wrapper.hidden = true; }, 260);
    }
    notifyDock();
  }

  function open(manual = true) { setOpen(true, { manual }); }
  function close() { setOpen(false); }
  function toggle() { if (openState) close(); else open(true); }

  // Auto-open during transitions & keep open through the Tempo Glide, then gently fold away
  function syncAuto() {
    const busy = !!(player.autoMix && (player.fading || player.tempoRelease || player.mixNowPending === player.loadId));
    if (busy) {
      clearTimeout(closeTimer);
      closeTimer = null;
      if (!openState && settings.djDockAuto !== false && allowed()) {
        setOpen(true, { manual: false });
      }
      notifyDock();
    } else if (openState && !manualOpen) {
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        if (!player.fading && !player.tempoRelease && !manualOpen) setOpen(false);
      }, AUTO_CLOSE_MS);
      notifyDock();
    } else {
      notifyDock();
    }
  }

  const offs = [
    player.on('transition', syncAuto),
    player.on('automix', syncAuto),
    player.on('track', syncAuto),
    store.on('settings', syncAuto)
  ];

  const onVis = () => { if (!allowed() && openState) setOpen(false); };
  document.addEventListener('appvisibility', onVis);
  document.addEventListener('routechange', (e) => {
    const onBooth = e.detail?.path === '/dj';
    document.documentElement.toggleAttribute('data-dj-booth', onBooth);
    if (onBooth && openState) setOpen(false);
    notifyDock();
  });

  dockApi = {
    el: wrapper,
    open,
    close,
    toggle,
    isOpen: () => openState,
    isLive: () => !!(player.fading || player.tempoRelease || player.mixNowPending === player.loadId),
    destroy() {
      offs.forEach(fn => fn());
      document.removeEventListener('appvisibility', onVis);
      clearTimeout(closeTimer);
      consoleView.destroy();
      wrapper.remove();
      document.documentElement.removeAttribute('data-dj-dock');
      dockApi = null;
    }
  };
  return dockApi;
}
