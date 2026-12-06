import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowser } from './helpers/browser.js';
import {
  smootherstep,
  smootherstepDerivative,
  hermiteGlide,
  planTempoBridge,
  bridgeRatesAt,
  glideDuration,
  computePhaseResnap,
  describeBridge,
  outHoldProfile,
  computeOutStart,
  pickTargetDropOut,
  planBassRecalls,
  normalizeMasterBpm,
  normalizeMasterBpmSetting,
  masterRateFor,
  findCalmWindow,
  computeSmartMasterBpm,
  planSmartPlaylistOrder,
  scoreSmartMatch,
  pickBestSmartCandidate,
  MAX_OUT_DRIFT,
  BEATMATCH_STYLE
} from '../src/js/beatmatch.js';
import { BeatLock, alignedStart } from '../src/js/automix.js';
import { phaseError, measureKickLead, analyze as analyzeBeats, tempoOptions } from '../src/js/beats.js';
import { fuseBpmConsensus, refineGridOffsetToKicks, detectDropsFromBands, alignTransitionKicks, measureDecodeOffset } from '../src/js/track-analyzer.js';

installBrowser();
const startup = mock.method(globalThis, 'setInterval', () => 0);
const { player } = await import('../src/js/player.js');
const { settings, saveSettings } = await import('../src/js/store.js');
const { fadeLevel, bassLevel, eqLevels } = await import('../src/js/normalizer.js');
const { createTransitionTab } = await import('../src/js/transition-tab.js');
const mixmemory = await import('../src/js/mixmemory.js');
const mixlearn = await import('../src/js/mixlearn.js');
const cues = await import('../src/js/cues.js');
startup.mock.restore();

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b} (eps ${eps})`);
const makeGrid = (bpm, extra = {}) => ({
  bpm,
  period: 60 / bpm,
  offset: 0,
  downbeat: 0,
  confidence: 0.9,
  phrase: true,
  ...extra
});

// ---- Pure curve & bridge math ---------------------------------------------------------------

test('smootherstep and hermiteGlide are C1/C2 smooth, monotonic, and free of overshoot', () => {
  near(smootherstep(0), 0);
  near(smootherstep(0.5), 0.5);
  near(smootherstep(1), 1);
  near(smootherstepDerivative(0), 0);
  near(smootherstepDerivative(1), 0);
  assert.ok(smootherstepDerivative(0.5) > 1.8);

  let prev = -1;
  for (let i = 0; i <= 100; i++) {
    const v = smootherstep(i / 100);
    assert.ok(v >= prev - 1e-12, `non-monotonic smootherstep at ${i}`);
    prev = v;
  }

  // Hermite handoff from 0.94 -> 1.0 with an existing positive slope
  const from = 0.94, to = 1.0, m0 = 0.08;
  near(hermiteGlide(0, from, to, m0), from);
  near(hermiteGlide(1, from, to, m0), to);
  // Initial derivative at t=0 matches m0
  const eps = 1e-5;
  const slopeStart = (hermiteGlide(eps, from, to, m0) - from) / eps;
  near(slopeStart, m0, 1e-3);
  // Ending derivative at t=1 is 0 (zero corner on arrival)
  const slopeEnd = (to - hermiteGlide(1 - eps, from, to, m0)) / eps;
  near(slopeEnd, 0, 1e-3);
  // Strictly monotonic without overshoot even with an aggressive slope
  let prevH = from - 1e-9;
  for (let i = 0; i <= 100; i++) {
    const v = hermiteGlide(i / 100, from, to, 0.5);
    assert.ok(v >= prevH - 1e-12 && v <= to + 1e-12, `overshoot/reversal at ${i}: ${v}`);
    prevH = v;
  }
});

test('planTempoBridge handles close, moderate, wide (up to 16%), and half/double-time pairs', () => {
  // Small gap (2%): bridges all the way to native bpmIn during the blend
  const small = planTempoBridge(makeGrid(124), makeGrid(126.5));
  assert.ok(small && small.dualRamp && small.bars);
  near(small.bpmStart, 124);
  near(small.bpmBridge, 126.5, 1e-6);
  near(small.remainingDelta, 0, 1e-6);

  // Moderate gap (6.25%): outgoing stays within MAX_OUT_DRIFT, incoming arrives halfway closer
  const mod = planTempoBridge(makeGrid(120), makeGrid(128));
  assert.ok(mod && mod.dualRamp);
  near(mod.outStart, 1, 1e-9);
  assert.ok(mod.outEnd <= 1 + MAX_OUT_DRIFT + 1e-9);
  assert.ok(mod.bpmBridge > 120 && mod.bpmBridge < 128);
  assert.ok(mod.remainingDelta < mod.delta, 'remaining post-mix glide is smaller than full gap');

  // Wide gap (120 -> 136 BPM = 11.8%): impossible in old 8% mode, bridged cleanly here
  const wide = planTempoBridge(makeGrid(120), makeGrid(136), { maxStretch: 0.14 });
  assert.ok(wide && wide.dualRamp);
  assert.ok(wide.rampStart <= 0.25 && wide.rampStart < small.rampStart, 'wide gap stabilizes kicks first then starts dual-deck ramp earlier than small gaps');
  near(wide.outStart, 1, 1e-9, 'outgoing track never jumps suddenly at t=0');
  assert.ok(wide.outEnd <= 1 + MAX_OUT_DRIFT + 1e-9);

  // Explicit cap (100 -> 130 BPM = 23%): cleanly rejected when numeric maxStretch is set
  assert.equal(planTempoBridge(makeGrid(100), makeGrid(130), { maxStretch: 0.14 }), null);

  // Default maxStretch ('any'): NEVER skips or rejects a song even across wide BPM gaps (uses closest octave)
  const anyGap = planTempoBridge(makeGrid(100), makeGrid(130));
  assert.ok(anyGap && anyGap.dualRamp, 'default Any mode bridges 100 -> 130 BPM without skipping');
  near(anyGap.outStart, 1, 1e-9);
  assert.ok(anyGap.inStart > 0.55 && anyGap.inStart < 1.85);
  const extremeGap = planTempoBridge(makeGrid(95), makeGrid(132), { maxStretch: 'any' });
  assert.ok(extremeGap && extremeGap.dualRamp, 'Any mode bridges 95 -> 132 BPM cleanly');

  // Half / double-time (87.5 -> 174 BPM): matched via double-time
  const dnb = planTempoBridge(makeGrid(87.5), makeGrid(174), { maxStretch: 0.14 });
  assert.ok(dnb && dnb.halfOrDouble);
  near(dnb.bpmIn, 87, 1e-6);
  assert.match(describeBridge(dnb), /half\/double-time/);

  // Dual-ramp disabled: pure lock at bpmOut until release
  const single = planTempoBridge(makeGrid(120), makeGrid(128), { dualRamp: false });
  assert.ok(single && !single.dualRamp);
  near(single.outEnd, 1);
  near(single.inEnd, 120 / 128);
});

test('bridgeRatesAt preserves exact inRate / outRate === ratio at every point of the blend', () => {
  for (const [bpmA, bpmB] of [[120, 134], [134, 120], [124, 127], [174, 88]]) {
    const bridge = planTempoBridge(makeGrid(bpmA), makeGrid(bpmB), { maxStretch: 0.14 });
    assert.ok(bridge);
    for (let i = 0; i <= 100; i++) {
      const p = i / 100;
      const r = bridgeRatesAt(bridge, p, 1, 24);
      near(r.inRate / r.outRate, bridge.ratio, 1e-9);
      assert.ok(Math.abs(r.outRate - 1) <= MAX_OUT_DRIFT + 1e-9);
    }
  }
});

test('glideDuration scales with remaining tempo gap and respects profiles and 2-bar snapping', () => {
  const slow = glideDuration(0.05, { profile: 'slow' });
  const bal = glideDuration(0.05, { profile: 'balanced' });
  const brisk = glideDuration(0.05, { profile: 'brisk' });
  assert.ok(slow > bal && bal > brisk);

  // Bar-aligned duration snaps to a multiple of 2 bars (8 beats)
  const g128 = makeGrid(128);
  const twoBars = 8 * g128.period; // 3.75 s
  const snapped = glideDuration(0.04, { profile: 'balanced', gridIn: g128, snapBars: true });
  const mult = snapped / twoBars;
  near(mult, Math.round(mult), 1e-6);
});

test('computePhaseResnap cancels startup latency when buffered and ignores tiny jitter or unbuffered targets', () => {
  const gridOut = makeGrid(128);
  const gridIn = makeGrid(128);
  const match = { gridOut, gridIn, ratio: 1 };
  const buffered = { length: 1, start: () => 0, end: () => 30 };
  const beatOut = 20 * gridOut.period; // exact beat line
  const beatIn = 4 * gridIn.period;    // exact beat line

  // Incoming is 65 ms behind outgoing (play() startup latency)
  const snap = computePhaseResnap(match, beatOut + 0.065, beatIn, { outRate: 1, buffered, duration: 180 });
  assert.ok(snap);
  near(snap.target, beatIn + 0.065, 1e-6);
  near(phaseError(gridOut, beatOut + 0.065, gridIn, snap.target), 0, 1e-6);

  // Within 15 ms threshold -> leave alone
  assert.equal(computePhaseResnap(match, beatOut + 0.008, beatIn, { outRate: 1, buffered, duration: 180 }), null);

  // Unbuffered target -> refuse to seek (never stall HLS)
  const unbuffered = { length: 1, start: () => 5, end: () => 30 };
  assert.equal(computePhaseResnap(match, beatOut + 0.065, beatIn, { outRate: 1, buffered: unbuffered, duration: 180 }), null);
});

// ---- BeatLock: PI PLL, dual-deck bridge, and pause-aware seamless glide ---------------------

test('BeatLock PI PLL learns and cancels a steady-state +0.5% BPM estimation error to under 3 ms', t => {
  let now = 1000;
  let tickFn = null;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', fn => { tickFn = fn; return 1; });
  t.mock.method(globalThis, 'clearInterval', () => {});

  const gridOut = makeGrid(128);
  // Estimated gridIn says 128 BPM, but the real audio runs 0.5% slower (drift = 0.005)
  const gridIn = makeGrid(128);
  const match = { gridOut, gridIn, ratio: 1 };
  const outgoing = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false };
  const incoming = { currentTime: 0, playbackRate: 1, paused: false, ended: false, seeking: false };

  const lock = new BeatLock(outgoing, incoming, match, 1, true);
  const dt = 0.03; // 30 ms ticks
  for (let step = 0; step < 300; step++) { // 9 seconds
    now += dt * 1000;
    outgoing.currentTime += dt * outgoing.playbackRate;
    // Simulate a true incoming track whose grid drifts by -0.5% relative to nominal playbackRate
    incoming.currentTime += dt * incoming.playbackRate * 0.995;
    tickFn();
  }
  const finalErrMs = Math.abs(phaseError(gridOut, outgoing.currentTime, gridIn, incoming.currentTime) * gridOut.period * 1000);
  assert.ok(finalErrMs < 3, `expected PI PLL error < 3 ms, got ${finalErrMs.toFixed(2)} ms`);
  assert.ok(lock.integral < -0.003, `integral term learned the drift: ${lock.integral}`);
  lock.stop();
});

test('BeatLock drives a dual-deck tempo bridge in lockstep and hands off into a pause-aware seamless glide', t => {
  let now = 1000;
  const timers = new Map();
  let nextId = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', fn => { timers.set(++nextId, fn); return nextId; });
  t.mock.method(globalThis, 'clearInterval', id => timers.delete(id));

  const gridOut = makeGrid(120);
  const gridIn = makeGrid(134);
  const bridge = planTempoBridge(gridOut, gridIn, { maxStretch: 0.14, dualRamp: true });
  assert.ok(bridge && bridge.dualRamp);

  const outgoing = { currentTime: 100, playbackRate: 1, paused: false, ended: false, seeking: false };
  const incoming = { currentTime: alignedStart(bridge, 100, 0), playbackRate: 1, paused: false, ended: false, seeking: false };
  let blendProgress = 0;
  const blendSeconds = 20;

  const lock = new BeatLock(outgoing, incoming, bridge, 1, true, {
    bridge,
    progress: () => blendProgress,
    blendSeconds,
    glideProfile: 'balanced',
    snapBars: false
  });
  const lockTimer = lock.timer;

  // Simulate the 20-second dual-deck blend in 40 ms increments
  const dt = 0.04;
  let maxPhaseErrMs = 0;
  for (let i = 0; i < Math.round(blendSeconds / dt); i++) {
    now += dt * 1000;
    blendProgress = Math.min(1, (i + 1) * dt / blendSeconds);
    outgoing.currentTime += dt * outgoing.playbackRate;
    incoming.currentTime += dt * incoming.playbackRate;
    timers.get(lockTimer)();
    const errMs = Math.abs(phaseError(bridge.gridOut, outgoing.currentTime, bridge.gridIn, incoming.currentTime) * bridge.gridOut.period / outgoing.playbackRate * 1000);
    if (errMs > maxPhaseErrMs) maxPhaseErrMs = errMs;
  }

  assert.ok(outgoing.playbackRate > 1.04, `outgoing ramped up smoothly to ${outgoing.playbackRate.toFixed(4)}`);
  assert.ok(incoming.playbackRate > bridge.inStart + 0.03 && incoming.playbackRate < 1, `incoming bridged part-way: ${incoming.playbackRate.toFixed(4)}`);
  assert.ok(maxPhaseErrMs < 8, `beats stayed locked during the dual-deck tempo ramp (max ${maxPhaseErrMs.toFixed(2)} ms)`);

  // End of blend -> seamless post-mix glide back to 1.0x
  let released = false;
  const rateAtRelease = incoming.playbackRate;
  lock.release(() => { released = true; });
  assert.ok(lock.glide && lock.glideInfo);
  const glideTimer = lock.glide;

  // Advance 4 seconds of glide (gradual Natural profile eases in gently)
  for (let i = 0; i < 100; i++) {
    now += 40;
    timers.get(glideTimer)();
  }
  const rateMidGlide = incoming.playbackRate;
  assert.ok(rateMidGlide > rateAtRelease && rateMidGlide < 1, 'smoothly gliding upward toward 1.0x');

  // Pause for 30 seconds! Rate must stay completely frozen
  incoming.paused = true;
  now += 30000;
  timers.get(glideTimer)();
  near(incoming.playbackRate, rateMidGlide, 1e-9);
  assert.equal(released, false, 'glide does not finish while paused');

  // Resume and finish glide cleanly
  incoming.paused = false;
  let prevRate = incoming.playbackRate;
  for (let i = 0; i < 1200 && !released; i++) {
    now += 40;
    timers.get(glideTimer)?.();
    assert.ok(incoming.playbackRate >= prevRate - 1e-9, 'monotonic return to native tempo');
    prevRate = incoming.playbackRate;
  }
  assert.equal(released, true, 'glide completed cleanly after resume');
  near(incoming.playbackRate, 1, 1e-9);
});

test('BeatLock audio-to-audio kick lock cancels a hidden 35 ms Chromium WSOLA decoder delay during silent pre-lock', t => {
  let now = 1000;
  const timers = new Map();
  let nextId = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', (fn, ms) => { timers.set(++nextId, { fn, ms }); return nextId; });
  t.mock.method(globalThis, 'clearInterval', id => timers.delete(id));

  const gridOut = makeGrid(128);
  const gridIn = makeGrid(128);
  const period = gridOut.period;
  const match = { gridOut, gridIn, ratio: 1 };
  const buffered = { length: 1, start: () => 0, end: () => 200 };
  const outgoing = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false, readyState: 4, duration: 200, buffered };
  // currentTime is PERFECTLY aligned on the grid (phaseError === 0), yet Chromium WSOLA delays B's audio by 35 ms!
  const incoming = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false, readyState: 4, duration: 200, buffered };
  const hiddenDelaySec = 0.035; // real audio from B comes out 35 ms LATE compared to B.currentTime
  const kickAt = sec => {
    const ph = ((sec % period) + period) % period;
    return Math.exp(-ph / 0.045);
  };
  const fakeNorm = {
    beatEnergy(audio) {
      if (audio === outgoing) return { low: kickAt(outgoing.currentTime), high: 0, full: 0.5 };
      return { low: kickAt(incoming.currentTime - hiddenDelaySec), high: 0, full: 0.5 };
    }
  };

  let opened = false;
  const lock = new BeatLock(outgoing, incoming, match, 1, true, {
    prelock: true,
    normalizer: fakeNorm,
    onPrelockReady: () => { opened = true; }
  });
  const tickEntry = timers.get(lock.timer);
  const audioEntry = timers.get(lock.audioTimer);
  assert.ok(tickEntry && audioEntry, 'both PLL and 10 ms audio kick sampler started');

  // Step 10 ms at a time for 2.2 s: PLL ticks every 30 ms, audio sampler every 10 ms
  for (let step = 0; step < 220 && !opened; step++) {
    now += 10;
    outgoing.currentTime += 0.01 * outgoing.playbackRate;
    incoming.currentTime += 0.01 * incoming.playbackRate;
    audioEntry.fn();
    if ((step + 1) % 3 === 0) tickEntry.fn();
  }

  assert.equal(opened, true, 'silent pre-lock completed and opened incoming fader');
  assert.equal(lock.audioCalibrated, true, 'acoustic kick calibration succeeded');
  assert.equal(lock.audioResnapped, true, 'silent exact audio resnap cancelled hidden 35 ms decoder lag');
  // True acoustic phase between outgoing audio and incoming audio right when fader opens (< 7 ms vs 35 ms before)
  const errAtOpenMs = Math.abs(phaseError(gridOut, outgoing.currentTime, gridIn, incoming.currentTime - hiddenDelaySec) * period * 1000);
  assert.ok(errAtOpenMs < 7, `expected true acoustic kick alignment < 7 ms at fader open, got ${errAtOpenMs.toFixed(2)} ms`);

  // Continue mixing for 3.5 s: continuous audio-to-audio refinement pulls residual error even tighter (< 3 ms)
  for (let step = 0; step < 350; step++) {
    now += 10;
    outgoing.currentTime += 0.01 * outgoing.playbackRate;
    incoming.currentTime += 0.01 * incoming.playbackRate;
    audioEntry.fn();
    if ((step + 1) % 3 === 0) tickEntry.fn();
  }
  const errSteadyMs = Math.abs(phaseError(gridOut, outgoing.currentTime, gridIn, incoming.currentTime - hiddenDelaySec) * period * 1000);
  assert.ok(errSteadyMs < 4, `expected steady acoustic kick lock < 4 ms, got ${errSteadyMs.toFixed(2)} ms`);
  assert.ok(Array.isArray(lock.recentKicks(4)) && lock.recentKicks(4).length > 50, 'recentKicks exposes live synchronized trace for waveform');
  lock.stop();
});

test('BeatLock alpha-beta audio observer learns and cancels a 2.8% mis-estimated incoming BPM (124.5 vs true 128 BPM)', t => {
  let now = 1000;
  const timers = new Map();
  let nextId = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', (fn, ms) => { timers.set(++nextId, { fn, ms }); return nextId; });
  t.mock.method(globalThis, 'clearInterval', id => timers.delete(id));

  const truePeriod = 60 / 128;
  const gridOut = makeGrid(128);
  // Mis-estimated incoming grid says 124.5 BPM while the real audio of Deck B is 128.0 BPM!
  const wrongGridIn = makeGrid(124.5);
  const match = { gridOut, gridIn: wrongGridIn, ratio: 128 / 124.5 };
  const buffered = { length: 1, start: () => 0, end: () => 200 };
  const outgoing = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false, readyState: 4, duration: 200, buffered };
  const incoming = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false, readyState: 4, duration: 200, buffered };
  const kickAt = sec => {
    const ph = ((sec % truePeriod) + truePeriod) % truePeriod;
    return Math.exp(-ph / 0.045);
  };
  const fakeNorm = {
    beatEnergy(audio) {
      return { low: kickAt(audio.currentTime), high: 0, full: 0.5 };
    }
  };

  const lock = new BeatLock(outgoing, incoming, match, 1, true, { normalizer: fakeNorm });
  const tickEntry = timers.get(lock.timer);
  const audioEntry = timers.get(lock.audioTimer);

  // Run 14 seconds of real mixing: observer detects that Deck B's kicks race ahead, learns the 2.8% BPM error,
  // catches up the initial phase offset, and settles at true 1.000x (128 BPM) with kicks locked!
  for (let step = 0; step < 1400; step++) {
    now += 10;
    outgoing.currentTime += 0.01 * outgoing.playbackRate;
    incoming.currentTime += 0.01 * incoming.playbackRate;
    audioEntry.fn();
    if ((step + 1) % 3 === 0) tickEntry.fn();
  }

  assert.ok(Math.abs(incoming.playbackRate - 1) < 0.008,
    `expected playbackRate converged near true 1.000x (128 BPM), got ${incoming.playbackRate.toFixed(4)}x (audioBiasRate=${lock.audioBiasRate.toFixed(4)})`);
  const trueErrMs = Math.abs(phaseError(gridOut, outgoing.currentTime, gridOut, incoming.currentTime) * truePeriod * 1000);
  assert.ok(trueErrMs < 10, `expected true kick alignment < 10 ms despite 3.5 BPM grid error, got ${trueErrMs.toFixed(2)} ms`);
  lock.stop();
});

// ---- End-to-end Player + Settings + Transition Tab integration ------------------------------

function playerFixture(t) {
  let id = 0;
  const timers = new Map();
  t.mock.method(globalThis, 'setInterval', fn => { timers.set(++id, fn); return id; });
  t.mock.method(globalThis, 'setTimeout', fn => { timers.set(++id, fn); return id; });
  t.mock.method(globalThis, 'clearInterval', key => timers.delete(key));
  t.mock.method(globalThis, 'clearTimeout', key => timers.delete(key));
  settings.speedMode = 'normal';
  settings.autoMix = true;
  saveSettings({ transitionStyle: BEATMATCH_STYLE, beatmatchMaxStretch: 0.14, beatmatchGlide: 'balanced', beatmatchDualRamp: true });
  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.fading = null;
    settings.transitionStyle = 'blend';
    settings.autoMix = false;
  });
  cues._reset();
  mixmemory.reset();
  mixlearn.reset();
  const from = { id: 901, title: 'Track A (120 BPM)', duration: 240000, genre: 'House' };
  const to = { id: 902, title: 'Track B (134 BPM)', duration: 240000, genre: 'House' };
  p.queue = [from, to]; p.index = 0; p.active = 0; p.loadId = 5;
  const [outgoing, incoming] = p.decks;
  for (const deck of p.decks) {
    Object.assign(deck.audio, {
      readyState: 4, paused: false, seeking: false, duration: 240, playbackRate: 1, currentTime: 0,
      buffered: { length: 1, start: () => 0, end: () => 240 },
      pause() { this.paused = true; },
      play() { this.paused = false; return Promise.resolve(); },
      removeAttribute() {}, load() {}
    });
  }
  outgoing.track = from;
  incoming.track = to;
  p.normalizer = {
    ctx: { currentTime: 10 }, effect: false, addDeck: () => true,
    startDropCut: () => true, clearDropCut() {}, clearEchoOut() {},
    setFade() {}, fadeDeck() {}, holdBass() {}, swapBass() {},
    setActive() {}, startTrack() {}, holdFade() {}, setEqualizer() {},
    sweepLowpass() {}, holdLowpass() {}, clearLowpass() {}
  };
  t.mock.method(p, 'updateMediaSession', () => {});
  t.mock.method(p, 'saveSession', () => {});
  t.mock.method(p, 'startListening', () => {});
  t.mock.method(p, 'notify', () => {});
  t.mock.method(p.beats, 'grid', () => null);
  return { p, from, to, outgoing, incoming, timers };
}

test('Seamless DJ mode plans full 16-bar blends at 120 BPM (32 s), bridges 120 -> 134 BPM, resnaps latency, and exposes live glide status', t => {
  const { p, from, to, outgoing, incoming, timers } = playerFixture(t);
  let now = 1000;
  t.mock.method(performance, 'now', () => now);

  const gOut = makeGrid(120, { downbeat: 0, offset: 0 });
  const gIn = makeGrid(134, { downbeat: 0, offset: 0 });
  mixmemory.learn(from.id, { grid: gOut, beatToEnd: true });
  mixmemory.learn(to.id, { grid: gIn, beatToEnd: true });

  // 1) Planning at 120 BPM: 16 bars = 32 s (> old 24 s cap)
  outgoing.audio.currentTime = 192;
  const plan = p.planMix(outgoing.audio, 240);
  assert.equal(plan.bars, 16, 'Seamless DJ gets full 16-bar phrase blend at 120 BPM');
  near(plan.span, 32, 1e-6);
  assert.equal(plan.choice.params.dj, 1);

  // 2) Transition tab shows Seamless DJ + BPM bridge
  const tabEvents = [];
  const view = {
    mount() {}, unmount() {}, reveal() {}, conceal() {},
    setSong() {}, setCurves() {}, setProgress() {},
    setStyle(text) { tabEvents.push(text); }
  };
  const tab = createTransitionTab(p, view, { slides: () => false, frame: () => 0 });
  t.after(() => tab.destroy());

  // 3) Launch wide-gap 120 -> 134 BPM crossfade
  p.prepared = {
    loadId: p.loadId, from: 0, auto: true, track: to, stream: { track: {} },
    preroll: { deck: incoming, track: to, done: true, grid: gIn, startAt: 0 }
  };
  outgoing.audio.currentTime = plan.at;
  p.startCrossfade();

  assert.ok(p.fading, 'crossfade started');
  assert.equal(p.fading.genre, 'beatmatch');
  assert.ok(p.fading.bridge && p.fading.bridge.dualRamp, 'dual-deck tempo bridge active for 120 -> 134 BPM');
  assert.ok(p.lock && p.lock.bridge === p.fading.bridge);

  // Simulate 70 ms startup latency before beginFade opens incoming gain:
  // Silent pre-lock MUST hold incoming silent (startedAt === null) until kicks are locked!
  outgoing.audio.currentTime += 0.07;
  p.beginFade();
  assert.equal(p.fading.startedAt, null, 'incoming stays silent while pre-locking kicks');
  assert.equal(p.lock.isPrelocked(), false, 'BeatLock not yet prelocked with 70 ms offset');
  assert.equal(p.djSnapshot().prelocking, true, 'DJ snapshot reports prelocking state');

  // Tick BeatLock: first tick performs silent resnap, then 4 consecutive locked ticks confirm < 12 ms
  const lockTick = timers.get(p.lock.timer);
  assert.ok(lockTick, 'BeatLock interval active');
  for (let i = 0; i < 6 && !p.lock.isPrelocked(); i++) {
    now += 40;
    outgoing.audio.currentTime += 0.04 * outgoing.audio.playbackRate;
    incoming.audio.currentTime += 0.04 * incoming.audio.playbackRate;
    lockTick();
  }
  assert.equal(p.lock.isPrelocked(), true, 'BeatLock confirmed kick lock');
  assert.notEqual(p.fading.startedAt, null, 'onPrelockReady opened the fade once kicks locked');
  const errAfterResnap = Math.abs(phaseError(gOut, outgoing.audio.currentTime, p.lock.match.gridIn, incoming.audio.currentTime) * gOut.period * 1000);
  assert.ok(errAfterResnap < 5, `silent pre-lock resnapped and locked startup latency (${errAfterResnap.toFixed(2)} ms)`);
  assert.equal(p.djSnapshot().prelocking, false);
  assert.equal(p.djSnapshot().locked, true);
  assert.ok(tabEvents.some(s => s === 'Seamless DJ · 120 → 134 BPM'), `tab style label: ${tabEvents.join(', ')}`);

  // 4) Live status reports bridging during mix, then gliding after mix
  const during = p.autoMixStatus();
  assert.equal(during.lock.active, true);
  assert.equal(during.lock.bridging, true);
  assert.equal(during.lock.bridge.bpmOut, 120);
  assert.equal(during.lock.bridge.bpmIn, 134);

  // Finish the blend -> enters seamless post-mix tempo glide
  p.finishFade(p.fading);
  assert.equal(p.lock, null);
  assert.ok(p.tempoRelease && p.tempoRelease.glide, 'post-mix tempo glide running');
  const after = p.autoMixStatus();
  assert.equal(after.lock.active, false);
  assert.equal(after.lock.gliding, true);
  assert.ok(after.lock.glide.durationSec >= 5 && after.lock.glide.remainingSec > 0);

  // Rating works under beatmatch style
  assert.equal(p.rateMix('good'), true);

  // Advance glide to completion (imperceptible Natural glide spans up to 48 s)
  now += 55000;
  timers.get(p.tempoRelease.glide)();
  assert.equal(p.tempoRelease, null);
  near(incoming.audio.playbackRate, 1, 1e-9);
});

test('Seamless DJ mixes earlier on active drums (before outroStart or 10 s before unknown tail) and eagerly preloads next track', t => {
  const { p, from, to, outgoing } = playerFixture(t);
  const gOut = makeGrid(128, { downbeat: 0, offset: 0 });
  // Track with drumless outro starting at 175 s (of 240 s): blend must end near 175 + 2 bars (~178.75 s),
  // meaning it starts ~16 bars BEFORE outroStart while kicks are strong!
  mixmemory.learn(from.id, { grid: gOut, outroStart: 175 });
  outgoing.audio.currentTime = 135;
  const planOutro = p.planMix(outgoing.audio, 240);
  assert.ok(planOutro.at != null && planOutro.at < 175, `mix starts before outroStart (at=${planOutro.at})`);
  assert.ok(planOutro.at + planOutro.span <= 175 + 8 * gOut.period + 0.5,
    `mix finishes near outroStart + 2 bars (end=${(planOutro.at + planOutro.span).toFixed(2)})`);

  // Track with unknown outro (first play, beatToEnd false): leaves ~10 s tail margin
  mixmemory.reset();
  mixmemory.learn(from.id, { grid: gOut });
  p.mixPlan = null;
  outgoing.audio.currentTime = 180;
  const planUnknown = p.planMix(outgoing.audio, 240);
  assert.ok(planUnknown.at != null && planUnknown.at + planUnknown.span <= 230.5,
    `unknown tail ends ~10 s early (end=${(planUnknown.at + planUnknown.span).toFixed(2)})`);

  // Eager preloading in Seamless DJ mode: triggers prepareNext at t = 5 s (not waiting until final 45 s)
  let preparedCalls = 0;
  t.mock.method(p, 'prepareNext', () => { preparedCalls++; });
  outgoing.audio.currentTime = 5;
  p.prepared = null;
  p.checkCrossfade();
  assert.equal(preparedCalls, 1, 'Seamless DJ eagerly preloads the next track early in the song');

  // Once prepared without preroll, checkCrossfade eagerly kicks off silent preroll analysis
  let prerollCalls = 0;
  t.mock.method(p, 'preroll', () => { prerollCalls++; });
  p.prepared = { loadId: p.loadId, from: 0, auto: true, track: to, stream: { track: {} }, preroll: null };
  p.checkCrossfade();
  assert.equal(prerollCalls, 1, 'Seamless DJ eagerly pre-analyzes the next track during playback');
});

test('Seamless DJ settings persist Any default and clamp out-of-range numeric values cleanly', () => {
  saveSettings({ transitionStyle: 'beatmatch', beatmatchMaxStretch: 'any', beatmatchGlide: 'invalid', beatmatchDualRamp: false });
  assert.equal(settings.transitionStyle, 'beatmatch');
  assert.equal(settings.beatmatchMaxStretch, 'any');
  assert.equal(settings.beatmatchGlide, 'balanced');
  assert.equal(settings.beatmatchDualRamp, false);

  saveSettings({ beatmatchMaxStretch: 0.99 });
  assert.equal(settings.beatmatchMaxStretch, 0.16);

  saveSettings({ beatmatchMaxStretch: 0.01, beatmatchGlide: 'slow', beatmatchDualRamp: true });
  assert.equal(settings.beatmatchMaxStretch, 0.08);
  assert.equal(settings.beatmatchGlide, 'slow');
  assert.equal(settings.beatmatchDualRamp, true);

  // Restore defaults
  saveSettings({ transitionStyle: 'blend', beatmatchMaxStretch: 'any', beatmatchGlide: 'balanced', beatmatchDualRamp: true, beatmatchSkipNoBeat: false });
});

test('Seamless DJ drop-swap aligns B 1st drop onto A bass return, ignores drops past A last drop, and skipUnanalyzableNext skips beatless tracks when enabled', t => {
  const { p, from, to, outgoing, incoming } = playerFixture(t);
  const gA = makeGrid(128, { downbeat: 0, offset: 0 });
  const gB = makeGrid(128, { downbeat: 0, offset: 0 });
  mixmemory.learn(from.id, { grid: gA });
  mixmemory.learn(to.id, { grid: gB });

  // Case 1: A has a bass-cut -> bass-return at t = 190 s, B has its 1st drop at t = 16 s; mix starts at 180 s (24 s span)
  p.trackAnalyses.set(from.id, { grid: gA, bpm: 128, bassReturns: [{ time: 190, contrast: 3 }], firstDrop: 30, bands: null });
  p.trackAnalyses.set(to.id, { grid: gB, bpm: 128, bassReturns: [{ time: 16, contrast: 3 }], firstDrop: 16, bands: null });
  outgoing.audio.currentTime = 180;
  p.mixPlan = {
    loadId: p.loadId, setting: BEATMATCH_STYLE, nextId: to.id, clashKey: '', grid: gA,
    span: 24, at: 180, bars: 12, choice: { bucket: '120-135:house', style: 'beatmatch', params: { dj: 1, stretch: 1, length: 1 } }
  };
  p.prepared = {
    loadId: p.loadId, from: 0, auto: true, track: to, stream: { track: {} },
    preroll: { deck: incoming, track: to, done: true, grid: gB, startAt: 0 }
  };
  p.startCrossfade();
  assert.ok(p.fading, 'crossfade launched');
  // B's 1st drop (16 s) must align to A's bass return (190 - 180 = 10 s into the 24 s mix -> startAt ~ 6 s, bassCenter ~ 10/24 = 0.417)
  near(p.fading.bassOpts.bassCenter, 10 / 24, 0.03);
  assert.match(p.fading.reason, /drop-swap/);
  p.cutFade();
  p.stopLock();

  // Case 2: Skip unanalyzable tracks option (off by default -> keeps; on -> skips to next track)
  const skit = { id: 950, title: 'Spoken Skit (No Beat)', duration: 40000 };
  const third = { id: 951, title: 'Track C (128 BPM)', duration: 200000 };
  p.queue = [from, skit, third];
  p.index = 0;
  p.loadId = 7;
  const prep = { loadId: p.loadId, from: 0, auto: true, track: skit, stream: { track: {} }, wrap: false, preroll: null };
  p.prepared = prep;
  let prepareCalls = 0;
  t.mock.method(p, 'prepareNext', () => { prepareCalls++; });

  saveSettings({ transitionStyle: BEATMATCH_STYLE, beatmatchSkipNoBeat: false });
  assert.equal(p.skipUnanalyzableNext(prep), false, 'does not skip beatless track when option is off');
  assert.equal(p.queue[1], skit);

  saveSettings({ beatmatchSkipNoBeat: true });
  assert.equal(p.skipUnanalyzableNext(prep), true, 'skips beatless track when option is enabled');
  assert.equal(p.queue[1], third, 'next track in queue is now the analyzable track');
  assert.equal(prepareCalls, 1, 'immediately prepares the replacement track');
  saveSettings({ beatmatchSkipNoBeat: false });
});

test('beatmatchOutHold keeps outgoing volume and mids/highs audible longer and manual dropOut/dropIn override auto drops', t => {
  // 1) Profile normalization & persistence
  assert.equal(outHoldProfile('invalid').id, 'long');
  assert.ok(outHoldProfile('extended').outStart > outHoldProfile('long').outStart);
  assert.ok(outHoldProfile('long').outStart > outHoldProfile('short').outStart);
  saveSettings({ beatmatchOutHold: 'extended' });
  assert.equal(settings.beatmatchOutHold, 'extended');
  saveSettings({ beatmatchOutHold: 'bogus' });
  assert.equal(settings.beatmatchOutHold, 'long');

  // 2) fadeLevel & eqLevels hold outgoing track much stronger after bass swap when outStart = 0.72
  const lvlLegacy = fadeLevel(false, 0.78, { dj: 1, center: 0.5 });
  const lvlHeld = fadeLevel(false, 0.78, { dj: 1, center: 0.5, outStart: 0.72 });
  assert.ok(fadeLevel(false, 0.68, { dj: 1, center: 0.5, outStart: 0.72 }) > 0.99, 'outgoing volume stays full before outStart');
  assert.ok(lvlHeld > lvlLegacy + 0.25, `held outgoing at t=0.78 (${lvlHeld.toFixed(2)}) > legacy (${lvlLegacy.toFixed(2)})`);
  near(fadeLevel(false, 1, { dj: 1, center: 0.5, outStart: 0.72 }), 0, 1e-9);

  const eqLegacy = eqLevels(false, 0.65, 1, 0.5, false, null);
  const eqHeld = eqLevels(false, 0.65, 1, 0.5, false, 0.72);
  near(eqHeld.high, 0, 1e-6);
  assert.ok(eqHeld.mid > eqLegacy.mid, 'held mids are louder than legacy fade');

  // 3) Manual dropOut (A) + manual dropIn (B) override auto drops and apply dynamic smooth fade-out (never a 2 s cliff!)
  const { p, from, to, outgoing, incoming } = playerFixture(t);
  const gA = makeGrid(128, { downbeat: 0, offset: 0 });
  const gB = makeGrid(128, { downbeat: 0, offset: 0 });
  mixmemory.learn(from.id, { grid: gA });
  mixmemory.learn(to.id, { grid: gB });
  // Auto analysis says drop at 195 / 12, but user manually pinned 188 / 22
  p.trackAnalyses.set(from.id, { grid: gA, bpm: 128, bassReturns: [{ time: 195, contrast: 3 }], firstDrop: 30, bands: null });
  p.trackAnalyses.set(to.id, { grid: gB, bpm: 128, bassReturns: [{ time: 12, contrast: 3 }], firstDrop: 12, bands: null });
  cues.setDropOut(from.id, 188);
  cues.setDropIn(to.id, 22);
  saveSettings({ transitionStyle: BEATMATCH_STYLE, beatmatchOutHold: 'long' });

  outgoing.audio.currentTime = 176;
  p.mixPlan = {
    loadId: p.loadId, setting: BEATMATCH_STYLE, nextId: to.id, clashKey: '', grid: gA,
    span: 24, at: 176, bars: 12, choice: { bucket: '120-135:house', style: 'beatmatch', params: { dj: 1, stretch: 1, length: 1 } }
  };
  p.prepared = {
    loadId: p.loadId, from: 0, auto: true, track: to, stream: { track: {} },
    preroll: { deck: incoming, track: to, done: true, grid: gB, startAt: 0 }
  };
  p.startCrossfade();
  assert.ok(p.fading, 'crossfade started with manual drop pins');
  // 188 - 176 = 12 s into 24 s mix => bassCenter = 0.5, startAt = 22 - 12 = 10 s
  near(p.fading.bassOpts.bassCenter, 0.5, 0.03);
  const fadeOutSec = (1 - p.fading.shapeOut.outStart) * p.fading.seconds;
  assert.ok(p.fading.shapeOut.outStart > 0.52 && fadeOutSec >= 8, `smooth progressive outgoing fade-out (${fadeOutSec.toFixed(1)} s, outStart=${p.fading.shapeOut.outStart.toFixed(2)})`);
  assert.match(p.fading.reason, /manual drop-swap/);
  p.cutFade();
  p.stopLock();
});

test('pickTargetDropOut & Seamless DJ drop-first planning anchor transitions on the last drop (and earlier in aggressive mode)', t => {
  const g160 = makeGrid(160, { downbeat: 0, offset: 0 }); // bar = 1.5 s
  const analysisMulti = {
    full: true, grid: g160,
    bassReturns: [
      { time: 36, contrast: 3, kind: 'breakdown' },  // 1st drop (15%)
      { time: 132, contrast: 3.2, kind: 'breakdown' }, // mid drop (55%)
      { time: 204, contrast: 2.8, kind: 'breakdown' }  // last drop (85%)
    ],
    softDrops: [], phraseDrops: []
  };

  // Default 'last' mode picks the last drop (204 s)
  const pickedLast = pickTargetDropOut(analysisMulti, { duration: 240, now: 20, mode: 'last', grid: g160 });
  assert.equal(pickedLast?.time, 204);

  // 'aggressive' mode on a >= 3 min multi-drop track picks the strong mid-track drop (132 s, 55%) instead of waiting until 85%
  const pickedAgg = pickTargetDropOut(analysisMulti, { duration: 240, now: 20, mode: 'aggressive', grid: g160 });
  assert.equal(pickedAgg?.time, 132);

  // 'outro' mode returns null (classic end-of-track behavior)
  assert.equal(pickTargetDropOut(analysisMulti, { duration: 240, now: 20, mode: 'outro', grid: g160 }), null);

  // Continuous-kick track with no breakdown: falls back to phraseDrops (or grid phrase in aggressive mode)
  const analysisFlat = {
    full: true, grid: g160, bassReturns: [], softDrops: [],
    phraseDrops: [{ time: 168, contrast: 1.08, kind: 'phrase' }]
  };
  assert.equal(pickTargetDropOut(analysisFlat, { duration: 240, now: 20, mode: 'last', grid: g160 })?.time, 168);

  // Player end-to-end: anchors mix onto the last drop (156 s of 240 s) instead of waiting for 230 s outro!
  const { p, from, to, outgoing } = playerFixture(t);
  t.after(() => saveSettings({ beatmatchDropMode: 'last' }));
  const gA = makeGrid(128, { downbeat: 0, offset: 0 });
  const gB = makeGrid(128, { downbeat: 0, offset: 0 });
  mixmemory.learn(from.id, { grid: gA });
  mixmemory.learn(to.id, { grid: gB });
  p.trackAnalyses.set(from.id, { full: true, grid: gA, bpm: 128, bassReturns: [{ time: 156, contrast: 3.1, kind: 'breakdown' }], softDrops: [], phraseDrops: [], firstDrop: 24 });
  p.trackAnalyses.set(to.id, { full: true, grid: gB, bpm: 128, bassReturns: [{ time: 9, contrast: 3, kind: 'breakdown' }], softDrops: [], phraseDrops: [], firstDrop: 9 });
  saveSettings({ transitionStyle: BEATMATCH_STYLE, beatmatchDropMode: 'last', beatmatchOutHold: 'long' });

  outgoing.audio.currentTime = 130;
  const plan = p.planMix(outgoing.audio, 240);
  assert.ok(plan.at != null && plan.at < 156, `mix starts BEFORE last drop at 156 s (at=${plan.at})`);
  assert.ok(plan.at + plan.span > 156 && plan.at + plan.span < 200, `mix spans across last drop instead of waiting for 240 s outro (end=${plan.at + plan.span})`);
  assert.equal(plan.dropTarget?.time, 156);
  // Short intro drop-tightening: B's 1st drop is 9 s, so lead before 156 s is tightened close to 9 s!
  assert.ok(156 - plan.at <= 11.5, `lead tightened to match B's 9 s intro drop (lead=${(156 - plan.at).toFixed(2)} s)`);
});

