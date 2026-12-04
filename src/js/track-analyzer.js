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

  // Snap drumsIn to a downbeat if we have a solid grid
  if (bestGrid && drumsIn != null) {
    const downbeat = bestGrid.offset + Math.round((drumsIn - bestGrid.offset) / bestGrid.period) * bestGrid.period;
    bestGrid = { ...bestGrid, downbeat, phrase: true };
  }

  // Multi-tier drop detection across the decoded LOW (< 200 Hz) & Peak envelopes:
  //  1) `bassReturns` (kind: 'breakdown'): clear bass cut (1 bar or 2 bars) followed by strong sustained bass + kick punch
  //  2) `softDrops` (kind: 'soft'): shorter or partial bass dip / filtered break followed by a clean low-end lift
  //  3) `phraseDrops` (kind: 'phrase'): 8/16-bar phrase lifts when a track keeps kicks running with no silent breakdown
  const bassReturns = [];
  const softDrops = [];
  const phraseDrops = [];
  if (bestGrid && duration >= 24) {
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
      const a = Math.max(0, Math.floor(fromSec * BAND_RATE));
      const b = Math.min(arr.length, Math.ceil(toSec * BAND_RATE));
      if (b - a < 6) return null;
      let sum = 0;
      for (let i = a; i < b; i++) sum += arr[i];
      return sum / (b - a);
    };
    const firstK = Math.ceil((Math.max(4, origin) - origin) / bar);
    const lastK = Math.floor((duration - 6 - origin) / bar);
    for (let k = firstK; k <= lastK; k++) {
      const t = origin + k * bar;
      // Check both a short 1-bar break (common in tekno/hardtek/DnB) and a 2-bar breakdown
      const b1 = meanBand(rawLow, t - Math.min(2.5, bar), t - 0.08);
      const b2 = meanBand(rawLow, t - Math.min(5, 2 * bar), t - 0.12);
      const before = b1 != null && b2 != null ? Math.min(b1, b2) : (b1 ?? b2);
      const after = meanBand(rawLow, t, t + Math.min(5.5, 2 * bar));
      const punch = meanBand(rawLow, t, t + bestGrid.period);
      if (before == null || after == null || punch == null) continue;
      const contrast = before > 1e-6 ? after / before : 4;
      const strongKick = after >= overallLow * 0.58 && punch >= after * 0.65;
      if (strongKick && contrast >= 1.48 && before < after * 0.68) {
        if (!bassReturns.length || t - bassReturns.at(-1).time >= 6) {
          bassReturns.push({ time: t, contrast, kind: 'breakdown' });
        } else if (contrast > bassReturns.at(-1).contrast) {
          bassReturns[bassReturns.length - 1] = { time: t, contrast, kind: 'breakdown' };
        }
      } else if (strongKick && contrast >= 1.24 && before < after * 0.81) {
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
  // First real drop of the track (for incoming Deck B):
  // Prefer earliest breakdown drop in the first 55%, else earliest soft drop, else drumsIn, else strong early phrase lift.
  const earlyBreakdown = bassReturns.find(d => d.time <= duration * 0.55);
  const earlySoft = softDrops.find(d => d.time <= duration * 0.50);
  const earlyPhrase = phraseDrops.find(d => d.time >= 6 && d.time <= duration * 0.38 && d.contrast >= 1.06);
  const firstDrop = earlyBreakdown?.time ??
    bassReturns[0]?.time ??
    earlySoft?.time ??
    (drumsIn != null && drumsIn >= 4 && bestGrid ? bestGrid.downbeat : null) ??
    earlyPhrase?.time ??
    null;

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
 * Fetch and decode a SoundCloud/offline stream off the main audio path, returning a full 3-band + BPM profile.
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
      mono = ch0;
    }
    return extractTrackProfile(mono, audioBuffer.sampleRate, {
      full: isFull,
      tempoOpts: beats.tempoOptions(track)
    });
  } catch {
    return null;
  }
}
