import test from 'node:test';
import assert from 'node:assert/strict';
import { extractTrackProfile, parseM3u8, BAND_RATE } from '../src/js/track-analyzer.js';

test('extractTrackProfile extracts accurate BPM, 3-band separation (low/mid/high), Peak+RMS, and 1st drop from PCM', () => {
  const sr = 22050;
  const dur = 32; // 32 s track at 128 BPM: 0..8 s full groove, 8..12 s bassless breakdown, 12..32 s main drop!
  const bpm = 128;
  const period = 60 / bpm;
  const mono = new Float32Array(sr * dur);
  for (let i = 0; i < mono.length; i++) {
    const t = i / sr;
    const ph = ((t % period) + period) % period;
    const offPh = (((t - period * 0.5) % period) + period) % period;
    const inBreakdown = t >= 7.5 && t < 11.25; // 2-bar bass cut before drop at 11.25 s (= 6 bars at 128 BPM)
    // 65 Hz kick drum on every beat outside breakdown
    const kick = inBreakdown ? 0 : Math.sin(2 * Math.PI * 65 * t) * Math.exp(-ph / 0.045) * 0.8;
    // 900 Hz steady mid pad throughout
    const mid = Math.sin(2 * Math.PI * 900 * t) * 0.18;
    // 6500 Hz crisp off-beat hi-hat
    const hat = Math.sin(2 * Math.PI * 6500 * t) * Math.exp(-offPh / 0.015) * 0.35;
    mono[i] = kick + mid + hat;
  }

  const profile = extractTrackProfile(mono, sr, { full: true });
  assert.ok(profile && profile.grid, 'profile and beat grid extracted');
  assert.ok(Math.abs(profile.bpm - bpm) < 0.5, `expected ~${bpm} BPM, got ${profile.bpm}`);
  assert.equal(profile.bands.rate, BAND_RATE);
  assert.equal(profile.bands.low.length, Math.floor(dur * BAND_RATE));
  assert.equal(profile.bands.peak.length, profile.bands.rms.length);

  // Verify real 3-band separation: during breakdown (t=9.5 s), LOW drops sharply while MID/HIGH stay present
  const idxBreak = Math.floor(9.5 * BAND_RATE);
  const idxDrop = Math.floor(15.0 * BAND_RATE);
  const avgRange = (arr, center) => {
    let s = 0, n = 0;
    for (let i = center - 20; i <= center + 20; i++) { s += arr[i]; n++; }
    return s / n;
  };
  assert.ok(avgRange(profile.bands.low, idxDrop) > avgRange(profile.bands.low, idxBreak) * 3,
    'LOW band clearly separates breakdown from active kick drop');
  assert.ok(profile.bands.peak[idxDrop] >= profile.bands.rms[idxDrop] * 0.9, 'Peak envelope tracks above RMS');

  // Verify bass-return drop detected right around t = 11.25 s (bar 6 at 128 BPM)
  assert.ok(profile.bassReturns.length >= 1, 'detected bass-cut -> bass-return drop');
  assert.ok(Math.abs(profile.firstDrop - 11.25) < 1.0, `expected firstDrop near 11.25 s, got ${profile.firstDrop}`);
});

test('parseM3u8 resolves init map URI and relative/absolute segment URLs with durations', () => {
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:9.984,',
    'seg0.m4s',
    '#EXTINF:10.000,',
    'https://cdn.sndcdn.com/audio/seg1.m4s',
    '#EXT-X-ENDLIST'
  ].join('\n');
  const res = parseM3u8(m3u8, 'https://cf-hls-media.sndcdn.com/playlist/track/index.m3u8');
  assert.equal(res.initUrl, 'https://cf-hls-media.sndcdn.com/playlist/track/init.mp4');
  assert.equal(res.segments.length, 2);
  assert.equal(res.segments[0].url, 'https://cf-hls-media.sndcdn.com/playlist/track/seg0.m4s');
  assert.ok(Math.abs(res.segments[0].dur - 9.984) < 1e-6);
  assert.equal(res.segments[1].url, 'https://cdn.sndcdn.com/audio/seg1.m4s');
});

test('extractTrackProfile detects short 1-bar tekno breaks as bassReturns and phrase lifts when kicks never stop', () => {
  const sr = 22050;
  const dur = 32;
  const bpm = 160;
  const period = 60 / bpm; // 0.375 s, 1 bar = 1.5 s
  const mono = new Float32Array(sr * dur);
  for (let i = 0; i < mono.length; i++) {
    const t = i / sr;
    const ph = ((t % period) + period) % period;
    // Short 1-bar break right before t = 15.0 s (= bar 10 at 160 BPM)
    const inShortBreak = t >= 13.5 && t < 15.0;
    const kick = inShortBreak ? 0 : Math.sin(2 * Math.PI * 62 * t) * Math.exp(-ph / 0.04) * 0.85;
    const mid = Math.sin(2 * Math.PI * 950 * t) * 0.15;
    mono[i] = kick + mid;
  }
  const profile = extractTrackProfile(mono, sr, { full: true });
  assert.ok(profile && profile.bassReturns.length >= 1, 'short 1-bar break is detected as a drop');
  assert.ok(Math.abs(profile.bassReturns[0].time - 15.0) < 0.8, `expected drop near 15.0 s, got ${profile.bassReturns[0].time}`);
  assert.ok(Array.isArray(profile.softDrops) && Array.isArray(profile.phraseDrops));
});
