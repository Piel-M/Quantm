import test from 'node:test';
import assert from 'node:assert/strict';
import { alignTransitionKicks } from '../src/js/track-analyzer.js';

// Synthetic 100 Hz `bands.low`: one sharp kick per beat, optional drumless window before `drumsFrom`
// and after `drumsUntil` (seconds of the track's own media timeline).
const RATE = 100;
const DUR = 90;
function makeBands(bpm, offsetSec, { drumsFrom = 0, drumsUntil = Infinity } = {}) {
  const low = new Uint8Array(DUR * RATE);
  const period = 60 / bpm;
  for (let i = 0; i < low.length; i++) {
    const sec = i / RATE;
    if (sec < drumsFrom || sec > drumsUntil) { low[i] = 10; continue; }
    const ph = (((sec - offsetSec) % period) + period) % period;
    low[i] = ph < 0.055 ? Math.round(235 * Math.exp(-ph * 28)) : 12;
  }
  return { rate: RATE, duration: DUR, low };
}

const BPM_A = 170;
const START_OUT = 10;
const START_IN = 0;
const SPAN = 32;
const opts = extra => ({
  startOut: START_OUT,
  startIn: START_IN,
  spanSec: SPAN,
  nominalRatio: 1,
  beatPeriodOut: 60 / BPM_A,
  maxRatioDelta: 0.035,
  ...extra
});

test('kick aligner keeps the grid ratio when B kicks only overlap A on a short cluster (drop-swap, 25 % of beats)', () => {
  // B's grid says 170 BPM (nominal ratio 1) but its kicks are only present for the last ~8 s of the window,
  // played 1.5 % faster: a short cluster must NOT be allowed to bend the tempo ratio.
  const bandsOut = makeBands(BPM_A, START_OUT);
  const bandsIn = makeBands(172.5, START_IN + 0.04, { drumsFrom: 24 });
  const unguarded = alignTransitionKicks(bandsOut, bandsIn, opts({ minRatioSpanSec: 0, minRatioHitRate: 0 }));
  assert.ok(unguarded && Math.abs(unguarded.ratioDelta) > 0.01, 'without the guard the short cluster bends the ratio by > 1 % (test is sensitive)');
  const diag = {};
  const res = alignTransitionKicks(bandsOut, bandsIn, opts({ diag }));
  if (res) {
    assert.ok(Math.abs(res.ratioDelta) <= 0.0015 + 1e-9, `ratio bent by ${(res.ratioDelta * 100).toFixed(2)} % (max ±0.15 %)`);
    assert.ok(res.hitSpanSec < 14 || res.hitRate < 0.45, `weak evidence reported (span ${res.hitSpanSec.toFixed(1)} s, rate ${res.hitRate.toFixed(2)})`);
  } else {
    assert.equal(diag.reason, 'few-matched-kicks', `skipped for the right reason (got ${diag.reason})`);
  }
});

test('kick aligner recovers phase without touching the ratio on a short cluster at the right tempo (Black Owl case)', () => {
  // True tempo matches the grid; B kicks only in the last ~8 s, shifted +40 ms: phase must be found, ratio kept.
  const bandsOut = makeBands(BPM_A, START_OUT);
  const bandsIn = makeBands(BPM_A, START_IN + 0.04, { drumsFrom: 24 });
  const res = alignTransitionKicks(bandsOut, bandsIn, opts());
  assert.ok(res, 'aligner succeeds');
  assert.ok(Math.abs(res.ratioDelta) <= 0.0015 + 1e-9, `ratio kept (got ${(res.ratioDelta * 100).toFixed(2)} %)`);
  assert.ok(Math.abs(res.shiftInSec - 0.04) <= 0.010, `phase +40 ms recovered (got ${(res.shiftInSec * 1000).toFixed(1)} ms)`);
  assert.ok(res.hitRate < 0.45, `hit rate reported as weak (${res.hitRate.toFixed(2)})`);
});

test('kick aligner still follows a real tempo error when matched kicks cover the whole window', () => {
  const bandsOut = makeBands(BPM_A, START_OUT);
  const bandsIn = makeBands(172.5, START_IN + 0.04);
  const res = alignTransitionKicks(bandsOut, bandsIn, opts());
  const trueRatio = BPM_A / 172.5;
  assert.ok(res, 'aligner succeeds');
  assert.equal(res.ratioLocked, false, 'strong evidence leaves the ratio free');
  assert.ok(res.hitSpanSec >= 14 && res.hitRate >= 0.45, `strong evidence (span ${res.hitSpanSec.toFixed(1)} s, rate ${res.hitRate.toFixed(2)})`);
  assert.ok(Math.abs(res.ratio - trueRatio) < 0.0012, `ratio ${res.ratio.toFixed(4)} follows true ${trueRatio.toFixed(4)}`);
});

test('kick aligner keeps a weak-evidence ratio when B\'s own kicks confirm the grid tempo error (Darkness Symphony case)', () => {
  // B's grid says 170 BPM, its kicks are really 171.5 BPM (+0.88 %) and only come in for the last ~13 s of
  // the window (hit rate < 45 %): B's own kicks over 13 s show the same period error, so the ratio is real.
  const bandsOut = makeBands(BPM_A, START_OUT);
  const bandsIn = makeBands(171.5, START_IN + 0.04, { drumsFrom: 19 });
  const trueRatio = BPM_A / 171.5;
  const res = alignTransitionKicks(bandsOut, bandsIn, opts());
  assert.ok(res, 'aligner succeeds');
  assert.ok(res.hitRate < 0.45 || res.hitSpanSec < 14, `weak cross evidence (span ${res.hitSpanSec.toFixed(1)} s, rate ${res.hitRate.toFixed(2)})`);
  assert.equal(res.ratioLocked, false, 'ratio not locked');
  assert.equal(res.ratioConfirmed, true, 'ratio confirmed by self-tempo');
  assert.ok(res.selfTempo.in.R > res.selfTempo.in.R0, 'B\'s kicks concentrate better at the corrected period');
  assert.ok(Math.abs(res.ratio - trueRatio) < 0.0012, `ratio ${res.ratio.toFixed(4)} follows true ${trueRatio.toFixed(4)}`);
});

test('self-tempo cannot confirm a ratio from an 8 s kick cluster', () => {
  const bandsOut = makeBands(BPM_A, START_OUT);
  const bandsIn = makeBands(171.5, START_IN + 0.04, { drumsFrom: 24 });
  const diag = {};
  const res = alignTransitionKicks(bandsOut, bandsIn, opts({ diag }));
  const st = res ? res.selfTempo : diag.selfTempo;
  assert.ok(st, 'self-tempo measured on the weak-evidence path');
  assert.equal(st.agrees, false, 'too short to confirm');
  if (res) assert.ok(Math.abs(res.ratioDelta) <= 0.0015 + 1e-9, `ratio kept (got ${(res.ratioDelta * 100).toFixed(2)} %)`);
});

test('kickTempoDelta finds the period error of a kick train', async () => {
  const { kickTempoDelta } = await import('../src/js/track-analyzer.js');
  const period = 60 / 180; // true 180 BPM
  const peaks = [];
  for (let t = 3; t < 40; t += period) peaks.push({ t, w: 1 });
  const r = kickTempoDelta(peaks, 60 / 178.98);
  assert.ok(Math.abs(r.delta - (178.98 / 180 - 1)) < 0.0004, `delta ${(r.delta * 100).toFixed(3)} %`);
  assert.ok(r.R > 0.95 && r.R0 < r.R, `R ${r.R.toFixed(2)} vs grid ${r.R0.toFixed(2)}`);
});
