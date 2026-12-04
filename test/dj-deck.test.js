import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowser } from './helpers/browser.js';

installBrowser();
const startup = mock.method(globalThis, 'setInterval', () => 0);
const {
  knobAngle,
  lowpassKnobAngle,
  formatPitch,
  pitchHandlePos,
  formatBpm,
  phaseOffsetFrac,
  knobArcPath,
  drawDualWaveforms,
  snapToNearestKick,
  WAVE_STYLES
} = await import('../src/js/dj-deck.js');
const { player } = await import('../src/js/player.js');
const { settings, saveSettings } = await import('../src/js/store.js');
const { Normalizer } = await import('../src/js/normalizer.js');
const { createTransitionTab } = await import('../src/js/transition-tab.js');
const { render: renderDjBooth } = await import('../src/js/views/dj.js');
const mixmemory = await import('../src/js/mixmemory.js');
const mixlearn = await import('../src/js/mixlearn.js');
const cues = await import('../src/js/cues.js');
startup.mock.restore();

const near = (a, b, eps = 1e-4) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test('DJ Deck pure instrument mappings: knobs, pitch faders, phase meter, and SVG arcs', () => {
  // EQ rotary knobs: -26 dB -> -135 deg, 0 dB -> 0 deg (12 o'clock)
  near(knobAngle(0, -26), 0);
  near(knobAngle(-26, -26), -135);
  near(knobAngle(-13, -26), -67.5);
  near(knobAngle(-40, -26), -135);

  // Low-pass filter knob: 20 kHz -> 0 deg, 300 Hz -> -135 deg
  near(lowpassKnobAngle(20000), 0);
  near(lowpassKnobAngle(300), -135);
  assert.ok(lowpassKnobAngle(2500) > -100 && lowpassKnobAngle(2500) < -30);

  // Pitch percentage formatting & Technics/Pioneer handle position
  assert.equal(formatPitch(1), '0.0%');
  assert.equal(formatPitch(1.045), '+4.5%');
  assert.equal(formatPitch(0.92), '-8.0%');
  near(pitchHandlePos(1, 16), 0.5);
  near(pitchHandlePos(1.16, 16), 1);
  near(pitchHandlePos(0.84, 16), 0);

  // BPM & phase offset
  assert.equal(formatBpm(128.44), '128.4');
  assert.equal(formatBpm(null), '---.-');
  near(phaseOffsetFrac(0), 0);
  near(phaseOffsetFrac(20, 40), 0.5);
  near(phaseOffsetFrac(-80, 40), -1);

  // SVG arc path
  assert.equal(knobArcPath(-135), '');
  assert.match(knobArcPath(0), /^M .+ A 14 14 0 0 1 /);
});

test('Normalizer.deckTelemetry reads live fade, EQ, lowpass, and VU values', () => {
  const norm = new Normalizer({});
  const audio = { paused: false };
  const buf = new Float32Array(8192).fill(0.25);
  norm.decks.set(audio, {
    fade: { gain: { value: 0.75 } },
    bass: { gain: { value: -26 } },
    mid: { gain: { value: -4.5 } },
    high: { gain: { value: -2 } },
    lowpass: { frequency: { value: 4200 } },
    full: { getFloatTimeDomainData(out) { out.set(buf); } },
    fullBuffer: new Float32Array(8192)
  });
  const tel = norm.deckTelemetry(audio);
  near(tel.fade, 0.75);
  near(tel.bass, -26);
  near(tel.mid, -4.5);
  near(tel.high, -2);
  near(tel.lowpass, 4200);
  assert.ok(tel.vu > 0.5 && tel.vu <= 1, `expected musical VU reading, got ${tel.vu}`);

  audio.paused = true;
  assert.equal(norm.deckTelemetry(audio).vu, 0);
  assert.equal(norm.deckTelemetry({}), null);
});

