// Fast offline audio analyzer for DJ decks & queue pre-analysis.
// Downloads progressive MP3/AAC or HLS (.m3u8) segments from SoundCloud, decodes PCM via
// AudioContext.decodeAudioData(), runs a single-pass 3-band biquad filter bank (LOW <200 Hz,
// MID 200-3500 Hz, HIGH >3500 Hz) + Peak/RMS envelope, and computes an accurate multi-window
// beat grid across the track so BPMs never disappear and official RGB/3Band/MiniMeters
// waveforms show real frequencies & kicks ahead of the playhead.

import * as beats from './beats.js';

export const BAND_RATE = 100;          // 100 Hz (10 ms bins) for ultra-smooth 3-band & Peak/RMS waveform rendering
const KICK_RATE = beats.FRAME_RATE;    // 100 Hz (10 ms bins) for beat & kick analysis
const MAX_FULL_BYTES = 24 * 1024 * 1024;   // 24 MB safety cap (covers 10-15 min tracks through their final drop)
const MAX_QUICK_BYTES = 2.5 * 1024 * 1024; // 2.5 MB (~50-70 s) for background queue BPM scanning
const MAX_QUICK_SEC = 55;              // seconds of HLS segments fetched for quick queue BPM scan
const FETCH_TIMEOUT_MS = 12000;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Compute 2nd-order Butterworth low-pass / high-pass biquad coefficients at cutoff `fc` Hz. */
function biquadCoeffs(type, fc, sampleRate) {
  const f = clamp(fc, 20, sampleRate * 0.45);
  const w0 = 2 * Math.PI * f / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / Math.SQRT2; // Butterworth Q = 1/sqrt(2)
  const a0 = 1 + alpha;
  const b1 = type === 'lowpass' ? (1 - cos) / a0 : -(1 + cos) / a0;
  const b0 = type === 'lowpass' ? (1 - cos) / (2 * a0) : (1 + cos) / (2 * a0);
  const b2 = b0;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  return { b0, b1, b2, a1, a2 };
}

/**
 * Multi-tier drop detection from a track's 100 Hz LOW & Peak bands, anchored strictly to Bar 1 of each drop
 * (requires the bar immediately preceding `t` to be reduced so Bar +2/+3/+4 can never overwrite Bar 1!).
 */
export function detectDropsFromBands(bestGrid, bands, duration, drumsIn = null) {
  const bassReturns = [];
  const softDrops = [];
  const phraseDrops = [];
  const rawLow = bands?.low;
  const rawPeak = bands?.peak;
  const rate = bands?.rate || BAND_RATE;
  if (bestGrid && rawLow?.length && rawPeak?.length && duration >= 24) {
    let overallLow = 0, overallPeak = 0;
    for (let i = 0; i < rawLow.length; i++) {
      overallLow += rawLow[i];
      overallPeak += rawPeak[i];
    }
    overallLow /= Math.max(1, rawLow.length);
    overallPeak /= Math.max(1, rawPeak.length);
    const bar = 4 * bestGrid.period;
    const origin = bestGrid.downbeat ?? bestGrid.offset;
    const meanBand = (arr, fromSec, toSec) => {
      const a = Math.max(0, Math.floor(fromSec * rate));
      const b = Math.min(arr.length, Math.ceil(toSec * rate));
      if (b - a < 6) return null;
      let sum = 0;
      for (let i = a; i < b; i++) sum += arr[i];
      return sum / (b - a);
    };
    const firstK = Math.ceil((Math.max(4, origin) - origin) / bar);
    const lastK = Math.floor((duration - 6 - origin) / bar);
    for (let k = firstK; k <= lastK; k++) {
      const t = origin + k * bar;
      // Check the single bar IMMEDIATELY before `t` (`b1`) and the 2-bar window (`b2`):
      // requiring `b1` itself to be quiet guarantees we anchor on BAR 1 of the drop, never 2-4 bars later!
      const b1 = meanBand(rawLow, t - Math.min(2.5, bar), t - 0.08);
      const b2 = meanBand(rawLow, t - Math.min(5, 2 * bar), t - 0.12);
      const before = b1 != null && b2 != null ? Math.min(b1, b2) : (b1 ?? b2);
      const after = meanBand(rawLow, t, t + Math.min(5.5, 2 * bar));
      const punch = meanBand(rawLow, t, t + bestGrid.period);
      if (b1 == null || before == null || after == null || punch == null) continue;
      const contrast = before > 1e-6 ? after / before : 4;
      const strongKick = after >= overallLow * 0.58 && punch >= after * 0.65;
      if (strongKick && contrast >= 1.48 && before < after * 0.68 && b1 < after * 0.74) {
        if (!bassReturns.length || t - bassReturns.at(-1).time >= 6) {
          bassReturns.push({ time: t, contrast, kind: 'breakdown' });
        } else if (t - bassReturns.at(-1).time <= bar * 1.1 && b1 < after * 0.65 && contrast > bassReturns.at(-1).contrast * 1.15) {
          bassReturns[bassReturns.length - 1] = { time: t, contrast, kind: 'breakdown' };
        }
      } else if (strongKick && contrast >= 1.24 && before < after * 0.81 && b1 < after * 0.84) {
        if (!softDrops.length || t - softDrops.at(-1).time >= 6) {
          softDrops.push({ time: t, contrast, kind: 'soft' });
        }
      }
      // Track 8-bar phrase lifts (useful for hypnotic/continuous-kick tracks with no bass dropout)
      if (((k % 8) + 8) % 8 === 0 && after >= overallLow * 0.65 && punch >= after * 0.62) {
        const pBefore = meanBand(rawPeak, t - Math.min(6, 4 * bar), t - 0.1);
        const pAfter = meanBand(rawPeak, t, t + Math.min(6, 4 * bar));
        if (pBefore != null && pAfter != null && pAfter >= overallPeak * 0.72) {
          const lift = (pAfter / Math.max(pBefore, 1e-5)) * 0.55 + (after / Math.max(b2 ?? before, 1e-5)) * 0.45;
          phraseDrops.push({ time: t, contrast: lift, kind: 'phrase' });
        }
      }
    }
  }
  const earlyBreakdown = bassReturns.find(d => d.time <= duration * 0.55);
  const earlySoft = softDrops.find(d => d.time <= duration * 0.50);
  const earlyPhrase = phraseDrops.find(d => d.time >= 6 && d.time <= duration * 0.38 && d.contrast >= 1.06);
  const firstDrop = earlyBreakdown?.time ??
    bassReturns[0]?.time ??
    earlySoft?.time ??
    (drumsIn != null && drumsIn >= 4 && bestGrid ? bestGrid.downbeat : null) ??
    earlyPhrase?.time ??
    null;
  return { firstDrop, bassReturns, softDrops, phraseDrops };
}

/**
 * Pure DSP analysis of mono PCM Float32 samples:
 *  - Single-pass 3-band split (LOW < 200 Hz, HIGH > 3500 Hz, MID = residual)
 *  - Compact 100 Hz 3-band + Peak/RMS Uint8 arrays for authentic Serato RGB / Rekordbox 3Band / MiniMeters
 *  - Compact 100 Hz kick envelope for past & future kick alignment spikes
 *  - Multi-window beat grid (analyzes up to 4 windows across the track so intros/breakdowns never lose BPM)
 */