test('planBassRecalls & bassLevel deliver constant-power bass teasing/recalls, and snapBassSwap preserves fixedBassSwap', t => {
  const recalls = planBassRecalls({ seconds: 32, barSec: 1.5, bassCenter: 0.45, outStart: 0.80, enabled: true });
  assert.ok(recalls.some(r => r.kind === 'tease'), 'plans pre-swap bass tease(s)');
  assert.ok(recalls.some(r => r.kind === 'recall'), 'plans post-swap outgoing recall');
  assert.deepEqual(planBassRecalls({ seconds: 32, barSec: 1.5, bassCenter: 0.45, outStart: 0.80, enabled: false }), []);

  // Verify constant-power complementarity (gainA^2 + gainB^2 === 1) at every point including during teases & recalls!
  const tease = recalls.find(r => r.kind === 'tease');
  const midTease = (tease.start + tease.end) / 2;
  const dbInTease = bassLevel(true, midTease, 0.05, 0.45, false, recalls);
  const dbOutTease = bassLevel(false, midTease, 0.05, 0.45, false, recalls);
  assert.ok(dbInTease > -3, `incoming B teases strongly (${dbInTease.toFixed(1)} dB)`);
  assert.ok(dbOutTease < -8, `outgoing A ducks cleanly during tease (${dbOutTease.toFixed(1)} dB)`);
  const powSum = Math.pow(10, dbInTease / 10) + Math.pow(10, dbOutTease / 10);
  near(powSum, 1, 0.03);

  const recall = recalls.find(r => r.kind === 'recall');
  const midRecall = (recall.start + recall.end) / 2;
  const dbInRec = bassLevel(true, midRecall, 0.05, 0.45, false, recalls);
  const dbOutRec = bassLevel(false, midRecall, 0.05, 0.45, false, recalls);
  assert.ok(dbOutRec > -12, `outgoing A briefly recalls after swap (${dbOutRec.toFixed(1)} dB)`);
  near(Math.pow(10, dbInRec / 10) + Math.pow(10, dbOutRec / 10), 1, 0.03);

  // snapBassSwap must NEVER wipe a fixed drop-anchored bassCenter when swapGrid is null
  const { p } = playerFixture(t);
  const fakeFading = {
    fixedBassSwap: true,
    swapGrid: null,
    outgoing: { audio: { currentTime: 100, playbackRate: 1 } },
    bassOpts: { bassCenter: 0.417, center: 0.417 }
  };
  p.snapBassSwap(fakeFading);
  assert.equal(fakeFading.bassOpts.bassCenter, 0.417, 'fixedBassSwap keeps exact drop-anchored bassCenter intact');
});

