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
const { scoreSmartMatch, pickBestSmartCandidate, computePreCueState } = await import('../src/js/beatmatch.js');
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

  // When already planned & pre-rolled while PAUSED: seeks FIRST, resumes playback (never stays paused!), and re-checks on 'seeked'
  p.audio.paused = true;
  const events = {};
  p.audio.addEventListener = (ev, fn) => { events[ev] = fn; };
  const order = [];
  const origSeek = p.seek.bind(p);
  const origPlay = p.play.bind(p);
  t.mock.method(p, 'seek', sec => { order.push('seek'); return origSeek(sec); });
  t.mock.method(p, 'play', () => { order.push('play'); return origPlay(); });
  p.mixAt = { loadId: p.loadId, at: 208 };
  p.prepared = { loadId: p.loadId, track: b, stream: { track: {} }, preroll: { deck: p.decks[1], track: b, done: true } };
  assert.equal(p.jumpToTransition(), true);
  near(p.audio.currentTime, 205, 0.01);
  assert.deepEqual(order.slice(0, 2), ['seek', 'play'], 'seeks before resuming playback so HLS seek does not abort play()');
  assert.equal(p.audio.paused, false, 'playback is active after jumping to transition');
  // Simulate an async HLS seeked event where audio momentarily paused during buffering
  p.audio.paused = true;
  events.seeked?.();
  assert.equal(p.audio.paused, false, 'seeked handler re-asserts playback unless user explicitly paused');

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

  // Bars mode (default)
  saveSettings({ djWaveSmooth: false });
  const curvesBeforeBars = curves;
  for (const st of WAVE_STYLES) {
    const before = draws;
    drawDualWaveforms(canvas, snap, st.id);
    assert.ok(draws > before + 20, `bars ${st.id} rendered waveform and kicks (${draws - before} draw calls)`);
  }
  assert.equal(curves, curvesBeforeBars, 'bars mode renders crisp rectangles/polylines without Bezier curves');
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

test('Smart Match scores BPM+Camelot compatibility and promotes best-matching queued track well in advance', t => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(globalThis, 'setTimeout', () => 0);
  t.mock.method(globalThis, 'clearInterval', () => {});
  t.mock.method(globalThis, 'clearTimeout', () => {});

  const cur = { id: 1, bpm: 170, bpmConfidence: 0.9, key: { tonic: 0, mode: 'minor', confidence: 0.8 }, genre: 'tekno' };
  const bad = { id: 2, bpm: 122, bpmConfidence: 0.9, key: { tonic: 1, mode: 'minor', confidence: 0.8 }, genre: 'house' };
  const exact = { id: 3, bpm: 170.5, bpmConfidence: 0.9, key: { tonic: 0, mode: 'minor', confidence: 0.8 }, genre: 'tekno' };
  const sBad = scoreSmartMatch(cur, bad, { maxStretch: 0.12 });
  const sExact = scoreSmartMatch(cur, exact, { maxStretch: 0.12, hasDrop: true, analyzed: true });
  assert.ok(sExact.score >= 95 && sExact.ok, `expected top exact match score, got ${sExact.score}`);
  assert.ok(sExact.score > sBad.score + 40, `exact match (${sExact.score}) beats tempo/key mismatch (${sBad.score})`);

  const pick = pickBestSmartCandidate(cur, [
    { idx: 1, feat: bad, hasDrop: false, analyzed: true },
    { idx: 2, feat: exact, hasDrop: true, analyzed: true }
  ]);
  assert.equal(pick.shouldPromote, true);
  assert.equal(pick.best.idx, 2);

  // Live player.applySmartMatch promotes best track to queue[index + 1] and respects pinnedNextId + 15s lock window
  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.fading = null;
    saveSettings({ djSmartMatch: false, autoMix: false, transitionStyle: 'blend' });
  });
  cues._reset(); mixmemory.reset(); mixlearn.reset();
  const t0 = { id: 9101, title: 'Current 170', duration: 240000 };
  const t1 = { id: 9102, title: 'Mismatch 120', duration: 240000 };
  const t2 = { id: 9103, title: 'Perfect Match 170', duration: 240000 };
  p.queue = [t0, t1, t2]; p.index = 0; p.active = 0; p.loadId = 11;
  p.decks[0].track = t0;
  Object.assign(p.decks[0].audio, { currentTime: 30, duration: 240, playbackRate: 1, paused: false });
  p.normalizer = { ctx: { currentTime: 10 }, addDeck: () => true, setEqualizer() {} };
  t.mock.method(p, 'prepareNext', () => {});
  mixmemory.learn(t0.id, { grid: { bpm: 170, period: 60 / 170, offset: 0, confidence: 0.9 } });
  mixmemory.learn(t1.id, { grid: { bpm: 120, period: 60 / 120, offset: 0, confidence: 0.9 } });
  mixmemory.learn(t2.id, { grid: { bpm: 170, period: 60 / 170, offset: 0, confidence: 0.9 } });

  saveSettings({ djSmartMatch: true, autoMix: true, transitionStyle: 'beatmatch' });
  // Inside final 15 s pre-cue window: refuses to swap under user's feet
  p.mixAt = { loadId: p.loadId, at: 40 }; // 10 s remaining
  assert.equal(p.applySmartMatch(), false, 'does not swap next track inside the final 18 s pre-cue window');
  assert.equal(p.queue[1].id, t1.id);

  // Far from transition (150 s remaining): promotes t2 to queue[1] immediately
  p.mixAt = { loadId: p.loadId, at: 180 };
  assert.equal(p.applySmartMatch(), true, 'promotes exact BPM match well ahead of transition');
  assert.equal(p.queue[1].id, t2.id);
});