export function extractTrackProfile(mono, sampleRate, opts = {}) {
  if (!mono || !mono.length || !(sampleRate >= 8000)) return null;
  const duration = mono.length / sampleRate;
  if (duration < 4.5) return null;

  const lp = biquadCoeffs('lowpass', 200, sampleRate);
  const hp = biquadCoeffs('highpass', 3500, sampleRate);

  const kickFrames = Math.floor(duration * KICK_RATE);
  const bandFrames = Math.floor(duration * BAND_RATE);
  if (kickFrames < 400 || bandFrames < 200) return null;

  const kickLow = new Float32Array(kickFrames);
  const kickHigh = new Float32Array(kickFrames);
  const rawLow = new Float32Array(bandFrames);
  const rawMid = new Float32Array(bandFrames);
  const rawHigh = new Float32Array(bandFrames);
  const rawPeak = new Float32Array(bandFrames);
  const rawRms = new Float32Array(bandFrames);

  // Filter states
  let lx1 = 0, lx2 = 0, ly1 = 0, ly2 = 0;
  let hx1 = 0, hx2 = 0, hy1 = 0, hy2 = 0;

  const samplesPerKick = sampleRate / KICK_RATE;
  const samplesPerBand = sampleRate / BAND_RATE;

  let kIdx = 0, kNext = samplesPerKick;
  let kSumL = 0, kSumH = 0, kCnt = 0;

  let bIdx = 0, bNext = samplesPerBand;
  let bSumL = 0, bSumM = 0, bSumH = 0, bSumSq = 0, bPeak = 0, bCnt = 0;

  for (let i = 0; i < mono.length; i++) {
    const x = mono[i];
    // Low-pass (< 200 Hz)
    const ly = lp.b0 * x + lp.b1 * lx1 + lp.b2 * lx2 - lp.a1 * ly1 - lp.a2 * ly2;
    lx2 = lx1; lx1 = x; ly2 = ly1; ly1 = ly;
    // High-pass (> 3500 Hz)
    const hy = hp.b0 * x + hp.b1 * hx1 + hp.b2 * hx2 - hp.a1 * hy1 - hp.a2 * hy2;
    hx2 = hx1; hx1 = x; hy2 = hy1; hy1 = hy;
    // Mid residual
    const my = x - ly - hy;

    const l2 = ly * ly;
    const h2 = hy * hy;
    kSumL += l2;
    kSumH += h2;
    kCnt++;

    bSumL += l2;
    bSumM += my * my;
    bSumH += h2;
    bSumSq += x * x;
    const ax = Math.abs(x);
    if (ax > bPeak) bPeak = ax;
    bCnt++;

    if (i + 1 >= kNext && kIdx < kickFrames) {
      const inv = kCnt > 0 ? 1 / kCnt : 0;
      kickLow[kIdx] = kSumL * inv;
      kickHigh[kIdx] = kSumH * inv;
      kIdx++;
      kNext = (kIdx + 1) * samplesPerKick;
      kSumL = 0; kSumH = 0; kCnt = 0;
    }

    if (i + 1 >= bNext && bIdx < bandFrames) {
      const inv = bCnt > 0 ? 1 / bCnt : 0;
      rawLow[bIdx] = Math.sqrt(bSumL * inv);
      rawMid[bIdx] = Math.sqrt(bSumM * inv);
      rawHigh[bIdx] = Math.sqrt(bSumH * inv);
      rawRms[bIdx] = Math.sqrt(bSumSq * inv);
      rawPeak[bIdx] = bPeak;
      bIdx++;
      bNext = (bIdx + 1) * samplesPerBand;
      bSumL = 0; bSumM = 0; bSumH = 0; bSumSq = 0; bPeak = 0; bCnt = 0;
    }
  }

  // Normalize 3-band & Peak/RMS to compact 0..255 Uint8Arrays using 99th-percentile scale (avoids single-click crush)
  const scaleOf = (arr, fallback = 1) => {
    const stride = Math.max(1, Math.floor(arr.length / 512));
    const sample = [];
    for (let i = 0; i < arr.length; i += stride) if (arr[i] > 0) sample.push(arr[i]);
    if (!sample.length) return fallback;
    sample.sort((a, b) => a - b);
    return Math.max(1e-5, sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.985))]);
  };
  const sPeak = scaleOf(rawPeak, 1);
  const sLow = scaleOf(rawLow, sPeak * 0.6);
  const sMid = scaleOf(rawMid, sPeak * 0.5);
  const sHigh = scaleOf(rawHigh, sPeak * 0.35);

  const quant = (arr, scale) => {
    const out = new Uint8Array(arr.length);
    const inv = 255 / scale;
    for (let i = 0; i < arr.length; i++) out[i] = Math.min(255, Math.round(arr[i] * inv));
    return out;
  };
  const bands = {
    rate: BAND_RATE,
    duration,
    low: quant(rawLow, sLow),
    mid: quant(rawMid, sMid),
    high: quant(rawHigh, sHigh),
    peak: quant(rawPeak, sPeak),
    rms: quant(rawRms, sPeak)
  };

  // Multi-window beat & BPM analysis across the track so drumless intros or breakdowns never miss the beat
  const winLen = Math.min(24, Math.max(10, duration * 0.45));
  const starts = duration <= 28 ? [0] :
    [0, duration * 0.22, duration * 0.48, Math.max(0, duration - winLen - 4)]
      .map(s => clamp(s, 0, Math.max(0, duration - winLen)))
      .filter((s, idx, arr) => idx === 0 || s - arr[idx - 1] > 4);

  const analyzeOpts = opts.tempoOpts ? { ...opts.tempoOpts } : {};
  delete analyzeOpts.bpm; // NEVER force SoundCloud metadata BPM over real decoded audio!
  const candidates = [];
  for (const s of starts) {
    const i0 = Math.floor(s * KICK_RATE);
    const i1 = Math.min(kickFrames, Math.floor((s + winLen) * KICK_RATE));
    if (i1 - i0 < 450) continue;
    const pts = [];
    for (let i = i0; i < i1; i++) pts.push({ t: i / KICK_RATE, v: kickLow[i], h: kickHigh[i] });
    const g = beats.analyze(pts, analyzeOpts);
    if (g && g.confidence >= 0.25) candidates.push(g);
  }

  let bestGrid = null;
  if (candidates.length) {
    // Prefer the candidate with the strongest multi-window consensus + confidence
    let bestScore = -1;
    for (const c of candidates) {
      let agreement = 0;
      for (const other of candidates) {
        if ([1, 2, 0.5].some(k => Math.abs(c.bpm / (other.bpm * k) - 1) < 0.015)) agreement += other.confidence;
      }
      const score = agreement + c.confidence * 0.5;
      if (score > bestScore) { bestScore = score; bestGrid = c; }
    }
    if (opts.tempoOpts) bestGrid = beats.orientGrid(bestGrid, opts.tempoOpts);
  }

  // Estimate drumsIn (first sustained kick energy) and outroStart (last sustained kick energy)
  let drumsIn = null;
  let outroStart = null;
  const maxL = scaleOf(rawLow, 1e-4);
  const kickThresh = maxL * 0.28;
  const blockSec = 2;
  const blockBins = blockSec * BAND_RATE;
  const blockActive = startBin => {
    let peaks = 0;
    const end = Math.min(rawLow.length, startBin + blockBins);
    for (let i = startBin; i < end; i++) if (rawLow[i] >= kickThresh) peaks++;
    return peaks >= 3;
  };
  for (let i = 0; i + blockBins <= rawLow.length; i += BAND_RATE) {
    if (blockActive(i)) { drumsIn = i / BAND_RATE; break; }
  }
  if (opts.full && duration >= 60) {
    let lastActive = null;
    for (let i = rawLow.length - blockBins; i >= 0; i -= BAND_RATE) {
      if (blockActive(i)) { lastActive = (i + blockBins) / BAND_RATE; break; }
    }
    if (lastActive != null && lastActive < duration - 6 && lastActive > duration * 0.55) {
      outroStart = lastActive;
    }
  }

  // Snap drumsIn to a downbeat if we have a solid grid, and anchor offset strictly to < 200 Hz kick attacks
  if (bestGrid) {
    if (drumsIn != null) {
      const downbeat = bestGrid.offset + Math.round((drumsIn - bestGrid.offset) / bestGrid.period) * bestGrid.period;
      bestGrid = { ...bestGrid, downbeat, phrase: true };
    }
    bestGrid = refineGridOffsetToKicks(bestGrid, bands);
  }

  // Multi-tier drop detection across the decoded LOW (< 200 Hz) & Peak envelopes (anchored strictly to Bar 1 of each drop)
  const { firstDrop, bassReturns, softDrops, phraseDrops } = detectDropsFromBands(bestGrid, bands, duration, drumsIn);

  return {
    grid: bestGrid,
    bpm: bestGrid?.bpm || null,
    confidence: bestGrid?.confidence || 0,
    drumsIn,
    outroStart,
    firstDrop,
    bassReturns,
    softDrops,
    phraseDrops,
    beatToEnd: !!(opts.full && duration >= 60 && outroStart == null && bestGrid && bestGrid.confidence >= 0.35),
    bands,
    duration,
    full: !!opts.full
  };
}