test('player.djSnapshot reports live dual-deck telemetry and triggerMixNow launches a transition immediately when prepared', t => {
  let id = 0;
  const timers = new Map();
  t.mock.method(globalThis, 'setInterval', fn => { timers.set(++id, fn); return id; });
  t.mock.method(globalThis, 'setTimeout', fn => { timers.set(++id, fn); return id; });
  t.mock.method(globalThis, 'clearInterval', k => timers.delete(k));
  t.mock.method(globalThis, 'clearTimeout', k => timers.delete(k));

  saveSettings({ autoMix: true, transitionStyle: 'beatmatch', beatmatchMaxStretch: 0.14, beatmatchDualRamp: true, djDockAuto: true });
  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.fading = null;
    saveSettings({ autoMix: false, transitionStyle: 'blend', djDockAuto: true });
  });
  cues._reset(); mixmemory.reset(); mixlearn.reset();

  const a = { id: 701, title: 'Deck A Track', duration: 220000, genre: 'House' };
  const b = { id: 702, title: 'Deck B Track', duration: 220000, genre: 'House' };
  p.queue = [a, b]; p.index = 0; p.active = 0; p.loadId = 3;
  const [outDeck, inDeck] = p.decks;
  for (const deck of p.decks) {
    Object.assign(deck.audio, {
      readyState: 4, paused: false, seeking: false, duration: 220, playbackRate: 1, currentTime: 40,
      buffered: { length: 1, start: () => 0, end: () => 220 },
      pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); },
      removeAttribute() {}, load() {}
    });
  }
  outDeck.track = a; inDeck.track = b;
  p.normalizer = {
    ctx: { currentTime: 20 }, addDeck: () => true,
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
  t.mock.method(p, 'waveformOf', () => Promise.resolve(null));

  const gA = { bpm: 122, period: 60 / 122, offset: 0, downbeat: 0, confidence: 0.9, phrase: true };
  const gB = { bpm: 132, period: 60 / 132, offset: 0, downbeat: 0, confidence: 0.9, phrase: true };
  mixmemory.learn(a.id, { grid: gA, beatToEnd: true });
  mixmemory.learn(b.id, { grid: gB, beatToEnd: true });

  const before = p.djSnapshot();
  assert.equal(before.state, 'standby');
  assert.equal(before.canMixNow, true);
  assert.equal(before.deckA.track.id, 701);
  assert.equal(before.deckB.track.id, 702);
  near(before.deckA.liveBpm, 122, 0.1);

  // Pre-stage next track and trigger Mix Now
  p.prepared = {
    loadId: p.loadId, from: 0, auto: true, track: b, stream: { track: {} },
    preroll: { deck: inDeck, track: b, done: true, grid: gB, startAt: 0 }
  };
  assert.equal(p.triggerMixNow(), true);
  assert.ok(p.fading, 'Mix now immediately launched the beatmatched crossfade');

  const during = p.djSnapshot();
  assert.equal(during.state, 'mixing');
  assert.equal(during.bridging, true);
  assert.equal(during.styleLabel, 'Seamless DJ');
  assert.equal(during.deckA.role, 'outgoing');
  assert.equal(during.deckB.role, 'incoming');

  // Finish fade -> enters gliding state
  p.finishFade(p.fading);
  const after = p.djSnapshot();
  assert.equal(after.state, 'gliding');
  assert.ok(after.glide && after.glide.remainingSec > 0);
});

test('transition-tab stays suppressed when the DJ Dock or DJ Booth is active', () => {
  let mounted = false;
  const view = {
    mount() { mounted = true; },
    unmount() { mounted = false; },
    reveal() {}, conceal() {}, setSong() {}, setStyle() {}, setCurves() {}, setProgress() {}
  };
  const listeners = {};
  const fakePlayer = {
    fading: { style: 'blend', seconds: 16, progress: 0.2, startedAt: null },
    normalizer: { ctx: { currentTime: 0 } },
    on(ev, fn) { listeners[ev] = fn; return () => delete listeners[ev]; }
  };
  const tab = createTransitionTab(fakePlayer, view, { slides: () => false, frame: () => 0 });
  document.documentElement.setAttribute('data-dj-dock', '');
  listeners.transition({ phase: 'start', from: { title: 'A' }, to: { title: 'B' } });
  assert.equal(mounted, false, 'transition tab does not overlap open DJ Dock');
  document.documentElement.attributes.delete('data-dj-dock');

  document.documentElement.setAttribute('data-dj-booth', '');
  listeners.transition({ phase: 'start', from: { title: 'A' }, to: { title: 'B' } });
  assert.equal(mounted, false, 'transition tab does not overlap DJ Booth');
  document.documentElement.attributes.delete('data-dj-booth');
  tab.destroy();
});

test('djDockAuto setting persists cleanly', () => {
  saveSettings({ djDockAuto: false });
  assert.equal(settings.djDockAuto, false);
  saveSettings({ djDockAuto: true });
  assert.equal(settings.djDockAuto, true);
});

