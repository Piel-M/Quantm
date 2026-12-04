'use strict';

// Off-thread MTG Essentia.js WASM analyzer for Electron's main process (Node worker_threads).
// Runs PercivalBpmEstimator + RhythmExtractor2013 + KeyExtractor ('edma') in true OS worker threads:
//   - Works natively from inside app.asar (main process reads the 3 vendor files once via Electron's asar fs)
//   - Keeps Quantm's renderer CSP strict (no 'unsafe-eval' needed for Emscripten Embind in the browser)
//   - Keeps DJ Booth 60 fps waveforms and Electron main event loop completely unblocked.

const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');

const MAX_WORKERS = 2;
const JOB_TIMEOUT_MS = 25000;
const MAX_SAMPLES = 44100 * 45; // 45 s safety cap on incoming slice

const WORKER_CODE = `
'use strict';
const { parentPort, workerData } = require('worker_threads');
const vm = require('vm');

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

Object.assign(globalThis, {
  self: globalThis,
  location: { href: '' },
  importScripts: () => {},
  document: { currentScript: { src: '' } }
});

vm.runInThisContext(workerData.wasmJs);
vm.runInThisContext(workerData.coreJs);

const essPromise = globalThis.EssentiaWASM({
  wasmBinary: new Uint8Array(workerData.wasmBinary),
  print: () => {},
  printErr: () => {}
}).then(m => new globalThis.Essentia(m)).catch(() => null);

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

parentPort.on('message', async (msg) => {
  const { id, pcm, sampleRate, full } = msg || {};
  try {
    const ess = await essPromise;
    if (!ess || !pcm || !pcm.byteLength) {
      parentPort.postMessage({ id, result: null });
      return;
    }
    const raw = pcm instanceof Float32Array
      ? pcm
      : new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4));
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
      const k = ess.KeyExtractor(vec, true, 4096, 4096, 12, 3500, 60, 25, 0.2, 'bgate', TARGET_SR, 0.0001, 440, 'cosine', 'hann', 'edma');
      const tonic = NOTE_INDEX[k?.key];
      const mode = k?.scale === 'major' || k?.scale === 'minor' ? k.scale : null;
      const strength = Number.isFinite(k?.strength) ? Math.max(0, Math.min(1, k.strength)) : 0;
      if (Number.isInteger(tonic) && mode && strength >= 0.22) {
        key = { tonic, mode, confidence: Math.min(0.95, strength) };
      }
    } catch { /* ignore key extractor failure */ }

    vec.delete();
    parentPort.postMessage({ id, result: { percivalBpm, rhythmBpm, rhythmConf, key } });
  } catch {
    parentPort.postMessage({ id, result: null });
  }
});
`;

let vendorData = null;
let disabled = false;
let nextId = 1;
const idle = [];
const allWorkers = new Set();
const queue = [];

function loadVendor(baseDir = __dirname) {
  if (vendorData) return vendorData;
  const dir = path.join(baseDir, 'src', 'vendor', 'essentia');
  vendorData = {
    wasmJs: fs.readFileSync(path.join(dir, 'essentia-wasm.web.js'), 'utf8'),
    coreJs: fs.readFileSync(path.join(dir, 'essentia.js-core.min.js'), 'utf8'),
    wasmBinary: fs.readFileSync(path.join(dir, 'essentia-wasm.web.wasm'))
  };
  return vendorData;
}

function dropWorker(worker) {
  allWorkers.delete(worker);
  const idx = idle.indexOf(worker);
  if (idx >= 0) idle.splice(idx, 1);
  try { worker.terminate(); } catch { /* ignore */ }
}

function pump(baseDir) {
  while (queue.length && (idle.length || allWorkers.size < MAX_WORKERS)) {
    let worker = idle.pop();
    if (!worker) {
      try {
        const data = loadVendor(baseDir);
        worker = new Worker(WORKER_CODE, { eval: true, workerData: data });
        if (typeof worker.unref === 'function') worker.unref();
        allWorkers.add(worker);
      } catch {
        disabled = true;
        while (queue.length) queue.shift().resolve(null);
        return;
      }
    }
    const task = queue.shift();
    const id = nextId++;
    let done = false;
    const cleanup = () => {
      worker.off('message', onMsg);
      worker.off('error', onErr);
      worker.off('exit', onExit);
      clearTimeout(timer);
    };
    const onMsg = (msg) => {
      if (done || msg?.id !== id) return;
      done = true;
      cleanup();
      idle.push(worker);
      task.resolve(msg.result || null);
      pump(baseDir);
    };
    const onErr = () => {
      if (done) return;
      done = true;
      cleanup();
      dropWorker(worker);
      task.resolve(null);
      pump(baseDir);
    };
    const onExit = () => onErr();
    const timer = setTimeout(() => onErr(), JOB_TIMEOUT_MS);
    worker.on('message', onMsg);
    worker.on('error', onErr);
    worker.on('exit', onExit);
    try {
      const pcm = task.pcm;
      worker.postMessage({ id, pcm, sampleRate: task.sampleRate, full: task.full }, [pcm.buffer]);
    } catch {
      onErr();
    }
  }
}

/**
 * Analyze a mono PCM Float32Array / ArrayBufferView with Essentia.js WASM in a background Node worker thread.
 * Returns { percivalBpm, rhythmBpm, rhythmConf, key } or null.
 */
function analyze(pcmInput, sampleRate = 44100, full = true, baseDir = __dirname) {
  if (disabled || !pcmInput) return Promise.resolve(null);
  let f32;
  if (pcmInput instanceof Float32Array) {
    f32 = pcmInput.slice(0, Math.min(pcmInput.length, MAX_SAMPLES));
  } else if (ArrayBuffer.isView(pcmInput)) {
    const view = new Float32Array(pcmInput.buffer, pcmInput.byteOffset, Math.floor(pcmInput.byteLength / 4));
    f32 = view.slice(0, Math.min(view.length, MAX_SAMPLES));
  } else if (pcmInput instanceof ArrayBuffer) {
    const view = new Float32Array(pcmInput);
    f32 = view.slice(0, Math.min(view.length, MAX_SAMPLES));
  } else {
    return Promise.resolve(null);
  }
  if (f32.length < 44100 * 3) return Promise.resolve(null);
  const sr = Number.isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 192000 ? sampleRate : 44100;
  return new Promise(resolve => {
    queue.push({ pcm: f32, sampleRate: sr, full: !!full, resolve });
    pump(baseDir);
  });
}

function destroy() {
  while (queue.length) queue.shift().resolve(null);
  for (const w of [...allWorkers]) dropWorker(w);
}

module.exports = { analyze, destroy };