/** Parse an HLS media playlist (.m3u8) into optional init map URI + ordered segment entries `{ url, dur }`. */
export function parseM3u8(text, baseUrl) {
  const resolve = uri => {
    try { return new URL(uri, baseUrl).toString(); } catch { return null; }
  };
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let initUrl = null;
  const segments = [];
  let nextDur = 10;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MAP:')) {
      const m = line.match(/URI="([^"]+)"/i);
      if (m) initUrl = resolve(m[1]);
    } else if (line.startsWith('#EXTINF:')) {
      const d = parseFloat(line.slice(8));
      if (Number.isFinite(d) && d > 0) nextDur = d;
    } else if (!line.startsWith('#')) {
      const u = resolve(line);
      if (u) segments.push({ url: u, dur: nextDur });
      nextDur = 10;
    }
  }
  return { initUrl, segments };
}

async function fetchBytes(url, { signal, maxBytes }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const cl = Number(res.headers.get('content-length') || 0);
    if (cl > 0 && cl > maxBytes && !res.body) return null;
    if (!res.body || (cl > 0 && cl <= maxBytes)) {
      const buf = await res.arrayBuffer();
      return buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      if (total >= maxBytes) { reader.cancel().catch(() => {}); break; }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
    return out.buffer;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function fetchHlsBuffer(url, { full, signal }) {
  const maxBytes = full ? MAX_FULL_BYTES : MAX_QUICK_BYTES;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let playlistText = null;
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    playlistText = await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  const parsed = parseM3u8(playlistText, url);
  // Master playlist: follow first variant
  if (!parsed.segments.length) return null;
  if (parsed.segments.length === 1 && /\.m3u8(\?|$)/i.test(parsed.segments[0].url)) {
    return fetchHlsBuffer(parsed.segments[0].url, { full, signal });
  }

  const chosen = [];
  let accSec = 0;
  for (const seg of parsed.segments) {
    chosen.push(seg);
    accSec += seg.dur;
    if (!full && accSec >= MAX_QUICK_SEC) break;
  }

  const parts = [];
  let totalBytes = 0;
  if (parsed.initUrl) {
    const initBuf = await fetchBytes(parsed.initUrl, { signal, maxBytes: 512 * 1024 });
    if (!initBuf) return null;
    parts.push(new Uint8Array(initBuf));
    totalBytes += initBuf.byteLength;
  }

  // Fetch segments in small parallel batches of 4
  for (let i = 0; i < chosen.length && totalBytes < maxBytes; i += 4) {
    if (signal?.aborted) return null;
    const batch = chosen.slice(i, i + 4);
    const bufs = await Promise.all(batch.map(s => fetchBytes(s.url, { signal, maxBytes: 2 * 1024 * 1024 })));
    for (const b of bufs) {
      if (!b || totalBytes + b.byteLength > maxBytes) { totalBytes = maxBytes; break; }
      parts.push(new Uint8Array(b));
      totalBytes += b.byteLength;
    }
  }
  if (!parts.length) return null;
  let size = 0;
  for (const p of parts) size += p.byteLength;
  const merged = new Uint8Array(size);
  let off = 0;
  for (const p of parts) { merged.set(p, off); off += p.byteLength; }
  return { buffer: merged.buffer, fetchedFull: full && chosen.length === parsed.segments.length && totalBytes < maxBytes };
}

/**
 * Re-anchor a beatgrid's `offset` (and `downbeat`, preserving nearest beat/bar) directly onto the
 * real 100 Hz `< 200 Hz` kick attack transients in `bands.low` at 1 ms resolution.
 * Eliminates 50–150 ms phase drift after Essentia BPM refinement or across long 5-minute tracks.
 * When `centerSec` is supplied, refines locally around `[centerSec - spanSec/2, centerSec + spanSec/2]`
 * so the transition window's kicks are superposed to < 5 ms even if a track drifts slightly over time.
 */
/**
 * Kick ATTACK weights for frames i0..i1 of 100 Hz bands (seamless28, ROADMAP H1.9), or null without mid/high bands.
 * A kick's click rises in the mids (200-3500 Hz) and highs (> 3500 Hz) together; the < 200 Hz band often rises on the
 * bass between kicks instead (31 analyzed tracks: low-band onsets > 40 ms away from the click in 47% of 30 s windows,
 * a constant half-beat on some; mid x high in 2%). Weight = geometric mean of both rises, louder frames favored.
 */
export function attackEnvelope(bands, i0, i1) {
  const mid = bands?.mid, high = bands?.high;
  if (!mid?.length || !high?.length || mid.length !== high.length) return null;
  const from = Math.max(3, i0), to = Math.min(mid.length - 1, i1);
  const out = new Float32Array(Math.max(0, i1 - i0 + 1));
  for (let i = from; i <= to; i++) {
    const rm = mid[i] - Math.min(mid[i - 1], mid[i - 2], mid[i - 3]);
    const rh = high[i] - Math.min(high[i - 1], high[i - 2], high[i - 3]);
    if (rm <= 0 || rh <= 0) continue;
    const att = Math.sqrt(rm * rh);
    if (att < 4) continue;
    out[i - i0] = att * (0.35 + 0.65 * (Math.max(mid[i], high[i]) / 255));
  }
  return out;
}

/**
 * Full-band level rise weights for frames i0..i1 (`signal: 'rms'`, ROADMAP H1.9/H2.12), or null without the rms band:
 * the kick is usually the loudest event of each beat. Same rise detector as the < 200 Hz band.
 */
export function levelEnvelope(bands, i0, i1) {
  const rms = bands?.rms;
  if (!rms?.length) return null;
  const from = Math.max(3, i0), to = Math.min(rms.length - 1, i1);
  const out = new Float32Array(Math.max(0, i1 - i0 + 1));
  for (let i = from; i <= to; i++) {
    const v = rms[i];
    if (v < 30) continue;
    const rise = v - Math.min(rms[i - 1], rms[i - 2], rms[i - 3]);
    if (rise >= 8) out[i - i0] = rise * (0.35 + 0.65 * (v / 255));
  }
  return out;
}

/** Kick onset weights for `signal` ('attack' | 'rms'), or null when the bands lack what it needs (callers use the low band). */
function kickEnvelope(bands, i0, i1, signal) {
  if (signal === 'attack') return attackEnvelope(bands, i0, i1);
  if (signal === 'rms') return levelEnvelope(bands, i0, i1);
  return null;
}

export function refineGridOffsetToKicks(grid, bands, { centerSec = null, spanSec = 40, signal = 'low' } = {}) {
  if (!grid || !(grid.period > 0) || !bands?.low?.length || !(bands.rate > 0)) return grid;
  const low = bands.low;
  const rate = bands.rate;
  const period = grid.period;
  const total = low.length;
  let i0 = 3;
  let i1 = total - 2;
  if (Number.isFinite(centerSec)) {
    const half = Math.max(8, (Number.isFinite(spanSec) ? spanSec : 40) * 0.5);
    i0 = Math.max(3, Math.floor((centerSec - half) * rate));
    i1 = Math.min(total - 2, Math.ceil((centerSec + half) * rate));
  }
  if (i1 - i0 < Math.max(200, Math.floor(period * 4 * rate))) return grid;

  // 1 ms circular phase accumulator over [0, period)
  const bins = Math.max(80, Math.min(2000, Math.round(period * 1000)));
  const hist = new Float64Array(bins);
  const kerHalf = 5; // +-5 ms triangular kernel absorbs 10 ms bin quantization cleanly
  let onsetEnergy = 0;
  let peakHits = 0;
  // `signal` (dj-tuning.js): 'low' = < 200 Hz rises; 'attack' / 'rms' when the bands carry them, else 'low'
  const attack = kickEnvelope(bands, i0, i1, signal);

  for (let i = i0; i <= i1; i++) {
    let w;
    if (attack) {
      w = attack[i - i0];
      if (!(w > 0)) continue;
    } else {
      const curr = low[i];
      if (curr < 48) continue;
      const prevMin = Math.min(low[i - 1], low[i - 2], low[i - 3]);
      const rise = curr - prevMin;
      if (rise < 14) continue;
      // Favor true rising kick transients (attack peak / inflection) rather than flat sustained sub tails
      const isAttack = curr >= low[i - 1] && (low[i + 1] <= curr + 18);
      if (!isAttack) continue;
      w = rise * (0.45 + 0.55 * (curr / 255));
    }
    // Sub-bin timing: attack onset lies slightly before the peak bin (interpolated by rise slope)
    const tSec = (i - 0.35) / rate;
    const ph = ((tSec % period) + period) % period;
    const centerBin = (ph / period) * bins;
    onsetEnergy += w;
    peakHits++;
    const base = Math.round(centerBin);
    for (let k = -kerHalf; k <= kerHalf; k++) {
      const idx = ((base + k) % bins + bins) % bins;
      hist[idx] += w * (1 - Math.abs(k) / (kerHalf + 1));
    }
  }
  if (peakHits < 4 || onsetEnergy <= 0) return grid;

  let bestBin = 0;
  let bestVal = -1;
  let sum = 0;
  for (let b = 0; b < bins; b++) {
    sum += hist[b];
    if (hist[b] > bestVal) { bestVal = hist[b]; bestBin = b; }
  }
  const mean = sum / bins;
  // Reject flat / drumless windows (breakdowns) so we never corrupt a solid global grid
  if (!(mean > 0) || bestVal < mean * 1.65) return grid;

  // Circular parabolic refinement around bestBin (< 0.5 ms precision)
  const l = hist[(bestBin - 1 + bins) % bins];
  const c = hist[bestBin];
  const r = hist[(bestBin + 1) % bins];
  const curv = l - 2 * c + r;
  const frac = curv < -1e-9 ? clamp((l - r) / (2 * curv), -0.5, 0.5) : 0;
  const refinedPhase = ((((bestBin + frac) % bins) + bins) % bins) / bins * period;

  // Anchor offset near the reference point while preserving nearest bar downbeat cleanly
  const refTime = Number.isFinite(centerSec) ? centerSec : (Number.isFinite(grid.offset) ? grid.offset : 0);
  const kOff = Math.round((refTime - refinedPhase) / period);
  const newOffset = Math.max(0, refinedPhase + kOff * period);
  const out = { ...grid, offset: newOffset };
  if (Number.isFinite(grid.downbeat)) {
    const kBar = Math.round((grid.downbeat - refinedPhase) / period);
    out.downbeat = Math.max(0, refinedPhase + kBar * period);
  }
  return out;
}

/**
 * Self-tempo of one deck from its own kick peaks (seamless27, ROADMAP H1.6): scans the beat period within
 * ±maxDelta of the grid period and returns the one where the peaks' phases concentrate best (weighted
 * circular mean length R). `delta` is the relative period error: true period = gridPeriod * (1 + delta).
 * Analyzed grids are often 0.3-0.8% off (Darkness Symphony: grid 178.98 BPM, kicks 180.0 BPM), which drifts
 * ~150-260 ms over a 45 s blend.
 * @param {{t:number,w:number}[]} peaks kick peaks (seconds, weight), one per beat at most
 */
export function kickTempoDelta(peaks, gridPeriod, { maxDelta = 0.012, step = 0.00025 } = {}) {
  if (!(gridPeriod > 0) || !peaks?.length) return { delta: 0, R: 0, R0: 0, kicks: 0, spanSec: 0 };
  const conc = (P) => {
    let c = 0, s = 0, W = 0;
    for (const p of peaks) {
      const a = (2 * Math.PI * p.t) / P;
      c += p.w * Math.cos(a);
      s += p.w * Math.sin(a);
      W += p.w;
    }
    return W > 0 ? Math.hypot(c, s) / W : 0;
  };
  const R0 = conc(gridPeriod);
  let best = { delta: 0, R: R0 };
  for (let d = -maxDelta; d <= maxDelta + 1e-12; d += step) {
    const R = conc(gridPeriod * (1 + d));
    if (R > best.R) best = { delta: d, R };
  }
  return { delta: best.delta, R: best.R, R0, kicks: peaks.length, spanSec: peaks.at(-1).t - peaks[0].t };
}

/**
 * Predictive 16-32 bar kick-to-kick aligner operating directly on both tracks' decoded 100 Hz `< 200 Hz` bands.
 * Jointly optimizes playback tempo ratio (`±3.5%`, fine step `0.025%` ≈ 0.04 BPM) and initial phase shift
 * (`±0.5 beat`, fine step `2 ms`) so Deck B's kicks land maximally on top of Deck A's kicks across the
 * entire transition window — even when Deck B starts with a long drumless intro or drifts slightly in BPM.
 * Ratio guard: when matched kicks span `< minRatioSpanSec` or cover `< minRatioHitRate` of A's kicks, the ratio
 * stays within `±weakMaxRatioDelta` of `nominalRatio` (`ratioLocked: true`) and only the phase is optimized.
 */
export function alignTransitionKicks(bandsOut, bandsIn, {
  startOut = 0,
  startIn = 0,
  spanSec = 28,
  nominalRatio = 1,
  beatPeriodOut = 0.36,
  maxRatioDelta = 0.035,
  minRatioSpanSec = 14,
  minRatioHitRate = 0.45,
  weakMaxRatioDelta = 0.0015,
  selfTempoAgree = 0.0025,
  signal = 'low',
  diag = null
} = {}) {
  const fail = (reason, extra = null) => {
    if (diag && typeof diag === 'object') Object.assign(diag, { reason, ...(extra || {}) });
    return null;
  };
  if (!bandsOut?.low?.length || !bandsIn?.low?.length) return fail('missing-bands');
  if (!(bandsOut.rate > 0) || !(bandsIn.rate > 0)) return fail('invalid-rate');
  if (!Number.isFinite(startOut) || !Number.isFinite(startIn) || startOut < 0 || startIn < 0) return fail('invalid-start');
  if (!(nominalRatio > 0.5 && nominalRatio < 2.0) || !(beatPeriodOut > 0.15)) return fail('invalid-ratio');

  const rateOut = bandsOut.rate;
  const rateIn = bandsIn.rate;
  const durOut = bandsOut.duration || bandsOut.low.length / rateOut;
  const durIn = bandsIn.duration || bandsIn.low.length / rateIn;
  const halfBeat = Math.min(0.32, beatPeriodOut * 0.5);
  const maxD = clamp(maxRatioDelta, 0.005, 0.06);

  const availOut = durOut - startOut;
  const availIn = (durIn - startIn - halfBeat * nominalRatio - 0.15) / (nominalRatio * (1 + maxD));
  const effSpan = Math.min(Math.max(spanSec, 22), 44, availOut, availIn);
  if (!(effSpan >= 8)) return fail('short-overlap', { effSpan: Math.round(effSpan * 10) / 10 });

  // 1) Extract strictly ONE dominant < 200 Hz kick attack peak per beat on Deck A (`radA = 52%` of beatPeriodOut)
  // so rolling basslines / +70 ms sub tails NEVER pollute kick-to-kick correlation!
  const lowA = bandsOut.low;
  const a0 = Math.max(3, Math.floor(startOut * rateOut));
  const a1 = Math.min(lowA.length - 2, Math.ceil((startOut + effSpan) * rateOut));
  if (a1 - a0 < 200) return fail('short-out-window');

  // `signal` (dj-tuning.js, ROADMAP H1.9/H2.12): both decks on the same kick event, 'low' when either deck lacks its bands
  const envA = signal === 'low' ? null : kickEnvelope(bandsOut, a0, a1, signal);
  const envB = envA ? kickEnvelope(bandsIn, 0, 0, signal) : null;
  const usedSignal = envA && envB ? signal : 'low';
  const useAttack = usedSignal !== 'low';
  const onsetA = useAttack ? envA : new Float32Array(a1 - a0 + 1);
  for (let i = a0; i <= a1 && !useAttack; i++) {
    const v = lowA[i];
    if (v < 36) continue;
    const prevMin = Math.min(lowA[i - 1], lowA[i - 2], lowA[i - 3]);
    const rise = v - prevMin;
    if (rise >= 10) onsetA[i - a0] = rise * (0.35 + 0.65 * (v / 255));
  }
  const radA = Math.max(8, Math.round(beatPeriodOut * 0.52 * rateOut));
  const peaksA = [];
  for (let k = 0; k < onsetA.length; k++) {
    const w = onsetA[k];
    if (!(w > 0)) continue;
    let isMax = true;
    const lo = Math.max(0, k - radA);
    const hi = Math.min(onsetA.length - 1, k + radA);
    for (let j = lo; j <= hi; j++) {
      if (j < k && onsetA[j] > w) { isMax = false; break; }
      if (j > k && onsetA[j] >= w) { isMax = false; break; }
    }
    if (!isMax) continue;
    const dt = (a0 + k - 0.35) / rateOut - startOut;
    if (dt >= 0 && dt <= effSpan) peaksA.push({ dt, w });
  }
  if (peaksA.length < 8) return fail('few-out-kicks', { peaksA: peaksA.length });

  // 2) Extract strictly ONE dominant kick peak per beat on Deck B too (`radB = 52%` of beatPeriodIn),
  // then stamp only those clean kick peaks into coarse (±20 ms) & fine (±10 ms) lookup curves.
  const lowB = bandsIn.low;
  const bStartSec = Math.max(0, startIn - halfBeat * nominalRatio * (1 + maxD) - 0.12);
  const bEndSec = Math.min(durIn, startIn + effSpan * nominalRatio * (1 + maxD) + halfBeat * nominalRatio * (1 + maxD) + 0.12);
  const b0 = Math.max(3, Math.floor(bStartSec * rateIn));
  const b1 = Math.min(lowB.length - 2, Math.ceil(bEndSec * rateIn));
  const lenB = b1 - b0 + 1;
  if (lenB < 200) return fail('short-in-window');

  const rawB = useAttack ? kickEnvelope(bandsIn, b0, b1, usedSignal) : new Float32Array(lenB);
  for (let i = b0; i <= b1 && !useAttack; i++) {
    const v = lowB[i];
    if (v < 36) continue;
    const prevMin = Math.min(lowB[i - 1], lowB[i - 2], lowB[i - 3]);
    const rise = v - prevMin;
    if (rise >= 10) rawB[i - b0] = rise * (0.35 + 0.65 * (v / 255));
  }
  const radB = Math.max(8, Math.round(beatPeriodOut * nominalRatio * 0.52 * rateIn));
  const cleanB = new Float32Array(lenB);
  let maxCleanB = 0;
  for (let k = 0; k < lenB; k++) {
    const w = rawB[k];
    if (!(w > 0)) continue;
    let isMax = true;
    const lo = Math.max(0, k - radB);
    const hi = Math.min(lenB - 1, k + radB);
    for (let j = lo; j <= hi; j++) {
      if (j < k && rawB[j] > w) { isMax = false; break; }
      if (j > k && rawB[j] >= w) { isMax = false; break; }
    }
    if (!isMax) continue;
    cleanB[k] = w;
    if (w > maxCleanB) maxCleanB = w;
  }
  if (!(maxCleanB > 0)) return fail('no-in-kicks');

  const coarseB = new Float32Array(lenB);
  const fineB = new Float32Array(lenB);
  for (let k = 0; k < lenB; k++) {
    const c = cleanB[k];
    const l1 = k > 0 ? cleanB[k - 1] : 0;
    const r1 = k + 1 < lenB ? cleanB[k + 1] : 0;
    const l2 = k > 1 ? cleanB[k - 2] : 0;
    const r2 = k + 2 < lenB ? cleanB[k + 2] : 0;
    fineB[k] = c + 0.5 * (l1 + r1);
    coarseB[k] = c + 0.67 * (l1 + r1) + 0.33 * (l2 + r2);
  }

  const hitThresh = maxCleanB * 0.14;
  const evalPair = (arr, ratio, lagOut, trackSpan = false) => {
    const shiftIn = lagOut * ratio;
    let sum = 0;
    let hits = 0;
    let firstHit = Infinity;
    let lastHit = -Infinity;
    for (let p = 0; p < peaksA.length; p++) {
      const pk = peaksA[p];
      const pos = (startIn + shiftIn + pk.dt * ratio) * rateIn - b0 + 0.35;
      const idx = Math.floor(pos);
      if (idx < 0 || idx >= lenB - 1) continue;
      const f = pos - idx;
      const v = arr[idx] * (1 - f) + arr[idx + 1] * f;
      if (v >= hitThresh) {
        hits++;
        if (trackSpan) {
          if (pk.dt < firstHit) firstHit = pk.dt;
          if (pk.dt > lastHit) lastHit = pk.dt;
        }
      }
      sum += pk.w * v;
    }
    return { raw: sum, hits, hitSpan: hits >= 2 ? lastHit - firstHit : 0 };
  };

  // 3) + 4) Coarse (0.25% x 10 ms) then fine (0.025% ≈ 0.04 BPM x 2 ms) 2D search over [dMin, dMax]
  const search = (dMin, dMax, dRef) => {
    const coarseRStep = 0.0025;
    const coarseLStep = 0.010;
    let bestCoarse = { score: -1, raw: 0, hits: 0, dRatio: 0, lagOut: 0 };
    let sumCoarse = 0;
    let countCoarse = 0;
    const rSpan = Math.max(1e-6, dRef);
    // Always include dRatio = 0 exactly (step grid anchored on 0, not on dMin)
    const kMin = Math.ceil(dMin / coarseRStep - 1e-9);
    const kMax = Math.floor(dMax / coarseRStep + 1e-9);
    const coarseRatios = [];
    for (let k = kMin; k <= kMax; k++) coarseRatios.push(k * coarseRStep);
    if (!coarseRatios.length) coarseRatios.push(0);
    for (const dRatio of coarseRatios) {
      const ratio = nominalRatio * (1 + dRatio);
      const reg = 1 - 0.012 * (Math.abs(dRatio) / rSpan);
      for (let lagOut = -halfBeat; lagOut <= halfBeat + 1e-9; lagOut += coarseLStep) {
        const r = evalPair(coarseB, ratio, lagOut);
        sumCoarse += r.raw;
        countCoarse++;
        const sc = r.raw * reg;
        if (sc > bestCoarse.score) {
          bestCoarse = { score: sc, raw: r.raw, hits: r.hits, dRatio, lagOut };
        }
      }
    }
    const meanCoarse = countCoarse > 0 ? sumCoarse / countCoarse : 0;
    const contrast = meanCoarse > 1e-9 ? bestCoarse.raw / meanCoarse : 0;

    const fineRMin = Math.max(dMin, bestCoarse.dRatio - 0.0032);
    const fineRMax = Math.min(dMax, bestCoarse.dRatio + 0.0032);
    const fineLMin = Math.max(-halfBeat, bestCoarse.lagOut - 0.018);
    const fineLMax = Math.min(halfBeat, bestCoarse.lagOut + 0.018);
    let bestFine = { score: -1, raw: 0, hits: 0, dRatio: bestCoarse.dRatio, lagOut: bestCoarse.lagOut };
    for (let dRatio = fineRMin; dRatio <= fineRMax + 1e-9; dRatio += 0.00025) {
      const ratio = nominalRatio * (1 + dRatio);
      const reg = 1 - 0.010 * (Math.abs(dRatio) / rSpan);
      for (let lagOut = fineLMin; lagOut <= fineLMax + 1e-9; lagOut += 0.002) {
        const r = evalPair(fineB, ratio, lagOut);
        const sc = r.raw * reg;
        if (sc > bestFine.score) {
          bestFine = { score: sc, raw: r.raw, hits: r.hits, dRatio, lagOut };
        }
      }
    }

    // Anti-half-beat tie-break: only pick an extreme ±half-beat lag if it clearly beats near-zero lag (> 18%)
    if (Math.abs(bestFine.lagOut) > beatPeriodOut * 0.38) {
      const ratio = nominalRatio * (1 + bestFine.dRatio);
      let bestZero = { raw: -1, hits: 0, lagOut: 0 };
      for (let lagOut = -0.032; lagOut <= 0.032 + 1e-9; lagOut += 0.004) {
        const r = evalPair(fineB, ratio, lagOut);
        if (r.raw > bestZero.raw) bestZero = { raw: r.raw, hits: r.hits, lagOut };
      }
      if (bestZero.raw > 0 && bestFine.raw < bestZero.raw * 1.18) {
        bestFine = { ...bestFine, raw: bestZero.raw, hits: bestZero.hits, lagOut: bestZero.lagOut };
      }
    }
    const span = evalPair(fineB, nominalRatio * (1 + bestFine.dRatio), bestFine.lagOut, true);
    return { ...bestFine, contrast, hitSpanSec: span.hitSpan };
  };

  const first = search(-maxD, maxD, maxD);
  const contrast = first.contrast;
  if (!(contrast >= 1.50)) return fail('low-contrast', { contrast: Math.round(contrast * 100) / 100, peaksA: peaksA.length });

  // 5) Ratio guard (seamless26): a tempo ratio is only trustworthy when matched kicks cover a long lever arm.
  // When B's kicks only overlap A on a short cluster (drumless intro, drop-swap), a ±3.5% ratio fits noise
  // (e.g. 26/102 kicks moved Black Owl 168.1 -> 169.7 BPM and drifted +170 ms). Keep the analyzed grid ratio
  // (±weakMaxRatioDelta) and only optimize the phase; BeatLock's live observer trims any residual tempo error.
  let bestFine = first;
  let ratioLocked = false;
  const firstHitRate = peaksA.length ? first.hits / peaksA.length : 0;
  const weakEvidence = first.hitSpanSec < minRatioSpanSec || firstHitRate < minRatioHitRate;
  const weakD = clamp(weakMaxRatioDelta, 0, maxD);
  // 6) Self-tempo cross-check (seamless27, H1.6): each deck's own kicks tell how far its analyzed grid period is off.
  // When the weak-evidence ratio agrees with the ratio both self-tempos imply, it is a real grid tempo error
  // (3 of 5 seamless26 transitions: Darkness Symphony -0.79% vs -1.0% implied), not noise: keep it.
  let selfTempo = null;
  if (weakEvidence && Math.abs(first.dRatio) > weakD + 1e-9) {
    const periodIn = beatPeriodOut * nominalRatio;
    const inFrom = startIn;
    const inTo = startIn + effSpan * nominalRatio;
    const peaksB = [];
    for (let k = 0; k < lenB; k++) {
      if (!(cleanB[k] > 0)) continue;
      const t = (b0 + k - 0.35) / rateIn;
      if (t >= inFrom && t <= inTo) peaksB.push({ t, w: cleanB[k] });
    }
    // a deck's self-tempo needs a long lever arm too: an 8 s kick cluster cannot resolve a 1 % period error
    const usable = r => r.kicks >= 16 && r.spanSec >= 12 && r.R >= 0.25;
    const tOut = kickTempoDelta(peaksA.map(p => ({ t: p.dt, w: p.w })), beatPeriodOut);
    const tIn = kickTempoDelta(peaksB, periodIn);
    const dOut = usable(tOut) ? tOut.delta : 0;
    const dIn = usable(tIn) ? tIn.delta : 0;
    const implied = (1 + dIn) / (1 + dOut) - 1;
    const agrees = Math.abs(implied) > weakD && Math.abs(first.dRatio - implied) <= selfTempoAgree;
    const round = v => Math.round(v * 1e4) / 1e4;
    selfTempo = {
      out: { delta: round(tOut.delta), R: round(tOut.R), R0: round(tOut.R0), kicks: tOut.kicks },
      in: { delta: round(tIn.delta), R: round(tIn.R), R0: round(tIn.R0), kicks: tIn.kicks },
      impliedRatioDelta: round(implied),
      agrees
    };
    if (!agrees) {
      bestFine = search(-weakD, weakD, maxD);
      ratioLocked = true;
    }
  }

  const minHits = Math.max(6, Math.min(10, Math.floor(peaksA.length * 0.30)));
  if (bestFine.hits < minHits) {
    return fail('few-matched-kicks', { hits: bestFine.hits, minHits, peaksA: peaksA.length, ratioLocked, selfTempo });
  }

  const ratio = nominalRatio * (1 + bestFine.dRatio);
  return {
    ratio,
    ratioDelta: bestFine.dRatio,
    lagOutSec: bestFine.lagOut,
    shiftInSec: bestFine.lagOut * ratio,
    contrast,
    matchedKicks: bestFine.hits,
    totalKicks: peaksA.length,
    hitRate: peaksA.length ? bestFine.hits / peaksA.length : 0,
    hitSpanSec: bestFine.hitSpanSec,
    ratioLocked,
    rejectedRatioDelta: ratioLocked ? first.dRatio : null,
    ratioConfirmed: !!selfTempo?.agrees,
    selfTempo,
    signal: usedSignal,
    spanSec: effSpan
  };
}

/**
 * Measure the exact timeline offset (`decodeOffsetSec`, ±1 ms precision) between a deck's live
 * `HTMLAudioElement` (`hls.js` / MP3 decoder) and its offline `decodeAudioData()` 100 Hz `bands.low`.
 * Convention: audio heard at speaker media time `T` corresponds to `bands.low` at `T + decodeOffsetSec`.
 * Eliminates the ±40..120 ms HLS segment-priming / PTS offset in both `alignTransitionKicks()` and `dj-deck.js`!
 */
export function measureDecodeOffset(liveSamples, bands, {
  delayMediaSec = 0,
  beatPeriod = 0.4,
  maxWindowSec = 10
} = {}) {
  if (!Array.isArray(liveSamples) || liveSamples.length < 120 || !bands?.low?.length || !(bands.rate > 0)) return null;
  const bRate = bands.rate;
  const bDur = bands.duration || bands.low.length / bRate;
  const endRaw = liveSamples.at(-1).t - delayMediaSec;
  const startRaw = Math.max(liveSamples[0].t - delayMediaSec, endRaw - maxWindowSec);
  const span = endRaw - startRaw;
  if (!(span >= 2.4) || startRaw < 0 || endRaw > bDur + 0.2) return null;

  const gridRate = 100;
  const n = Math.floor(span * gridRate);
  if (n < 220) return null;

  // Resample live Web Audio `< 180 Hz` energy (`sqrt(v)` -> linear amplitude matching `bands.low`) onto 100 Hz grid
  const liveAmp = new Float32Array(n);
  let sIdx = 0;
  let liveMax = 0;
  for (let k = 0; k < n; k++) {
    const t = startRaw + k / gridRate;
    while (sIdx + 1 < liveSamples.length && (liveSamples[sIdx + 1].t - delayMediaSec) <= t) sIdx++;
    const a = liveSamples[sIdx];
    const b = liveSamples[Math.min(liveSamples.length - 1, sIdx + 1)];
    const ta = a.t - delayMediaSec;
    const tb = b.t - delayMediaSec;
    const rawV = tb > ta && tb - ta <= 0.12
      ? a.v + (b.v - a.v) * clamp((t - ta) / (tb - ta), 0, 1)
      : (Math.abs(t - ta) <= 0.06 ? a.v : 0);
    const amp = Math.sqrt(Math.max(0, rawV));
    liveAmp[k] = amp;
    if (amp > liveMax) liveMax = amp;
  }
  if (!(liveMax > 1e-6)) return null;

  // Positive rising-edge kick attack curve for live audio
  const liveOnset = new Float32Array(n);
  let liveEnergy = 0;
  const invMax = 255 / liveMax;
  for (let k = 3; k < n; k++) {
    const v = liveAmp[k] * invMax;
    if (v < 28) continue;
    const prev = Math.min(liveAmp[k - 1], liveAmp[k - 2], liveAmp[k - 3]) * invMax;
    const rise = v - prev;
    if (rise >= 8) {
      const w = rise * (0.4 + 0.6 * (v / 255));
      liveOnset[k] = w;
      liveEnergy += w * w;
    }
  }
  if (!(liveEnergy > 500)) return null;

  // Clamp lag search strictly below half a beat so it can NEVER wrap onto an adjacent beat!
  const maxLag = Math.min(0.160, Math.max(0.080, (beatPeriod > 0.15 ? beatPeriod : 0.4) * 0.44));
  const bStartSec = Math.max(0, startRaw - maxLag - 0.05);
  const bEndSec = Math.min(bDur, endRaw + maxLag + 0.05);
  const b0 = Math.max(3, Math.floor(bStartSec * bRate));
  const b1 = Math.min(bands.low.length - 2, Math.ceil(bEndSec * bRate));
  const lenB = b1 - b0 + 1;
  if (lenB < 200) return null;

  const lowB = bands.low;
  const bandOnset = new Float32Array(lenB);
  for (let i = b0; i <= b1; i++) {
    const v = lowB[i];
    if (v < 28) continue;
    const prev = Math.min(lowB[i - 1], lowB[i - 2], lowB[i - 3]);
    const rise = v - prev;
    if (rise >= 8) bandOnset[i - b0] = rise * (0.4 + 0.6 * (v / 255));
  }

  const corrAt = (deltaSec) => {
    let dot = 0;
    let bEnergy = 0;
    for (let k = 3; k < n; k++) {
      const pos = (startRaw + k / gridRate + deltaSec) * bRate - b0;
      const idx = Math.floor(pos);
      if (idx < 0 || idx >= lenB - 1) continue;
      const f = pos - idx;
      const bv = bandOnset[idx] * (1 - f) + bandOnset[idx + 1] * f;
      dot += liveOnset[k] * bv;
      bEnergy += bv * bv;
    }
    const denom = Math.sqrt(liveEnergy * bEnergy);
    return denom > 1e-6 ? dot / denom : 0;
  };

  // Coarse search (4 ms step) across [-maxLag .. +maxLag]
  let bestDelta = 0;
  let bestCorr = -1;
  let sumCorr = 0;
  let countCorr = 0;
  for (let d = -maxLag; d <= maxLag + 1e-9; d += 0.004) {
    const c = corrAt(d);
    sumCorr += c;
    countCorr++;
    if (c > bestCorr) { bestCorr = c; bestDelta = d; }
  }
  const meanCorr = countCorr > 0 ? sumCorr / countCorr : 0;
  const contrast = meanCorr > 1e-6 ? bestCorr / meanCorr : 0;
  if (bestCorr < 0.35 || contrast < 1.35) return null;

  // Fine search (1 ms step) around bestDelta
  const fLo = Math.max(-maxLag, bestDelta - 0.008);
  const fHi = Math.min(maxLag, bestDelta + 0.008);
  for (let d = fLo; d <= fHi + 1e-9; d += 0.001) {
    const c = corrAt(d);
    if (c > bestCorr) { bestCorr = c; bestDelta = d; }
  }

  return { offsetSec: bestDelta, corr: bestCorr, contrast };
}

/**
 * Fuse our < 180 Hz kick-autocorrelation grid with Essentia.js WASM (`PercivalBpmEstimator` + `RhythmExtractor2013`).
 * Eliminates 2:3 metric sub-harmonics at high Tekno BPMs (170-200 BPM), resolves half/double-time cleanly,
 * and preserves sub-millisecond kick-aligned phase/downbeat.
 */
export function fuseBpmConsensus(ourGrid, ess, tempoOpts = null) {
  const valid = v => Number.isFinite(v) && v >= 45 && v <= 225;
  const foldTo = (bpm, ref) => {
    let best = bpm;
    let bestErr = Math.abs(bpm / ref - 1);
    for (const k of [2, 0.5]) {
      const cand = bpm * k;
      const err = Math.abs(cand / ref - 1);
      if (err < bestErr) { best = cand; bestErr = err; }
    }
    return { bpm: best, err: bestErr };
  };

  const sources = [];
  if (valid(ourGrid?.bpm)) sources.push({ name: 'kick', bpm: ourGrid.bpm, w: 1.15 + clamp(ourGrid.confidence || 0, 0, 1) * 0.5 });
  if (valid(ess?.percivalBpm)) sources.push({ name: 'percival', bpm: ess.percivalBpm, w: 1.05 });
  if (valid(ess?.rhythmBpm)) sources.push({ name: 'rhythm', bpm: ess.rhythmBpm, w: (ess.rhythmConf || 0) >= 1.5 ? 1.05 : 0.85 });
  if (!sources.length) return ourGrid || null;

  // Pick the consensus cluster with the highest total weight (modulo 0.5x/1x/2x octaves)
  let bestCluster = null;
  for (const seed of sources) {
    let totalW = 0;
    let weightedSum = 0;
    const members = [];
    for (const s of sources) {
      const f = foldTo(s.bpm, seed.bpm);
      if (f.err <= 0.02) {
        totalW += s.w;
        weightedSum += f.bpm * s.w;
        members.push({ ...s, folded: f.bpm });
      }
    }
    // Slight preference when our low-end kick anchor belongs to the cluster (keeps native kick octave)
    const kickBonus = members.some(m => m.name === 'kick') ? 0.15 : 0;
    const score = totalW + kickBonus;
    if (!bestCluster || score > bestCluster.score) {
      bestCluster = { score, members, bpm: weightedSum / totalW };
    }
  }

  let bpm = bestCluster.bpm;
  // Fold final BPM to the octave preferred by our < 180 Hz kick grid (or tekno/genre tempoOptions)
  const kickMember = bestCluster.members.find(m => m.name === 'kick');
  if (kickMember) {
    bpm = foldTo(bpm, kickMember.bpm).bpm;
  } else if (bpm < 105 && bpm * 2 <= 205) {
    // Essentia Percival often outputs 0.5x (e.g. 86 for 172 BPM, 92.3 for 184.5 BPM): bring electronic tempos to natural octave
    const dbl = bpm * 2;
    if (!tempoOpts || dbl >= 120) bpm = dbl;
  }

  const agreedCount = bestCluster.members.length;
  const baseConf = ourGrid?.confidence || 0.72;
  const confidence = agreedCount >= 3 ? Math.max(baseConf, 0.96) :
    agreedCount === 2 ? Math.max(baseConf, 0.90) :
      Math.max(baseConf, 0.76);

  let grid = ourGrid ? {
    ...ourGrid,
    bpm,
    period: 60 / bpm,
    confidence: Math.min(0.98, confidence)
  } : {
    bpm,
    period: 60 / bpm,
    offset: 0,
    confidence: Math.min(0.92, confidence)
  };
  if (tempoOpts) {
    const cleanOpts = { ...tempoOpts };
    delete cleanOpts.bpm;
    grid = beats.orientGrid(grid, cleanOpts);
  }
  return grid;
}

/** Pick the strongest 35 s energetic mono slice (skipping quiet intros) for Essentia WASM analysis. */
function pickEssentiaSlice(mono, sampleRate, profile) {
  const maxSamples = Math.min(mono.length, Math.floor(sampleRate * 35));
  if (mono.length <= maxSamples) return mono.slice(0);
  let startSec = 0;
  const low = profile?.bands?.low;
  const rate = profile?.bands?.rate || BAND_RATE;
  const availBins = low?.length && rate > 0 ? Math.min(low.length, Math.floor((mono.length / sampleRate) * rate)) : 0;
  if (availBins > 0 && rate > 0) {
    const winBins = Math.min(availBins, Math.floor(35 * rate));
    let cur = 0;
    for (let i = 0; i < winBins; i++) cur += low[i];
    let best = cur, bestIdx = 0;
    for (let i = winBins; i < availBins; i++) {
      cur += low[i] - low[i - winBins];
      if (cur > best) { best = cur; bestIdx = i - winBins + 1; }
    }
    startSec = bestIdx / rate;
  } else if (profile?.drumsIn > 0) {
    startSec = Math.max(0, Math.min((mono.length / sampleRate) - 35, profile.drumsIn));
  }
  const s0 = Math.max(0, Math.min(mono.length - maxSamples, Math.floor(startSec * sampleRate)));
  return mono.slice(s0, s0 + maxSamples);
}

// ---- Reusable Web Worker pools (keep 100% of heavy DSP & Essentia WASM off the UI thread) ----

let nativeAssetsPromise = null;
let dspBlobUrl = null;

function isFileOrigin() {
  return typeof location !== 'undefined' && location.protocol === 'file:';
}

function loadNativeDjAssets() {
  if (nativeAssetsPromise) return nativeAssetsPromise;
  const loader = typeof window !== 'undefined' && window.native?.dj?.assets;
  if (typeof loader !== 'function') return Promise.resolve(null);
  nativeAssetsPromise = Promise.resolve().then(() => loader()).catch(() => null);
  return nativeAssetsPromise;
}

function buildDspClassicSource(beatsSrc, taSrc, dspSrc) {
  const beatsExports = [];
  const beatsBody = beatsSrc.replace(/^export\s+(?:async\s+)?(?:function|const|let|var)\s+(\w+)/gm, (m, name) => {
    beatsExports.push(name);
    return m.replace(/^export\s+/, '');
  });
  const taBody = taSrc
    .replace(/^import\s+[^\n]+\n?/gm, '')
    .replace(/^export\s+/gm, '')
    .replace(/\bimport\.meta\.url\b/g, 'self.location.href');
  const dspBody = dspSrc.replace(/^import\s+[^\n]+\n?/gm, '');
  return `"use strict";\n(() => {\nconst beats = (() => {\n${beatsBody}\nreturn { ${beatsExports.join(', ')} };\n})();\n${taBody}\n${dspBody}\n})();`;
}

async function makeDspWorker() {
  if (isFileOrigin()) {
    const assets = await loadNativeDjAssets();
    if (!assets?.beatsJs || !assets?.trackAnalyzerJs || !assets?.dspWorkerJs) {
      throw new Error('Missing native DJ DSP assets');
    }
    if (!dspBlobUrl) {
      const code = buildDspClassicSource(assets.beatsJs, assets.trackAnalyzerJs, assets.dspWorkerJs);
      dspBlobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    }
    return new Worker(dspBlobUrl);
  }
  return new Worker(new URL('./dsp-worker.js', import.meta.url), { type: 'module' });
}

async function makeEssentiaWorker() {
  return new Worker(new URL('./essentia-worker.js', import.meta.url));
}

function hasNativeEssentia() {
  return typeof window !== 'undefined' && typeof window.native?.dj?.essentia === 'function';
}

function createWorkerPool(makeWorker, maxWorkers = 2) {
  const idle = [];
  const queue = [];
  let created = 0;
  let nextId = 1;
  let disabled = false;

  const dispatch = (worker, task) => {
    const id = nextId++;
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { worker.terminate(); } catch { /* ignore */ }
      created = Math.max(0, created - 1);
      task.resolve(null);
      pump();
    }, 25000);
    worker.onmessage = (ev) => {
      if (done || ev.data?.id !== id) return;
      done = true;
      clearTimeout(timer);
      idle.push(worker);
      task.resolve(ev.data);
      pump();
    };
    worker.onerror = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { worker.terminate(); } catch { /* ignore */ }
      created = Math.max(0, created - 1);
      task.resolve(null);
      pump();
    };
    try {
      worker.postMessage({ ...task.payload, id }, task.transfer || []);
    } catch {
      done = true;
      clearTimeout(timer);
      idle.push(worker);
      task.resolve(null);
      pump();
    }
  };

  const pump = () => {
    while (queue.length && (idle.length || created < maxWorkers)) {
      const task = queue.shift();
      const ready = idle.pop();
      if (ready) {
        dispatch(ready, task);
        continue;
      }
      created++;
      Promise.resolve().then(() => makeWorker()).then(worker => {
        if (!worker) throw new Error('worker unavailable');
        dispatch(worker, task);
      }).catch(() => {
        created = Math.max(0, created - 1);
        disabled = true;
        task.resolve(null);
        while (queue.length) queue.shift().resolve(null);
      });
    }
  };

  return {
    available: () => !disabled && typeof Worker === 'function' && typeof window !== 'undefined',
    run(payload, transfer = []) {
      if (!this.available()) return Promise.resolve(null);
      return new Promise(resolve => {
        queue.push({ payload, transfer, resolve });
        pump();
      });
    }
  };
}