test('player.jumpToTransition seeks right before the planned transition in Seamless DJ mode only', t => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(globalThis, 'setTimeout', () => 0);
  t.mock.method(globalThis, 'clearInterval', () => {});
  t.mock.method(globalThis, 'clearTimeout', () => {});

  saveSettings({ autoMix: true, transitionStyle: 'beatmatch' });
  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.fading = null;
    saveSettings({ autoMix: false, transitionStyle: 'blend' });
  });
  cues._reset(); mixmemory.reset(); mixlearn.reset();

  const a = { id: 801, title: 'Track A', duration: 240000 };
  const b = { id: 802, title: 'Track B', duration: 240000 };
  p.queue = [a, b]; p.index = 0; p.active = 0; p.loadId = 7;
  Object.assign(p.decks[0].audio, {
    readyState: 4, paused: false, seeking: false, duration: 240, playbackRate: 1, currentTime: 10,
    pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); }
  });
  p.decks[0].track = a;
  p.normalizer = { ctx: { currentTime: 10 }, addDeck: () => true, setEqualizer() {} };
  t.mock.method(p, 'prepareNext', () => {});
  t.mock.method(p, 'checkCrossfade', () => {});
  t.mock.method(p.beats, 'grid', () => null);

  // When already planned & pre-rolled, seeks 3 s before mixAt
  p.mixAt = { loadId: p.loadId, at: 208 };
  p.prepared = { loadId: p.loadId, track: b, stream: { track: {} }, preroll: { deck: p.decks[1], track: b, done: true } };
  assert.equal(p.jumpToTransition(), true);
  near(p.audio.currentTime, 205, 0.01);

  // Outside Seamless DJ mode, returns false without seeking
  p.audio.currentTime = 15;
  saveSettings({ transitionStyle: 'blend' });
  assert.equal(p.jumpToTransition(), false);
  near(p.audio.currentTime, 15, 0.01);
});

test('DJ Booth Up next crate displays live and pre-analyzed BPMs and refreshes when preroll completes', async t => {
  const prevQueue = player.queue;
  const prevIndex = player.index;
  const prevPrepared = player.prepared;
  const prevLoadId = player.loadId;
  const hadRemoveAttr = typeof document.documentElement.removeAttribute === 'function';
  if (!hadRemoveAttr) {
    document.documentElement.removeAttribute = k => document.documentElement.attributes.delete(k);
  }
  const hadCreateNS = typeof document.createElementNS === 'function';
  if (!hadCreateNS) document.createElementNS = (_, tag) => document.createElement(tag);
  const hadRaf = 'requestAnimationFrame' in globalThis;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  t.mock.method(globalThis, 'setInterval', () => 1);
  t.mock.method(globalThis, 'clearInterval', () => {});

  const a = { id: 8101, title: 'Current Cut', duration: 210000, user: { username: 'DJ A' } };
  const b = { id: 8102, title: 'Next Cut', duration: 195000, user: { username: 'DJ B' } };
  player.queue = [a, b];
  player.index = 0;
  player.loadId = 99;
  const makeSnap = (state, bpmA, bpmB) => ({
    state, style: 'beatmatch', progress: 0, crossfader: 0, swapCenter: 0.5,
    bridging: false, gliding: false, locked: false, prelocking: false,
    phaseMs: null, masterBpm: bpmA, mixInSec: null, keyRelation: null, reason: null, canMixNow: false,
    deckA: { track: a, nativeBpm: bpmA, bpm: bpmA, rate: 1, currentTime: 10, duration: 210, playing: true, key: null, telemetry: { fade: 1, high: 0, mid: 0, bass: 0, lowpass: 20000, vu: 0.5 } },
    deckB: { track: b, nativeBpm: bpmB, bpm: bpmB, rate: 1, currentTime: 0, duration: 195, playing: false, key: null, telemetry: { fade: 0, high: 0, mid: 0, bass: 0, lowpass: 20000, vu: 0 } }
  });
  let snapState = makeSnap('preroll', 124.2, null);
  t.mock.method(player, 'djSnapshot', () => snapState);
  t.mock.method(player, 'mixFeatures', () => ({ bpm: null }));
  t.mock.method(player, 'blendNote', () => null);

  const page = document.createElement('div');
  const cleanup = await renderDjBooth(page);
  t.after(() => {
    cleanup();
    player.queue = prevQueue;
    player.index = prevIndex;
    player.prepared = prevPrepared;
    player.loadId = prevLoadId;
    if (!hadRemoveAttr) delete document.documentElement.removeAttribute;
    if (!hadCreateNS) delete document.createElementNS;
    if (hadRaf) { globalThis.requestAnimationFrame = prevRaf; globalThis.cancelAnimationFrame = prevCancelRaf; }
    else { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; }
  });

  const bpmCells = () => {
    const out = [];
    const walk = node => {
      if (!node) return;
      if (node.className?.split(' ').includes('dj-crate-bpm')) {
        out.push(node.textContent || (node.childNodes || []).map(c => c.textContent || '').join(''));
      }
      for (const ch of node.childNodes || []) walk(ch);
    };
    walk(page);
    return out;
  };

  assert.deepEqual(bpmCells(), ['124 BPM', 'Scan…'], 'shows live Deck A BPM and Scan… while Deck B prerolls');

  // Preroll finishes and discovers 133.8 BPM on Deck B
  snapState = makeSnap('standby', 124.2, 133.8);
  player.emit('automix');
  assert.deepEqual(bpmCells(), ['124 BPM', '134 BPM'], 'refreshes Up next row with Deck B pre-analyzed BPM');
});