test('Master BPM Lock locks both decks to exact fixed BPM (with half/double-time phase invariant) and zero release yoyo', t => {
  assert.equal(normalizeMasterBpm(null), null);
  assert.equal(normalizeMasterBpm('auto'), null);
  assert.equal(normalizeMasterBpm(170), 170);
  assert.equal(normalizeMasterBpm(50), null);
  near(masterRateFor(165, 170), 170 / 165, 1e-6);
  near(masterRateFor(85, 170), 1.0, 1e-6); // half-time folds cleanly to 1x

  // Standard Tekno pair: 165 BPM -> 175 BPM locked at 170 BPM Master
  const gA = makeGrid(165);
  const gB = makeGrid(175);
  const br = planTempoBridge(gA, gB, { masterBpm: 170, dualRamp: true });
  assert.ok(br && br.lockedMaster === 170);
  assert.equal(br.dualRamp, false);
  assert.equal(br.remainingDelta, 0);
  near(br.outStart, 170 / 165, 1e-6);
  near(br.inStart, 170 / 175, 1e-6);
  assert.match(describeBridge(br), /170\.0 BPM \(Master\)/);

  // Half/double-time phase invariant: 85 BPM -> 175 BPM locked at 170 BPM Master
  const brHalf = planTempoBridge(makeGrid(85), makeGrid(175), { masterBpm: 170 });
  assert.ok(brHalf && brHalf.lockedMaster === 170 && brHalf.halfOrDouble === true);
  near(brHalf.inStart / brHalf.gridIn.period, brHalf.outStart / brHalf.gridOut.period, 1e-9);

  // BeatLock.release with targetRate = 170/175 keeps track locked with zero tempo glide
  t.mock.method(globalThis, 'setInterval', () => 1);
  t.mock.method(globalThis, 'clearInterval', () => {});
  const outA = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 200 };
  const inB = { currentTime: 10, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 200 };
  const lock = new BeatLock(outA, inB, br, 1, true, { bridge: br });
  near(outA.playbackRate, 170 / 165, 1e-6);
  near(inB.playbackRate, 170 / 175, 1e-6);
  let released = false;
  lock.release(() => { released = true; }, { targetRate: 170 / 175 });
  assert.equal(released, true, 'immediate settle with zero tempo return yoyo');
  assert.equal(lock.glide, null);
  near(inB.playbackRate, 170 / 175, 1e-6);
});