const dspPool = createWorkerPool(makeDspWorker, 2);
const essentiaPool = createWorkerPool(makeEssentiaWorker, 2);

/**
 * Fetch and decode a SoundCloud/offline stream off the main audio path, returning a full 3-band + BPM + Key profile.
 * Runs 3-band DSP & Essentia.js WASM inside Web Workers (with pure-JS fallback when Workers aren't available).
 * Never throws: returns null on DRM streams, network failure, or decode error so live preroll fallback applies.
 */
export async function analyzeStream(stream, track, { ctx, full = true, signal = null } = {}) {
  if (!stream?.url || stream.drm || !ctx || typeof ctx.decodeAudioData !== 'function') return null;
  try {
    let buffer = null;
    let isFull = !!full;
    if (stream.protocol === 'hls') {
      const hlsRes = await fetchHlsBuffer(stream.url, { full, signal });
      if (!hlsRes) return null;
      buffer = hlsRes.buffer;
      isFull = hlsRes.fetchedFull;
    } else {
      buffer = await fetchBytes(stream.url, { signal, maxBytes: full ? MAX_FULL_BYTES : MAX_QUICK_BYTES });
      if (!buffer) return null;
      if (buffer.byteLength >= (full ? MAX_FULL_BYTES : MAX_QUICK_BYTES)) isFull = false;
    }
    if (signal?.aborted || !buffer || buffer.byteLength < 2048) return null;

    const audioBuffer = await ctx.decodeAudioData(buffer.slice(0));
    if (signal?.aborted || !audioBuffer || !(audioBuffer.length > 0)) return null;

    // Downmix to mono Float32Array
    const len = audioBuffer.length;
    const ch0 = audioBuffer.getChannelData(0);
    let mono;
    if (audioBuffer.numberOfChannels > 1) {
      const ch1 = audioBuffer.getChannelData(1);
      mono = new Float32Array(len);
      for (let i = 0; i < len; i++) mono[i] = 0.5 * (ch0[i] + ch1[i]);
    } else {
      mono = new Float32Array(ch0);
    }

    const sampleRate = audioBuffer.sampleRate;
    const tempoOpts = beats.tempoOptions(track);
    const dspOpts = { full: isFull, tempoOpts };

    // Keep an energetic slice BEFORE transferring `mono.buffer` to the DSP worker
    const useNativeEss = hasNativeEssentia();
    const useWebEss = !useNativeEss && !isFileOrigin() && essentiaPool.available();
    const needEssentia = (useNativeEss || useWebEss) && (len / sampleRate) >= 8;
    const preSlice = needEssentia ? mono.slice(0, Math.min(len, Math.floor(sampleRate * 90))) : null;

    let profile = null;
    if (dspPool.available()) {
      const res = await dspPool.run({ pcmBuffer: mono.buffer, sampleRate, opts: dspOpts }, [mono.buffer]);
      profile = res?.profile || null;
    }
    if (!profile) {
      profile = extractTrackProfile(preSlice || mono, sampleRate, dspOpts);
    }
    if (signal?.aborted || !profile) return null;

    // Run MTG Essentia.js WASM (PercivalBpmEstimator + RhythmExtractor2013 + KeyExtractor 'edma')
    // Electron uses Node worker_threads via native.dj.essentia (zero CSP weakening, works from app.asar);
    // HTTP browser preview uses the classic Web Worker in src/js/essentia-worker.js.
    if (needEssentia && preSlice) {
      const slice = pickEssentiaSlice(preSlice, sampleRate, profile);
      let ess = null;
      if (useNativeEss) {
        ess = await window.native.dj.essentia(slice, sampleRate, isFull).catch(() => null);
      } else {
        const essMsg = await essentiaPool.run(
          { pcmBuffer: slice.buffer, sampleRate, full: isFull },
          [slice.buffer]
        );
        ess = essMsg?.result || null;
      }
      if (ess && !signal?.aborted) {
        const fusedGrid = fuseBpmConsensus(profile.grid, ess, tempoOpts);
        if (fusedGrid) {
          // Re-anchor beatgrid offset onto actual 100 Hz kick attacks at the new consensus period
          // (a 0.3% BPM change shifts phase by > 100 ms over a 3-minute track if offset isn't re-fitted!).
          const alignedGrid = refineGridOffsetToKicks(fusedGrid, profile.bands);
          profile.grid = alignedGrid;
          profile.bpm = alignedGrid.bpm;
          profile.confidence = alignedGrid.confidence;
        }
        if (ess.key) profile.key = ess.key;
        profile.essentia = true;
      }
    }

    return profile;
  } catch {
    return null;
  }
}