test('djWaveStyle and djWaveSmooth persist and drawDualWaveforms renders all 4 styles in Smooth and Bars modes', () => {
  for (const st of WAVE_STYLES) {
    saveSettings({ djWaveStyle: st.id });
    assert.equal(settings.djWaveStyle, st.id);
  }
  saveSettings({ djWaveStyle: 'invalid-style' });
  assert.equal(settings.djWaveStyle, 'serato');
  saveSettings({ djWaveSmooth: false });
  assert.equal(settings.djWaveSmooth, false);
  saveSettings({ djWaveSmooth: true });
  assert.equal(settings.djWaveSmooth, true);

  let draws = 0;
  let curves = 0;
  let clips = 0;
  const fakeCtx = {
    save() {}, restore() {}, scale() {}, fillRect() { draws++; }, rect() {}, clip() { clips++; },
    beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() { curves++; }, closePath() {},
    stroke() { draws++; }, fill() { draws++; }, arc() {}, fillText() {},
    createLinearGradient() { return { addColorStop() {} }; }
  };
  const canvas = {
    width: 0, height: 0,
    getBoundingClientRect: () => ({ width: 640, height: 120 }),
    getContext: () => fakeCtx
  };
  // Deck A uses 100 Hz decoded bands; Deck B uses SoundCloud waveform fallback — exercises both paths
  const mkBands100 = (dur = 200) => {
    const rate = 100;
    const len = dur * rate;
    const low = new Uint8Array(len).fill(30);
    const mid = new Uint8Array(len).fill(110);
    const high = new Uint8Array(len).fill(90);
    const peak = new Uint8Array(len).fill(150);
    const rms = new Uint8Array(len).fill(100);
    for (let i = 0; i < len; i += 47) { low[i] = 240; peak[i] = 245; }
    return { rate, duration: dur, low, mid, high, peak, rms };
  };
  const snap = {
    state: 'mixing', progress: 0.3, seconds: 24, bassSwapCenter: 0.5, audioPhaseBiasSec: -0.02,
    kickTrace: Array.from({ length: 120 }, (_, i) => ({ dt: -3 + i * 0.025, a: (i % 20 === 0) ? 0.9 : 0.05, b: (i % 20 === 0) ? 0.85 : 0.05 })),
    deckA: {
      track: { id: 1 }, time: 80, duration: 200, rate: 1,
      bands: mkBands100(200),
      grid: { bpm: 128, period: 60 / 128, offset: 0, downbeat: 0, phrase: true },
      waveform: Array.from({ length: 400 }, () => 0.7),
      telemetry: { fade: 1, bass: 0, mid: 0, high: 0, vu: 0.6 }
    },
    deckB: {
      track: { id: 2 }, time: 2, duration: 190, rate: 1,
      grid: { bpm: 128, period: 60 / 128, offset: 0, downbeat: 0, phrase: true },
      waveform: Array.from({ length: 400 }, (_, i) => 0.45 + 0.35 * Math.sin(i * 0.3)),
      kickSamples: Array.from({ length: 160 }, (_, i) => ({ t: i * 0.05, v: (i % 10 === 0) ? 0.9 : 0.04 })),
      telemetry: { fade: 0.5, bass: -26, mid: -4, high: 0, vu: 0.5 }
    }
  };
  // Smooth mode (default)
  saveSettings({ djWaveSmooth: true });
  for (const st of WAVE_STYLES) {
    const before = draws;
    const beforeCurves = curves;
    drawDualWaveforms(canvas, snap, st.id);
    assert.ok(draws > before + 20, `smooth ${st.id} rendered waveform and kicks (${draws - before} draw calls)`);
    assert.ok(curves > beforeCurves + 20, `smooth ${st.id} drew quadratic Bezier curves (${curves - beforeCurves})`);
  }
  assert.ok(clips >= 6, 'smooth mode clips lanes cleanly');

  // Bars mode
  saveSettings({ djWaveSmooth: false });
  const curvesBeforeBars = curves;
  for (const st of WAVE_STYLES) {
    const before = draws;
    drawDualWaveforms(canvas, snap, st.id);
    assert.ok(draws > before + 20, `bars ${st.id} rendered waveform and kicks (${draws - before} draw calls)`);
  }
  assert.equal(curves, curvesBeforeBars, 'bars mode renders crisp rectangles/polylines without Bezier curves');
  saveSettings({ djWaveSmooth: true });
});