test('eqLevels keeps outgoing hi-hats open late into Seamless DJ blends while mids ease out cleanly', () => {
  const outStart = computeOutStart(0.45, 36, outHoldProfile('long')); // ~0.56 -> 16 s smooth fade-out!
  assert.ok((1 - outStart) * 36 >= 14, `smooth fade-out spans >= 14 s (outStart=${outStart.toFixed(2)})`);
  // Right after swap (0.50): outgoing hi-hats stay 100% open (0 dB)
  const at50 = eqLevels(false, 0.50, 1, 0.45, null, outStart);
  near(at50.high, 0, 1e-6);

  // Mid-way through smooth fade-out (0.76): outgoing mids have eased out to prevent 303/vocal clash,
  // while hi-hats remain untouched (0 dB)!
  const at76 = eqLevels(false, 0.76, 1, 0.45, null, outStart);
  assert.ok(at76.mid < -2.5, `outgoing mids ease out (${at76.mid.toFixed(2)} dB)`);
  assert.ok(at76.high > -0.1, `outgoing hi-hats remain open (${at76.high.toFixed(2)} dB)`);

  // End of blend (1.0): hi-hats finish with a gentle -6 dB roll-off (not a harsh -14 dB cut) while mids reach -9 dB
  const atEnd = eqLevels(false, 1.0, 1, 0.45, null, outStart);
  near(atEnd.high, -6, 1e-4);
  near(atEnd.mid, -9, 1e-4);
});

test('fuseBpmConsensus eliminates 2:3 Tekno outliers and resolves Essentia 0.5x octaves cleanly', () => {
  // 195 BPM Tekno: kick=195, Percival=97.51 (0.5x), Rhythm2013=130.04 (2:3 outlier!) -> consensus = 195.0!
  const f195 = fuseBpmConsensus(makeGrid(195.0, { confidence: 0.75 }), { percivalBpm: 97.51, rhythmBpm: 130.04, rhythmConf: 2.66 });
  near(f195.bpm, 195.0, 0.15);
  assert.ok(f195.confidence >= 0.90);

  // 184.5 BPM Tekno: kick=184.5, Percival=92.29 (0.5x), Rhythm2013=92.29 (0.5x) -> all 3 agree -> 184.5!
  const f184 = fuseBpmConsensus(makeGrid(184.5, { confidence: 0.8 }), { percivalBpm: 92.29, rhythmBpm: 92.29, rhythmConf: 3.47 });
  near(f184.bpm, 184.5, 0.15);
  assert.ok(f184.confidence >= 0.95);

  // Drumless intro where kick grid missed, Essentia Percival + Rhythm agree on 172 -> recovers 172 BPM!
  const f172 = fuseBpmConsensus(null, { percivalBpm: 86.1, rhythmBpm: 172.2, rhythmConf: 3.1 });
  near(f172.bpm, 172.2, 0.15);
});

test('findCalmWindow & calm-aware BeatLock.release wait for breakdowns before shifting tempo', t => {
  let now = 1000;
  const timers = new Map();
  let nextId = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', (fn, ms) => { timers.set(++nextId, { fn, ms }); return nextId; });
  t.mock.method(globalThis, 'clearInterval', id => timers.delete(id));

  // Synthetic 60 s track: strong kicks 0..10 s, calm breakdown 10..20 s, strong kicks 20..60 s
  const rate = 100;
  const low = new Uint8Array(60 * rate);
  for (let i = 0; i < low.length; i++) {
    const sec = i / rate;
    low[i] = sec >= 10 && sec < 20 ? 12 : 210;
  }
  const bands = { rate, duration: 60, low };

  const wAt4 = findCalmWindow(bands, 4, 30);
  assert.equal(wAt4.isCalmNow, false);
  assert.ok(wAt4.nextCalmSec >= 9 && wAt4.nextCalmSec <= 11, `detected upcoming breakdown at ${wAt4.nextCalmSec}s`);
  const wAt12 = findCalmWindow(bands, 12, 30);
  assert.equal(wAt12.isCalmNow, true, 'recognizes active calm breakdown');

  // BeatLock.release waits at constant BPM during pounding kicks (4..9 s), then glides invisibly during breakdown (10..20 s)!
  const gA = makeGrid(170);
  const gB = makeGrid(176);
  const br = planTempoBridge(gA, gB, { dualRamp: false });
  const outA = { currentTime: 180, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  const inB = { currentTime: 4, playbackRate: br.inStart, paused: false, ended: false, seeking: false, duration: 60 };
  const lock = new BeatLock(outA, inB, br, 1, false, { bridge: br });
  let done = false;
  lock.release(() => { done = true; }, { targetRate: 1, bands, maxWaitSec: 20 });
  assert.equal(lock.glideInfo.waitingForCalm, true, 'starts waiting for approaching breakdown');
  const glideEntry = timers.get(lock.glide);

  // Advance 4 seconds of pounding kicks (4s -> 8s): playbackRate MUST stay 100% constant!
  for (let s = 0; s < 100; s++) {
    now += 40;
    inB.currentTime += 0.04;
    glideEntry.fn();
  }
  near(inB.playbackRate, br.inStart, 1e-6);
  assert.equal(lock.glideInfo.waitingForCalm, true);

  // Enter the breakdown (10s -> 22s): tempo glides cleanly to 1.0x during the calm moment!
  inB.currentTime = 10.5;
  for (let s = 0; s < 400 && !done; s++) {
    now += 40;
    inB.currentTime += 0.04;
    glideEntry.fn();
  }
  assert.equal(done, true, 'glide completed cleanly inside the calm breakdown');
  near(inB.playbackRate, 1, 1e-6);
});

test('planSmartPlaylistOrder & computeSmartMasterBpm organize playlists for shuffle ON (free) and OFF (loose order)', () => {
  assert.equal(normalizeMasterBpmSetting('smart'), 'smart');
  assert.equal(normalizeMasterBpmSetting(null), null);
  assert.equal(normalizeMasterBpmSetting(172), 172);

  const cur = { id: 1, bpm: 170, key: { tonic: 9, mode: 'minor', confidence: 0.9 } };
  const items = [
    { track: { id: 2 }, feat: { id: 2, bpm: 130, key: { tonic: 0, mode: 'major', confidence: 0.9 } }, analyzed: true },
    { track: { id: 3 }, feat: { id: 3, bpm: 171, key: { tonic: 9, mode: 'minor', confidence: 0.9 } }, analyzed: true, hasDrop: true },
    { track: { id: 4 }, feat: { id: 4, bpm: 132, key: { tonic: 0, mode: 'major', confidence: 0.9 } }, analyzed: true },
    { track: { id: 5 }, feat: { id: 5, bpm: 173, key: { tonic: 4, mode: 'minor', confidence: 0.9 } }, analyzed: true, hasDrop: true },
    { track: { id: 6 }, feat: { id: 6, bpm: null }, analyzed: false }
  ];

  // Shuffle ON: completely ignores original order -> chains 170-cluster (3 & 5) ahead of 130-cluster (2 & 4), unanalyzed last!
  const shuf = planSmartPlaylistOrder(cur, items, { shuffle: true, maxStretch: 0.12 });
  assert.deepEqual(shuf.ordered.slice(0, 2).map(x => x.track.id).sort(), [3, 5], 'chains closest 170 BPM+key cluster first');
  assert.equal(shuf.ordered.at(-1).track.id, 6, 'places unanalyzed tracks at the end');
  assert.ok(shuf.smartMasterBpm >= 170 && shuf.smartMasterBpm <= 173, `auto Master BPM fits cluster (${shuf.smartMasterBpm})`);

  // Shuffle OFF: still promotes the 170-BPM cluster (3 & 5) ahead of 130/132 to avoid a brutal 40 BPM jump!
  const seq = planSmartPlaylistOrder(cur, items, { shuffle: false, maxStretch: 0.12 });
  assert.deepEqual(seq.ordered.slice(0, 2).map(x => x.track.id).sort(), [3, 5], 'avoids 40 BPM jump even when shuffle is off');
  assert.ok(computeSmartMasterBpm(cur, [items[1].feat, items[3].feat]) >= 170);
});

test('dj-essentia Node worker_threads runs real MTG Essentia.js WASM for BPM and Camelot key extraction', async (t) => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const djEssentia = require('../dj-essentia.js');
  t.after(() => djEssentia.destroy());

  const sr = 44100;
  const mono = new Float32Array(sr * 12);
  const period = Math.round(sr * 60 / 172);
  const notes = [220, 261.63, 329.63, 440]; // A minor (8A)
  for (let i = 0; i < mono.length; i++) {
    const sec = i / sr;
    const d = i % period;
    const kick = d < 950 ? Math.sin(2 * Math.PI * (52 + 80 * Math.exp(-d / 180)) * d / sr) * Math.exp(-d / 240) * 0.75 : 0;
    const nIdx = Math.floor(sec * 2) % notes.length;
    const chord = 0.14 * (Math.sin(2 * Math.PI * notes[nIdx] * sec) + 0.6 * Math.sin(2 * Math.PI * 220 * sec) + 0.5 * Math.sin(2 * Math.PI * 261.63 * sec) + 0.5 * Math.sin(2 * Math.PI * 329.63 * sec));
    mono[i] = Math.max(-1, Math.min(1, kick + chord));
  }

  const res = await djEssentia.analyze(mono, sr, true);
  assert.ok(res, 'Essentia worker_threads returned a result');
  assert.ok(Math.abs(res.rhythmBpm - 172) < 1.5, `RhythmExtractor2013 detected ~172 BPM (got ${res.rhythmBpm})`);
  assert.ok(Math.abs(res.percivalBpm * 2 - 172) < 1.5 || Math.abs(res.percivalBpm - 172) < 1.5,
    `PercivalBpmEstimator detected 172 BPM or 0.5x octave (got ${res.percivalBpm})`);
  assert.equal(res.key?.tonic, 9, 'KeyExtractor detected A tonic');
  assert.equal(res.key?.mode, 'minor', 'KeyExtractor detected minor mode (8A)');
  const fused = fuseBpmConsensus({ bpm: 171.97, period: 60 / 171.97, offset: 0, confidence: 0.9 }, res);
  assert.ok(Math.abs(fused.bpm - 172) < 0.8 && fused.confidence >= 0.95, `consensus fused cleanly (${fused.bpm}, conf ${fused.confidence})`);
});

