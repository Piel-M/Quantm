// Classic Web Worker executing MTG Essentia.js WASM (PercivalBpmEstimator + RhythmExtractor2013 + KeyExtractor)
// completely off the UI thread so DJ Booth waveforms stay locked at 60 fps during background playlist scans.

/* global importScripts, EssentiaWASM, Essentia */

// essentia-wasm.web.js was compiled with Emscripten web target and reads document.currentScript inside Worker
if (!self.__ESSENTIA_EMBEDDED__) {
  if (typeof self.document === 'undefined') {
    self.document = { currentScript: { src: new URL('../vendor/essentia/essentia-wasm.web.js', self.location.href).href } };
  }
  importScripts('../vendor/essentia/essentia-wasm.web.js', '../vendor/essentia/essentia.js-core.min.js');
}

const TARGET_SR = 44100;
const NOTE_INDEX = {
  C: 0, 'B#': 0,
  'C#': 1, Db: 1,
  D: 2,
  'D#': 3, Eb: 3,
  E: 4, Fb: 4,
  F: 5, 'E#': 5,
  'F#': 6, Gb: 6,
  G: 7,
  'G#': 8, Ab: 8,
  A: 9,
  'A#': 10, Bb: 10,
  B: 11, Cb: 11
};

let essentiaPromise = null;
let embeddedWasmBinary = null;

function getEssentia() {
  if (essentiaPromise) return essentiaPromise;
  const opts = embeddedWasmBinary
    ? { wasmBinary: embeddedWasmBinary }
    : { locateFile: (file) => `../vendor/essentia/${file}` };
  essentiaPromise = EssentiaWASM(opts).then(wasm => new Essentia(wasm)).catch(() => null);
  return essentiaPromise;
}

/** Fast linear resampler to 44100 Hz (Essentia RhythmExtractor2013 assumes 44.1 kHz). */
function resampleTo44100(samples, srcRate) {
  if (!samples || !samples.length) return samples;
  if (Math.abs(srcRate - TARGET_SR) < 25) return samples;
  const ratio = srcRate / TARGET_SR;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const a = samples[i0] || 0;
    const b = samples[Math.min(samples.length - 1, i0 + 1)] || 0;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

self.onmessage = async (ev) => {
  if (ev.data?.type === 'init-wasm' && ev.data.wasmBinary) {
    embeddedWasmBinary = ev.data.wasmBinary instanceof Uint8Array
      ? ev.data.wasmBinary
      : new Uint8Array(ev.data.wasmBinary);
    return;
  }
  const { id, pcmBuffer, sampleRate, full } = ev.data || {};
  try {
    const ess = await getEssentia();
    if (!ess || !pcmBuffer) {
      self.postMessage({ id, result: null });
      return;
    }
    const raw = new Float32Array(pcmBuffer);
    const audio = resampleTo44100(raw, sampleRate || TARGET_SR);
    const vec = ess.arrayToVector(audio);

    let percivalBpm = null;
    let rhythmBpm = null;
    let rhythmConf = 0;
    let key = null;

    try {
      const p = ess.PercivalBpmEstimator(vec, 1024, 2048, 128, 128, 210, 60, TARGET_SR);
      if (p && Number.isFinite(p.bpm) && p.bpm >= 45 && p.bpm <= 220) percivalBpm = p.bpm;
    } catch { /* ignore individual extractor failure */ }

    try {
      const method = full ? 'multifeature' : 'degara';
      const r = ess.RhythmExtractor2013(vec, 210, method, 60);
      if (r && Number.isFinite(r.bpm) && r.bpm >= 45 && r.bpm <= 220) {
        rhythmBpm = r.bpm;
        rhythmConf = Number.isFinite(r.confidence) ? r.confidence : 0;
      }
      r?.ticks?.delete?.();
      r?.estimates?.delete?.();
      r?.bpmIntervals?.delete?.();
    } catch { /* ignore individual extractor failure */ }

    try {
      // 'edma' profile is specifically calibrated for electronic dance / techno / club music!
      const k = ess.KeyExtractor(vec, true, 4096, 4096, 12, 3500, 60, 25, 0.2, 'bgate', TARGET_SR, 0.0001, 440, 'cosine', 'hann', 'edma');
      const tonic = NOTE_INDEX[k?.key];
      const mode = k?.scale === 'major' || k?.scale === 'minor' ? k.scale : null;
      const strength = Number.isFinite(k?.strength) ? Math.max(0, Math.min(1, k.strength)) : 0;
      if (Number.isInteger(tonic) && mode && strength >= 0.22) {
        key = { tonic, mode, confidence: Math.min(0.95, strength) };
      }
    } catch { /* ignore key extractor failure */ }

    vec.delete();
    self.postMessage({
      id,
      result: { percivalBpm, rhythmBpm, rhythmConf, key }
    });
  } catch {
    self.postMessage({ id, result: null });
  }
};