test('snapToNearestKick snaps onto <200 Hz kick attacks at 40 Hz and 100 Hz and falls back to beatgrid lines', () => {
  const rate = 40; // 40 Hz (25 ms per sample)
  const low = new Uint8Array(400).fill(12);
  // Put a strong kick spike at t = 4.00 s (index 160), slightly asymmetric to test sub-sample ms precision
  low[159] = 90;
  low[160] = 240;
  low[161] = 150;
  const deckWithBands = { bands: { low, rate, duration: 10 }, grid: null };
  // Clicking 60 ms off the kick snaps onto the interpolated kick peak with ms precision
  const snapped = snapToNearestKick(4.06, deckWithBands);
  near(snapped, 4.003, 0.005);
  near(snapToNearestKick(3.94, deckWithBands), snapped, 0.001);

  // Also verify at 100 Hz (BAND_RATE = 100, 10 ms per sample) with realistic 30 ms attack ramp
  const low100 = new Uint8Array(1000).fill(15);
  low100[397] = 30;
  low100[398] = 85;
  low100[399] = 175;
  low100[400] = 245;
  low100[401] = 200;
  low100[402] = 120;
  const deck100 = { bands: { low: low100, rate: 100, duration: 10 }, grid: null };
  near(snapToNearestKick(4.05, deck100), 4.001, 0.004);

  // Without bands, falls back to the beatgrid (120 BPM => beats every 0.5 s)
  const deckGridOnly = { bands: null, grid: { bpm: 120, period: 0.5, offset: 0 } };
  near(snapToNearestKick(8.46, deckGridOnly), 8.50, 0.001);
  // Outside snap window: stays untouched
  near(snapToNearestKick(8.25, deckGridOnly, 0.1), 8.25, 0.001);
});

test('player.djSnapshot alternates Left A <-> Right B by default and pins to Left A when djAlternateDecks is false', t => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(globalThis, 'setTimeout', () => 0);
  t.mock.method(globalThis, 'clearInterval', () => {});
  t.mock.method(globalThis, 'clearTimeout', () => {});

  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.fading = null;
    saveSettings({ djAlternateDecks: true, transitionStyle: 'blend' });
  });
  cues._reset(); mixmemory.reset(); mixlearn.reset();

  const a = { id: 8201, title: 'Left Track', duration: 200000 };
  const b = { id: 8202, title: 'Right Track', duration: 200000 };
  p.queue = [a, b]; p.index = 0; p.active = 1; p.loadId = 5;
  for (const deck of p.decks) {
    Object.assign(deck.audio, {
      readyState: 4, paused: false, seeking: false, duration: 200, playbackRate: 1, currentTime: 30,
      pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); }
    });
  }
  p.decks[1].track = a; // active deck is physical slot 1 (Right B)
  p.decks[0].track = b; // inactive deck is physical slot 0 (Left A)
  p.normalizer = { ctx: { currentTime: 10 }, addDeck: () => true, setEqualizer() {} };
  t.mock.method(p.beats, 'grid', () => null);
  t.mock.method(p, 'waveformOf', () => Promise.resolve(null));

  saveSettings({ djAlternateDecks: true, transitionStyle: 'beatmatch' });
  const altSnap = p.djSnapshot();
  assert.equal(altSnap.activeSide, 'B', 'slot 1 plays on physical Right deck B');
  assert.equal(altSnap.incomingSide, 'A', 'next track loads on physical Left deck A');
  assert.equal(altSnap.mixDirection, 'B->A');
  assert.equal(altSnap.deckB.track.id, 8201);
  assert.equal(altSnap.deckA.track.id, 8202);
  near(altSnap.crossfader, 1, 1e-6);

  saveSettings({ djAlternateDecks: false });
  const fixedSnap = p.djSnapshot();
  assert.equal(fixedSnap.activeSide, 'A', 'when alternation is disabled, active track stays pinned on Left deck A');
  assert.equal(fixedSnap.incomingSide, 'B');
  assert.equal(fixedSnap.mixDirection, 'A->B');
  assert.equal(fixedSnap.deckA.track.id, 8201);
  assert.equal(fixedSnap.deckB.track.id, 8202);
  near(fixedSnap.crossfader, 0, 1e-6);
});