test('15 s Pre-Cue lead-in rolls incoming deck synchronously with negative count-in measures and renders cleanly', t => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(globalThis, 'setTimeout', () => 0);
  t.mock.method(globalThis, 'clearInterval', () => {});
  t.mock.method(globalThis, 'clearTimeout', () => {});

  const gOut = { bpm: 150, period: 0.4, offset: 0, downbeat: 0, confidence: 0.9, phrase: true };
  const gIn = { bpm: 150, period: 0.4, offset: 0, downbeat: 0, confidence: 0.9, phrase: true };
  // Outside 15 s window -> inactive
  assert.equal(computePreCueState({ outTime: 100, mixAt: 120, gridOut: gOut, gridIn: gIn, baseStartAt: 0 }), null);
  // 10 s before mixAt with startAt = 2 s -> virtualTime = -8 s (5 negative bars at 150 BPM = 1.6 s/bar)
  const pc = computePreCueState({ outTime: 110, mixAt: 120, outRate: 1, gridOut: gOut, gridIn: gIn, baseStartAt: 2 });
  assert.ok(pc && pc.active);
  near(pc.remSec, 10, 1e-4);
  near(pc.virtualTime, -8, 0.45);
  assert.ok(pc.negativeBars >= 4, `expected negative count-in bars, got ${pc.negativeBars}`);

  // Verify player.djSnapshot activates preCue inside 15 s and draws negative bars on canvas without error
  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.fading = null;
    saveSettings({ autoMix: false, transitionStyle: 'blend', djAlternateDecks: true });
  });
  cues._reset(); mixmemory.reset(); mixlearn.reset();
  const a = { id: 9201, title: 'Out Track', duration: 200000 };
  const b = { id: 9202, title: 'In Track', duration: 200000 };
  p.queue = [a, b]; p.index = 0; p.active = 0; p.loadId = 4;
  Object.assign(p.decks[0].audio, { currentTime: 112, duration: 200, playbackRate: 1, paused: false, readyState: 4, pause() { this.paused = true; }, removeAttribute() {}, load() {} });
  Object.assign(p.decks[1].audio, { currentTime: 0, duration: 200, playbackRate: 1, paused: true, readyState: 4, pause() { this.paused = true; }, removeAttribute() {}, load() {} });
  p.decks[0].track = a; p.decks[1].track = b;
  p.normalizer = { ctx: { currentTime: 10 }, addDeck: () => true, setEqualizer() {}, clearDropCut() {}, clearEchoOut() {}, clearLowpass() {} };
  t.mock.method(p.beats, 'grid', () => null);
  t.mock.method(p, 'waveformOf', () => Promise.resolve(null));
  mixmemory.learn(a.id, { grid: gOut, beatToEnd: true });
  mixmemory.learn(b.id, { grid: gIn, beatToEnd: true });
  saveSettings({ autoMix: true, transitionStyle: 'beatmatch', djAlternateDecks: true });
  p.mixAt = { loadId: p.loadId, at: 120 }; // 8 s before transition
  p.prepared = { loadId: p.loadId, track: b, stream: { track: {} }, preroll: { deck: p.decks[1], track: b, done: true, grid: gIn, startAt: 0, staged: 0 } };

  const snap = p.djSnapshot();
  assert.ok(snap.preCue?.active, 'snapshot exposes active 15 s pre-cue state');
  assert.equal(snap.deckB.role, 'precue');
  assert.equal(snap.deckB.preCue, true);
  assert.equal(snap.deckB.playing, true, 'incoming deck visually rolls while outgoing is playing');
  assert.ok(snap.deckB.time < 0, `expected negative virtual time for 0:00 start 8 s ahead, got ${snap.deckB.time}`);

  // Render waveform canvas with negative measures and check labels ('-1', '0:00') are drawn
  const texts = [];
  const fakeCtx = {
    save() {}, restore() {}, scale() {}, fillRect() {}, rect() {}, clip() {},
    beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, closePath() {},
    stroke() {}, fill() {}, arc() {}, fillText(txt) { texts.push(String(txt)); },
    createLinearGradient() { return { addColorStop() {} }; }
  };
  const canvas = { width: 0, height: 0, getBoundingClientRect: () => ({ width: 800, height: 220 }), getContext: () => fakeCtx };
  // Set remSec = 4 s so both negative bars (-2, -1) and 0:00 start line are inside the [-6s..+6s] scope!
  p.decks[0].audio.currentTime = 116;
  drawDualWaveforms(canvas, p.djSnapshot(), 'serato');
  assert.ok(texts.includes('-1'), `expected negative bar label '-1', got ${JSON.stringify(texts)}`);
  assert.ok(texts.includes('0:00'), `expected track start label '0:00', got ${JSON.stringify(texts)}`);
});