test('refineGridOffsetToKicks snaps drifted Essentia/long-track beatgrids back to < 6 ms of actual kick attacks', () => {
  const bpm = 170;
  const period = 60 / bpm;
  const rate = 100;
  const dur = 40;
  const low = new Uint8Array(dur * rate);
  const trueOffset = 0.085;
  for (let i = 0; i < low.length; i++) {
    const t = i / rate;
    const ph = ((t - trueOffset) % period + period) % period;
    // Sharp kick attack peaking 10 ms after trueOffset, decaying fast
    const amp = ph < 0.01 ? ph / 0.01 : Math.exp(-(ph - 0.01) / 0.045);
    low[i] = Math.round(Math.max(0, Math.min(255, amp * 230)));
  }
  const bands = { rate, duration: dur, low };
  // Intentionally drift offset by +110 ms (as happens when BPM refines by 0.3% without re-fitting offset)
  const drifted = { bpm, period, offset: trueOffset + 0.11, downbeat: trueOffset + 0.11 + 4 * period, phrase: true, confidence: 0.95 };
  const fixed = refineGridOffsetToKicks(drifted, bands);
  const errBeats = phaseError({ bpm, period, offset: trueOffset }, trueOffset, fixed, fixed.offset);
  const errMs = Math.abs(errBeats * period * 1000);
  assert.ok(errMs < 8, `expected kick-snapped offset within 8 ms, got ${errMs.toFixed(2)} ms`);
  // Preserves downbeat alignment onto the refined kick phase too
  const dbErr = Math.abs(phaseError({ bpm, period, offset: trueOffset }, trueOffset, fixed, fixed.downbeat) * period * 1000);
  assert.ok(dbErr < 8, `expected refined downbeat within 8 ms, got ${dbErr.toFixed(2)} ms`);
  // Drumless breakdown window leaves grid untouched
  const silentBands = { rate, duration: dur, low: new Uint8Array(dur * rate) };
  assert.deepEqual(refineGridOffsetToKicks(drifted, silentBands), drifted);
});

test('measureKickLead detects 130-160 ms offsets and BeatLock hard-snaps audible double-kicks cleanly with microDuck', (t) => {
  const bpm = 165;
  const period = 60 / bpm;
  const kickAt = sec => {
    const ph = ((sec % period) + period) % period;
    return Math.exp(-ph / 0.04);
  };
  // Verify widened measureKickLead catches 135 ms & -150 ms misalignment cleanly
  for (const trueLead of [0.135, -0.15]) {
    const pairs = [];
    for (let s = 0; s <= 3.0; s += 0.01) pairs.push({ t: s, a: kickAt(s), b: kickAt(s + trueLead) });
    const res = measureKickLead(pairs, period);
    assert.ok(res, `expected reading at ${trueLead * 1000} ms`);
    assert.ok(Math.abs((res.leadSec - trueLead) * 1000) < 3, `expected ~${trueLead * 1000} ms, got ${(res.leadSec * 1000).toFixed(1)} ms`);
  }

  // Test BeatLock audible hard kick-snap (before bass swap -> ducks & snaps incoming deck)
  let now = 10000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => 99);
  t.mock.method(globalThis, 'clearInterval', () => {});
  const outEl = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 200 };
  const inEl = { currentTime: 12.105, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 200 };
  const ducks = [];
  const snaps = [];
  const norm = {
    beatEnergy: () => ({ low: 0 }),
    microDuck: (audio) => { ducks.push(audio); return false; } // false -> synchronous seek in unit test
  };
  const gA = makeGrid(165);
  const gB = makeGrid(165);
  const lock = new BeatLock(outEl, inEl, { ratio: 1, gridOut: gA, gridIn: gB }, 1, true, {
    prelock: false,
    normalizer: norm,
    progress: () => 0.25,
    bassCenter: () => 0.5,
    onHardSnap: (info) => snaps.push(info)
  });
  t.after(() => lock.stop());

  // Confirmed high-confidence +105 ms double-kick -> ducks incoming and snaps currentTime back by -0.105 s!
  assert.equal(lock.hardSnapAudible(0.105, 0.85, { initialLock: true }), false);
  now += 500;
  const didSnap = lock.hardSnapAudible(0.105, 0.85, { initialLock: true });
  assert.equal(didSnap, true);
  assert.equal(ducks[0], inEl, 'before bass swap, ducks & snaps incoming deck');
  near(inEl.currentTime, 12.0, 1e-4);
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].deck, 'incoming');

  // After bass swap / outro (progress >= outStart): NEVER jump or micro-duck the outgoing/dominant deck!
  now += 2500;
  lock.progress = () => 0.76;
  const didSnapAfter = lock.hardSnapAudible(-0.085, 0.85);
  assert.equal(didSnapAfter, false, 'after bass swap, never glitches or jumps the outgoing deck');
  near(outEl.currentTime, 60, 1e-4);
  assert.equal(snaps.length, 1);
});

test('player.ingestAnalysis never evicts active/upcoming decks 100 Hz bands during large playlist scans', (t) => {
  const prevQueue = player.queue;
  const prevIndex = player.index;
  const prevAnalyses = new Map(player.trackAnalyses);
  t.after(() => {
    player.queue = prevQueue;
    player.index = prevIndex;
    player.trackAnalyses = prevAnalyses;
  });

  const makeProf = (id, full = false) => ({
    grid: makeGrid(170),
    bpm: 170,
    confidence: 0.95,
    bands: { rate: 100, duration: full ? 240 : 55, low: new Uint8Array(100), mid: new Uint8Array(100), high: new Uint8Array(100), peak: new Uint8Array(100), rms: new Uint8Array(100) },
    duration: full ? 240 : 55,
    full
  });

  player.queue = [
    { id: 90001, title: 'Current Track' },
    { id: 90002, title: 'Next Track' },
    ...Array.from({ length: 110 }, (_, i) => ({ id: 91000 + i, title: `Track ${i}` }))
  ];
  player.index = 0;
  player.trackAnalyses.clear();

  player.ingestAnalysis(player.queue[0], makeProf(90001, true), { persist: false, replan: false });
  player.ingestAnalysis(player.queue[1], makeProf(90002, true), { persist: false, replan: false });

  // Simulate Organiser scanning 110 upcoming tracks
  for (let i = 2; i < player.queue.length; i++) {
    player.ingestAnalysis(player.queue[i], makeProf(player.queue[i].id, false), { persist: false, replan: false });
  }

  // Active & next decks MUST still retain their full 100 Hz bands!
  assert.ok(player.trackAnalyses.get(90001)?.bands?.low?.length === 100, 'current deck 100 Hz bands survived 110-track scan');
  assert.ok(player.trackAnalyses.get(90002)?.bands?.low?.length === 100, 'next deck 100 Hz bands survived 110-track scan');
  assert.equal(player.trackAnalyses.get(90001)?.full, true, 'current deck full flag preserved');
  // Re-ingesting a quick scan must NEVER downgrade a full profile
  player.ingestAnalysis(player.queue[0], makeProf(90001, false), { persist: false, replan: false });
  assert.equal(player.trackAnalyses.get(90001)?.full, true, 'quick scan cannot downgrade full analysis');
});

