import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeRecording, kickEvents, formatJudge } from '../scripts/quantm-ab.mjs';

const RATE = 100;
const P = 60 / 180;
/** Bands of a track whose kick (low + level) falls on kickSec + k*P, with an off-beat hi-hat in the mids/highs. */
function bands(kickSec, dur = 120) {
  const n = dur * RATE, low = new Uint8Array(n), mid = new Uint8Array(n), high = new Uint8Array(n), rms = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / RATE, pk = (((t - kickSec) % P) + P) % P, ph = (((t - kickSec - P / 2) % P) + P) % P;
    low[i] = pk < 0.12 ? Math.round(240 * Math.exp(-pk * 12)) : 25;
    rms[i] = pk < 0.10 ? Math.round(235 * Math.exp(-pk * 14)) : (ph < 0.03 ? 90 : 30);
    mid[i] = ph < 0.03 ? Math.round(170 * Math.exp(-ph * 60)) : 20;
    high[i] = ph < 0.02 ? Math.round(220 * Math.exp(-ph * 90)) : 15;
  }
  return { rate: RATE, low, mid, high, rms };
}

test('kickEvents keeps one strong event per beat', () => {
  const ev = kickEvents(bands(0.1), 'rms', 20, 30, P);
  assert.ok(Math.abs(ev.length - 30) <= 1, `${ev.length} kicks in 10 s at 180 BPM`);
  // inside the window (an edge can keep the off-beat hat when its kick falls outside)
  const ph = ev.filter(e => e.t > 20.5 && e.t < 29.5).map(e => ((((e.t - 0.1) % P) + P) % P)).map(x => (x > P / 2 ? x - P : x));
  assert.ok(ph.every(x => Math.abs(x) < 0.016), `on the kick (100 Hz frames): ${ph.map(x => Math.round(x * 1000))}`);
  assert.deepEqual(kickEvents({ rate: RATE, low: new Uint8Array(10) }, 'rms', 0, 1, P), [], 'no rms band: no event');
});

test('judge measures the heard kick offset from positions minus phase delays', () => {
  // A at media 60 s, B at media 30 s at the same real time; B's kicks sit 40 ms later in real time, and B runs
  // through a 30 ms DelayNode that the judge must take into account.
  const out = bands(0), inn = bands(0);
  const samples = [];
  const shiftB = -0.040 + 0.030; // B media is 40 ms behind A's beat (heard later), plus the 30 ms delay compensation
  for (let k = 0; k <= 30 * 50; k++) {
    const tau = k * 20; // ms
    samples.push([tau, 60 + tau / 1000, 30 + tau / 1000 + shiftB, 1, 1, 0, 0.030]);
  }
  const rec = { samples, out: { period: P, bands: out }, in: { period: P, bands: inn } };
  const j = judgeRecording(rec);
  assert.equal(j.beatMs, 333);
  for (const sig of ['low', 'rms']) {
    assert.ok(Math.abs(j.signals[sig].medianAbsMs - 40) <= 6, `${sig}: B heard 40 ms late (got ${j.signals[sig].medianAbsMs})`);
    assert.ok(j.signals[sig].segments.filter(v => v != null).every(v => v > 30 && v < 50), `${sig} segments ${j.signals[sig].segments}`);
  }
  assert.match(formatJudge(j), /rms\s+median \|B-A\|/);
});