test('Seamless DJ keeps Deck A and Deck B live BPMs strictly matched during mix (even without preroll or after loadedmetadata/noisy breakdown)', t => {
  const timers = new Map();
  let id = 0;
  t.mock.method(globalThis, 'setInterval', fn => { timers.set(++id, fn); return id; });
  t.mock.method(globalThis, 'setTimeout', fn => { timers.set(++id, fn); return id; });
  t.mock.method(globalThis, 'clearInterval', k => timers.delete(k));
  t.mock.method(globalThis, 'clearTimeout', k => timers.delete(k));

  saveSettings({ autoMix: true, transitionStyle: 'beatmatch', beatmatchMaxStretch: 'any', beatmatchDualRamp: true });
  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.fading = null;
    saveSettings({ autoMix: false, transitionStyle: 'blend' });
  });
  cues._reset(); mixmemory.reset(); mixlearn.reset();

  const a = { id: 9301, title: 'Track 170', duration: 240000 };
  const b = { id: 9302, title: 'Track 154', duration: 240000 };
  p.queue = [a, b]; p.index = 0; p.active = 0; p.loadId = 9;
  for (const deck of p.decks) {
    Object.assign(deck.audio, {
      readyState: 4, paused: false, seeking: false, duration: 240, playbackRate: 1, currentTime: 180,
      buffered: { length: 1, start: () => 0, end: () => 240 },
      pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); },
      removeAttribute() {}, load() {}
    });
  }
  p.decks[0].track = a;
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
  t.mock.method(p, 'waveformOf', () => Promise.resolve(null));
  // Even if live outro beats.grid returns a noisy 166.8 BPM reading (3.2 BPM off!), full-track analysis (170.0 BPM) MUST win!
  t.mock.method(p.beats, 'grid', () => ({ bpm: 166.8, period: 60 / 166.8, offset: 0, confidence: 0.6 }));

  const gA = { bpm: 170.0, period: 60 / 170, offset: 0, downbeat: 0, confidence: 0.92, phrase: true };
  const gB = { bpm: 154.0, period: 60 / 154, offset: 0, downbeat: 0, confidence: 0.92, phrase: true };
  p.trackAnalyses.set(a.id, { grid: gA, confidence: 0.92, full: true });
  p.trackAnalyses.set(b.id, { grid: gB, confidence: 0.92, full: true });

  // Launch WITHOUT preroll (pre === null -> attach() path!) to prove BeatLock STILL locks A & B BPMs identically!
  p.prepared = { loadId: p.loadId, from: 0, auto: true, track: b, stream: { url: 'blob:test', protocol: 'progressive', track: {} }, preroll: null };
  p.startCrossfade();
  assert.ok(p.lock, 'BeatLock created even when starting transition without preroll');

  // Simulate late loadedmetadata event on incoming deck (previously slammed playbackRate back to 1.0!)
  const inAudio = p.fading.incoming.audio;
  inAudio.dispatchEvent?.(new Event('loadedmetadata'));
  // Even if custom browser stub stores listeners in a Map, invoke bindDeck listener via applySpeed check:
  const snap = p.djSnapshot();
  assert.ok(snap.deckA.liveBpm > 169 && snap.deckB.liveBpm > 169, `both decks locked near 170 BPM: A=${snap.deckA.liveBpm}, B=${snap.deckB.liveBpm}`);
  near(snap.deckA.liveBpm, snap.deckB.liveBpm, 0.05);
});