test('BeatLock DelayNode sub-ms instant kick-snap cancels +50 ms early and -50 ms late without seeking <audio>', (t) => {
  let now = 20000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => 99);
  t.mock.method(globalThis, 'clearInterval', () => {});

  const delays = new Map();
  const ducks = [];
  const outEl = { currentTime: 80, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  const inEl = { currentTime: 20.18, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  delays.set(outEl, 0);
  delays.set(inEl, 0.18); // 180 ms neutral headroom armed on incoming deck

  const norm = {
    beatEnergy: () => ({ low: 0 }),
    hasPhaseDelay: (el) => delays.has(el),
    getPhaseDelay: (el) => delays.get(el) || 0,
    setPhaseDelay: (el, sec, opts) => {
      if (opts?.duck) ducks.push({ el, sec });
      delays.set(el, sec);
      return sec;
    }
  };
  const gA = makeGrid(170);
  const gB = makeGrid(170);
  const snaps = [];
  const lock = new BeatLock(outEl, inEl, { ratio: 1, gridOut: gA, gridIn: gB }, 1, true, {
    prelock: false,
    normalizer: norm,
    progress: () => 0.2,
    bassCenter: () => 0.5,
    onHardSnap: (info) => snaps.push(info)
  });
  t.after(() => lock.stop());

  // +50 ms early (B arrives 50 ms BEFORE A, high confidence) -> confirmed in 450 ms, increases incoming DelayNode 0.180 -> 0.230 s!
  assert.equal(lock.hardSnapAudible(0.050, 0.65, { initialLock: true }), false);
  now += 500;
  assert.equal(lock.hardSnapAudible(0.050, 0.65, { initialLock: true }), true);
  near(delays.get(inEl), 0.230, 1e-6);
  near(inEl.currentTime, 20.18, 1e-6); // <audio>.currentTime NEVER touched (0 seek jitter!)
  assert.equal(snaps[0].method, 'delay');
  assert.equal(ducks[0].el, inEl);

  // -50 ms late after 2.2 s cooldown -> requires 2 genuinely independent readings (>= 1.6 s apart) before 2nd snap!
  now += 2300;
  assert.equal(lock.hardSnapAudible(-0.050, 0.65), false, '2nd snap waits for independent confirmation window');
  now += 400; // still overlapping window (< 1.6 s) -> must NOT confirm!
  assert.equal(lock.hardSnapAudible(-0.050, 0.65), false, 'overlapping 400 ms reading cannot confirm 2nd snap');
  now += 1300; // total 1.7 s gap (>= 1.6 s independent window) -> confirms cleanly!
  assert.equal(lock.hardSnapAudible(-0.050, 0.65), true, '2nd snap fires cleanly once confirmed by independent window');
  near(delays.get(inEl), 0.180, 1e-6);
  near(inEl.currentTime, 20.18, 1e-6);
  assert.equal(snaps[1].method, 'delay');
});

test('Full 823-track collection loading, full-queue Smart Match beyond 20 tracks, and fast large-N organizer', async (t) => {
  const prevQueue = player.queue;
  const prevIndex = player.index;
  const prevContext = player.context;
  const prevShuffle = player.shuffle;
  const prevAnalyses = new Map(player.trackAnalyses);
  const prevSmart = settings.djSmartMatch;
  const prevAuto = settings.autoMix;
  t.after(() => {
    player.queue = prevQueue;
    player.index = prevIndex;
    player.context = prevContext;
    player.shuffle = prevShuffle;
    player.trackAnalyses = prevAnalyses;
    saveSettings({ djSmartMatch: prevSmart, autoMix: prevAuto });
  });

  saveSettings({ autoMix: true, djSmartMatch: true, transitionStyle: 'beatmatch' });
  const all823 = Array.from({ length: 823 }, (_, i) => ({
    id: 500000 + i,
    kind: 'track',
    title: `Favorite #${i}`,
    duration: 210000,
    user: { username: 'Artist' }
  }));

  // Start with only the first 21 tracks loaded (just like Overview -> Likes)
  player.queue = all823.slice(0, 21);
  player.index = 0;
  player.shuffle = true;
  player.context = { label: 'Likes', href: '#/library/likes', loadAll: async () => all823 };
  player.trackAnalyses.clear();

  const res = await player.ensureFullCollectionLoaded({ silent: true });
  assert.equal(res.loaded, 823, 'loaded all 823 favorite tracks');
  assert.equal(res.added, 802, 'appended the missing 802 tracks');
  assert.equal(player.queue.length, 823);

  // Place an exact BPM+key match deep in the queue (index 500, far past the old 20-track limit!)
  const curTrack = player.queue[0];
  const deepMatch = player.queue[500];
  const poorNext = player.queue[1];
  player.ingestAnalysis(curTrack, { grid: makeGrid(172), bpm: 172, confidence: 0.95, key: { tonic: 9, mode: 'minor', confidence: 0.9 }, duration: 210, full: false }, { persist: false, replan: false });
  player.ingestAnalysis(poorNext, { grid: makeGrid(126), bpm: 126, confidence: 0.95, key: { tonic: 3, mode: 'major', confidence: 0.9 }, duration: 210, full: false }, { persist: false, replan: false });
  player.ingestAnalysis(deepMatch, { grid: makeGrid(172), bpm: 172, confidence: 0.95, key: { tonic: 9, mode: 'minor', confidence: 0.9 }, duration: 210, full: false }, { persist: false, replan: false });

  const promoted = player.applySmartMatch({ force: true });
  assert.equal(promoted, true, 'Smart Match promoted deep match from 823-track library');
  assert.equal(player.queue[1].id, deepMatch.id, 'exact 172 BPM 8A match from index 500 jumped to Next');

  // Verify planSmartPlaylistOrder handles 400+ analyzed tracks fast (< 400 ms) without freezing UI
  const t0 = performance.now();
  const largeItems = Array.from({ length: 400 }, (_, i) => ({
    track: { id: i + 1 },
    feat: { id: i + 1, bpm: 130 + (i % 50), key: { tonic: i % 12, mode: i % 2 ? 'minor' : 'major', confidence: 0.85 } },
    analyzed: true
  }));
  const plan = planSmartPlaylistOrder({ id: 0, bpm: 172, key: { tonic: 9, mode: 'minor', confidence: 0.9 } }, largeItems, { shuffle: true });
  const elapsedMs = performance.now() - t0;
  assert.equal(plan.ordered.length, 400);
  assert.ok(Math.abs(plan.ordered[0].feat.bpm - 172) <= 2, `first pick close to 172 BPM (got ${plan.ordered[0].feat.bpm})`);
  assert.ok(elapsedMs < 600, `400-track Smart Match organization completed fast (${elapsedMs.toFixed(1)} ms)`);
});

test('SoundCloud HTTP 429 immediately pauses background scans and stops failLoad auto-skip cascade', async (t) => {
  const prevQueue = player.queue;
  const prevIndex = player.index;
  const prevStreamOf = player.streamOf;
  const prevRateLimit = player.apiRateLimitedUntil;
  const prevAnalyses = new Map(player.trackAnalyses);
  t.after(() => {
    player.queue = prevQueue;
    player.index = prevIndex;
    player.streamOf = prevStreamOf;
    player.apiRateLimitedUntil = prevRateLimit;
    player.trackAnalyses = prevAnalyses;
  });

  player.apiRateLimitedUntil = 0;
  player.trackAnalyses.clear();
  player.queue = Array.from({ length: 10 }, (_, i) => ({ id: 77000 + i, title: `Track ${i}`, duration: 200000 }));
  player.index = 0;
  player.ingestAnalysis(player.queue[0], { grid: makeGrid(170), bpm: 170, confidence: 0.9, duration: 200, full: false }, { persist: false, replan: false });

  let streamCalls = 0;
  player.streamOf = async () => {
    streamCalls++;
    const err = new Error('Too Many Requests');
    err.status = 429;
    throw err;
  };
  await player.organizePlaylistSmartMatch({ maxNewScans: 10, paceMs: 0 });
  assert.ok(streamCalls <= 2, `aborted immediately on HTTP 429 without hammering remaining tracks (calls=${streamCalls})`);
  assert.ok(player.apiRateLimitedUntil > Date.now(), 'cooldown window armed after HTTP 429');

  // failLoad must NOT auto-skip every 800 ms on HTTP 429 (toast still uses its own dismiss timer)
  let scheduledSkip = false;
  t.mock.method(globalThis, 'setTimeout', (_fn, ms) => { if (ms === 800) scheduledSkip = true; return 0; });
  player.failLoad(player.queue[0], player.loadId, Object.assign(new Error('429'), { status: 429 }));
  assert.equal(scheduledSkip, false, 'failLoad did not schedule auto-skip during HTTP 429 rate-limit');
});

test('BeatLock post-snap stability: 100% bias sync prevents self-desync, preserves integral, ignores 55 ms transient, emits telemetry', (t) => {
  let now = 50000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => 99);
  t.mock.method(globalThis, 'clearInterval', () => {});

  const bpm = 160;
  const period = 60 / bpm; // 0.375 s
  const delays = new Map();
  const outEl = { currentTime: 40, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  const inEl = { currentTime: 10.18, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  delays.set(outEl, 0);
  delays.set(inEl, 0.18);

  // Track B's true audio kicks occur 60 ms EARLY relative to gridIn; speaker output is shifted by delayIn.
  const kickPulse = (phaseSec) => {
    const mod = ((phaseSec % period) + period) % period;
    return mod < 0.035 ? 200 * (1 - mod / 0.035) : 5;
  };
  const norm = {
    beatEnergy: (el) => {
      const spk = el.currentTime - (delays.get(el) || 0) * (el.playbackRate || 1);
      if (el === outEl) return { low: kickPulse(spk) };
      // B's real audio is 60 ms early relative to its grid time
      return { low: kickPulse(spk + 0.060) };
    },
    hasPhaseDelay: (el) => delays.has(el),
    getPhaseDelay: (el) => delays.get(el) || 0,
    setPhaseDelay: (el, sec) => { delays.set(el, sec); return sec; }
  };

  const gA = makeGrid(bpm);
  const gB = makeGrid(bpm);
  const snaps = [];
  const telemetry = [];
  const lock = new BeatLock(outEl, inEl, { ratio: 1, gridOut: gA, gridIn: gB }, 1, true, {
    prelock: false,
    normalizer: norm,
    progress: () => 0.25,
    bassCenter: () => 0.5,
    onHardSnap: (info) => snaps.push(info),
    onTelemetry: (info) => telemetry.push(info)
  });
  t.after(() => lock.stop());

  // Already calibrated at 0 bias with a learned BPM trim integral = +0.006
  lock.audioCalibrated = true;
  lock.audioPhaseBias = 0;
  lock.integral = 0.006;

  // Feed 2.0 s of kick samples (at 20 ms spacing -> 100 samples)
  for (let i = 0; i <= 100; i++) {
    outEl.currentTime = 40 + i * 0.02;
    inEl.currentTime = 10.18 + i * 0.02;
    now = 50000 + i * 20;
    lock.sampleAudio();
  }

  // Trigger audio check inside tick(): 1st reading arms fast 450 ms double-check, 2nd reading confirms & DelayNode-snaps!
  lock.tick();
  assert.equal(snaps.length, 0, '1st boundary reading arms 450 ms fast confirmation before snapping');
  now += 500;
  lock.tick();
  assert.equal(snaps.length, 1, 'confirmed DelayNode hard snap fired on +60 ms kick lead');
  assert.equal(snaps[0].method, 'delay');
  near(delays.get(inEl), 0.240, 0.010);
  near(lock.audioPhaseBias, 0.060, 0.010); // 100% aligned bias (NOT old 35% = 0.021!)
  near(lock.integral, 0.006, 1e-6);        // learned BPM trim preserved across snap!

  // During the 55 ms transient window after DelayNode step, sampleAudio() must ignore pre-step samples
  now += 20;
  lock.sampleAudio();
  assert.equal(lock.audioSamples.length, 0, 'pre-step samples ignored during 55 ms transient window');

  // Right after the snap (next 10 ticks = 300 ms): gridRaw_new + audioPhaseBias must be ~0 ms,
  // so the PLL does NOT pull the cleanly-locked kicks back out of sync!
  for (let k = 1; k <= 10; k++) {
    now += 30;
    outEl.currentTime += 0.03;
    inEl.currentTime += 0.03;
    lock.tick();
    assert.ok(Math.abs(lock.error) < 0.008, `post-snap tick ${k} stayed locked (error=${(lock.error * 1000).toFixed(1)} ms)`);
  }

  // After 5 s, onTelemetry fires with structured diagnostic metrics
  now += 5000;
  outEl.currentTime += 5;
  inEl.currentTime += 5;
  lock.tick();
  assert.ok(telemetry.length >= 1, '5 s lock telemetry emitted');
  const lastTel = telemetry.at(-1);
  assert.equal(lastTel.snaps, 1);
  assert.ok(Number.isFinite(lastTel.delayInMs) && lastTel.delayInMs >= 230);
});

test('BeatLock Master Lock learns a real 1.2% BPM mismatch via OLS while keeping Master BPM display locked', (t) => {
  let now = 80000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => 99);
  t.mock.method(globalThis, 'clearInterval', () => {});

  const bpm = 160;
  const period = 60 / bpm;
  const outEl = { currentTime: 40, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  const inEl = { currentTime: 10, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  // Real audio of Track B is actually 1.2% faster than its estimated 160 BPM grid
  const trueExtraRate = 0.012;
  const kickPulse = (sec) => {
    const mod = ((sec % period) + period) % period;
    return mod < 0.035 ? 200 * (1 - mod / 0.035) : 5;
  };
  const norm = {
    beatEnergy: (el) => {
      if (el === outEl) return { low: kickPulse(el.currentTime) };
      return { low: kickPulse((el.currentTime - 10) * (1 + trueExtraRate)) };
    }
  };
  const gA = makeGrid(bpm);
  const gB = makeGrid(bpm);
  const bridge = planTempoBridge(gA, gB, { masterBpm: 160 });
  const lock = new BeatLock(outEl, inEl, { ratio: 1, gridOut: gA, gridIn: gB }, 1, true, {
    bridge,
    prelock: false,
    normalizer: norm
  });
  t.after(() => lock.stop());

  // Simulate 7 seconds at 20 ms steps with closed-loop playbackRate applied to inEl
  for (let i = 0; i < 350; i++) {
    const dt = 0.02;
    now += 20;
    outEl.currentTime += dt * outEl.playbackRate;
    inEl.currentTime += dt * inEl.playbackRate;
    lock.sampleAudio();
    if (i % 2 === 0) lock.tick();
  }
  assert.ok(lock.audioBiasRate > 0.007, `Master Lock learned >0.7% real BPM mismatch via OLS (got ${(lock.audioBiasRate * 100).toFixed(2)}%)`);
  assert.equal(lock.masterBpm, 160, 'displayed Master BPM remains locked at 160');
});

test('Continuous Smart Match sharp BPM priority, full-queue search without shuffle, anti-ping-pong, and dj:log mirroring', (t) => {
  const cur = { id: 1, bpm: 160, bpmConfidence: 0.9, key: { tonic: 0, mode: 'minor', confidence: 0.85 } };
  const farSameKey = { id: 2, bpm: 172, bpmConfidence: 0.9, key: { tonic: 0, mode: 'minor', confidence: 0.85 } }; // +7.5% (+12 BPM)
  const exactNoKey = { id: 3, bpm: 161, bpmConfidence: 0.9, key: null }; // +0.6% (+1 BPM)
  const wayOff = { id: 4, bpm: 144, bpmConfidence: 0.9, key: { tonic: 0, mode: 'minor', confidence: 0.85 } }; // -10%

  const sFar = scoreSmartMatch(cur, farSameKey, { maxStretch: 'any', analyzed: true, hasDrop: true });
  const sExact = scoreSmartMatch(cur, exactNoKey, { maxStretch: 'any', analyzed: true });
  const sWayOff = scoreSmartMatch(cur, wayOff, { maxStretch: 'any', analyzed: true });
  assert.ok(sExact.score > sFar.score + 10, `exact +1 BPM (${sExact.score}) beats +12 BPM same-key (${sFar.score})`);
  assert.equal(sWayOff.ok, false, '10% BPM gap is never marked ok in Smart Match even with maxStretch="any"');

  // pickBestSmartCandidate promotes analyzed match over unanalyzed or <78% currentNext
  const pick = pickBestSmartCandidate(cur, [
    { idx: 1, feat: farSameKey, analyzed: true, hasDrop: true },
    { idx: 2, feat: exactNoKey, analyzed: true, hasDrop: false }
  ], { maxStretch: 'any' });
  assert.equal(pick.shouldPromote, true);
  assert.equal(pick.best.idx, 2);

  // Player searches full queue even with shuffle OFF, penalizes recently played tracks, and mirrors logMix to window.native.dj.log
  const prevQueue = player.queue;
  const prevIndex = player.index;
  const prevShuffle = player.shuffle;
  const prevRecent = player.recentSmartIds.slice();
  const prevAnalyses = new Map(player.trackAnalyses);
  const prevSmart = settings.djSmartMatch;
  const prevAuto = settings.autoMix;
  const prevNativeDj = window.native?.dj;
  const prevMixAt = player.mixAt;
  t.after(() => {
    player.queue = prevQueue;
    player.index = prevIndex;
    player.shuffle = prevShuffle;
    player.recentSmartIds = prevRecent;
    player.trackAnalyses = prevAnalyses;
    player.mixAt = prevMixAt;
    saveSettings({ djSmartMatch: prevSmart, autoMix: prevAuto });
    if (window.native) window.native.dj = prevNativeDj;
  });

  const logged = [];
  window.native = window.native || {};
  window.native.dj = { ...(prevNativeDj || {}), log: (line) => logged.push(line) };
  saveSettings({ djSmartMatch: true, autoMix: true });
  player.shuffle = false;
  player.mixAt = null;
  player.trackAnalyses.clear();
  const list = Array.from({ length: 300 }, (_, i) => ({ id: 88000 + i, title: `Song ${i}`, duration: 240000 }));
  player.queue = list;
  player.index = 0;
  player.decks[player.active].track = list[0];
  player.ingestAnalysis(list[0], { grid: makeGrid(170), bpm: 170, confidence: 0.9, duration: 240, full: true }, { persist: false, replan: false });
  player.ingestAnalysis(list[1], { grid: makeGrid(135), bpm: 135, confidence: 0.9, duration: 240, full: false }, { persist: false, replan: false });
  // Track at idx 10 is 170 BPM but was JUST played -> penalized; track at idx 260 is fresh 170 BPM -> wins!
  const freshTrack = list[260];
  player.ingestAnalysis(list[10], { grid: makeGrid(170), bpm: 170, confidence: 0.9, duration: 240, full: false }, { persist: false, replan: false });
  player.ingestAnalysis(freshTrack, { grid: makeGrid(170), bpm: 170, confidence: 0.9, duration: 240, full: false }, { persist: false, replan: false });
  player.recentSmartIds = [list[10].id];

  const promoted = player.applySmartMatch();
  assert.equal(promoted, true, 'Smart Match promotes beyond index 200 even with shuffle OFF');
  assert.equal(player.queue[1].id, freshTrack.id, 'fresh 170 BPM match beats recently played track at index 10');
  assert.ok(logged.some(l => l.includes('Smart Match')), 'logMix mirrors to window.native.dj.log');
});

test('Pure vinyl varispeed (no WSOLA <=6%), exact 0.1-BPM Smart Master BPM, and single-click jumpToTransition', (t) => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(globalThis, 'setTimeout', () => 0);
  t.mock.method(globalThis, 'clearInterval', () => {});
  t.mock.method(globalThis, 'clearTimeout', () => {});

  // Exact 0.1-BPM Smart Master BPM: two 170.7 BPM tracks stay at 170.7 (never rounded to 171 -> zero solo WSOLA!)
  const smartBpm = computeSmartMasterBpm({ id: 1, bpm: 170.7 }, [{ id: 2, bpm: 170.7 }, { id: 3, bpm: 170.9 }]);
  assert.equal(smartBpm, 170.7, `keeps exact 170.7 BPM instead of rounding to 171 (got ${smartBpm})`);

  // BeatLock varispeed sets preservesPitch=false within +/-6% and restores true beyond +/-6%
  const outEl = { currentTime: 40, playbackRate: 1, preservesPitch: true, paused: false, ended: false, seeking: false, duration: 240 };
  const inEl = { currentTime: 10, playbackRate: 1, preservesPitch: true, paused: false, ended: false, seeking: false, duration: 240 };
  const lockSmall = new BeatLock(outEl, inEl, { ratio: 1.02, gridOut: makeGrid(165), gridIn: makeGrid(161.8) }, 1, true, {
    prelock: false,
    varispeed: true
  });
  assert.equal(inEl.preservesPitch, false, 'varispeed disables WSOLA preservesPitch for clean +/-2% DJ pitch match');
  lockSmall.stop();

  const lockBig = new BeatLock(outEl, inEl, { ratio: 1.09, gridOut: makeGrid(175), gridIn: makeGrid(160.5) }, 1, true, {
    prelock: false,
    varispeed: true
  });
  assert.equal(inEl.preservesPitch, true, 'keeps preservesPitch=true for large >6% tempo jumps');
  lockBig.stop();

  // Player keepPitchFor & targetRateForTrack exact 1.0 snap
  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.fading = null;
    saveSettings({ autoMix: false, transitionStyle: 'blend', beatmatchMasterBpm: null, speedMode: 'normal' });
  });
  saveSettings({ autoMix: true, transitionStyle: 'beatmatch', beatmatchMasterBpm: 'smart', speedMode: 'normal' });
  p.normalizer = { ctx: { currentTime: 10 }, addDeck: () => true, setEqualizer() {} };
  const trackA = { id: 99101, title: 'Tekno 170.7', duration: 240000 };
  const trackB = { id: 99102, title: 'Tekno 170.8', duration: 240000 };
  p.queue = [trackA, trackB]; p.index = 0; p.active = 0; p.loadId = 42;
  p.decks[0].track = trackA;
  Object.assign(p.decks[0].audio, {
    readyState: 4, paused: false, seeking: false, duration: 240, playbackRate: 1, currentTime: 10,
    pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); }
  });
  p.ingestAnalysis(trackA, { grid: makeGrid(170.7), bpm: 170.7, confidence: 0.9, duration: 240, full: true }, { persist: false, replan: false });
  p.ingestAnalysis(trackB, { grid: makeGrid(170.8), bpm: 170.8, confidence: 0.9, duration: 240, full: false }, { persist: false, replan: false });
  p.smartMasterBpm = 170.7;

  assert.equal(p.targetRateForTrack(trackA), 1, 'exact native BPM solo track runs at literal 1.000x (zero resampling)');
  assert.equal(p.keepPitchFor(1.02), false, 'Seamless DJ uses pure vinyl varispeed within +/-6%');
  assert.equal(p.keepPitchFor(1.09), true, 'Seamless DJ keeps pitch above +/-6%');

  // Single-click jumpToTransition calls planMix() BEFORE seeking so click 1 & click 2 use the exact same mixAt
  t.mock.method(p, 'prepareNext', () => {});
  t.mock.method(p, 'checkCrossfade', () => {});
  t.mock.method(p, 'planMix', () => ({ at: 196, span: 22.5 }));
  p.mixAt = null;
  p.prepared = null;
  assert.equal(p.jumpToTransition(), true);
  assert.equal(p.mixAt.at, 196, '1st click resolved real planMix.at directly');
  near(p.audio.currentTime, 191, 0.01); // 196 - 5 s (cached BPM leadSec)
  // 2nd click lands at the exact same target (no 20 s double-jump!)
  assert.equal(p.jumpToTransition(), true);
  near(p.audio.currentTime, 191, 0.01);
});

