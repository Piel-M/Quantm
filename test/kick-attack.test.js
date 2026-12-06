import test from 'node:test';
import assert from 'node:assert/strict';
import { measureAttackLead, measureKickLead } from '../src/js/beats.js';
import { alignTransitionKicks, refineGridOffsetToKicks, attackEnvelope } from '../src/js/track-analyzer.js';

// ROADMAP H1.9 (seamless28): a kick's click rises in the mids and highs together; on sidechained tracks the
// < 200 Hz band rises on the bass that comes back between kicks (Kaika: 111-158 ms after the click). Aligning the
// low band then puts the kicks a flam or a half-beat apart while every low-band meter reads ~0 ms.
const RATE = 100;
const BPM = 180;
const P = 60 / BPM;

/** 100 Hz bands of a track: click (mid + high) on each beat at `clickSec`, low band rising `bassLagSec` later. */
function trackBands(clickSec, bassLagSec, dur = 90) {
  const n = dur * RATE;
  const low = new Uint8Array(n), mid = new Uint8Array(n), high = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const ph = (((t - clickSec) % P) + P) % P;
    mid[i] = ph < 0.03 ? Math.round(220 * Math.exp(-ph * 60)) : 20;
    high[i] = ph < 0.02 ? Math.round(200 * Math.exp(-ph * 90)) : 15;
    const pb = (((t - clickSec - bassLagSec) % P) + P) % P;
    low[i] = pb < 0.12 ? Math.round(240 * Math.exp(-pb * 9)) : 30;
  }
  return { rate: RATE, duration: dur, low, mid, high };
}

test('attack signal (signal: \'attack\') lands the clicks together when the bass comes back 150 ms after B\'s kick (Kaika case)', () => {
  const bandsOut = trackBands(0, 0.02);          // A: bass right on the kick
  const bandsIn = trackBands(0.04, 0.15);         // B: click 40 ms after the grid, bass 150 ms after its click
  const opts = { startOut: 10, startIn: 0, spanSec: 32, nominalRatio: 1, beatPeriodOut: P, maxRatioDelta: 0.035 };
  const res = alignTransitionKicks(bandsOut, bandsIn, { ...opts, signal: 'attack' });
  assert.ok(res, 'aligner succeeds');
  assert.equal(res.signal, 'attack');
  assert.ok(Math.abs(res.shiftInSec - 0.04) <= 0.012, `B's click found at +40 ms (got ${(res.shiftInSec * 1000).toFixed(0)} ms)`);
  // the old low-band alignment is a flam away: test is sensitive
  const lowOnly = b => ({ rate: b.rate, duration: b.duration, low: b.low });
  const old = alignTransitionKicks(lowOnly(bandsOut), lowOnly(bandsIn), opts);
  assert.equal(old.signal, 'low');
  const wrap = x => { const y = ((x % P) + P) % P; return y > P / 2 ? y - P : y; };
  assert.ok(Math.abs(wrap(old.shiftInSec - 0.04)) > 0.09, `low band misaligns the clicks (${(wrap(old.shiftInSec - 0.04) * 1000).toFixed(0)} ms)`);
});

test('grid phase refines onto the click with signal \'attack\', onto the low band with \'low\'', () => {
  const bands = trackBands(0.05, 0.15);
  const grid = { bpm: BPM, period: P, offset: 0, downbeat: 0 };
  const refined = refineGridOffsetToKicks(grid, bands, { centerSec: 40, spanSec: 30, signal: 'attack' });
  const ph = ((refined.offset % P) + P) % P;
  assert.ok(Math.abs(ph - 0.05) <= 0.008, `grid beat on the click at 50 ms (got ${(ph * 1000).toFixed(1)} ms)`);
  const lowOnly = refineGridOffsetToKicks(grid, bands, { centerSec: 40, spanSec: 30, signal: 'low' });
  const phLow = ((lowOnly.offset % P) + P) % P;
  assert.ok(Math.abs(phLow - 0.05) > 0.09, `without mid/high bands the low band lands on the bass (${(phLow * 1000).toFixed(0)} ms)`);
});