test('Disabling Auto mix cleans up mixAt/mixPlan/prepared, stops Seamless DJ label, and restores normal speed', t => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(globalThis, 'setTimeout', () => 0);
  t.mock.method(globalThis, 'clearInterval', () => {});
  t.mock.method(globalThis, 'clearTimeout', () => {});

  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.fading = null;
    saveSettings({ autoMix: false, transitionStyle: 'blend', beatmatchMasterBpm: null });
  });
  cues._reset(); mixmemory.reset(); mixlearn.reset();
  const a = { id: 9401, title: 'Out 165', duration: 240000 };
  const b = { id: 9402, title: 'Next 175', duration: 240000 };
  p.queue = [a, b]; p.index = 0; p.active = 0; p.loadId = 5;
  p.decks[0].track = a;
  Object.assign(p.decks[0].audio, { currentTime: 40, duration: 240, playbackRate: 170 / 165, paused: false });
  p.normalizer = { ctx: { currentTime: 5 }, addDeck: () => true, setEqualizer() {}, clearDropCut() {}, clearEchoOut() {} };
  p.trackAnalyses.set(a.id, { grid: { bpm: 165, period: 60 / 165, offset: 0, confidence: 0.9 }, full: true });

  saveSettings({ autoMix: true, transitionStyle: 'beatmatch', beatmatchMasterBpm: 170 });
  p.mixAt = { loadId: p.loadId, at: 150 };
  p.mixPlan = { loadId: p.loadId, span: 20 };
  p.mixNowPending = p.loadId;
  p.prepared = { loadId: p.loadId, from: 0, auto: true, track: b, preroll: null };

  const snapOn = p.djSnapshot();
  assert.equal(snapOn.styleLabel, 'Seamless DJ');
  assert.equal(snapOn.masterBpmLock, 170);
  assert.ok(snapOn.mixInSec > 0);

  // Turning Auto mix OFF must clear all planned transition state & restore 1.0x speed immediately
  saveSettings({ autoMix: false });
  assert.equal(p.mixAt, null);
  assert.equal(p.mixPlan, null);
  assert.equal(p.mixNowPending, null);
  assert.equal(p.prepared, null);
  near(p.decks[0].audio.playbackRate, 1, 1e-6);

  const snapOff = p.djSnapshot();
  assert.equal(snapOff.autoMix, false);
  assert.equal(snapOff.styleLabel, 'Auto mix: Off');
  assert.equal(snapOff.mixInSec, null);
  assert.equal(snapOff.masterBpmLock, null);
});

test('djSnapshot rejects stale prepared track mismatched with queue[index+1], and Smart Match ignores fake 5 Hz waveform BPMs', t => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(globalThis, 'clearInterval', () => {});

  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    saveSettings({ autoMix: false, transitionStyle: 'blend', djSmartMatch: false });
  });
  cues._reset(); mixmemory.reset(); mixlearn.reset();

  const cur = { id: 9501, title: 'Current Tekno', duration: 240000 };
  const realNext = { id: 9502, title: 'Promoted Next', duration: 240000 };
  const stale = { id: 9503, title: 'Old Stale Track', duration: 240000 };
  p.queue = [cur, realNext, stale]; p.index = 0; p.active = 0; p.loadId = 7;
  p.decks[0].track = cur;
  Object.assign(p.decks[0].audio, { currentTime: 50, duration: 240, playbackRate: 1, paused: false });
  p.normalizer = { ctx: { currentTime: 10 }, addDeck: () => true, setEqualizer() {} };
  p.trackAnalyses.set(cur.id, { grid: { bpm: 170, period: 60 / 170, offset: 0, confidence: 0.9 }, full: true });

  // Stale prepared track differs from queue[1]: Deck B MUST show realNext, never stale!
  p.prepared = { loadId: p.loadId, from: 0, auto: true, wrap: false, track: stale, preroll: null };
  saveSettings({ autoMix: true, transitionStyle: 'beatmatch' });
  const snap = p.djSnapshot();
  assert.equal(snap.deckB.track.id, realNext.id, 'incoming deck always reflects actual queue[index + 1]');

  // A track with ONLY a 5 Hz SoundCloud waveform envelope (no real PCM/live/memory/title BPM) must NOT produce a fake BPM!
  const fakeWave = Array.from({ length: 1200 }, (_, i) => (i % 3 === 0 ? 1 : 0.1)); // 5 Hz -> pulses every 0.6s -> fake 100 BPM
  p.waveSamples.set(realNext.id, fakeWave);
  p.mixFeatureCache.delete(realNext.id);
  assert.equal(p.realBpmOf(realNext), null, 'ignores aliased 5 Hz waveform BPM guess');
  assert.equal(p.smartFeatures(realNext).bpm, null, 'smartFeatures refuses fake waveform BPM');
  assert.equal(p.smartMatchScore(realNext, cur), null, 'smartMatchScore returns null until real BPM is known');
});

