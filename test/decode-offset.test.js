import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowser } from './helpers/browser.js';

installBrowser();
mock.method(globalThis, 'setInterval', () => 0);
const { player } = await import('../src/js/player.js');

// 100 Hz bands.low with one kick per beat from `drumsFrom`, shifted `offsetSec` vs the live decoder.
function bandsWithKicks(bpm, offsetSec, drumsFrom = 0, dur = 60) {
  const rate = 100;
  const period = 60 / bpm;
  const low = new Uint8Array(dur * rate);
  for (let i = 0; i < low.length; i++) {
    const sec = i / rate;
    if (sec < drumsFrom) { low[i] = 10; continue; }
    const ph = (((sec - offsetSec) % period) + period) % period;
    low[i] = ph < 0.04 ? Math.round(240 * Math.exp(-ph * 40)) : 12;
  }
  return { rate, duration: dur, low };
}

// Live Web Audio `< 180 Hz` samples (energy, 100/s) heard from `from` to `to` seconds of media time.
function liveSamples(bpm, from, to, drumsFrom = 0) {
  const period = 60 / bpm;
  const out = [];
  for (let t = from; t < to; t += 0.01) {
    const ph = ((t % period) + period) % period;
    const amp = t >= drumsFrom && ph < 0.04 ? 240 * Math.exp(-ph * 40) : 12;
    out.push({ t, v: amp * amp });
  }
  return out;
}

test('decoder offset of a never-measured incoming deck falls back to the median of recent measurements, not +0 ms', () => {
  const p = new player.constructor();
  assert.equal(p.decodeOffsetPrior(), 0, 'no history yet: 0');
  assert.equal(p.decodeOffsetSource('b'), 'none');
  p.decodeOffsetHistory.push(-0.010, -0.013, -0.011, -0.011, 0.078);
  assert.equal(p.decodeOffsetPrior(), -0.011, 'median ignores the single +78 ms outlier');
  // B's bands exist but its heard samples contain no kick (drumless intro): prior instead of 0
  const bands = bandsWithKicks(170, 0, 40);
  const off = p.decodeOffsetFor('b', null, bands, { samples: liveSamples(170, 0, 12, 40), beatPeriod: 60 / 170, force: true });
  assert.equal(off, -0.011);
  assert.equal(p.decodeOffsetSource('b'), 'prior');
});

test('decoder offset is measured from a preroll that only heard kicks after a forward probe', () => {
  const p = new player.constructor();
  const bpm = 168;
  const trueOffset = -0.012;
  const bands = bandsWithKicks(bpm, trueOffset, 20);
  // Probe region 24..36 s has kicks; the blend start (0:00) is drumless.
  const off = p.decodeOffsetFor('b', null, bands, { samples: liveSamples(bpm, 24, 36), beatPeriod: 60 / bpm, force: true });
  assert.ok(Math.abs(off - trueOffset) <= 0.004, `measured ${(off * 1000).toFixed(1)} ms vs true -12 ms`);
  assert.equal(p.decodeOffsetSource('b'), 'measured');
  assert.equal(p.decodeOffsetHistory.length, 1, 'fresh measurement feeds the prior');
});
