import test from 'node:test';
import assert from 'node:assert/strict';
import { replayFiche } from '../scripts/replay-mixes.mjs';

// A fiche shaped exactly like Player.captureReplay() writes it, built from synthetic kicks.
function kicks(bpm, offsetSec, fromSec, toSec, drumsFrom = -Infinity) {
  const rate = 100;
  const period = 60 / bpm;
  const low = [];
  for (let i = Math.floor(fromSec * rate); i < Math.ceil(toSec * rate); i++) {
    const sec = i / rate;
    const ph = (((sec - offsetSec) % period) + period) % period;
    low.push(sec < drumsFrom ? 10 : ph < 0.055 ? Math.round(235 * Math.exp(-ph * 28)) : 12);
  }
  return { rate, origin: Math.floor(fromSec * rate) / rate, low };
}

test('replay bench re-runs the current aligner on a captured transition window (absolute times shifted by origin)', () => {
  const kaInput = { startOut: 120, startIn: 30, spanSec: 30, nominalRatio: 1, beatPeriodOut: 60 / 170, maxRatioDelta: 0.035 };
  const fiche = {
    v: 1,
    at: '2026-12-06T12:00:00.000Z',
    out: { title: 'A', grid: { period: 60 / 170 } },
    in: { title: 'B', grid: { period: 60 / 170 } },
    kaInput,
    ka: null,
    kaSkip: { reason: 'few-matched-kicks' },
    decOff: { out: -0.011, in: 0, src: 'm/n' },
    bandsOut: kicks(170, 120, 117, 153),
    bandsIn: kicks(170, 30.035, 27, 65),
    preIn: null,
    lock: [],
    outcome: { kind: 'end', snaps: 0, maxAudioMs: 12, finalBiasMs: 0 }
  };
  const res = replayFiche(fiche);
  assert.ok(res.ka, `aligner succeeds on the captured window (skip: ${res.skip})`);
  assert.ok(Math.abs(res.ka.shiftInSec - 0.035) <= 0.010, `phase +35 ms recovered (got ${(res.ka.shiftInSec * 1000).toFixed(1)} ms)`);
  assert.ok(Math.abs(res.ka.ratioDelta) <= 0.0015, 'same tempo: ratio untouched');
  assert.equal(res.decIn, null, 'no preroll captured: no decoder offset replay');
});

test('Player.captureReplay + flushReplay write a fiche that the replay bench can re-run', async () => {
  const { installBrowser } = await import('./helpers/browser.js');
  installBrowser();
  const { mock } = await import('node:test');
  mock.method(globalThis, 'setInterval', () => 0);
  const { player } = await import('../src/js/player.js');
  const p = new player.constructor();
  const sent = [];
  window.native = { ...(window.native || {}), dj: { ...(window.native?.dj || {}), replay: json => sent.push(json) } };
  const full = (bpm, off) => { const w = kicks(bpm, off, 0, 200); return { rate: 100, duration: 200, low: Uint8Array.from(w.low) }; };
  const kaInput = { startOut: 120, startIn: 30, spanSec: 30, nominalRatio: 1, beatPeriodOut: 60 / 170, maxRatioDelta: 0.035 };
  p.captureReplay({
    from: { id: 1, title: 'A' }, track: { id: 2, title: 'B' },
    bandsOut: full(170, 0), bandsIn: full(170, 0.035), kaInput, ka: null, kaDiag: { reason: 'test' },
    decOffOut: -0.011, decOffIn: -0.011, decSrc: 'm/p',
    match: { gridOut: { bpm: 170, period: 60 / 170 }, gridIn: { bpm: 170, period: 60 / 170 } },
    pre: null
  });
  p.flushReplay({ hardSnapCount: 1, maxObservedAudioMs: 42, audioPhaseBias: 0.003 }, 'end');
  assert.equal(sent.length, 1, 'one fiche sent');
  const fiche = JSON.parse(sent[0]);
  assert.deepEqual(fiche.outcome, { kind: 'end', snaps: 1, maxAudioMs: 42, finalBiasMs: 3 });
  assert.ok(fiche.bandsOut.low.length >= 3500 && fiche.bandsOut.low.length <= 3700, `A window ~36 s (${fiche.bandsOut.low.length})`);
  const res = replayFiche(fiche);
  assert.ok(res.ka && Math.abs(res.ka.shiftInSec - 0.035) <= 0.010, 'captured windows replay to the same alignment');
  assert.equal(p.replayCapture, null, 'capture cleared after flush');
});

test('replay bench replays the kick attacks when a v2 fiche carries mids and highs', () => {
  const P = 60 / 180;
  const win = (clickSec, bassLag, from, to) => {
    const rate = 100, low = [], mid = [], high = [];
    for (let i = Math.floor(from * rate); i < Math.ceil(to * rate); i++) {
      const t = i / rate, ph = (((t - clickSec) % P) + P) % P, pb = (((t - clickSec - bassLag) % P) + P) % P;
      mid.push(ph < 0.03 ? Math.round(220 * Math.exp(-ph * 60)) : 20);
      high.push(ph < 0.02 ? Math.round(200 * Math.exp(-ph * 90)) : 15);
      low.push(pb < 0.12 ? Math.round(240 * Math.exp(-pb * 9)) : 30);
    }
    return { rate, origin: Math.floor(from * rate) / rate, low, mid, high };
  };
  const kaInput = { startOut: 120, startIn: 30, spanSec: 30, nominalRatio: 1, beatPeriodOut: P, maxRatioDelta: 0.035 };
  const fiche = { v: 2, out: { grid: { period: P } }, in: { grid: { period: P } }, kaInput, ka: null, kaSkip: {}, decOff: null,
    bandsOut: win(0, 0.02, 117, 153), bandsIn: win(0.04, 0.15, 27, 65), preIn: null, lock: [] };
  const res = replayFiche(fiche, { signal: 'attack' });
  assert.equal(res.ka.signal, 'attack');
  assert.ok(Math.abs(res.ka.shiftInSec - 0.04) <= 0.012, `clicks aligned (+40 ms, got ${(res.ka.shiftInSec * 1000).toFixed(0)} ms)`);
});