test('DJ Booth renders minimal 5-control header with Options popover & Master BPM lock, and aligns Up next during fading', async t => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const hadRaf = 'requestAnimationFrame' in globalThis;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const hadRemoveAttr = typeof document.documentElement.removeAttribute === 'function';
  if (!hadRemoveAttr) document.documentElement.removeAttribute = k => document.documentElement.attributes.delete(k);
  const hadCreateNS = typeof document.createElementNS === 'function';
  if (!hadCreateNS) document.createElementNS = (_, tag) => document.createElement(tag);
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(globalThis, 'clearInterval', () => {});

  const origQueue = player.queue;
  const origIndex = player.index;
  const origFading = player.fading;
  const origActive = player.active;

  saveSettings({ autoMix: true, transitionStyle: 'beatmatch', beatmatchMasterBpm: 170 });
  const t0 = { id: 9601, title: 'Track Outgoing A', duration: 200000, user: { username: 'ArtistA' } };
  const t1 = { id: 9602, title: 'Track Incoming B', duration: 200000, user: { username: 'ArtistB' } };
  const t2 = { id: 9603, title: 'Track Queued C', duration: 200000, user: { username: 'ArtistC' } };
  player.queue = [t0, t1, t2];
  // Simulate active crossfade where player.index has already advanced to 1 (t1)
  player.index = 1;
  player.active = 1;
  player.fading = {
    from: t0, to: t1, outgoing: player.decks[0], incoming: player.decks[1],
    seconds: 24, progress: 0.3, startedAt: null, style: 'blend', genre: 'beatmatch'
  };
  const page = document.createElement('div');
  const cleanup = await renderDjBooth(page);
  t.after(() => {
    cleanup();
    if (hadRaf) globalThis.requestAnimationFrame = prevRaf; else delete globalThis.requestAnimationFrame;
    if (prevCancelRaf !== undefined) globalThis.cancelAnimationFrame = prevCancelRaf; else delete globalThis.cancelAnimationFrame;
    player.queue = origQueue;
    player.index = origIndex;
    player.fading = origFading;
    player.active = origActive;
    saveSettings({ autoMix: false, transitionStyle: 'blend', beatmatchMasterBpm: null });
  });

  // Lightweight recursive lookup (test browser stub stores children in childNodes)
  const findAll = (node, cls, acc = []) => {
    if (!node) return acc;
    if (node.classList?.contains?.(cls) || (typeof node.className === 'string' && node.className.split(/\s+/).includes(cls))) acc.push(node);
    for (const ch of (node.childNodes || node.children || [])) findAll(ch, cls, acc);
    return acc;
  };
  const findOne = (node, cls) => findAll(node, cls)[0] || null;
  const textOf = node => (node?.textContent || (node?.childNodes || []).map(c => textOf(c)).join(''));

  // Header should have Options popover (closed by default) and Master BPM 170 lock button
  const optsBtn = findOne(page, 'dj-opts-btn');
  const optsPop = findOne(page, 'dj-opts-popover');
  const bpmLock = findOne(page, 'dj-bpm-lock');
  assert.ok(optsBtn && optsPop && bpmLock, 'minimal header renders Options popover and Master BPM lock');
  assert.ok(optsPop.hidden === true || optsPop.attributes?.has('hidden'), 'popover starts hidden');
  assert.match(textOf(bpmLock), /170/);
  optsBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(optsPop.hidden, false, 'clicking Options opens popover');
  optsBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(optsPop.hidden, true, 'clicking Options again closes popover');

  // Up next row 0 = Track Outgoing A (side A, current), row 1 = Track Incoming B (side B, next), row 2 = Track Queued C
  const rows = findAll(page, 'dj-crate-row');
  assert.equal(rows.length, 3);
  assert.equal(textOf(findOne(rows[0], 'dj-crate-name')), 'Track Outgoing A');
  assert.equal(textOf(findOne(rows[0], 'dj-crate-idx')), 'A');
  assert.equal(textOf(findOne(rows[1], 'dj-crate-name')), 'Track Incoming B');
  assert.equal(textOf(findOne(rows[1], 'dj-crate-idx')), 'B');
  assert.equal(textOf(findOne(rows[2], 'dj-crate-name')), 'Track Queued C');
  assert.ok(findOne(page, 'dj-organize-btn'), 'renders Organiser (Smart Match) button in Up next header');
});