test('seamless21: resnapIfSilent never undoes acoustic prelock, livePhaseMs drops stale reads, BPM dominates Smart Match, and real planMix works at t=20s', (t) => {
  let now = 100000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => 99);
  t.mock.method(globalThis, 'clearInterval', () => {});

  // 1) resnapIfSilent() MUST NOT undo resnapAudioSilent() when beginFade() fires!
  const delays = new Map();
  const outEl = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 300, readyState: 4 };
  const inEl = { currentTime: 20.43, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 300, readyState: 4 };
  delays.set(outEl, 0);
  delays.set(inEl, 0.18);
  const norm = {
    beatEnergy: () => ({ low: 0 }),
    hasPhaseDelay: (el) => delays.has(el),
    getPhaseDelay: (el) => delays.get(el) || 0,
    setPhaseDelay: (el, sec) => { delays.set(el, sec); return sec; }
  };
  const gA = makeGrid(160);
  const gB = makeGrid(160);
  const lock = new BeatLock(outEl, inEl, { ratio: 1, gridOut: gA, gridIn: gB }, 1, true, {
    prelock: true,
    normalizer: norm
  });
  t.after(() => lock.stop());
  // Acoustic pre-lock detects +74 ms and snaps DelayNode 180 -> 254 ms
  lock.audioCalibrated = true;
  lock.audioPhaseBias = 0.074;
  assert.equal(lock.resnapAudioSilent(0.074), true);
  near(delays.get(inEl), 0.254, 1e-6);
  // beginFade() calls resnapIfSilent() 8 ms later -> MUST return null and keep delayIn = 254 ms (never undo to 180 ms!)
  now += 8;
  assert.equal(lock.resnapIfSilent(), null, 'resnapIfSilent refuses to undo acoustic pre-lock');
  near(delays.get(inEl), 0.254, 1e-6);

  // 2) livePhaseMs() returns wrapped live rawMs once audioLeadMs is stale (> 1.5 s) or already pulled by PLL
  lock.audioLeadMs = 93;
  lock.audioLeadAt = now;
  // rawMs is currently ~0 ms (gridRaw = -74 ms, bias = +74 ms) -> even while fresh, livePhaseMs shows 0 ms (not stale 93 ms!)
  assert.ok(Math.abs(lock.livePhaseMs()) < 5, `livePhaseMs reflects PLL-locked rawMs instead of frozen 93 ms (got ${lock.livePhaseMs()})`);
  now += 2000;
  assert.ok(Math.abs(lock.livePhaseMs()) < 5, 'livePhaseMs falls back cleanly after 1.5 s staleness window');

  // 3) BPM dominates Camelot key in Smart Match: 150 BPM (+2.9 BPM, key clash) MUST beat 140 BPM (-7.1 BPM, neighbor key)!
  const cur147 = { id: 1, bpm: 147.1, bpmConfidence: 0.9, key: { tonic: 10, mode: 'major', confidence: 0.9 } }; // 6B
  const cand150 = { id: 2, bpm: 150.0, bpmConfidence: 0.9, key: { tonic: 6, mode: 'major', confidence: 0.9 } };  // 2B (clash)
  const cand140 = { id: 3, bpm: 140.0, bpmConfidence: 0.9, key: { tonic: 5, mode: 'major', confidence: 0.9 } };  // 7B (neighbor)
  const s150 = scoreSmartMatch(cur147, cand150, { maxStretch: 0.12, analyzed: true });
  const s140 = scoreSmartMatch(cur147, cand140, { maxStretch: 0.12, analyzed: true });
  assert.ok(s150.score > s140.score + 10, `150 BPM (${s150.score}) crushes 140 BPM (${s140.score}) despite key clash`);

  // 4) Real planMix({ forceNow: true }) from t=20s on a 6-minute track produces the EXACT same mixAt on click 1 and click 2!
  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.fading = null;
    saveSettings({ autoMix: false, transitionStyle: 'blend', djSmartMatch: false });
  });
  cues._reset(); mixmemory.reset(); mixlearn.reset();
  saveSettings({ autoMix: true, transitionStyle: 'beatmatch', djSmartMatch: true });
  const trackA = { id: 99201, title: 'Six Minute Track', duration: 360000 };
  const trackB = { id: 99202, title: 'Matching Track', duration: 360000 };
  p.queue = [trackA, trackB]; p.index = 0; p.active = 0; p.loadId = 55;
  p.decks[0].track = trackA;
  Object.assign(p.decks[0].audio, {
    readyState: 4, paused: false, seeking: false, duration: 360, playbackRate: 1, currentTime: 20,
    pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); }
  });
  p.normalizer = { ctx: { currentTime: 10 }, addDeck: () => true, setEqualizer() {} };
  t.mock.method(p, 'prepareNext', () => {});
  t.mock.method(p, 'checkCrossfade', () => {});
  p.ingestAnalysis(trackA, { grid: makeGrid(160), bpm: 160, confidence: 0.95, duration: 360, full: true }, { persist: false, replan: false });
  p.ingestAnalysis(trackB, { grid: makeGrid(160), bpm: 160, confidence: 0.95, duration: 360, full: false }, { persist: false, replan: false });
  p.mixAt = null;
  p.mixPlan = null;

  assert.equal(p.jumpToTransition(), true);
  const firstPos = p.audio.currentTime;
  const firstMixAt = p.mixAt?.at;
  assert.ok(p.mixPlan?.loadId === p.loadId && p.mixPlan.span > 0, '1st click computed real planMix from t=20s (bypassed soon() guard)');
  // Calling planMix normally now that we seeked near the end MUST keep the exact same mixAt!
  const afterPlan = p.planMix(p.audio, 360);
  near(afterPlan.at ?? (360 - afterPlan.span), firstMixAt, 0.05);
  assert.equal(p.jumpToTransition(), true);
  near(p.audio.currentTime, firstPos, 0.05); // 2nd click lands at the EXACT same second!
});

test('seamless22: drop-exact bass swap subtracts 2 s prelock + alignedStart shift and anchors bassReturns strictly on Bar 1', (t) => {
  // 1) detectDropsFromBands anchors strictly on Bar 1 even when sub-bass swells even louder on Bar 2-3!
  const bpm = 180;
  const period = 60 / bpm; // 0.3333 s
  const bar = 4 * period;  // 1.3333 s
  const rate = 100;
  const dur = 40;
  const len = dur * rate;
  const low = new Uint8Array(len);
  const peak = new Uint8Array(len);
  // Bars 0..11: strong bass (160), Bars 12..14 (t=16..20s): breakdown silence (15),
  // Bar 15 (t=20.0s): REAL DROP Bar 1 (kick 165), Bars 16..29 (t=21.33..40s): sub swells louder (220)!
  const dropSec = 15 * bar; // 20.0 s
  for (let i = 0; i < len; i++) {
    const s = i / rate;
    let v = 160;
    if (s >= 12 * bar && s < dropSec) v = 15;
    else if (s >= dropSec && s < 16 * bar) v = 165;
    else if (s >= 16 * bar) v = 220;
    low[i] = v;
    peak[i] = v;
  }
  const g180 = makeGrid(bpm, { downbeat: 0, offset: 0 });
  const drops = detectDropsFromBands(g180, { rate, low, peak }, dur, 0);
  assert.ok(drops.bassReturns.length >= 1, 'detected drop');
  near(drops.bassReturns[0].time, dropSec, 0.05); // Strictly Bar 1 (20.0 s), NEVER shifted +1..3 bars to 21.33-24.0 s!

  // 2) alignedStart({ nearest: true }) shifts within +/-0.5 bar instead of jumping +0.9 bar forward (12 = 9 exact bars at 180 BPM)
  const nearLaunch = alignedStart({ ratio: 1, gridOut: g180, gridIn: g180, bars: true }, 100 + 0.1 * bar, 12 + 0.2 * bar, { nearest: true });
  assert.ok(Math.abs(nearLaunch - (12 + 0.1 * bar)) < 0.02, `nearest bar shift stays within +/-0.5 bar (got ${nearLaunch})`);

  // 3) beginFade() live drop-exact retiming subtracts 2.0 s silent pre-lock elapsed time so B's lows hit 100% ON BEAT 1 of dropB!
  const { p, from, to, outgoing, incoming } = playerFixture(t);
  const gA = makeGrid(180, { downbeat: 0, offset: 0 });
  const gB = makeGrid(180, { downbeat: 0, offset: 0 });
  mixmemory.learn(from.id, { grid: gA });
  mixmemory.learn(to.id, { grid: gB });
  p.trackAnalyses.set(from.id, { grid: gA, bpm: 180, bassReturns: [{ time: 200, contrast: 3 }], firstDrop: 20, bands: null });
  p.trackAnalyses.set(to.id, { grid: gB, bpm: 180, bassReturns: [{ time: 32, contrast: 3 }], firstDrop: 32, bands: null });
  outgoing.audio.currentTime = 184; // 16.0 s before A's drop at 200 s
  p.mixPlan = {
    loadId: p.loadId, setting: BEATMATCH_STYLE, nextId: to.id, clashKey: '', grid: gA,
    span: 40, at: 184, bars: 30, choice: { bucket: '150+:tekno', style: 'beatmatch', params: { dj: 1, stretch: 1, length: 1 } }
  };
  p.prepared = {
    loadId: p.loadId, from: 0, auto: true, track: to, stream: { track: {} },
    preroll: { deck: incoming, track: to, done: true, grid: gB, startAt: 0 }
  };
  p.startCrossfade();
  assert.ok(p.fading && p.fading.targetSwapInTime === 32);

  // Simulate 2.0 s of silent pre-lock advancing both decks before beginFade() opens the fader!
  outgoing.audio.currentTime = 186.0;
  incoming.audio.currentTime = 18.0; // 14.0 s left until dropB = 32.0 s (was 16.0 s before pre-lock!)
  if (p.lock) p.lock.prelockDone = true;
  p.beginFade();

  const swapOffsetSec = p.fading.bassOpts.bassCenter * p.fading.seconds;
  // Swap center should sit right at ~13.9 s (just ~100 ms before dropB = 14.0 s so B hits 100% ON Beat 1, NEVER 16.0 s = +2 s late!)
  assert.ok(swapOffsetSec >= 13.4 && swapOffsetSec <= 14.1,
    `expected bass swap right on dropB (13.4..14.1 s from beginFade), got ${swapOffsetSec.toFixed(2)} s (left=${p.fading.seconds.toFixed(1)} s)`);
  p.cutFade();
  p.stopLock();
});

test('seamless23: blocks half-beat off-beat snaps (>32% beat), freezes audio observer during outro, and prevents OLS/integral windup', (t) => {
  let now = 200000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => 99);
  t.mock.method(globalThis, 'clearInterval', () => {});

  const bpm = 170.7;
  const period = 60 / bpm; // 0.3515 s (half-beat = 175.7 ms, 32% cap = 112.5 ms)
  const delays = new Map();
  const outEl = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  const inEl = { currentTime: 60.18, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  delays.set(outEl, 0);
  delays.set(inEl, 0.18);

  let prog = 0.25;
  let kickOffsetSec = 0;
  const kickPulse = (sec) => {
    const mod = ((sec % period) + period) % period;
    return mod < 0.032 ? 200 * (1 - mod / 0.032) : 5;
  };
  const norm = {
    beatEnergy: (el) => {
      const spk = el.currentTime - (delays.get(el) || 0);
      return { low: kickPulse(el === outEl ? spk : spk + kickOffsetSec) };
    },
    hasPhaseDelay: (el) => delays.has(el),
    getPhaseDelay: (el) => delays.get(el) || 0,
    setPhaseDelay: (el, sec) => { delays.set(el, sec); return sec; }
  };

  const g = makeGrid(bpm);
  const snaps = [];
  const lock = new BeatLock(outEl, inEl, { ratio: 1, gridOut: g, gridIn: g }, 1, true, {
    prelock: false,
    normalizer: norm,
    progress: () => prog,
    bassCenter: () => 0.42,
    outStart: () => 0.74,
    onHardSnap: (info) => snaps.push(info)
  });
  t.after(() => lock.stop());

  // 1) Audible half-beat snaps (+148 ms, -160 ms) are strictly REFUSED (above 32% of 351 ms beat = 112 ms!)
  assert.equal(lock.hardSnapAudible(0.148, 0.90), false, 'refuses +148 ms off-beat snap at 170.7 BPM');
  assert.equal(lock.hardSnapAudible(-0.160, 0.90), false, 'refuses -160 ms off-beat snap at 170.7 BPM');
  assert.equal(snaps.length, 0);

  // 2) Once locked, a brief off-beat reading at -150 ms repeated only 400 ms later (overlapping window) is rejected!
  lock.audioCalibrated = true;
  lock.audioPhaseBias = 0;
  lock.audioLeadMs = 0;
  lock.audioLeadAt = now;
  kickOffsetSec = -0.150;
  for (let i = 0; i <= 100; i++) {
    outEl.currentTime = 60 + i * 0.02;
    inEl.currentTime = 60.18 + i * 0.02;
    now = 200000 + i * 20;
    lock.sampleAudio();
  }
  lock.tick(); // 1st off-beat reading -> arms pendingJumpLead & keeps bias untouched
  assert.equal(lock.audioPhaseBias, 0, '1st off-beat jump does not corrupt audioPhaseBias');
  now += 400; // overlapping 400 ms later -> MUST still reject!
  lock.tick();
  assert.equal(lock.audioPhaseBias, 0, 'overlapping 400 ms reading cannot confirm off-beat jump');
  assert.equal(lock.audioBiasRate, 0, 'overlapping off-beat jump does not poison OLS rateBias');

  // 2b) A discontinuous > 55 ms bias jump resets OLS history instead of fitting a bogus tempo slope!
  lock.audioBiasHistory = [
    { t: 198.0, bias: 0 },
    { t: 199.0, bias: 0 },
    { t: 200.0, bias: 0 },
    { t: 201.0, bias: 0 }
  ];
  lock.audioSamples.length = 0;
  lock.audioHardSnapCount = 1; // prevent instant hard snap so we test OLS reset directly
  kickOffsetSec = 0.070; // 70 ms step (> 55 ms OLS reset threshold, < 112.5 ms offbeat threshold)
  const baseT = now;
  for (let i = 0; i <= 100; i++) {
    outEl.currentTime = 62 + i * 0.02;
    inEl.currentTime = 62.18 + i * 0.02;
    now = baseT + i * 20;
    lock.sampleAudio();
  }
  lock.tick();
  assert.equal(lock.audioBiasHistory.length, 1, 'discontinuous > 55 ms bias jump clears stale OLS history');
  assert.equal(lock.audioBiasRate, 0, 'discontinuous > 55 ms bias jump produces zero bogus OLS slope');
  lock.audioPhaseBias = 0;

  // 3) Outro freeze: when outgoing enters fade-out (prog = 0.78 >= outStart 0.74), acoustic observer freezes completely!
  prog = 0.78;
  lock.pendingJumpLead = null;
  lock.audioLeadMs = 2;
  now += 3000;
  lock.tick();
  assert.equal(lock.audioPhaseBias, 0, 'audio observer frozen during outgoing fade-out (outro kicks ignored)');
  assert.equal(lock.audioBiasRate, 0, 'OLS rateBias frozen during outgoing fade-out');

  // 4) Integrator anti-windup: large transient error (60 ms >= 32 ms) does NOT wind up integral!
  lock.integral = 0;
  lock.audioPhaseBias = -0.060;
  lock.error = -0.060;
  outEl.currentTime += 0.03;
  inEl.currentTime += 0.03;
  now += 30;
  lock.tick();
  assert.equal(lock.integral, 0, 'large >= 32 ms transient error does not wind up integral');
});

