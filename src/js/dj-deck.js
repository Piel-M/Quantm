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
export function drawDualWaveforms(canvas, snap, style = settings.djWaveStyle || 'serato') {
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
  const biasB = snap.state === 'mixing' ? (snap.audioPhaseBiasSec || 0) : 0;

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

  // Bass swap highlight zone on future side of playhead when mixing
  if (snap.state === 'mixing' && snap.seconds > 0) {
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

  // Upcoming 1st drop marker on Deck B when known
  if (snap.deckB?.track && finite(snap.deckB.firstDrop)) {
    const rateB = snap.deckB.rate || 1;
    const dtDrop = (snap.deckB.firstDrop - (snap.deckB.time || 0)) / rateB - biasB;
    if (dtDrop >= -0.2 && dtDrop <= halfWin) {
      const dx = playheadX + dtDrop * pxPerSec;
      const top = mode === 'overlay' ? 0 : midY + 1;
      const h = mode === 'overlay' ? cssH : midY - 1;
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.85)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(dx, top);
      ctx.lineTo(dx, top + h);
      ctx.stroke();
      ctx.fillStyle = 'rgba(250, 204, 21, 0.92)';
      ctx.font = '700 8px system-ui, -apple-system, sans-serif';
      ctx.fillText('DROP', dx + 3, top + 10);
    }
  }

  // Sample pre-rolled kick envelope (media-time indexed) at mediaTime for Deck B fallback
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

  let preKickMaxB = 0;
  const preKicksB = snap.deckB?.kickSamples;
  if (Array.isArray(preKicksB) && preKicksB.length >= 4) {
    for (let i = 0; i < preKicksB.length; i++) if (preKicksB[i].v > preKickMaxB) preKickMaxB = preKicksB[i].v;
  }

  // Beatgrid helper styled authentically for Serato / Rekordbox CDJ-3000 / MiniMeters
  const drawBeatgrid = (deck, topY, laneH, shiftRealSec = 0) => {
    if (!deck.track || !(deck.grid?.period > 0)) return;
    const rate = deck.rate || 1;
    const nowTime = deck.time || 0;
    const period = deck.grid.period;
    const origin = finite(deck.grid.downbeat) ? deck.grid.downbeat : (deck.grid.offset || 0);
    const halfMedia = (halfWin + Math.abs(shiftRealSec)) * rate;
    const firstBeat = Math.floor((nowTime - halfMedia - origin) / period);
    const lastBeat = Math.ceil((nowTime + halfMedia - origin) / period);
    const hasBars = !!deck.grid.phrase && finite(deck.grid.downbeat);
    for (let b = firstBeat; b <= lastBeat; b++) {
      const beatMedia = origin + b * period;
      if (beatMedia < 0 || (deck.duration > 0 && beatMedia > deck.duration)) continue;
      const x = playheadX + (((beatMedia - nowTime) / rate) - shiftRealSec) * pxPerSec;
      if (x < -2 || x > cssW + 2) continue;
      const isBar = hasBars && ((b % 4) + 4) % 4 === 0;
      ctx.strokeStyle = isBar ? (mode === 'rekordbox' ? '#ef4444' : 'rgba(239, 68, 68, 0.92)') :
        mode === 'rekordbox' ? 'rgba(255, 255, 255, 0.28)' : 'rgba(255, 255, 255, 0.16)';
      ctx.lineWidth = isBar ? (mode === 'rekordbox' ? 1.8 : 1.5) : 1;
      ctx.beginPath();
      ctx.moveTo(x, topY + 2);
      ctx.lineTo(x, topY + laneH - 2);
      ctx.stroke();
      if (isBar) {
        ctx.fillStyle = '#ef4444';
        if (mode === 'rekordbox') {
          // Official CDJ-3000 red downbeat triangle pointing down from top edge
          ctx.beginPath();
          ctx.moveTo(x - 3.5, topY + 1);
          ctx.lineTo(x + 3.5, topY + 1);
          ctx.lineTo(x, topY + 6.5);
          ctx.closePath();
          ctx.fill();
        } else {
          // Official Serato red bar flag at top of gridline
          ctx.fillRect(x, topY + 1, 7, 3.5);
        }
      }
    }
  };

  // Evaluate 3-band + Peak/RMS sample at pixel x (real decoded bands first, waveform fallback otherwise)
  const sampleAtX = (deck, x, shiftRealSec = 0, isDeckB = false) => {
    const rate = deck.rate || 1;
    const nowTime = deck.time || 0;
    const dtReal = (x - playheadX) / pxPerSec + shiftRealSec;
    const mediaT = nowTime + dtReal * rate;
    if (mediaT < 0 || (deck.duration > 0 && mediaT > deck.duration)) return null;
    const b = sampleBandsAt(deck.bands, mediaT);
    if (b) return { ...b, mediaT, dtReal, real: true };
    const raw = deck.waveform
      ? sampleWaveAt(deck.waveform, deck.duration, mediaT)
      : fallbackWaveAt(deck.grid, mediaT, deck.telemetry?.vu || 0.45);
    if (raw == null) return null;
    // Synthesize plausible 3-band split while offline decode finishes (~0.3 s)
    let kickBoost = 0.48;
    if (isDeckB && preKickMaxB > 1e-7) {
      const pk = sampleKickEnv(preKicksB, mediaT, preKickMaxB);
      if (pk != null) kickBoost = 0.15 + pk * 0.85;
    } else if (deck.grid?.period > 0) {
      const origin = finite(deck.grid.downbeat) ? deck.grid.downbeat : (deck.grid.offset || 0);
      const ph = (((mediaT - origin) / deck.grid.period) % 1 + 1) % 1;
      kickBoost = 0.25 + Math.exp(-ph * 8) * 0.72;
    }
    return {
      low: clamp(raw * kickBoost, 0, 1),
      mid: clamp(raw * 0.72, 0, 1),
      high: clamp(raw * (0.35 + (1 - kickBoost) * 0.45), 0, 1),
      peak: raw,
      rms: raw * 0.62,
      mediaT,
      dtReal,
      real: false
    };
  };

  // --- Style 1: Official Serato DJ Pro RGB | Style 2: Official Pioneer Rekordbox 3Band (Blue/Amber/White) ---
  const drawOfficialLane = (deck, topY, laneH, isDeckB) => {
    const centerY = topY + laneH / 2;
    const maxAmp = laneH * 0.44;
    const active = !!deck.track;
    const alpha = !active ? 0.15 : isDeckB && snap.state === 'standby' ? 0.62 : 0.52 + 0.48 * clamp(deck.telemetry?.fade ?? 1, 0, 1);
    const shift = isDeckB ? biasB : 0;

    drawBeatgrid(deck, topY, laneH, shift);

    if (active) {
      const step = 2;
      const barW = 1.65;
      const bassGain = Math.pow(10, clamp(deck.telemetry?.bass ?? 0, -26, 0) / 20);
      const midGain = Math.pow(10, clamp(deck.telemetry?.mid ?? 0, -12, 0) / 20);
      const highGain = Math.pow(10, clamp(deck.telemetry?.high ?? 0, -14, 0) / 20);

      for (let x = 0; x < cssW; x += step) {
        const s = sampleAtX(deck, x, shift, isDeckB);
        if (!s) continue;
        const past = x < playheadX;
        const a = past ? alpha * 0.62 : alpha;

        if (mode === 'rekordbox') {
          // OFFICIAL Pioneer CDJ-3000 / Rekordbox 3Band:
          //  BLUE (#2563eb)  = LOW / KICKS (inner core, reacts live to LOW EQ)
          //  AMBER (#f59e0b) = MID (middle layer, reacts live to MID EQ)
          //  WHITE (#f8fafc) = HIGH (crisp outer spikes, reacts live to HIGH EQ)
          const hHigh = Math.max(1.2, Math.max(s.peak * 0.55, s.high) * (0.35 + 0.65 * highGain) * maxAmp);
          const hMid = Math.max(1.2, s.mid * (0.3 + 0.7 * midGain) * maxAmp * 0.94);
          const hLow = s.low * (0.08 + 0.92 * bassGain) * maxAmp * 0.92;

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
          // OFFICIAL MiniMeters Waveform: outer translucent Peak + inner solid saturated RMS with spectral color
          const low = s.low * (0.15 + 0.85 * bassGain);
          const mid = s.mid * (0.3 + 0.7 * midGain);
          const high = s.high * (0.35 + 0.65 * highGain);
          const col = miniMetersSpectral(low, mid, high);
          const hPeak = Math.max(1.5, s.peak * maxAmp);
          const hRms = Math.max(1, Math.min(hPeak, s.rms * maxAmp * 1.15));

          ctx.fillStyle = col;
          ctx.globalAlpha = a * 0.36;
          ctx.fillRect(x, centerY - hPeak, barW, hPeak * 2);
          ctx.globalAlpha = a * 0.96;
          ctx.fillRect(x, centerY - hRms, barW, hRms * 2);
        } else {
          // OFFICIAL Serato DJ Pro RGB: Red = Lows/Kicks, Green = Mids, Blue = Highs
          const low = s.low * (0.12 + 0.88 * bassGain);
          const mid = s.mid * (0.28 + 0.72 * midGain);
          const high = s.high * (0.35 + 0.65 * highGain);
          const hBar = Math.max(2, s.peak * maxAmp);
          ctx.globalAlpha = a;
          ctx.fillStyle = seratoRgbColor(low, mid, high);
          ctx.fillRect(x, centerY - hBar, barW, hBar * 2);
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

  // --- Style 4: Overlay (Deck A cyan + Deck B orange superposed on one center axis) ---
  const drawOverlayWave = (deck, strokeCol, fillCol, isDeckB, fullAlpha) => {
    if (!deck.track) return;
    const shift = isDeckB ? biasB : 0;
    const maxAmp = cssH * 0.42;
    const pts = [];
    for (let x = 0; x <= cssW; x += 2) {
      const s = sampleAtX(deck, x, shift, isDeckB);
      pts.push({ x, h: s ? Math.max(1.2, s.peak * maxAmp) : 0 });
    }
    if (pts.length < 2) return;
    ctx.save();
    ctx.globalAlpha = fullAlpha;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, midY - pts[0].h);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, midY - pts[i].h);
    for (let i = pts.length - 1; i >= 0; i--) ctx.lineTo(pts[i].x, midY + pts[i].h);
    ctx.closePath();
    ctx.fillStyle = fillCol;
    ctx.fill();
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) (i === 0 ? ctx.moveTo(pts[i].x, midY - pts[i].h) : ctx.lineTo(pts[i].x, midY - pts[i].h));
    ctx.stroke();
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) (i === 0 ? ctx.moveTo(pts[i].x, midY + pts[i].h) : ctx.lineTo(pts[i].x, midY + pts[i].h));
    ctx.stroke();
    ctx.restore();
  };

  if (mode === 'overlay') {
    drawBeatgrid(snap.deckA, 0, cssH, 0);
    if (snap.deckB.track && snap.state === 'mixing') drawBeatgrid(snap.deckB, midY, midY, biasB);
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

  // --- Center Kick Alignment Strip (PAST live <180Hz kicks + FUTURE real decoded/pre-rolled kicks!) ---
  const maxKickH = Math.max(11, midY * 0.42);
  const drawKickPeaks = (series, maxVal, dir, fillCol, strokeCol, tickCol, minX, maxX) => {
    if (!series || series.length < 3 || !(maxVal > 1e-7)) return;
    const scale = 1 / Math.sqrt(maxVal);
    ctx.beginPath();
    let started = false;
    let lastX = minX;
    for (let i = 0; i < series.length; i++) {
      const x = playheadX + series[i].dt * pxPerSec;
      if (x < minX - 4 || x > maxX + 4) continue;
      const amp = Math.min(1, Math.sqrt(Math.max(0, series[i].v)) * scale);
      const y = midY + dir * (1 + amp * maxKickH);
      if (!started) { ctx.moveTo(x, midY); ctx.lineTo(x, y); started = true; }
      else ctx.lineTo(x, y);
      lastX = x;
    }
    if (!started) return;
    ctx.lineTo(lastX, midY);
    ctx.closePath();
    ctx.fillStyle = fillCol;
    ctx.fill();

    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    let prevDrawn = false;
    for (let i = 0; i < series.length; i++) {
      const x = playheadX + series[i].dt * pxPerSec;
      if (x < minX - 4 || x > maxX + 4) continue;
      const amp = Math.min(1, Math.sqrt(Math.max(0, series[i].v)) * scale);
      const y = midY + dir * (1 + amp * maxKickH);
      if (!prevDrawn) { ctx.moveTo(x, y); prevDrawn = true; }
      else ctx.lineTo(x, y);
    }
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

  // Extract future real < 200 Hz kick series directly from decoded bands (`deck.bands.low`) when available!
  const futureBandKicks = (deck, shiftRealSec) => {
    const b = deck?.bands;
    if (!deck?.track || !b?.low?.length || !(b.rate > 0)) return null;
    const rate = deck.rate || 1;
    const nowT = deck.time || 0;
    const startT = Math.max(0, nowT + shiftRealSec * rate);
    const endT = Math.min(b.duration, startT + (halfWin + 0.15) * rate);
    const i0 = Math.max(0, Math.floor(startT * b.rate));
    const i1 = Math.min(b.low.length - 1, Math.ceil(endT * b.rate));
    if (i1 - i0 < 4) return null;
    const out = [];
    let maxV = 0;
    for (let i = i0; i <= i1; i++) {
      const t = i / b.rate;
      const dt = (t - nowT) / rate - shiftRealSec;
      const lin = b.low[i] / 255;
      const v = lin * lin; // squared energy to match live beatEnergy scale
      if (v > maxV) maxV = v;
      out.push({ dt, v });
    }
    return maxV > 1e-4 ? { series: out, maxV, coveredUntil: out.at(-1).dt } : null;
  };

  const drawFutureProjectedKicks = (deck, dir, color, shiftRealSec, skipUntilDt = 0) => {
    if (!deck.track || !(deck.grid?.period > 0)) return;
    const rate = deck.rate || 1;
    const nowTime = deck.time || 0;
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

  // 1) Past real Web Audio <180Hz kicks (dt <= 0)
  const kicks = snap.kickTrace;
  let hasLiveA = false, hasLiveB = false;
  if (Array.isArray(kicks) && kicks.length >= 4) {
    let maxA = 0, maxB = 0;
    const serA = [], serB = [];
    for (let i = 0; i < kicks.length; i++) {
      const s = kicks[i];
      if (s.a > maxA) maxA = s.a;
      if (s.b > maxB) maxB = s.b;
      serA.push({ dt: s.dt, v: s.a });
      serB.push({ dt: s.dt, v: s.b });
    }
    hasLiveA = maxA > 1e-7;
    hasLiveB = maxB > 1e-7;
    if (hasLiveA) drawKickPeaks(serA, maxA, -1, 'rgba(56, 189, 248, 0.24)', 'rgba(186, 230, 253, 0.85)', '#e0f2fe', 0, playheadX + 1);
    if (hasLiveB) drawKickPeaks(serB, maxB, +1, 'rgba(251, 146, 60, 0.26)', 'rgba(254, 240, 138, 0.88)', '#fef08a', 0, playheadX + 1);
  }

  // 2) Future real <200Hz kicks on Deck A & Deck B from full offline analysis (or preroll kicks on B)
  const futBandsA = futureBandKicks(snap.deckA, 0);
  const futBandsB = futureBandKicks(snap.deckB, biasB);
  let futureCoveredA = 0;
  let futureCoveredB = 0;
  if (futBandsA) {
    futureCoveredA = futBandsA.coveredUntil;
    drawKickPeaks(futBandsA.series, futBandsA.maxV, -1, 'rgba(56, 189, 248, 0.18)', 'rgba(186, 230, 253, 0.72)', '#bae6fd', playheadX, cssW);
  }
  if (futBandsB) {
    futureCoveredB = futBandsB.coveredUntil;
    drawKickPeaks(futBandsB.series, futBandsB.maxV, +1, 'rgba(251, 146, 60, 0.20)', 'rgba(254, 240, 138, 0.78)', '#fde047', playheadX, cssW);
  } else if (snap.deckB.track && Array.isArray(preKicksB) && preKicksB.length >= 4 && preKickMaxB > 1e-7) {
    const rateB = snap.deckB.rate || 1;
    const nowB = snap.deckB.time || 0;
    const futB = [];
    for (let i = 0; i < preKicksB.length; i++) {
      const dt = (preKicksB[i].t - nowB) / rateB - biasB;
      if (dt >= -0.02 && dt <= halfWin + 0.1) {
        futB.push({ dt, v: preKicksB[i].v });
        if (dt > futureCoveredB) futureCoveredB = dt;
      }
    }
    if (futB.length >= 4) {
      drawKickPeaks(futB, preKickMaxB, +1, 'rgba(251, 146, 60, 0.20)', 'rgba(254, 240, 138, 0.78)', '#fde047', playheadX, cssW);
    }
  }

  // 3) Fallback projected future kicks for any uncovered span (before offline analysis finishes)
  drawFutureProjectedKicks(snap.deckA, -1, '#7dd3fc', 0, futureCoveredA);
  drawFutureProjectedKicks(snap.deckB, +1, '#fde047', biasB, futureCoveredB);

  if (hasLiveA || hasLiveB || futureCoveredA > 0 || futureCoveredB > 0 || snap.deckA.grid?.period > 0 || snap.deckB.grid?.period > 0) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.56)';
    ctx.font = '600 9px system-ui, -apple-system, sans-serif';
    const label = hasLiveB || futureCoveredB > 0 || (snap.deckB.track && snap.deckB.grid?.period > 0) ? 'KICKS A / B' : 'KICKS A';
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
        deck.role === 'incoming' ? 'Incoming' : deck.role === 'preroll' ? 'Pre-roll' : deck.role === 'queued' ? 'Up next' : 'Empty';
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

// ---- Main Shared Serato Console Component (Dock & Full Booth) -------------------------------

const KEY_LABELS = {
  same: 'Same key',
  relative: 'Relative key',
  neighbor: 'Harmonic',
  'energy-boost': 'Energy lift',
  clash: 'Key clash'
};

export function createDjConsole(player, { mode = 'dock', onExpand = null, onClose = null } = {}) {
  const isBooth = mode === 'booth';
  const cleanups = [];
  let alive = true;
  let rafId = 0;
  let lastFrameTs = 0;

  // --- Header strip: Deck A meta | Serato Phase Meter | Deck B meta + actions ---
  const titleA = h('span.dj-track-title', 'No track loaded');
  const bpmA = h('span.dj-bpm.deck-a', '---.-');
  const keyA = h('span.dj-key-pill', { hidden: true });
  const deckAHead = h('div.dj-head-deck.deck-a',
    h('span.dj-badge.deck-a', 'A'),
    h('div.dj-head-meta', titleA, h('div.dj-head-sub', bpmA, h('span.dj-bpm-unit', 'BPM'), keyA)));

  const titleB = h('span.dj-track-title', 'Queue empty');
  const bpmB = h('span.dj-bpm.deck-b', '---.-');
  const keyB = h('span.dj-key-pill', { hidden: true });
  const keyRelPill = h('span.dj-rel-pill', { hidden: true });
  const deckBHead = h('div.dj-head-deck.deck-b',
    h('div.dj-head-meta', titleB, h('div.dj-head-sub', keyRelPill, keyB, bpmB, h('span.dj-bpm-unit', 'BPM'))),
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

  const expandBtn = onExpand ? h('button.dj-icon-btn', { type: 'button', title: 'Open full DJ Booth', 'aria-label': 'Open full DJ Booth', onclick: onExpand }, icon('expand', 15)) : null;
  const closeBtn = onClose ? h('button.dj-icon-btn', { type: 'button', title: 'Close DJ Deck (D)', 'aria-label': 'Close DJ Deck', onclick: onClose }, icon('close', 15)) : null;

  const actions = h('div.dj-head-actions', mixNowBtn, !isBooth ? autoBtn : null, expandBtn, closeBtn);
  const header = h('header.dj-head', deckAHead, phaseBox, deckBHead, actions);

  // --- Parallel Dual Waveform Scope ---
  const scopeCanvas = h('canvas.dj-scope', { 'aria-label': 'Dual deck scrolling waveforms and beatgrids' });
  const scopeOverlay = h('div.dj-scope-tags',
    h('span.dj-scope-tag.deck-a', 'Deck A'),
    h('span.dj-scope-tag.deck-b', 'Deck B'));
  const waveStyleBtns = WAVE_STYLES.map(st => h('button.dj-wave-pill', {
    type: 'button',
    dataset: { style: st.id },
    title: `Waveform style: ${st.label}`,
    onclick: () => saveSettings({ djWaveStyle: st.id })
  }, st.label));
  const syncWaveStyle = () => {
    const activeStyle = settings.djWaveStyle || 'serato';
    waveStyleBtns.forEach(btn => {
      const on = btn.dataset.style === activeStyle;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
  };
  syncWaveStyle();
  cleanups.push(store.on('settings', syncWaveStyle));
  const scopeStyleBar = h('div.dj-scope-styles', { role: 'group', 'aria-label': 'Waveform style' }, waveStyleBtns);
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
  const styleBadge = h('span.dj-style-badge', 'Seamless DJ');
  const countdownEl = h('span.dj-countdown');
  const rateGroup = h('div.dj-rate-group', { hidden: true },
    h('button.dj-rate-btn', { type: 'button', title: 'Good transition', onclick: () => player.rateMix('good') }, icon('thumbsUp', 14)),
    h('button.dj-rate-btn', { type: 'button', title: 'Bad transition', onclick: () => player.rateMix('bad') }, icon('thumbsDown', 14)));
  const centerCol = h('div.dj-center-col',
    styleBadge,
    countdownEl,
    h('div.dj-xfade-wrap',
      h('div.dj-xfade-labels', h('span.deck-a', 'A'), h('span', 'Crossfader'), h('span.deck-b', 'B')),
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

  const root = h(`section.dj-console.dj-mode-${mode}`, { 'aria-label': 'Live DJ mixer console' },
    header, scopeWrap, mixer);

  // --- Frame Render Loop ---
  const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
    document.documentElement.hasAttribute('data-perf');

  function updateUI(dtSec) {
    const snap = player.djSnapshot();
    root.dataset.state = snap.state;
    const canAnimate = !reducedMotion();

    // Deck headers
    titleA.textContent = snap.deckA.track?.title || 'No track playing';
    titleA.title = titleA.textContent;
    bpmA.textContent = formatBpm(snap.deckA.liveBpm);
    if (snap.deckA.key?.camelot) {
      keyA.textContent = snap.deckA.key.camelot;
      keyA.hidden = false;
    } else keyA.hidden = true;

    titleB.textContent = snap.deckB.track?.title || 'Queue empty';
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
      if (snap.prelocking) {
        phaseState.textContent = 'Pre-locking kicks…';
        tone = 'warn';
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
      const target = snap.glide.targetBpm ? `${snap.glide.targetBpm.toFixed(1)} BPM` : 'native tempo';
      phaseState.textContent = `Gliding → ${target}`;
      phaseMsEl.textContent = `${snap.glide.remainingSec.toFixed(1)}s`;
      tone = 'good';
    } else if (snap.state === 'preroll') {
      phaseState.textContent = 'Pre-rolling next';
      phaseMsEl.textContent = 'Analyzing';
      tone = 'warn';
    } else if (snap.state === 'standby') {
      phaseState.textContent = snap.mixInSec != null ? `Mix in ${Math.ceil(snap.mixInSec)}s` : 'Auto mix ready';
      phaseMsEl.textContent = snap.deckA.liveBpm && snap.deckB.nativeBpm ? `${Math.round(snap.deckA.liveBpm)} → ${Math.round(snap.deckB.nativeBpm)}` : '';
    } else {
      phaseState.textContent = 'Auto mix off';
      phaseMsEl.textContent = '';
    }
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

    // Mix now button state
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

    // Crossfader & center telemetry
    xfadeHandle.style.left = `${(clamp(snap.crossfader, 0, 1) * 100).toFixed(1)}%`;
    styleBadge.textContent = snap.styleLabel;
    if (snap.state === 'mixing') {
      countdownEl.textContent = `${snap.remainingSec.toFixed(1)}s · ${snap.bassSwapped ? 'Bass on B' : 'Bass on A'}`;
    } else if (snap.state === 'gliding' && snap.glide) {
      countdownEl.textContent = `Tempo return · ${snap.glide.remainingSec.toFixed(1)}s`;
    } else if (snap.mixInSec != null) {
      countdownEl.textContent = `Next mix in ${duration(snap.mixInSec * 1000)}`;
    } else {
      countdownEl.textContent = snap.autoMix ? 'Standby' : 'Manual';
    }
    rateGroup.hidden = !snap.rateable;

    // Spinning jog platters in full booth mode
    if (platterA) platterA.update(snap.deckA, dtSec, canAnimate);
    if (platterB) platterB.update(snap.deckB, dtSec, canAnimate);

    // Parallel dual waveforms
    drawDualWaveforms(scopeCanvas, snap);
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
    const busy = !!(player.fading || player.tempoRelease || player.mixNowPending === player.loadId);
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