test('organizePlaylistSmartMatch reorders entire queue (respecting shuffle) and Master BPM Lock shows rock-solid BPM without jitter', async t => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(globalThis, 'setTimeout', () => 0);
  t.mock.method(globalThis, 'clearInterval', () => {});
  t.mock.method(globalThis, 'clearTimeout', () => {});

  const p = new player.constructor();
  t.after(() => {
    p.stopLock();
    p.cancelSmartOrganize();
    p.fading = null;
    saveSettings({ autoMix: false, transitionStyle: 'blend', beatmatchMasterBpm: null, djSmartMatch: false });
  });
  cues._reset(); mixmemory.reset(); mixlearn.reset();

  const t0 = { id: 9701, title: 'Current 170', duration: 240000 };
  const t1 = { id: 9702, title: 'Slow 128', duration: 240000 };
  const t2 = { id: 9703, title: 'Match 172', duration: 240000 };
  const t3 = { id: 9704, title: 'Match 174', duration: 240000 };
  p.queue = [t0, t1, t2, t3]; p.index = 0; p.active = 0; p.loadId = 15; p.shuffle = true;
  p.decks[0].track = t0;
  Object.assign(p.decks[0].audio, { currentTime: 30, duration: 240, playbackRate: 1, paused: false });
  p.normalizer = { ctx: { currentTime: 10 }, addDeck: () => true, setEqualizer() {} };
  t.mock.method(p, 'prepareNext', () => {});

  const mkA = (bpm, tonic) => ({ grid: { bpm, period: 60 / bpm, offset: 0, confidence: 0.95, phrase: true }, bpm, confidence: 0.95, key: { tonic, mode: 'minor', confidence: 0.85 }, full: true, duration: 240 });
  p.trackAnalyses.set(t0.id, mkA(170, 9));
  p.trackAnalyses.set(t1.id, mkA(128, 0));
  p.trackAnalyses.set(t2.id, mkA(172, 9));
  p.trackAnalyses.set(t3.id, mkA(174, 4));

  saveSettings({ autoMix: true, transitionStyle: 'beatmatch', beatmatchMasterBpm: 'smart', djSmartMatch: true });
  const ok = await p.organizePlaylistSmartMatch();
  assert.equal(ok, true);
  assert.deepEqual(p.queue.slice(1, 3).map(x => x.id), [t2.id, t3.id], 'places 172 and 174 BPM ahead of 128 BPM');
  assert.ok(p.smartMasterBpm >= 170 && p.smartMasterBpm <= 174, `Smart Auto Master BPM adapted automatically (${p.smartMasterBpm})`);

  // During an active Master BPM Lock mix, even if incoming audio has a +0.3% PLL micro-nudge, displayed liveBpm stays rock-solid!
  const master = p.effectiveMasterBpm();
  p.fading = { from: t0, to: t2, outgoing: p.decks[0], incoming: p.decks[1], seconds: 32, progress: 0.4, startedAt: null, style: 'blend', genre: 'beatmatch' };
  p.decks[0].audio.playbackRate = master / 170;
  p.decks[1].audio.playbackRate = (master / 172) * 1.003; // simulate +0.3% PLL phase trim
  p.lock = {
    timer: 1,
    outgoing: p.decks[0].audio,
    incoming: p.decks[1].audio,
    outTarget: master / 170,
    target: master / 172,
    match: { gridOut: p.trackAnalyses.get(t0.id).grid, gridIn: p.trackAnalyses.get(t2.id).grid, ratio: 170 / 172 },
    bridge: { lockedMaster: master, nativeBpmIn: 172, dualRamp: false },
    isPrelocked: () => true,
    stop() {}
  };
  const snap = p.djSnapshot();
  near(snap.deckA.liveBpm, master, 1e-6);
  near(snap.deckB.liveBpm, master, 1e-6);
});