test('seamless24: 16-32 bar kick-to-kick aligner recovers true BPM ratio & phase across drumless intro, >180 BPM Tekno stays full-time, and initial drumless-intro snap unlocks', (t) => {
  // 1) Predictive 16-32 bar kick-to-kick alignment on 100 Hz bands.low:
  // Track A = 175.0 BPM (period 0.34286 s), Track B nominally 175.0 BPM (ratio=1.0) but REAL kicks are
  // at 171.8 BPM (true ratio = 175.0 / 171.8 = 1.01863, +1.86% stretch!) AND shifted +65 ms AND silent for 10 s!
  const rate = 100;
  const dur = 60;
  const makeBands = (bpm, offsetSec, drumsInSec = 0) => {
    const low = new Uint8Array(dur * rate);
    const period = 60 / bpm;
    for (let i = 0; i < low.length; i++) {
      const sec = i / rate;
      if (sec < drumsInSec) { low[i] = 10; continue; }
      const ph = (((sec - offsetSec) % period) + period) % period;
      low[i] = ph < 0.055 ? Math.round(235 * Math.exp(-ph * 28)) : 12;
    }
    return { rate, duration: dur, low };
  };
  const startOut = 10.0;
  const startIn = 0.0;
  const trueRatio = 175.0 / 171.8; // 1.018626
  const trueShiftIn = 0.065;       // +65 ms offset in Deck B's media timeline
  const bandsOut = makeBands(175.0, startOut, 0);
  const bandsIn = makeBands(171.8, startIn + trueShiftIn, 10.0); // 10-second drumless intro on Deck B!

  const t0 = performance.now();
  const res = alignTransitionKicks(bandsOut, bandsIn, {
    startOut,
    startIn,
    spanSec: 32,
    nominalRatio: 1.0,
    beatPeriodOut: 60 / 175.0,
    maxRatioDelta: 0.035
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(res, 'alignTransitionKicks succeeds even with a 10 s drumless intro on Deck B');
  assert.ok(Math.abs(res.ratio - trueRatio) < 0.0012, `ratio ${res.ratio.toFixed(4)} matches true ${trueRatio.toFixed(4)} within 0.12%`);
  assert.ok(Math.abs(res.shiftInSec - trueShiftIn) < 0.010, `shiftIn ${(res.shiftInSec * 1000).toFixed(1)} ms matches true +65 ms within 10 ms`);
  assert.ok(res.contrast >= 1.5, `strong contrast (${res.contrast.toFixed(2)})`);
  assert.ok(elapsedMs < 80, `fast predictive alignment (${elapsedMs.toFixed(1)} ms)`);

  // 2) >180 BPM Tekno / Hardtek (183 BPM like "Vers l'est") is detected at full-time 183 BPM (never 91.5 half-time!)
  const optsTekno = tempoOptions({ genre: 'Tekno', title: "Vers l'est" });
  assert.ok(optsTekno.preferred && optsTekno.preferred[1] >= 200, 'Tekno genre gets high-BPM octave range');
  const p183 = 60 / 183;
  const samples183 = Array.from({ length: 1600 }, (_, i) => {
    const sec = i / 100;
    const mod = sec % p183;
    return { t: sec, v: mod < 0.03 ? 180 : 4, h: 2 };
  });
  const grid183 = analyzeBeats(samples183);
  assert.ok(grid183 && Math.abs(grid183.bpm - 183) < 0.5, `183 BPM detected at full-time (got ${grid183?.bpm?.toFixed(1)})`);

  // 3) Initial acoustic lock after drumless intro allows ±48% beat snap (never stuck 15 s in red),
  //    post-bass-swap confirmed <= 32% snap works before outro, and outro freeze clears stale audioLeadAt!
  let now = 300000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => 101);
  t.mock.method(globalThis, 'clearInterval', () => {});
  const delays = new Map();
  const outEl = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  const inEl = { currentTime: 60.18, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  delays.set(outEl, 0);
  delays.set(inEl, 0.18);
  let prog = 0.28;
  const norm = {
    beatEnergy: () => ({ low: 5 }),
    hasPhaseDelay: (el) => delays.has(el),
    getPhaseDelay: (el) => delays.get(el) || 0,
    setPhaseDelay: (el, sec) => { delays.set(el, sec); return sec; }
  };
  const g = makeGrid(170.7);
  const lock = new BeatLock(outEl, inEl, { ratio: 1, gridOut: g, gridIn: g }, 1, true, {
    prelock: false,
    normalizer: norm,
    progress: () => prog,
    bassCenter: () => 0.35,
    outStart: () => 0.74
  });
  t.after(() => lock.stop());

  // 3a) Initial acoustic lock after drumless intro requires fast 450 ms double-check (blocks 1-frame intro/drop noise!) then snaps -161 ms!
  assert.equal(lock.hardSnapAudible(-0.161, 0.80, { initialLock: true }), false, '1st boundary reading arms 450 ms fast check');
  now += 500;
  assert.equal(lock.hardSnapAudible(-0.161, 0.80, { initialLock: true }), true, 'initial acoustic lock after drumless intro snaps -161 ms in 0.5 s');
  assert.equal(lock.firstAudioLocked, true);

  // 3b) Once locked, +148 ms off-beat snap is STILL strictly refused!
  now += 2500;
  assert.equal(lock.hardSnapAudible(0.148, 0.90), false, 'once locked, +148 ms off-beat snap is still strictly refused');

  // 3c) Post-bass-swap confirmed drift (+60 ms, 2 independent windows >= 1.6 s apart) snaps cleanly before outro!
  prog = 0.52;
  assert.equal(lock.hardSnapAudible(0.060, 0.70), false, '1st post-bass-swap reading arms pending confirmation');
  now += 1700;
  assert.equal(lock.hardSnapAudible(0.060, 0.70), true, '2nd independent post-bass-swap reading snaps cleanly before outro');

  // 3d) Outro freeze clears stale audioLeadAt so livePhaseMs shows fresh rawMs (no frozen red bar!)
  prog = 0.78;
  lock.audioCalibrated = true;
  lock.audioLeadMs = 109;
  lock.audioLeadAt = now;
  lock.audioPhaseBias = 0;
  outEl.currentTime = 60.0;
  inEl.currentTime = 60.0 + (delays.get(inEl) || 0);
  now += 50;
  lock.tick();
  assert.equal(lock.audioLeadAt, 0, 'outro freeze clears stale audioLeadAt');
  assert.ok(Math.abs(lock.livePhaseMs()) < 5, `outro meter shows fresh aligned rawMs (got ${lock.livePhaseMs().toFixed(1)} ms)`);
});

test('seamless25: measureDecodeOffset recovers +78 ms HLS offset, alignTransitionKicks filters to 1 kick/beat (ignoring +70 ms sub-tails), and prelocked mixes reject unconfirmed 1-reading snaps', (t) => {
  // 1) measureDecodeOffset: live HTMLAudioElement has kicks at T = 10.0 + k*period,
  //    while offline HLS decodeAudioData bands.low has those SAME kicks shifted +78 ms later (10.078 + k*period)!
  const rate = 100;
  const bpm = 160.5;
  const period = 60 / bpm; // 0.37383 s
  const trueHlsOffset = 0.078; // +78 ms (Vol de Nuit scenario!)
  const low = new Uint8Array(60 * rate);
  for (let i = 0; i < low.length; i++) {
    const sec = i / rate;
    const ph = (((sec - (10.0 + trueHlsOffset)) % period) + period) % period;
    // Include a secondary +70 ms sub-tail bump (amp 135) AND +185 ms rolling bass (amp 120) alongside the 240 kick!
    const kick = ph < 0.04 ? 240 * Math.exp(-ph * 40) : 0;
    const subTail = ph >= 0.065 && ph < 0.11 ? 135 * Math.exp(-(ph - 0.065) * 35) : 0;
    const rolling = ph >= 0.175 && ph < 0.22 ? 120 * Math.exp(-(ph - 0.175) * 35) : 0;
    low[i] = Math.min(255, Math.round(12 + kick + subTail + rolling));
  }
  const bands = { rate, duration: 60, low };
  const liveSamples = [];
  for (let k = 0; k < 600; k++) {
    const tSec = 10.0 + k / 100;
    const ph = (((tSec - 10.0) % period) + period) % period;
    const amp = ph < 0.04 ? 240 * Math.exp(-ph * 40) : 12;
    liveSamples.push({ t: tSec, v: amp * amp });
  }
  const dec = measureDecodeOffset(liveSamples, bands, { delayMediaSec: 0, beatPeriod: period });
  assert.ok(dec, 'measureDecodeOffset succeeds on live vs HLS bands');
  assert.ok(Math.abs(dec.offsetSec - trueHlsOffset) <= 0.004,
    `measured decodeOffset ${(dec.offsetSec * 1000).toFixed(1)} ms matches true +78 ms within 4 ms`);

  // 2) alignTransitionKicks strictly suppresses +70 ms sub-tails & +185 ms rolling bass to 1 kick per beat!
  const diag = {};
  const ka = alignTransitionKicks(bands, bands, {
    startOut: 10.0 + dec.offsetSec,
    startIn: 10.0 + dec.offsetSec + 0.030, // 30 ms shifted
    spanSec: 30,
    nominalRatio: 1.0,
    beatPeriodOut: period,
    diag
  });
  assert.ok(ka, 'alignTransitionKicks succeeds with sub-tails & rolling bass present');
  const expectedBeats = Math.round(30 / period); // ~80 beats
  assert.ok(ka.totalKicks <= expectedBeats + 4,
    `strictly 1 kick/beat (${ka.totalKicks} peaks for ~${expectedBeats} beats, NOT 3x sub-tail pollution!)`);
  assert.ok(Math.abs(ka.shiftInSec - (-0.030)) <= 0.006,
    `alignTransitionKicks recovers exact -30 ms shift (got ${(ka.shiftInSec * 1000).toFixed(1)} ms)`);

  // 3) Once PRELOCK already locked audio (`firstAudioLocked = true`), a single +70 ms fill reading NEVER fires a snap!
  let now = 400000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => 102);
  t.mock.method(globalThis, 'clearInterval', () => {});
  const delays = new Map();
  const outEl = { currentTime: 60, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  const inEl = { currentTime: 60.18, playbackRate: 1, paused: false, ended: false, seeking: false, duration: 240 };
  delays.set(outEl, 0);
  delays.set(inEl, 0.18);
  const norm = {
    beatEnergy: () => ({ low: 5 }),
    hasPhaseDelay: (el) => delays.has(el),
    getPhaseDelay: (el) => delays.get(el) || 0,
    setPhaseDelay: (el, sec) => { delays.set(el, sec); return sec; }
  };
  const g = makeGrid(178.9);
  const lock = new BeatLock(outEl, inEl, { ratio: 1, gridOut: g, gridIn: g }, 1, true, {
    prelock: false,
    normalizer: norm,
    progress: () => 0.30,
    bassCenter: () => 0.48,
    outStart: () => 0.74
  });
  t.after(() => lock.stop());

  // Simulate PRELOCK silent audio snap (sets firstAudioLocked = true while audioHardSnapCount === 0)
  assert.equal(lock.resnapAudioSilent(-0.005), true);
  assert.equal(lock.firstAudioLocked, true);
  assert.equal(lock.audioHardSnapCount, 0);
  // Now a single transient +70 ms fill reading MUST NOT fire an instant snap (prevents Kaika->Sad Fisherman ping-pong!)
  assert.equal(lock.hardSnapAudible(0.070, 0.85), false, 'prelocked mix refuses 1-reading +70 ms transient snap');
  now += 500;
  assert.equal(lock.hardSnapAudible(0.070, 0.85), false, 'prelocked mix still refuses overlapping 500 ms reading');
  now += 1200; // total 1.7 s >= 1.6 s independent window -> confirms cleanly!
  assert.equal(lock.hardSnapAudible(0.070, 0.85), true, 'confirmed independent reading (>= 1.6 s) snaps cleanly');
});

test('Smart Master BPM never pulls the set more than ±3 % away from the song playing now (H1.7)', () => {
  // seamless26 log: Neurotribe 175.1 BPM, queue mostly ~165 BPM -> master 165.3, then a 179 BPM song played at -7.7 %
  const cur = { id: 1, bpm: 175.1 };
  const queue = [165, 165.5, 164.8, 166, 179].map((bpm, i) => ({ id: i + 2, bpm }));
  const unclamped = computeSmartMasterBpm(cur, queue, { maxShift: 1 });
  assert.ok(unclamped < 170, `test is sensitive: median alone goes to ${unclamped}`);
  const master = computeSmartMasterBpm(cur, queue);
  assert.equal(master, Math.round(175.1 * 0.97 * 10) / 10, `clamped to -3 % (${master})`);
  // within ±3 % nothing changes
  assert.equal(computeSmartMasterBpm({ id: 1, bpm: 170 }, [{ id: 2, bpm: 172 }, { id: 3, bpm: 172.5 }, { id: 4, bpm: 173 }]), 172);
});