test('attackEnvelope needs both mid and high bands and ignores a hi-hat or a bass note alone', () => {
  assert.equal(attackEnvelope({ rate: RATE, low: new Uint8Array(100) }, 0, 99), null);
  const n = 50, mid = new Uint8Array(n).fill(20), high = new Uint8Array(n).fill(15);
  high[10] = 200;            // hi-hat: highs only
  mid[20] = 200;             // bass / synth: mids only
  mid[30] = 220; high[30] = 200; // kick click: both
  const env = attackEnvelope({ rate: RATE, mid, high }, 0, n - 1);
  assert.equal(env[10], 0);
  assert.equal(env[20], 0);
  assert.ok(env[30] > 100);
});

test('live observer measures the attack lead even when the low band points elsewhere', () => {
  // Real-clock samples at ~100 Hz: A's and B's clicks together, B's bass 130 ms later than A's
  const pairs = [];
  const energy = (t, at, width, peak, floor) => { const ph = (((t - at) % P) + P) % P; return ph < width ? peak * Math.exp(-ph / width * 3) : floor; };
  for (let k = 0; k < 220; k++) {
    const t = 100 + k * 0.01;
    pairs.push({
      t,
      a: energy(t, 0.02, 0.1, 1, 0.05), b: energy(t, 0.15, 0.1, 1, 0.05),
      am: energy(t, 0, 0.03, 1, 0.02), ah: energy(t, 0, 0.02, 1, 0.01),
      bm: energy(t, 0, 0.03, 1, 0.02), bh: energy(t, 0, 0.02, 1, 0.01)
    });
  }
  const att = measureAttackLead(pairs, P);
  assert.ok(att && Math.abs(att.leadSec) <= 0.012, `attacks together (got ${att && (att.leadSec * 1000).toFixed(0)} ms)`);
  const low = measureKickLead(pairs, P);
  assert.ok(low && Math.abs(low.leadSec) >= 0.09, `the low band alone reads ${(low.leadSec * 1000).toFixed(0)} ms (test is sensitive)`);
});

test('each deck feeds the observer its mid and high kick-attack energy, after the phase DelayNode', async (t) => {
  const { installBrowser } = await import('./helpers/browser.js');
  installBrowser();
  const nodes = [];
  const param = () => ({ value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {}, setTargetAtTime() {}, exponentialRampToValueAtTime() {}, setValueCurveAtTime() {} });
  const node = () => { const n = { outputs: [], gain: param(), frequency: param(), Q: param(), delayTime: param(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(), fftSize: 0,
    getFloatTimeDomainData(buf) { buf.fill(n.level || 0); }, connect(next) { this.outputs.push(next); return next; }, disconnect(target) { this.outputs = target ? this.outputs.filter(o => o !== target) : []; } }; nodes.push(n); return n; };
  const ctx = { currentTime: 1, sampleRate: 48000, destination: node(), createGain: node, createBiquadFilter: node, createDelay: node, createDynamicsCompressor: node, createAnalyser: node, createMediaElementSource: node, resume() {}, state: 'running' };
  t.mock.method(globalThis, 'setInterval', () => 0);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  globalThis.AudioContext = function () { return ctx; };
  t.after(() => { if (original) Object.defineProperty(globalThis, 'AudioContext', original); else delete globalThis.AudioContext; });
  const { Normalizer } = await import('../src/js/normalizer.js?kick-attack');
  const a = {}, norm = new Normalizer(a);
  assert.equal(norm.init(), true);
  const deck = norm.decks.get(a);
  assert.equal(deck.attackMid.type, 'bandpass');
  assert.equal(deck.attackHigh.type, 'highpass');
  assert.equal(deck.attackHigh.frequency.value, 3500);
  deck.attackMidLevel.level = 0.5;
  deck.attackHighLevel.level = 0.25;
  const e = norm.beatEnergy(a);
  assert.ok(Math.abs(e.attackMid - 0.25) < 1e-9 && Math.abs(e.attackHigh - 0.0625) < 1e-9, 'mean-square energies');
  const delay = norm.ensurePhaseDelay(a);
  assert.ok(delay.outputs.includes(deck.attackMid) && delay.outputs.includes(deck.attackHigh), 'attack filters hear the delayed deck');
  assert.ok(!deck.source.outputs.includes(deck.attackMid), 'and no longer the undelayed source');
});
