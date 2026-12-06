import test from 'node:test';
import assert from 'node:assert/strict';
import { djTuning, setDjTuning, KICK_SIGNALS } from '../src/js/dj-tuning.js';
import { alignTransitionKicks } from '../src/js/track-analyzer.js';
import { measureLeadFor } from '../src/js/automix.js';

// ROADMAP H1.9 / H2.12: Kaika's kick has no click (loud, deep) and its off-beat hi-hat is the sharpest mid x high
// event: 'attack' locks B's kick onto that hat, half a beat off; the full-band level ('rms') finds the kick.
const RATE = 100;
const P = 60 / 180;
function kaikaLike(kickSec, dur = 90) {
  const n = dur * RATE, low = new Uint8Array(n), mid = new Uint8Array(n), high = new Uint8Array(n), rms = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const pk = (((t - kickSec) % P) + P) % P;          // deep kick on the beat
    const ph = (((t - kickSec - P / 2) % P) + P) % P;   // hi-hat on the off-beat
    low[i] = pk < 0.12 ? Math.round(240 * Math.exp(-pk * 12)) : 25;
    rms[i] = pk < 0.10 ? Math.round(235 * Math.exp(-pk * 14)) : (ph < 0.03 ? 90 : 30);
    mid[i] = ph < 0.03 ? Math.round(170 * Math.exp(-ph * 60)) : (pk < 0.02 ? 50 : 20);
    high[i] = ph < 0.02 ? Math.round(220 * Math.exp(-ph * 90)) : 15;
  }
  return { rate: RATE, duration: dur, low, mid, high, rms };
}

test('kick signals: the shipped default is the low band, and a typo throws', () => {
  assert.deepEqual(KICK_SIGNALS, ['low', 'attack', 'rms']);
  assert.equal(djTuning.kickSignal, 'low');
  assert.throws(() => setDjTuning({ kickSignal: 'ms' }), /kickSignal must be one of/);
  assert.equal(setDjTuning({ kickSignal: 'rms' }).kickSignal, 'rms');
  setDjTuning({ kickSignal: 'low' });
});

/** Sad Fisherman-like: the kick's click (mids + highs), its body (low) and the level all rise together on the beat. */
function clickKick(kickSec, dur = 90) {
  const n = dur * RATE, low = new Uint8Array(n), mid = new Uint8Array(n), high = new Uint8Array(n), rms = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const pk = ((((i / RATE) - kickSec) % P) + P) % P;
    low[i] = pk < 0.12 ? Math.round(240 * Math.exp(-pk * 12)) : 25;
    rms[i] = pk < 0.10 ? Math.round(235 * Math.exp(-pk * 14)) : 30;
    mid[i] = pk < 0.03 ? Math.round(210 * Math.exp(-pk * 60)) : 20;
    high[i] = pk < 0.02 ? Math.round(200 * Math.exp(-pk * 90)) : 15;
  }
  return { rate: RATE, duration: dur, low, mid, high, rms };
}

test('signal rms aligns a click-less kick, signal attack lands on the off-beat hi-hat (Kaika case)', () => {
  const bandsOut = clickKick(0), bandsIn = kaikaLike(0.03);
  const opts = { startOut: 10, startIn: 0, spanSec: 32, nominalRatio: 1, beatPeriodOut: P, maxRatioDelta: 0.035 };
  const wrap = x => { const y = ((x % P) + P) % P; return y > P / 2 ? y - P : y; };
  const rms = alignTransitionKicks(bandsOut, bandsIn, { ...opts, signal: 'rms' });
  assert.equal(rms.signal, 'rms');
  assert.ok(Math.abs(wrap(rms.shiftInSec - 0.03)) <= 0.012, `rms: kick at +30 ms (got ${(rms.shiftInSec * 1000).toFixed(0)} ms)`);
  const low = alignTransitionKicks(bandsOut, bandsIn, { ...opts, signal: 'low' });
  assert.ok(Math.abs(wrap(low.shiftInSec - 0.03)) <= 0.012, `low agrees here (got ${(low.shiftInSec * 1000).toFixed(0)} ms)`);
  const attack = alignTransitionKicks(bandsOut, bandsIn, { ...opts, signal: 'attack' });
  assert.ok(!attack || Math.abs(wrap(attack.shiftInSec - 0.03)) > 0.1, `attack misses the kick (${attack ? (wrap(attack.shiftInSec - 0.03) * 1000).toFixed(0) : 'skip'} ms off)`);
  // without rms bands the 'rms' request falls back to the low band
  const noRms = b => ({ rate: b.rate, duration: b.duration, low: b.low, mid: b.mid, high: b.high });
  assert.equal(alignTransitionKicks(noRms(bandsOut), noRms(bandsIn), { ...opts, signal: 'rms' }).signal, 'low');
});

test('live observer measures the lead on the chosen signal and falls back to < 180 Hz', () => {
  const pairs = [];
  const e = (t, at, w) => { const ph = (((t - at) % P) + P) % P; return ph < w ? Math.exp(-ph / w * 3) : 0.04; };
  for (let k = 0; k < 220; k++) {
    const t = 50 + k * 0.01;
    pairs.push({ t, a: e(t, 0, 0.1), b: e(t, 0.1, 0.1), af: e(t, 0, 0.06), bf: e(t, 0.03, 0.06) });
  }
  const rms = measureLeadFor('rms', pairs, P);
  const low = measureLeadFor('low', pairs, P);
  assert.ok(rms && Math.abs(Math.abs(rms.leadSec) - 0.03) <= 0.012, `rms lead ${(rms?.leadSec * 1000).toFixed(0)} ms`);
  assert.ok(low && Math.abs(Math.abs(low.leadSec) - 0.1) <= 0.015, `low lead ${(low?.leadSec * 1000).toFixed(0)} ms`);
  const att = measureLeadFor('attack', pairs, P);
  assert.equal(att?.leadSec, low?.leadSec, 'attack without mid/high samples falls back to low');
});
