// Auto mix: DJ-style transitions between songs.
// While a song plays, Quantm listens to each deck's low end (the kick drum) and works out its
// tempo and where the beats fall (beats.js). The next song is pre-played silently for a few
// seconds so its beats are known too. During the mix the incoming song is sped up or slowed
// down slightly so its beats stay on top of the outgoing song's, and the two songs swap bass
// halfway through (normalizer.js), like a DJ does, handing the mids and highs over too. When a song's
// downbeat is known the mix starts and ends on its phrase lines and the incoming song enters on its own
// bar 1 (phraseMix, alignedStart). Songs without a clear beat get a normal crossfade with the bass swap.
// The same polling also maps where each song is sung (vocals.js) so two singers don't overlap, and a song whose
// beat stops before the end gets a loop of its last clean bars or an echo-out (endings.js, barloop.js, echoout.js).

import * as beats from './beats.js';
import { ChromaAccumulator, estimateKey } from './keys.js';
import { bridgeRatesAt, computePhaseResnap, glideDuration, hermiteGlide, smootherstep, findCalmWindow, GLIDE_PROFILES, normalizeGlideProfile, DEFAULT_GLIDE_PROFILE } from './beatmatch.js';
import { djTuning } from './dj-tuning.js';

/** Live kick lead between the decks on the kick event chosen in dj-tuning.js; falls back to < 180 Hz when a deck lacks it. */
export function measureLeadFor(signal, slice, beatSec) {
  const last = slice.at(-1);
  if (signal === 'attack' && Number.isFinite(last?.am) && Number.isFinite(last?.bm)) return beats.measureAttackLead(slice, beatSec);
  if (signal === 'rms' && Number.isFinite(last?.af) && Number.isFinite(last?.bf)) return beats.measureEnergyLead(slice, 'af', 'bf', beatSec);
  return beats.measureKickLead(slice, beatSec);
}

const POLL_MS = 10;
const KEEP_SECONDS = 40;          // how much of each deck's recent playing is kept for analysis
const MAX_SAMPLES = Math.ceil((KEEP_SECONDS + 5) * 1000 / POLL_MS * 1.5); // safety cap on one deck's samples
// below this the beat isn't trusted (ambient, spoken word, ...). Tuned on real songs: hip-hop's
// correct readings score from about 0.25, wrong readings stayed under 0.22
const MIN_CONFIDENCE = 0.25;
export const ANALYZE_SECONDS = 7; // how much of the next song is pre-played to find its beat
export const ANALYZE_MAX_SECONDS = 12; // ...or longer, up to this, when its intro has no drums
const LOCK_MS = 30;               // 33 Hz PI phase-locked loop tick
const GLIDE_MS = 40;              // 25 Hz post-mix tempo glide tick
const CATCH_UP_SECONDS = 2;       // the first seconds of a mix may correct slightly faster while silent/quiet
const DEAD_ZONE = 0.002;          // soft dead-zone (2 ms): continuous at boundary so proportional term never limit-cycles
const INTEGRAL_GAIN = 0.65;       // PI integral gain: cancels steady-state BPM estimation mismatch cleanly
const INTEGRAL_LIMIT = 0.020;     // anti-windup cap (+/-2.0% residual tempo trim — cancels real BPM error without wild swings)
const AUDIBLE_NUDGE_LIMIT = 0.012;// max +/-1.2% transient phase nudge while audible
const MASTER_LOCK_NUDGE_LIMIT = 0.005; // tight +/-0.5% cap when Master BPM Lock is engaged & aligned
const PHASE_PULL_NUDGE_LIMIT = 0.018; // proportional phase pull (integrator stays frozen >= 32 ms so zero overshoot!)
const HARD_SNAP_THRESHOLD = 0.024; // >= 24 ms measured kick offset triggers a click-free DelayNode snap on incoming deck
const HARD_SNAP_COOLDOWN_MS = 1800; // wait for a fresh correlation window after a snap (never ping-pong)
const INITIAL_SNAP_CONFIRM_MS = 450; // fast 0.45 s double-check on 1st kick entry after drumless intro (blocks 1-frame boundary noise!)
const HARD_SNAP_CONFIRM_MS = 1600;  // 2nd+ snap confirmation must come from a genuinely non-overlapping window (>= 1.6 s apart)
const OFFBEAT_CONFIRM_MS = 1800;    // sudden >= 32%-beat jump requires 2 independent windows (>= 1.8 s apart) to reject fills/off-beats!
const HARD_SNAP_MAX = 3;          // safety cap per mix (only pre-bass-swap incoming snaps)
const DELAY_MIN_SEC = 0.002;
const DELAY_MAX_SEC = 0.398;
const PRELOCK_NUDGE_LIMIT = 0.035;// silent pre-lock catch-up ceiling (big offsets are snapped directly via resnapIfSilent)
const RATE_EPS = 0.0002;          // minimum playbackRate delta before writing to the audio element
const RELEASE_SECONDS = 8;        // fallback release length if adaptive duration is unavailable
const PRELOCK_TOLERANCE = 0.012;  // 12 ms: kicks must sit within this window before opening the incoming fader
const PRELOCK_TICKS = 4;          // 4 consecutive ticks (~120 ms) of stable kick lock before opening gain
const PRELOCK_MAX_MS = 2800;      // safety ceiling so a slow stream or drumless intro never stalls the transition
const AUDIO_SAMPLE_MS = 10;       // 100 Hz synchronous pre-fader kick sampling during active lock
const AUDIO_RING_SEC = 6.8;       // seconds of synchronized real-clock kick envelopes kept for correlation & full -6 s scope
const AUDIO_PRELOCK_MIN_SEC = 1.4;// minimum audio kick window to measure WSOLA/decoder lag during silent prelock
const AUDIO_PRELOCK_WAIT_MS = 1850;// max time prelock waits for an acoustic kick reading before trusting the grid
const AUDIO_CHECK_MS = 350;       // interval between continuous audio-to-audio kick phase refinements

const wrapSigned = (sec, period) => {
  if (!(period > 0)) return sec;
  return ((((sec / period) + 0.5) % 1) + 1) % 1 * period - period * 0.5;
};

const KEY_EVERY = 0.15;           // media seconds between spectra fed to key detection (a few times a second is plenty)
const KEY_EDGE = 10;              // the first and last seconds are intro noise, fades and outros: not the song's key
const KEY_MIN_SECONDS = 30;       // of music sampled before the key is trusted at all
const KEY_MIN_FRAMES = 100;       // ...and tonal frames kept (drum hits and silence are thrown away by the accumulator)
const KEY_MIDDLE = [0.2, 0.8];    // the steady middle of a song counts fully; the ends count less
const KEY_EDGE_WEIGHT = 0.6;

/**
 * Listens for a song's musical key while it plays. The beat watcher hands it the deck's spectrum a few
 * times a second (reusing the deck's analyser, no extra node); the spectra pile up as pitch-class energy
 * (keys.js) and estimate() reads the key off them. Nothing is sampled while paused, seeking, muted, in
 * the first or last seconds, during silence, or while the playback speed shifts the pitch.
 */
export class KeyListener {
  constructor({ duration = 0 } = {}) {
    this.duration = duration > 0 ? duration : 0;
    this.acc = null;
    this.last = -Infinity;
    this.span = 0;      // seconds of music sampled
    this.cached = null; // [frames, estimate]
  }

  /** Take one spectrum from `norm.spectrum(audio)` if it is time; returns whether one was taken */
  sample(audio, norm) {
    if (audio.paused || audio.seeking || audio.muted || typeof norm.spectrum !== 'function') return false;
    // a deck whose pitch follows its speed (Nightcore, Slowed, a custom speed with keep pitch off) plays the song in another
    // key: that spectrum must never be filed under the song's own key, so nothing is taken from it (what was heard before stays)
    if (audio.preservesPitch === false && Math.abs((audio.playbackRate || 1) - 1) > 0.005) return false;
    const t = audio.currentTime;
    if (t < this.last) this.last = -Infinity; // a seek back
    if (t - this.last < KEY_EVERY) return false;
    if (t < KEY_EDGE || (this.duration > 0 && t > this.duration - KEY_EDGE)) return false;
    const spectrum = norm.spectrum(audio);
    if (!spectrum) return false;
    try {
      this.acc ??= new ChromaAccumulator({ sampleRate: spectrum.sampleRate, fftSize: spectrum.fftSize });
    } catch { return false; }
    const place = this.duration > 0 ? t / this.duration : 0.5;
    const before = this.acc.frames;
    this.acc.add(spectrum.db, place >= KEY_MIDDLE[0] && place <= KEY_MIDDLE[1] ? 1 : KEY_EDGE_WEIGHT);
    // time only counts when the frame was tonal (not silence or a drum hit)
    if (this.acc.frames > before) this.span += this.last > -Infinity && t - this.last < 1 ? t - this.last : KEY_EVERY;
    this.last = t;
    return true;
  }

  /** The key heard so far ({ key, camelot, name, confidence, chroma }), or null until enough music has been heard */
  estimate() {
    const acc = this.acc;
    if (!acc || acc.frames < KEY_MIN_FRAMES || this.span < KEY_MIN_SECONDS) return null;
    if (this.cached?.[0] === acc.frames) return this.cached[1];
    const chroma = acc.chroma();
    const found = estimateKey(chroma);
    const result = found && { ...found, chroma: Array.from(chroma, v => Math.round(v * 10000) / 10000) };
    this.cached = [acc.frames, result];
    return result;
  }
}

/** Records the low-end energy of the decks it watches, stamped with each deck's media time */
export class BeatWatcher {
  constructor(normalizer) {
    this.norm = normalizer;
    this.watched = new Map(); // <audio> → [{ t, v }]
    this.grids = new WeakMap();
    this.keys = new Map();  // <audio> → KeyListener: decks whose song's key is being learned
    this.vocals = new Map(); // <audio> → VocalRecorder: decks whose song's singing is being mapped (vocals.js)
    this.timer = null;
  }

  watch(audio) {
    if (!this.watched.has(audio)) this.watched.set(audio, []);
    if (!this.timer) this.timer = setInterval(() => this.poll(), POLL_MS);
  }

  /** Learn the key of the song on this deck while it is watched (null stops) */
  listenForKey(audio, listener) {
    if (listener) this.keys.set(audio, listener);
    else this.keys.delete(audio);
  }

  /** Map the singing of the song on this deck while it is watched (null stops) */
  listenForVocals(audio, recorder) {
    if (recorder) this.vocals.set(audio, recorder);
    else this.vocals.delete(audio);
  }

  unwatch(audio) {
    this.watched.delete(audio);
    this.grids.delete(audio);
    this.keys.delete(audio);
    this.vocals.delete(audio);
    if (!this.watched.size && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  isWatching(audio) { return this.watched.has(audio); }

  poll() {
    for (const [audio, samples] of this.watched) {
      if (audio.paused || audio.seeking) continue;
      const energy = this.norm.beatEnergy(audio);
      if (!energy) continue;
      const t = audio.currentTime;
      // Never analyze across a seek or a stalled stream as if the gap were silence.
      if (samples.length && (t < samples.at(-1).t - 0.5 || t - samples.at(-1).t > 0.5)) {
        samples.length = 0;
        this.grids.delete(audio);
      }
      // A stalled stream keeps the same time: nothing new was heard, so add nothing (and keep the list bounded).
      if (samples.length && t <= samples.at(-1).t) continue;
      samples.push({ t, v: energy.low, h: energy.high, f: energy.full });
      this.keys.get(audio)?.sample(audio, this.norm);
      this.vocals.get(audio)?.sample(audio, this.norm);
      if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
      if (samples[0].t < t - KEEP_SECONDS - 5) {
        const keep = samples.findIndex(s => s.t >= t - KEEP_SECONDS);
        samples.splice(0, keep);
      }
    }
  }

  /** Seconds of media heard since watching started (or since the last seek back) */
  heard(audio) {
    const samples = this.watched.get(audio);
    return samples && samples.length > 1 ? samples[samples.length - 1].t - samples[0].t : 0;
  }

  /** Average energy of the last `seconds` the deck played, ignoring quiet breaks (like the loudness meter's gate), or null */
  loudness(audio, seconds = 20) {
    const samples = this.watched.get(audio);
    if (!samples || samples.length < 100) return null;
    const end = samples[samples.length - 1].t;
    const values = samples.filter(s => s.t >= end - seconds && s.f > 1e-7).map(s => s.f);
    if (values.length < 100) return null;
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const loud = values.filter(v => v > mean * 0.1);
    return loud.reduce((a, b) => a + b, 0) / loud.length;
  }

  /** Readings newer than media time `after` (all of them after a seek back), for the song memory */
  since(audio, after) {
    const samples = this.watched.get(audio);
    if (!samples || !samples.length) return [];
    if (samples[samples.length - 1].t < after) return samples.slice();
    let i = samples.length;
    while (i > 0 && samples[i - 1].t > after) i--;
    return samples.slice(i);
  }

  /**
   * Beat grid from a recent contiguous drum region, in media time; null if there's no clear beat.
   * bpm: the song's tempo when its memory knows it, so only the beat's position is worked out.
   * skipLast: leave out the most recent seconds (an outro that lost its kick).
   */
  grid(audio, seconds = 20, bpm = null, skipLast = 0) {
    const samples = this.watched.get(audio);
    if (!samples || samples.length < 2) return null;
    const end = samples[samples.length - 1].t - skipLast;
    const key = `${seconds}/${bpm}/${skipLast}`;
    const cache = this.grids.get(audio);
    if (cache?.samples === samples && cache.key === key && end >= cache.end && end - cache.end < 0.75) return cache.grid;
    let best = null, bestScore = -Infinity;
    // A 20 s window may straddle a breakdown or a drumless tail. Find actual
    // contiguous beat regions rather than making the entire window pass or fail.
    for (const age of [0, 8, 16]) {
      for (const span of [...new Set([seconds, 12, 8])]) {
        const points = samples.filter(s => s.t >= end - age - span && s.t <= end - age);
        if (points.length < 2 || points.at(-1).t - points[0].t < Math.min(span - 0.1, 4)) continue;
        let start = 0;
        for (let i = 1; i < points.length; i++) if (points[i].t - points[i - 1].t > 0.25) start = i;
        const region = points.slice(start);
        const grid = beats.analyze(region, bpm ? { bpm } : {});
        const score = grid?.confidence - age * 0.004;
        if (grid?.confidence >= MIN_CONFIDENCE && score > bestScore) {
          best = { ...grid, from: region[0].t, to: region.at(-1).t };
          bestScore = score;
        }
        if (age === 0 && span === seconds && grid?.confidence >= 0.6) break;
      }
      if (best?.confidence >= 0.6 && age === 0) break;
    }
    this.grids.set(audio, { key, end, samples, grid: best });
    return best;
  }
}

/**
 * How two songs line up: the incoming song's playback-rate factor and its grid at the tempo used
 * (a half- or double-time match changes the beat length). null when they can't be beat-matched.
 */
export function matchTempo(gridOut, gridIn, maxStretch = 0.08) {
  if (!gridOut || !gridIn) return null;
  const match = beats.tempoRatio(gridOut.bpm, gridIn.bpm, maxStretch);
  if (!match) return null;
  const gridIn2 = Object.assign({}, gridIn, { bpm: match.bpmIn, period: 60 / match.bpmIn,
    offset: gridIn.downbeat ?? gridIn.offset });
  // both songs' bar 1 is known and the match keeps the beat length (no half/double-time): bars can line up too
  const bars = gridOut.phrase && gridIn.phrase && Number.isFinite(gridOut.downbeat) && Number.isFinite(gridIn.downbeat) &&
    Math.abs(gridIn2.period / gridIn.period - 1) < 0.02;
  return { ratio: match.ratio, gridOut, gridIn: gridIn2, ...(bars ? { bars: true } : {}) };
}

const wrap1 = (x) => x - Math.floor(x);

/**
 * Where the incoming song should start (at or after `from`) so it lands in phase with the outgoing song now:
 * on the same beat, and on the same beat of the bar when both songs' downbeats are known (match.bars),
 * so bar 1 meets bar 1 and the phrases line up.
 */
export function alignedStart(match, outgoingTime, from, { nearest = false } = {}) {
  if (match.bars) {
    const barOut = 4 * match.gridOut.period, barIn = 4 * match.gridIn.period;
    const want = wrap1((outgoingTime - match.gridOut.downbeat) / barOut);
    const have = wrap1((from - match.gridIn.downbeat) / barIn);
    let shift = want - have;
    if (nearest) {
      if (shift >= 0.5) shift -= 1;
      else if (shift < -0.5) shift += 1;
      const cand = from + shift * barIn;
      return cand >= 0 ? cand : cand + barIn;
    }
    if (shift < 0) shift += 1;
    return from + (shift > 1 - 1e-6 ? 0 : shift) * barIn;
  }
  const want = beats.beatPhase(match.gridOut, outgoingTime);
  const have = beats.beatPhase(match.gridIn, from);
  let shift = want - have;
  if (nearest) {
    if (shift >= 0.5) shift -= 1;
    else if (shift < -0.5) shift += 1;
    const cand = from + shift * match.gridIn.period;
    return cand >= 0 ? cand : cand + match.gridIn.period;
  }
  if (shift < 0) shift += 1;
  return from + shift * match.gridIn.period;
}

export const MAX_MIX_SECONDS = 24;
/**
 * How many media seconds the mix should last at this tempo: the longest of 64, 32 or 16 beats that
 * fits in 24 s (`max`: a filter fade allows longer), times the learned length factor (kept to whole 8-beat phrases).
 */
export function mixSeconds(grid, rate = 1, factor = 1, max = MAX_MIX_SECONDS) {
  if (!grid) return Math.min(max, Math.max(4, 8 * factor)) * rate;
  const beat = grid.period / rate;
  const choices = max >= 38 ? [128, 64, 32, 16] : [64, 32, 16];
  const n = choices.find(beats => beats * beat <= max) || 16;
  const scaled = Math.max(8, Math.round(n * factor / 8) * 8);
  return Math.min(max, Math.max(4, scaled * beat)) * rate;
}

/** A memory entry's beat grid in the shape beats.js uses, or null when it isn't trusted. `phrase` marks a downbeat that was really heard (the first sustained drums), not just the first beat line. */
export function memoryGrid(entry) {
  if (!entry || !(entry.period > 0) || !Number.isFinite(entry.offset) || !(entry.confidence >= 0.25)) return null;
  return { bpm: entry.bpm || 60 / entry.period, period: entry.period, offset: entry.offset, confidence: entry.confidence,
    downbeat: entry.downbeat ?? entry.offset, ...(entry.downbeat != null ? { phrase: true } : {}) };
}

const PHRASE_BARS = [32, 16, 8, 4];  // whole-phrase mix lengths (4 only where 8 would not fit the longest mix)
const PHRASE_LINE = 8;               // mixes start on a multiple of this many bars from the song's downbeat
const MIN_PHRASE_CONFIDENCE = 0.35;  // a shakier beat can't carry bar lines across a whole song
export const PHRASE_LEAD = ANALYZE_SECONDS + 1; // media seconds of look-ahead the next song needs before the mix begins

/**
 * Phrase-perfect timing for an Auto mix out of a song whose grid has a known downbeat (grid.phrase):
 * the mix starts on a bar line that is a whole number of 8-bar phrases from the downbeat, lasts 8, 16 or
 * 32 bars (4 on very slow songs, starting on its own 4-bar lines) and ends as a phrase ends, like a DJ counting bars. Everything in media seconds.
 *   outroStart: where the drums leave the outgoing song (when known): the mix begins at the phrase there
 *   factor: the learned length factor (the nearest whole-phrase length to what it asks for is used)
 * Returns { at, span, bars } or null (no downbeat, mix would be too short, start too early or too soon): then the beat-aligned timing stands.
 */
export function phraseMix({ grid, dur, now = 0, rate = 1, outroStart = null, factor = 1, maxSeconds = MAX_MIX_SECONDS,
  minBars = 0, askBars = null, room = Infinity }) {
  if (!grid?.phrase || !(grid.period > 0) || !Number.isFinite(grid.downbeat) || !(grid.confidence >= MIN_PHRASE_CONFIDENCE) ||
      !(dur > 0)) return null;
  const bar = 4 * grid.period, line = PHRASE_LINE * bar, origin = grid.downbeat;
  // askBars/minBars/room serve the longer blends (longBlend): a fixed ask, a shortest length, and the most media seconds the mix may span
  const want = askBars || mixSeconds(grid, rate, factor, Math.max(maxSeconds, MAX_MIX_SECONDS)) / bar; // a lower ceiling (clashing keys) keeps the usual ask
  const fits = PHRASE_BARS.filter(bars => bars >= minBars && bars * bar <= maxSeconds * rate + 1e-6 && bars * bar <= room + 1e-6);
  const lengths = fits.filter(bars => bars >= 8).length ? fits.filter(bars => bars >= 8) : fits.slice(-1);
  if (!lengths.length) return null;
  const earliest = Math.max(now + PHRASE_LEAD * rate, dur * 0.75), slack = 0.3 * rate;
  let best = null;
  for (const bars of lengths) {
    const span = bars * bar, step = Math.min(PHRASE_LINE, bars) * bar; // a 4-bar mix counts its own bars
    const first = Math.ceil((earliest - origin) / step - 1e-9), last = Math.floor((dur - span + slack - origin) / step + 1e-9);
    for (let k = first; k <= last; k++) {
      const at = origin + k * step, end = at + span;
      // outro known: start where it starts (never well into its drumless part); else end where the song ends
      const place = outroStart != null ? Math.abs(at - outroStart) / bar + (at > outroStart + bar / 2 ? 1.5 * (at - outroStart) / bar : 0)
        : Math.max(0, dur - end) / bar;
      // keep the length near what was asked for; a 16-bar line is a stronger phrase than an 8-bar one
      const cost = place + 2 * Math.abs(Math.log2(bars / want)) - (k % 2 === 0 ? 0.25 : 0);
      if (!best || cost < best.cost) best = { cost, at, span, bars, tail: dur - end };
    }
  }
  // a song that doesn't end near a phrase of its own (more than a phrase or ~20 s of it would be skipped) keeps the beat-aligned timing
  if (!best || (outroStart == null ? best.tail > Math.min(PHRASE_LINE * bar, 20 * rate) : Math.abs(best.at - outroStart) > line)) return null;
  return { at: best.at, span: best.span, bars: best.bars };
}

// ---- longer blends: a pair that fits well may blend over a whole 16 or 32 bars, past the usual 24 s ----

export const LONG_MIX_SECONDS = 48;     // hard cap (seconds of the outgoing song at normal speed) for a longer blend
export const LONG_MIX_STRETCH = 0.03;   // the two tempos must match within this much speed change (same-time only: no half or double time)
export const LONG_MIN_BARS = 16;        // a longer blend is at least this many bars, and always a whole phrase (16 or 32)
export const LONG_KEYS = ['same', 'relative', 'neighbor']; // Camelot relations (keys.js) that may blend long
const LONG_GRID_CONFIDENCE = 0.6;       // both beat grids must be at least this firm, with a heard downbeat
const LONG_MIN_LEARNED = 0.95;          // a learned length (mixlearn base, not the random try) below this: taste learning wants shorter blends here, so the usual length stays
const LONG_ASK_32 = 1.1;                // a learned length at or above this asks for 32 bars rather than 16
const LONG_OUTRO_SLACK = 1;             // bars: the blend may begin this much before the outgoing song's drums leave

/**
 * Whether a pair fits well enough for a blend longer than the usual 24 s, and how long to ask for. Everything is
 * checked on what is known when the mix is planned; any doubt keeps today's blend (`ok: false` with the reason).
 *   grid, gridIn: the two songs' beat grids (firm, with a heard downbeat each)   relation: mixorder.keyRelation of the pair
 *   genreStyle: Auto's genre style for the pair (null when it asks for nothing special: quick cut, double drop, filter fade stay as they are)
 *   base: the learned length factor (mixlearn choice.base.length); under 0.95 shorter blends are preferred; 1.1 and up asks for 32 bars
 *   incoming: { downbeat, drop (confirmed drop time or null), duration } of the next song
 * Returns { ok: true, askBars, reason } or { ok: false, why }.
 */
export function longBlendFits({ grid, gridIn, relation, genreStyle = null, base = 1, incoming = {}, rate = 1, onlyBars = null }) {
  const no = why => ({ ok: false, why });
  if (genreStyle) return no('genre style');
  if (!LONG_KEYS.includes(relation?.relation) || !relation.sure || relation.clash) return no('keys');
  const firm = g => g?.phrase && g.period > 0 && Number.isFinite(g.downbeat) && g.confidence >= LONG_GRID_CONFIDENCE;
  if (!firm(grid) || !firm(gridIn)) return no('beat');
  const match = matchTempo(grid, gridIn, LONG_MIX_STRETCH);
  if (!match?.bars || Math.abs(match.ratio - 1) > LONG_MIX_STRETCH) return no('tempo');
  if (!(base >= LONG_MIN_LEARNED)) return no('learned');
  const askBars = base >= LONG_ASK_32 ? 32 : LONG_MIN_BARS;
  // The incoming song must not drop into the middle of the blend, nor run out. Both are judged on where it really starts
  // (startFor(span): after clamping at 0, a short intro starts the song early) and how far it advances over the whole blend.
  // A 32-bar ask that would drop mid-blend is shortened to the longest whole phrase that clears the drop (16 bars).
  const bar = 4 * grid.period, maxSpan = LONG_MIX_SECONDS * rate, ratio = match.ratio || 1;
  if (onlyBars && onlyBars * bar > maxSpan + 1e-6) return no('too long'); // e.g. a slower playback speed stretched a planned blend past the ceiling
  const downbeat = Number.isFinite(incoming.downbeat) ? incoming.downbeat : gridIn.downbeat;
  const startFor = incoming.startFor || (span => Math.max(0, downbeat - span / 2));
  let why = 'incoming drop';
  for (const bars of [32, 16].filter(b => onlyBars ? b === onlyBars : b <= askBars)) {
    const span = Math.min(maxSpan, bars * bar);
    if (!incomingClearsDrop({ drop: incoming.drop, startAt: startFor(span), span, ratio })) { why = 'incoming drop'; continue; }
    if (incoming.duration > 0 && incoming.duration < 2 * span + 30) { why = 'incoming length'; continue; }
    return { ok: true, askBars: bars, reason: `keys and tempos match: ${bars}-bar blend` };
  }
  return no(why);
}

/** Whether the incoming song's drop stays out of a blend: the blend plays `span * ratio` seconds of it from `startAt`. A drop already behind the start (or unknown) is no concern. */
export function incomingClearsDrop({ drop, startAt, span, ratio = 1 }) {
  if (!Number.isFinite(drop)) return true;
  return drop < startAt - 1 || drop >= startAt + span * ratio - 1;
}

/** Where a longer blend runs: phraseMix with the longer ceiling, a phrase of at least 16 bars, and no more than the outgoing song's own outro (known outro: from one bar before the drums leave). null: keep the usual blend. */
export function longPhraseMix({ grid, dur, now, rate = 1, outroStart = null, askBars = LONG_MIN_BARS, factor = 1 }) {
  if (!(grid?.period > 0)) return null;
  const bar = 4 * grid.period;
  const room = Number.isFinite(outroStart) ? Math.max(0, dur - outroStart) + LONG_OUTRO_SLACK * bar : Infinity;
  return phraseMix({ grid, dur, now, rate, outroStart: Number.isFinite(outroStart) ? outroStart : null, factor, maxSeconds: LONG_MIX_SECONDS,
    minBars: LONG_MIN_BARS, askBars, room });
}

// how much a start on a phrase line is worth, counted in bars of distance from the ideal start (the song's own
// ending, or where its drums leave): an 8-bar line up to 4 bars off (16-bar: 5) beats the nearest mid-phrase bar line
const LAB_LINE_BONUS = { 16: 5, 8: 4 };

/**
 * Where a Lab DJ blend of `bars` bars starts: on a bar line of the outgoing song, so the incoming song enters on a
 * bar. A downbeat that was really heard (grid.phrase) also gives 8- and 16-bar phrase lines, which win over a
 * mid-phrase bar line unless they are more than 4 bars (5 for 16) off. Without one the bars are a guess counted from the
 * first beat (still bar lines, no phrase preference). The blend keeps its whole-bar length:
 *   outroStart: where the drums leave (when known): the start is the bar line nearest it, never well after it; else
 *               the blend ends with the song, skipping at most a phrase (or ~20 s) of the tail, like phraseMix
 * A blend longer than a quarter of the song may start before 75% of it (it cannot start any later and still fit).
 * Returns { at, span, bars, phrase } (phrase: it starts on an 8-bar line of a heard downbeat) or null (no grid,
 * no bar line in the window, or too late for the next song's look-ahead): then the blend ends with the song.
 */
export function labBlendStart({ grid, dur, now = 0, rate = 1, outroStart = null, bars }) {
  if (!(grid?.period > 0) || !(dur > 0) || !(bars >= 1)) return null;
  const bar = 4 * grid.period, span = bars * bar, line = PHRASE_LINE * bar;
  const origin = Number.isFinite(grid.downbeat) ? grid.downbeat : Number.isFinite(grid.offset) ? grid.offset : 0;
  const heard = !!grid.phrase && grid.confidence >= MIN_PHRASE_CONFIDENCE;
  const tailMax = Math.min(line, 20 * rate), latest = dur - span + 0.3 * rate;
  const notTooEarly = dur * 0.75 <= latest - bar ? dur * 0.75 : 0;
  const first = Math.ceil((Math.max(now + PHRASE_LEAD * rate, notTooEarly) - origin) / bar - 1e-9);
  const last = Math.floor((latest - origin) / bar + 1e-9);
  const hasOutro = Number.isFinite(outroStart);
  let best = null;
  // first look for a start near the outro; a song whose outro is out of reach ends with the song instead
  for (let pass = hasOutro ? 0 : 1; pass < 2 && !best; pass++) {
    for (let k = first; k <= last; k++) {
      const at = origin + k * bar, tail = dur - at - span;
      if (pass === 0 ? Math.abs(at - outroStart) > line : tail > tailMax) continue;
      const place = pass === 0 ? Math.abs(at - outroStart) / bar + (at > outroStart + bar / 2 ? 1.5 * (at - outroStart) / bar : 0)
        : Math.max(0, tail) / bar;
      const phraseLine = heard ? (k % 16 === 0 ? 16 : k % 8 === 0 ? 8 : 0) : 0;
      const cost = place - (LAB_LINE_BONUS[phraseLine] ?? 0);
      if (!best || cost < best.cost) best = { cost, at, phrase: phraseLine > 0 };
    }
  }
  return best && { at: best.at, span, bars, phrase: best.phrase };
}

export const CLASH_MIN_SECONDS = 8;  // shortest blend when the songs' keys clash and the phrase grid is not in use
const CLASH_MIN_BARS = 8;            // ...and when it is

/**
 * Songs in clashing keys sound worst while both play their melodies, so the blend gets half as long (the
 * bass/mid hand-over, set by the player, keeps the overlap thin). A DJ would shift the pitch, but the
 * playback rate here is what beat-locks the two songs; changing it would change the tempo, so the
 * key is never shifted.
 * `span` and `phrase` are the planned mix (media seconds; phraseMix's result or null); the rest is what
 * phraseMix was given. Returns { span, phrase } for the shorter plan (phrase null when the mix isn't on
 * the phrase grid), or null when it is already as short as it may be.
 */
export function shortenForClash({ span, phrase, grid, dur, now = 0, rate = 1, outroStart = null, factor = 1 }) {
  if (phrase && grid) {
    const bar = 4 * grid.period;
    const bars = Math.max(CLASH_MIN_BARS, phrase.bars / 2);
    if (bars >= phrase.bars) return null;
    // the same search with a lower ceiling: it keeps the phrase lines and the song's own ending
    const shorter = phraseMix({ grid, dur, now, rate, outroStart, factor, maxSeconds: bars * bar / rate + 1e-6 });
    return shorter && shorter.span < phrase.span ? { span: shorter.span, phrase: shorter } : null;
  }
  const floor = CLASH_MIN_SECONDS * rate;
  if (!(span > floor * 1.25)) return null;
  // whole bars when the beat is known, so the mix still ends on a bar
  const bar = grid?.period > 0 ? 4 * grid.period : 0;
  const half = bar ? Math.max(Math.ceil(floor / bar), Math.round(span / 2 / bar)) * bar : Math.max(floor, span / 2);
  return half < span - 1e-6 ? { span: half, phrase: null } : null;
}

/**
 * Keeps the incoming song's beats locked to the outgoing song's via a PI phase-locked loop (PLL),
 * optionally driving a synchronized dual-deck tempo bridge during the blend, and then gliding the
 * incoming song back to its native tempo along a C2 smootherstep / C1-continuous Hermite curve.
 */
export class BeatLock {
  constructor(outgoing, incoming, match, baseRate, lock = true, opts = {}) {
    this.outgoing = outgoing;
    this.incoming = incoming;
    this.match = match;
    this.baseRate = baseRate;
    this.bridge = opts.bridge || null;
    this.progress = typeof opts.progress === 'function' ? opts.progress : null;
    this.blendSeconds = Number.isFinite(opts.blendSeconds) && opts.blendSeconds > 0 ? opts.blendSeconds : 16;
    this.glideProfile = opts.glideProfile || DEFAULT_GLIDE_PROFILE;
    this.snapBars = !!opts.snapBars;
    this.prelock = !!opts.prelock;
    this.prelockStartedAt = null;
    this.prelockTicks = 0;
    this.prelockDone = !this.prelock;
    this.onPrelockReady = typeof opts.onPrelockReady === 'function' ? opts.onPrelockReady : null;
    this.bassCenter = typeof opts.bassCenter === 'function' ? opts.bassCenter : () => 0.5;
    this.outStart = typeof opts.outStart === 'function' ? opts.outStart : () => 0.74;
    this.onHardSnap = typeof opts.onHardSnap === 'function' ? opts.onHardSnap : null;
    this.onTelemetry = typeof opts.onTelemetry === 'function' ? opts.onTelemetry : null;
    this.varispeed = !!opts.varispeed;
    this.normalizer = typeof opts.normalizer?.beatEnergy === 'function' ? opts.normalizer : null;
    this.audioSamples = [];
    this.audioBiasHistory = []; // { t, bias } in open-loop unwrapped seconds for linear regression of WSOLA offset + BPM drift
    this.audioPhaseBias = 0;
    this.audioBiasRate = 0;
    this.audioCalibrated = false;
    this.firstAudioLocked = false;
    this.audioResnapped = false;
    this.audioResnapCount = 0;
    this.hardSnapCount = 0;
    this.audioHardSnapCount = 0;
    this.lastHardSnapAt = 0;
    this.pendingHardSnapLead = null;
    this.pendingHardSnapAt = 0;
    this.pendingJumpLead = null;
    this.pendingJumpAt = 0;
    this.gridLagTicks = 0;
    this.ignoreAudioUntil = 0;
    this.lastTelemetryAt = 0;
    this.maxObservedAudioMs = 0;
    this.lastHardSnap = null;
    this.snapSeekTimer = null;
    this.audioLeadMs = null;
    this.audioLeadAt = 0;
    this.lastAudioCheckAt = 0;
    this.outTarget = baseRate * (this.bridge?.outStart ?? 1);
    this.target = baseRate * (this.bridge?.inStart ?? match.ratio);
    this.startedAt = null;
    this.lastTickAt = null;
    this.error = null;
    this.integral = 0;
    this.lastSlope = 0;
    this.masterBpm = (this.bridge?.bpmStart ?? match.gridOut?.bpm ?? null);
    this.rampProgress = 0;
    this.resnapped = false;
    this.resnapCount = 0;
    this.lastResnapAt = 0;
    this.incomingStartPos = incoming.currentTime || 0;
    this.glide = null;
    this.glideInfo = null;
    this.timer = lock ? setInterval(() => this.tick(), LOCK_MS) : null;
    this.audioTimer = lock && this.normalizer ? setInterval(() => this.sampleAudio(), AUDIO_SAMPLE_MS) : null;
    if (lock) {
      this.applyDeckRate(incoming, this.target, true);
      if (this.bridge?.lockedMaster && !outgoing.ended) this.applyDeckRate(outgoing, this.outTarget, true);
    }
  }

  /**
   * Apply playbackRate cleanly to a deck: in Seamless DJ varispeed mode (`this.varispeed`), sets
   * `preservesPitch = false` within +/-6% so Chromium uses pure vinyl/CDJ sample-rate resampling
   * instead of its granular WSOLA time-stretcher (razor-sharp kicks, zero phasing/latency jitter).
   */
  applyDeckRate(audio, rate, force = false) {
    if (!audio || !(rate > 0)) return;
    if (this.varispeed) {
      const wantKeep = Math.abs(rate - 1) > 0.06;
      if (audio.preservesPitch !== wantKeep) audio.preservesPitch = wantKeep;
    }
    if (force || Math.abs(rate - audio.playbackRate) > RATE_EPS) audio.playbackRate = rate;
  }

  /** Media position currently leaving the deck's DelayNode / speakers (cancels phase-shifter delay offset). */
  speakerTime(audio) {
    const t = audio?.currentTime || 0;
    const d = this.normalizer?.getPhaseDelay?.(audio) || 0;
    const r = audio?.playbackRate || 1;
    return Math.max(0, t - d * r);
  }

  /** Try an exact sub-millisecond (0.02 ms) DelayNode phase step on `audio` (zero HLS seek jitter). */
  tryDelayShift(audio, deltaDelaySec, { duck = false } = {}) {
    if (!this.normalizer?.hasPhaseDelay?.(audio) || typeof this.normalizer.setPhaseDelay !== 'function') return false;
    const cur = this.normalizer.getPhaseDelay(audio) || 0;
    const next = cur + deltaDelaySec;
    if (next < DELAY_MIN_SEC || next > DELAY_MAX_SEC) return false;
    const applied = this.normalizer.setPhaseDelay(audio, next, { duck, downMs: 12, holdMs: 18, upMs: 18 });
    return applied != null;
  }

  /** Sample both decks' pre-fader < 180 Hz kick energy and kick-attack (mid, high) energy on the same real clock (cancels WSOLA & currentTime lag). */
  sampleAudio() {
    const { outgoing, incoming, normalizer, match } = this;
    if (!normalizer || incoming.paused || outgoing.paused || outgoing.ended || incoming.seeking || outgoing.seeking) return;
    const nowMs = performance.now();
    // Skip transient samples during the 55 ms window right after a DelayNode step so pre-step kicks never pollute correlation
    if (nowMs < this.ignoreAudioUntil) return;
    const eA = normalizer.beatEnergy(outgoing);
    const eB = normalizer.beatEnergy(incoming);
    if (!eA || !eB) return;
    const t = nowMs / 1000;
    const list = this.audioSamples;
    if (list.length && t <= list.at(-1).t) return;
    const spkOut = this.speakerTime(outgoing);
    const spkIn = this.speakerTime(incoming);
    const ahead = beats.phaseError(match.gridOut, spkOut, match.gridIn, spkIn);
    const outRate = outgoing.playbackRate || 1;
    const gridRaw = Number.isFinite(ahead) ? ahead * match.gridOut.period / outRate : 0;
    list.push({ t, a: eA.low, b: eB.low, af: eA.full, bf: eB.full, am: eA.attackMid, ah: eA.attackHigh, bm: eB.attackMid, bh: eB.attackHigh, gridRaw, tA: spkOut, tB: spkIn });
    const cutoff = t - AUDIO_RING_SEC;
    if (list[0].t < cutoff - 0.5) {
      const keep = list.findIndex(s => s.t >= cutoff);
      if (keep > 0) list.splice(0, keep);
    }
  }

  /** Live speaker-time `< 180 Hz` kick samples `[{ t, v }]` for per-deck HLS/MP3 decode-offset calibration. */
  liveBandSamples(isIncoming) {
    const list = this.audioSamples;
    if (list.length < 120) return null;
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const t = isIncoming ? s.tB : s.tA;
      if (Number.isFinite(t)) out.push({ t, v: isIncoming ? s.b : s.a });
    }
    return out.length >= 120 ? out : null;
  }

  /**
   * Current wrapped live kick phase error in ms for the DJ Deck phase meter.
   * Uses the real acoustic cross-correlation reading only while fresh (<= 1.5 s) and not already
   * pulled to zero by the PLL, otherwise falls back to wrapped `gridRaw + audioPhaseBias`.
   */
  livePhaseMs() {
    const { outgoing, incoming, match } = this;
    const ahead = beats.phaseError(match.gridOut, this.speakerTime(outgoing), match.gridIn, this.speakerTime(incoming));
    if (!Number.isFinite(ahead)) return null;
    const outRate = outgoing.playbackRate || 1;
    const beatSec = match.gridOut.period / outRate;
    const gridRaw = ahead * beatSec;
    const rawMs = wrapSigned(gridRaw + (this.audioPhaseBias || 0), beatSec) * 1000;
    const now = performance.now();
    if (Number.isFinite(this.audioLeadMs) && this.audioLeadAt > 0 && now - this.audioLeadAt <= 1500) {
      // If the PLL already pulled `rawMs` into lock after a large correlation reading, show live `rawMs` (no stale orange bar!)
      if (Math.abs(rawMs) < 12 && Math.abs(this.audioLeadMs) > 25) return rawMs;
      return this.audioLeadMs;
    }
    return rawMs;
  }

  /** Recent synchronized real-clock kick samples `{ dt, a, b }` (dt <= 0 seconds from now) for the live DJ waveform. */
  recentKicks(windowSec = 4) {
    const list = this.audioSamples;
    if (!list.length) return null;
    const nowSec = performance.now() / 1000;
    const cutoff = nowSec - windowSec;
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (s.t >= cutoff) out.push({ dt: s.t - nowSec, a: s.a, b: s.b });
    }
    return out.length >= 2 ? out : null;
  }

  /** Check if `target` sits safely inside an already-buffered range of `audio` (never stalls HLS). */
  isBuffered(audio, target) {
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Infinity;
    if (!(target >= 0 && target < dur - 0.5)) return false;
    const buf = audio.buffered;
    if (!buf) return true;
    for (let i = 0; i < buf.length; i++) {
      if (target >= buf.start(i) + 0.05 && target <= buf.end(i) - 0.2) return true;
    }
    return false;
  }

  /** Silent exact phase snap while incoming gain is 0: prefers sub-ms DelayNode shift, else buffered seek. */
  resnapAudioSilent(leadSec) {
    const { incoming } = this;
    if (!this.timer || this.audioResnapCount >= 4 || incoming.paused || incoming.seeking) return false;
    const shifted = this.tryDelayShift(incoming, +leadSec, { duck: false });
    if (!shifted) {
      const inRate = incoming.playbackRate || this.target || 1;
      const target = incoming.currentTime - leadSec * inRate;
      if (!this.isBuffered(incoming, target)) return false;
      incoming.currentTime = target;
    }
    this.audioSamples.length = 0;
    this.audioBiasHistory.length = 0;
    this.audioLeadMs = 0;
    this.audioLeadAt = performance.now();
    this.error = 0;
    this.integral = 0;
    this.prelockTicks = 0;
    this.ignoreAudioUntil = performance.now() + 55;
    this.audioResnapped = true;
    this.firstAudioLocked = true;
    this.audioResnapCount++;
    return true;
  }

  /**
   * Audible hard kick-snap: when real-time < 180 Hz cross-correlation detects a genuine kick offset
   * (>= 24 ms), cleanly micro-ducks ONLY the subordinate INCOMING deck for ~48 ms and shifts its phase
   * instantaneously via its 180 ms neutral DelayNode (0.02 ms exact, zero HLS stall).
   * - Initial acoustic lock (after a drumless intro, `initialLock: true`): allows up to 48% beat immediately.
   * - Subsequent snaps (already locked): strictly capped at <= min(120 ms, 32% beat) and require 2 independent
   *   non-overlapping windows (>= 1.6 s apart) before outro (`prog < outStart`), blocking off-beat false snaps.
   */
  hardSnapAudible(leadSec, confidence = 0, { force = false, initialLock = false } = {}) {
    const { outgoing, incoming } = this;
    const now = performance.now();
    if (!this.timer || this.hardSnapCount >= HARD_SNAP_MAX || this.snapSeekTimer) return false;
    if (now - this.lastHardSnapAt < HARD_SNAP_COOLDOWN_MS) return false;
    if (Math.abs(leadSec) < HARD_SNAP_THRESHOLD) { this.pendingHardSnapLead = null; this.pendingHardSnapAt = 0; return false; }
    if (incoming.paused || outgoing.paused || outgoing.ended || incoming.seeking || outgoing.seeking) return false;

    const outRate = outgoing.playbackRate || 1;
    const beatSec = this.match?.gridOut?.period ? this.match.gridOut.period / outRate : 0.4;
    // Anti-offbeat cap: once kicks have been locked once, never snap > 32% of a beat (~112 ms at 170 BPM).
    // For the VERY FIRST acoustic lock after a drumless intro (`initialLock: true`), allow full ±48% beat!
    const maxAudibleSnap = initialLock ? beatSec * 0.48 : Math.min(0.120, beatSec * 0.32);
    if (!force && Math.abs(leadSec) > maxAudibleSnap) {
      this.pendingHardSnapLead = null;
      this.pendingHardSnapAt = 0;
      return false;
    }

    const prog = this.progress ? this.progress() : 0;
    const outroCap = Math.min(0.74, Math.max(0.55, this.outStart()));
    if (!force && prog >= outroCap) {
      this.pendingHardSnapLead = null;
      this.pendingHardSnapAt = 0;
      return false;
    }

    // Never fire an unconfirmed 1-reading audible snap (only `force: true` bypasses confirmation):
    // - On initial acoustic lock after a drumless intro (`initialLock && !this.firstAudioLocked`), require 2
    //   agreeing readings spaced >= 450 ms apart (conf >= 0.56) — virtually instant (~0.5 s) while eliminating
    //   noisy 1-frame intro/drop boundary snaps!
    // - Once kicks have already been acoustically locked (`this.firstAudioLocked === true`), ALWAYS require 2
    //   genuinely independent non-overlapping readings (>= 1.6 s apart) before snapping!
    const afterBassSwap = prog >= this.bassCenter() + 0.03;
    const isInitialEntry = initialLock && !this.firstAudioLocked;
    const instantOk = force;
    const snapGap = now - this.pendingHardSnapAt;
    const requireGap = isInitialEntry ? INITIAL_SNAP_CONFIRM_MS : HARD_SNAP_CONFIRM_MS;
    const minConf = isInitialEntry ? 0.48 : (afterBassSwap ? 0.52 : 0.48);
    const confirmedOk = this.pendingHardSnapLead != null &&
      snapGap >= requireGap &&
      snapGap <= 5000 &&
      confidence >= minConf &&
      Math.sign(leadSec) === Math.sign(this.pendingHardSnapLead) &&
      Math.abs(leadSec - this.pendingHardSnapLead) <= 0.032;
    if (!instantOk && !confirmedOk) {
      // Only set/reset the pending anchor if absent, expired (> 5 s), or disagreed — never refresh timestamp every 350 ms!
      const samePending = this.pendingHardSnapLead != null &&
        snapGap <= 5000 &&
        Math.sign(leadSec) === Math.sign(this.pendingHardSnapLead) &&
        Math.abs(leadSec - this.pendingHardSnapLead) <= 0.032;
      if (!samePending) {
        this.pendingHardSnapLead = leadSec;
        this.pendingHardSnapAt = now;
      }
      return false;
    }

    const inRate = incoming.playbackRate || this.target || 1;
    // 1) Preferred path: sub-millisecond DelayNode shift on the subordinate INCOMING deck (never touch outgoing!)
    let method = 'delay';
    let snapped = this.tryDelayShift(incoming, +leadSec, { duck: true });

    // 2) Fallback when incoming DelayNode is out of [2..398 ms] headroom (or absent): micro-duck + buffered seek on incoming
    if (!snapped) {
      method = 'seek';
      const delta = -leadSec * inRate;
      if (!this.isBuffered(incoming, incoming.currentTime + delta)) return false;
      snapped = true;
      const ducked = typeof this.normalizer?.microDuck === 'function'
        ? this.normalizer.microDuck(incoming, { downMs: 12, holdMs: 26, upMs: 20 })
        : false;
      const applySeek = () => {
        this.snapSeekTimer = null;
        if (!this.timer || incoming.paused || incoming.ended) return;
        const target = incoming.currentTime + delta;
        if (this.isBuffered(incoming, target)) incoming.currentTime = target;
      };
      if (ducked) this.snapSeekTimer = setTimeout(applySeek, 12);
      else applySeek();
    }

    this.audioSamples.length = 0;
    this.audioLeadMs = 0;
    this.audioLeadAt = now;
    this.error = 0;
    // CRITICAL: NEVER reset `this.integral` on an audible phase snap! `integral` stores the learned
    // residual BPM trim; wiping it makes the deck immediately start re-drifting after a clean snap!
    this.pendingHardSnapLead = null;
    this.pendingHardSnapAt = 0;
    this.gridLagTicks = 0;
    this.ignoreAudioUntil = now + (method === 'seek' ? 75 : 55);
    this.hardSnapCount++;
    if (!force) {
      this.audioHardSnapCount++;
      this.firstAudioLocked = true;
    }
    this.lastHardSnapAt = now;
    this.lastHardSnap = {
      at: now,
      leadMs: Math.round(leadSec * 1000),
      deck: 'incoming',
      method,
      delayMs: Math.round((this.normalizer?.getPhaseDelay?.(incoming) || 0) * 1000)
    };
    this.onHardSnap?.(this.lastHardSnap);
    return true;
  }

  /** Whether the silent pre-lock phase has finished and the incoming fader may open */
  isPrelocked() {
    if (!this.prelock || this.prelockDone) return true;
    if (this.prelockStartedAt != null && performance.now() - this.prelockStartedAt >= PRELOCK_MAX_MS) {
      this.prelockDone = true;
      return true;
    }
    return false;
  }

  /**
   * Silent pre-fade phase re-snap: cancels HTMLAudioElement.play() / HLS startup latency (typically 30-200 ms)
   * while the incoming deck's gain is still 0, so the very first audible beat is already locked.
   * Allows up to 2 silent snaps spaced >= 220 ms apart in case HLS buffers settle after the initial start.
   */
  resnapIfSilent() {
    const { outgoing, incoming, match } = this;
    const now = performance.now();
    // CRITICAL: NEVER run a raw grid-only resnap after acoustic kick calibration / resnapAudioSilent()!
    // Doing so ignores audioPhaseBias and literally undoes the silent acoustic DelayNode snap right as the fader opens!
    if (this.audioCalibrated || this.audioResnapCount > 0) return null;
    if (!this.timer || this.resnapCount >= 2 || incoming.paused || outgoing.paused || outgoing.ended || incoming.seeking) return null;
    if (this.resnapCount > 0 && now - this.lastResnapAt < 220) return null;
    if ((incoming.readyState ?? 4) < 3) return null;
    const snap = computePhaseResnap(match, this.speakerTime(outgoing), this.speakerTime(incoming), {
      outRate: outgoing.playbackRate || 1,
      buffered: incoming.buffered,
      duration: incoming.duration
    });
    if (!snap) return null;
    const shifted = this.tryDelayShift(incoming, snap.errorMs / 1000, { duck: false });
    if (!shifted) incoming.currentTime = snap.target;
    this.audioSamples.length = 0;
    this.audioBiasHistory.length = 0;
    this.audioLeadMs = null;
    this.error = 0;
    this.integral = 0;
    this.prelockTicks = 0;
    this.resnapped = true;
    this.resnapCount++;
    this.lastResnapAt = now;
    return snap;
  }

  tick() {
    const { outgoing, incoming, match } = this;
    if (incoming.paused || outgoing.paused || outgoing.ended || incoming.seeking) {
      this.lastTickAt = null;
      return;
    }
    const now = performance.now();
    if (this.startedAt === null) this.startedAt = now;
    const dt = this.lastTickAt == null ? LOCK_MS / 1000 : Math.min(0.2, Math.max(0.005, (now - this.lastTickAt) / 1000));
    this.lastTickAt = now;

    // Dual-deck synchronized tempo bridge: both decks ride the same C2 master BPM curve
    // while keeping inRate / outRate === ratio constant. Wait until pre-lock completes before ramping.
    if (this.bridge?.dualRamp && this.progress && this.prelockDone) {
      const br = bridgeRatesAt(this.bridge, this.progress(), this.baseRate, this.blendSeconds);
      this.outTarget = br.outRate;
      this.target = br.inRate;
      this.lastSlope = br.slopeInPerSec;
      this.masterBpm = br.masterBpm;
      this.rampProgress = br.rampProgress;
      this.applyDeckRate(outgoing, this.outTarget);
    } else if (this.bridge?.dualRamp) {
      this.applyDeckRate(outgoing, this.outTarget);
    } else if (this.bridge?.lockedMaster) {
      this.outTarget = this.baseRate * this.bridge.outStart;
      this.target = this.baseRate * this.bridge.inStart;
      this.masterBpm = this.bridge.lockedMaster * this.baseRate;
      this.applyDeckRate(outgoing, this.outTarget);
    } else {
      // Keep incoming locked to the ACTUAL outgoing playbackRate so A and B live BPM never diverge
      const liveOutRate = outgoing.playbackRate || this.baseRate;
      this.outTarget = liveOutRate;
      this.target = liveOutRate * match.ratio;
    }

    const ahead = beats.phaseError(match.gridOut, this.speakerTime(outgoing), match.gridIn, this.speakerTime(incoming));
    if (!Number.isFinite(ahead)) return;
    const outRate = outgoing.playbackRate || 1;
    const beatSec = match.gridOut.period / outRate;
    const gridRaw = ahead * beatSec;
    const maxBias = beatSec * 0.48;

    // Propagate open-loop grid-vs-audio tempo drift estimate so raw tracks true acoustic phase between checks
    if (this.audioCalibrated && this.audioBiasRate) {
      this.audioPhaseBias = wrapSigned(this.audioPhaseBias + this.audioBiasRate * dt, beatSec);
    }
    let raw = wrapSigned(gridRaw + this.audioPhaseBias, beatSec);

    // Open-loop audio-to-audio kick observer:
    // trueAudioLead(t_mid) - gridRaw(t_mid) = WSOLA_offset + gridDriftRate * t_mid (independent of PLL control!).
    // Once the outgoing track enters its fade-out / outro (prog >= outStart or 0.74) and kicks are already
    // calibrated, FREEZE the acoustic observer so fading outgoing kicks NEVER destabilize the locked mix!
    const progNow = this.progress ? this.progress() : 0;
    const audioFreezeAt = Math.min(0.75, Math.max(0.55, this.outStart()));
    const outgoingFadingOut = this.prelockDone && this.audioCalibrated && progNow >= audioFreezeAt;
    if (outgoingFadingOut) this.audioLeadAt = 0; // never show a stale frozen pre-outro reading on the live phase meter
    if (this.normalizer && !outgoingFadingOut && this.audioSamples.length >= 40) {
      const span = this.audioSamples.at(-1).t - this.audioSamples[0].t;
      const inPrelock = this.prelock && !this.prelockDone;
      const minSpan = inPrelock ? AUDIO_PRELOCK_MIN_SEC : 1.6;
      const interval = inPrelock ? 220 : AUDIO_CHECK_MS;
      if (span >= minSpan && now - this.lastAudioCheckAt >= interval) {
        this.lastAudioCheckAt = now;
        const winSec = inPrelock ? 2.0 : 2.2;
        const winStart = this.audioSamples.at(-1).t - winSec;
        const slice = this.audioSamples[0].t >= winStart ? this.audioSamples : this.audioSamples.filter(s => s.t >= winStart);
        // kick event per dj-tuning.js (ROADMAP H1.9/H2.12): < 180 Hz, mid x high attacks, or full-band level
        const res = measureLeadFor(djTuning.kickSignal, slice, beatSec);
        if (res && res.confidence >= 0.40) {
          // Off-beat / pumping-bass rejection: once kicks are locked (|audioLeadMs| < 25 ms), a sudden
          // >= 32%-beat jump (~112-175 ms at 170 BPM) is almost always an off-beat bassline or fill!
          // Require 2 genuinely INDEPENDENT readings (>= 1.8 s apart, non-overlapping 2.2 s windows!) before trusting it.
          const wasLocked = this.audioCalibrated && !inPrelock && this.audioLeadMs != null && Math.abs(this.audioLeadMs) < 25;
          const isSuddenOffbeatJump = wasLocked && Math.abs(res.leadSec) >= beatSec * 0.32;
          let rejectOffbeat = false;
          if (isSuddenOffbeatJump) {
            const jumpGap = now - this.pendingJumpAt;
            const sameDir = this.pendingJumpLead != null &&
              jumpGap <= 4500 &&
              Math.sign(res.leadSec) === Math.sign(this.pendingJumpLead) &&
              Math.abs(res.leadSec - this.pendingJumpLead) <= 0.025;
            const agreesIndependent = sameDir && jumpGap >= OFFBEAT_CONFIRM_MS && res.confidence >= 0.65;
            if (!agreesIndependent) {
              if (!sameDir) {
                this.pendingJumpLead = res.leadSec;
                this.pendingJumpAt = now;
              }
              rejectOffbeat = true;
            }
          }
          if (!rejectOffbeat) {
            this.pendingJumpLead = null;
            this.pendingJumpAt = 0;
            this.audioLeadMs = res.leadSec * 1000;
            this.audioLeadAt = now;
            if (Math.abs(this.audioLeadMs) > this.maxObservedAudioMs) this.maxObservedAudioMs = Math.abs(this.audioLeadMs);
            const midSample = slice[Math.floor(slice.length / 2)];
            const tMid = midSample.t;
            const rawBias = wrapSigned(res.leadSec - midSample.gridRaw, beatSec);
            const hist = this.audioBiasHistory;
            // Reject discontinuous > 55 ms phase jumps from OLS history: a genuine BPM mismatch drifts smoothly
            // (5-15 ms/s), NEVER 150 ms in one step! Fitting OLS across a discontinuity creates bogus +/-2.4% tempo spikes.
            const prevStep = hist.length ? Math.abs(wrapSigned(rawBias - hist.at(-1).bias, beatSec)) : 0;
            if (prevStep > 0.055) hist.length = 0;
            // Unwrap consecutive bias readings so a grid BPM drift crossing +/- half-beat stays continuous
            const unwrapped = hist.length ? hist.at(-1).bias + wrapSigned(rawBias - hist.at(-1).bias, beatSec) : rawBias;
            hist.push({ t: tMid, bias: unwrapped });
            if (hist.length > 10) hist.shift();

            const isFirstAcousticLock = !this.firstAudioLocked;
            if (!this.audioCalibrated) {
              this.audioPhaseBias = Math.max(-maxBias, Math.min(maxBias, rawBias));
              this.audioCalibrated = true;
              // While incoming gain is still 0, snap out any acoustic lag > 8 ms directly via sub-ms DelayNode before opening the fader
              if (inPrelock && Math.abs(res.leadSec) > 0.008 && this.resnapAudioSilent(res.leadSec)) {
                return;
              }
            } else if (hist.length >= 4 && hist.at(-1).t - hist[0].t >= 1.5) {
              // Ordinary least-squares fit on (t, unwrappedBias) with strict R^2 linearity gate!
              let meanT = 0, meanB = 0;
              for (const p of hist) { meanT += p.t; meanB += p.bias; }
              meanT /= hist.length; meanB /= hist.length;
              let num = 0, den = 0, ssB = 0;
              for (const p of hist) {
                const dtP = p.t - meanT;
                const dbP = p.bias - meanB;
                num += dtP * dbP;
                den += dtP * dtP;
                ssB += dbP * dbP;
              }
              const r2 = den > 1e-6 && ssB > 1e-8 ? (num * num) / (den * ssB) : 0;
              // Cap acoustic BPM-error compensation cleanly (+/-1.8% in Master Lock, +/-3.2% in free bridge)
              const maxSlope = this.bridge?.lockedMaster ? 0.018 : 0.032;
              const slope = den > 1e-6 ? Math.max(-maxSlope, Math.min(maxSlope, num / den)) : 0;
              // Only adopt tempo drift slope when readings follow a clean linear drift (R^2 >= 0.85)
              // and clearly exceed noise (> 0.25% BPM mismatch); noisy fills/breakdowns never poison tempo!
              if (r2 >= 0.85 || Math.abs(slope) <= 0.0025) {
                const targetRate = r2 >= 0.85 && Math.abs(slope) > 0.0025 ? slope : 0;
                const prevRate = this.audioBiasRate;
                this.audioBiasRate += (targetRate - this.audioBiasRate) * 0.45;
                // Hand off learned tempo drift cleanly from the PLL integrator to audioBiasRate so they never double-count
                const dRate = this.audioBiasRate - prevRate;
                this.integral = Math.max(-INTEGRAL_LIMIT, Math.min(INTEGRAL_LIMIT, this.integral - dRate));
                const nowSec = now / 1000;
                const predictedNow = meanB + (r2 >= 0.85 ? slope : this.audioBiasRate) * (nowSec - meanT);
                const step = wrapSigned(predictedNow - this.audioPhaseBias, beatSec) * 0.5;
                this.audioPhaseBias = wrapSigned(this.audioPhaseBias + step, beatSec);
              } else {
                // Non-linear history (e.g. abrupt decoder shift or breakdown recovery): never freeze audioPhaseBias
                // or leave a runaway audioBiasRate active! Gently relax stale rate & keep tracking rawBias.
                if (r2 < 0.50 && Math.abs(this.audioBiasRate) > 0.001) {
                  const prevRate = this.audioBiasRate;
                  this.audioBiasRate *= 0.85;
                  const dRate = this.audioBiasRate - prevRate;
                  this.integral = Math.max(-INTEGRAL_LIMIT, Math.min(INTEGRAL_LIMIT, this.integral - dRate));
                }
                const step = wrapSigned(rawBias - this.audioPhaseBias, beatSec) * 0.35;
                this.audioPhaseBias = wrapSigned(this.audioPhaseBias + step, beatSec);
              }
            } else {
              const step = wrapSigned(rawBias - this.audioPhaseBias, beatSec) * 0.45;
              this.audioPhaseBias = wrapSigned(this.audioPhaseBias + step, beatSec);
            }
            if (!inPrelock && Math.abs(res.leadSec) < 0.025) this.firstAudioLocked = true;
            // CRITICAL FIX FOR POST-SNAP SELF-DESYNC:
            // Before snapping by res.leadSec, align audioPhaseBias 100% to `rawBias` (= res.leadSec - gridRaw),
            // so right after DelayNode shifts `gridRaw` by `-res.leadSec`, `gridRaw_new + audioPhaseBias === 0.0 ms`!
            // Otherwise a partial 35% bias left `-65% * leadSec` ghost error that made the PLL pull the kicks right back out of sync!
            if (!inPrelock && Math.abs(res.leadSec) >= HARD_SNAP_THRESHOLD) {
              const prevBias = this.audioPhaseBias;
              this.audioPhaseBias = rawBias;
              if (this.hardSnapAudible(res.leadSec, res.confidence, { initialLock: isFirstAcousticLock })) {
                return;
              }
              this.audioPhaseBias = prevBias;
            }
            raw = wrapSigned(gridRaw + this.audioPhaseBias, beatSec);
          }
        }
      }
    }

    // Silent pre-lock phase: verify kicks are locked within 12 ms before the incoming fader ever opens
    if (this.prelock && !this.prelockDone) {
      if (this.prelockStartedAt === null) this.prelockStartedAt = now;
      const incomingMoving = incoming.currentTime > this.incomingStartPos + 0.015 || (now - this.prelockStartedAt >= 350);
      if (this.resnapCount < 2 && incomingMoving && Math.abs(raw) > 0.018) {
        const snapped = this.resnapIfSilent();
        if (snapped) return; // let the seek settle before measuring lock stability
      }
      const waitingForAudio = !!this.normalizer && !this.audioCalibrated && (now - this.prelockStartedAt < AUDIO_PRELOCK_WAIT_MS);
      if (!waitingForAudio && (incoming.readyState ?? 4) >= 3 && Math.abs(raw) <= PRELOCK_TOLERANCE) {
        this.prelockTicks++;
      } else {
        this.prelockTicks = 0;
      }
      if (this.prelockTicks >= PRELOCK_TICKS || now - this.prelockStartedAt >= PRELOCK_MAX_MS) {
        this.prelockDone = true;
        const cb = this.onPrelockReady;
        this.onPrelockReady = null;
        cb?.();
      }
    } else if (!this.audioCalibrated && Math.abs(raw) >= 0.032) {
      // Even before the first 1.6 s audio cross-correlation completes, never let a >= 32 ms grid/HLS lag linger!
      this.gridLagTicks++;
      if (this.gridLagTicks >= 3 && this.hardSnapAudible(raw, 0.7, { force: true })) return;
    } else {
      this.gridLagTicks = 0;
    }
    // Exponential smoothing prevents timer jitter from causing audible flutter
    this.error = this.error == null ? raw : this.error * 0.65 + raw * 0.35;
    // Continuous soft dead-zone: avoids step-discontinuity limit cycles at the boundary
    const seconds = Math.abs(this.error) <= DEAD_ZONE ? 0 : Math.sign(this.error) * (Math.abs(this.error) - DEAD_ZONE);
    const catchingUp = !this.prelockDone || (now - this.startedAt) / 1000 < CATCH_UP_SECONDS;
    const audibleCap = this.bridge?.lockedMaster ? MASTER_LOCK_NUDGE_LIMIT : AUDIBLE_NUDGE_LIMIT;
    const needPhasePull = this.prelockDone && this.audioCalibrated && Math.abs(this.error) >= 0.012;
    const limit = !this.prelockDone ? PRELOCK_NUDGE_LIMIT
      : needPhasePull ? Math.max(audibleCap, PHASE_PULL_NUDGE_LIMIT)
        : (catchingUp ? Math.max(audibleCap, 0.012) : audibleCap);
    const kp = !this.prelockDone ? 1.4 : needPhasePull ? 1.5 : (catchingUp ? 1.15 : 1.0);

    // Type-2 PLL integral term: integrates only while error is modest (< 32 ms) so sudden transient phase
    // jumps NEVER wind up `integral` to saturation (eliminates avance/retard overshoot oscillations!).
    if (Math.abs(this.error) < 0.032) {
      const tentative = -kp * seconds - this.integral;
      const saturatedSameDir = (tentative >= limit && this.error < 0) || (tentative <= -limit && this.error > 0);
      if (!saturatedSameDir) {
        this.integral = Math.max(-INTEGRAL_LIMIT, Math.min(INTEGRAL_LIMIT, this.integral + INTEGRAL_GAIN * this.error * dt));
      }
    } else if (this.error * this.integral < 0) {
      // If error reversed sign against a wound-up integral, decay integral gently instead of overshooting back
      this.integral *= 0.92;
    }

    const nudge = Math.max(-limit, Math.min(limit, -kp * seconds - this.integral));
    const effectiveTarget = this.target * (1 - this.audioBiasRate);
    const rate = effectiveTarget * (1 + nudge);
    this.applyDeckRate(incoming, rate);

    if (this.onTelemetry && this.prelockDone && now - this.lastTelemetryAt >= 5000) {
      this.lastTelemetryAt = now;
      this.onTelemetry({
        elapsedSec: Math.round((now - this.startedAt) / 100) / 10,
        gridMs: Math.round(gridRaw * 1000),
        rawMs: Math.round(raw * 1000),
        audioMs: this.audioLeadMs != null ? Math.round(this.audioLeadMs) : null,
        biasMs: Math.round(this.audioPhaseBias * 1000),
        rateBiasPct: +(this.audioBiasRate * 100).toFixed(2),
        intPct: +(this.integral * 100).toFixed(2),
        delayInMs: Math.round((this.normalizer?.getPhaseDelay?.(incoming) || 0) * 1000),
        snaps: this.hardSnapCount
      });
    }
  }

  /** The speed setting changed: aim for the new rate (mid-mix or while easing back) */
  setBaseRate(rate) {
    this.baseRate = rate;
    if (this.bridge?.dualRamp && this.progress) {
      const br = bridgeRatesAt(this.bridge, this.progress(), rate, this.blendSeconds);
      this.outTarget = br.outRate;
      this.target = br.inRate;
    } else if (this.bridge?.lockedMaster) {
      this.outTarget = rate * this.bridge.outStart;
      this.target = rate * this.bridge.inStart;
    } else {
      this.outTarget = rate;
      this.target = rate * this.match.ratio;
    }
    if (this.timer) return;
    clearInterval(this.glide);
    this.glide = null;
    this.glideInfo = null;
    this.incoming.playbackRate = this.bridge?.lockedMaster ? this.target : rate;
    const done = this.onReleased;
    this.onReleased = null;
    done?.();
  }

  /**
   * The mix is over: ease the incoming song seamlessly back to its target tempo (native or locked Master BPM).
   * When `opts.bands` is supplied, automatically waits for or accelerates inside quiet/breakdown moments where
   * no kick is playing so tempo changes are completely imperceptible to the ear!
   */
  release(onDone = () => {}, opts = {}) {
    clearInterval(this.timer);
    clearInterval(this.audioTimer);
    clearInterval(this.glide);
    clearTimeout(this.snapSeekTimer);
    this.snapSeekTimer = null;
    this.glide = null;
    this.glideInfo = null;
    this.timer = null;
    this.audioTimer = null;
    this.onReleased = onDone;
    const done = () => {
      const callback = this.onReleased;
      this.onReleased = null;
      callback?.();
    };
    const audio = this.incoming;
    const from = audio.playbackRate;
    const to = Number.isFinite(opts.targetRate) && opts.targetRate > 0 ? opts.targetRate : this.baseRate;
    const delta = Math.abs(from - to);
    if (delta < 0.0015) { this.applyDeckRate(audio, to, true); done(); return; }

    const profileId = normalizeGlideProfile(opts.glideProfile ?? this.glideProfile);
    const prof = GLIDE_PROFILES[profileId];
    const isSeamless = !!(this.bridge || opts.snapBars || opts.bands);
    const durationSec = isSeamless ? (glideDuration(delta, {
      profile: profileId,
      gridIn: this.match?.gridIn,
      baseRate: this.baseRate,
      snapBars: opts.snapBars ?? this.snapBars
    }) || RELEASE_SECONDS) : RELEASE_SECONDS;
    const calmDurationSec = Math.max(4, Math.min(durationSec, delta / (prof.calmRatePerSec || 0.003)));
    const bands = opts.bands || null;
    const maxWaitSec = Number.isFinite(opts.maxWaitSec) ? Math.max(0, opts.maxWaitSec) : 35;
    const m0 = this.lastSlope * durationSec;
    const useHermite = !bands && Math.abs(m0) > 1e-4 && m0 * (to - from) > 0;
    const nativeBpm = this.bridge?.nativeBpmIn ?? this.match?.gridIn?.bpm ?? null;

    let progress = 0;
    let waitedSec = 0;
    let lastNow = performance.now();
    let lastCalmCheckAt = -Infinity;
    let calmState = bands ? findCalmWindow(bands, audio.currentTime || 0, maxWaitSec) : null;
    const initialWaiting = !!(calmState && !calmState.isCalmNow && calmState.nextCalmSec != null && maxWaitSec > 3);

    this.glideInfo = {
      progress: 0,
      durationSec,
      remainingSec: durationSec,
      fromRate: from,
      toRate: to,
      currentRate: from,
      currentBpm: nativeBpm ? nativeBpm * from : null,
      targetBpm: nativeBpm ? nativeBpm * to : null,
      waitingForCalm: initialWaiting,
      calmActive: !!calmState?.isCalmNow
    };

    const glide = setInterval(() => {
      const now = performance.now();
      // Pause-aware: freeze the tempo glide while paused or seeking so resuming never jumps tempo
      if (audio.paused || audio.seeking) {
        lastNow = now;
        return;
      }
      const dt = Math.max(0, (now - lastNow) / 1000);
      lastNow = now;

      let waitingForCalm = false;
      let calmActive = false;
      let effDur = durationSec;

      if (bands) {
        if (now - lastCalmCheckAt >= 240) {
          lastCalmCheckAt = now;
          const budget = Math.max(0, maxWaitSec - waitedSec);
          calmState = findCalmWindow(bands, audio.currentTime || 0, Math.max(6, budget));
        }
        if (calmState?.isCalmNow) {
          calmActive = true;
          effDur = calmDurationSec;
        } else if (progress < 0.05 && calmState?.nextCalmSec != null && waitedSec < maxWaitSec) {
          // A quiet breakdown is coming soon: hold BPM completely steady on the pounding kicks until it arrives!
          waitingForCalm = true;
          waitedSec += dt;
        }
      }

      if (!waitingForCalm) {
        progress = Math.min(1, progress + dt / Math.max(0.5, effDur));
        const next = progress >= 1 ? to : (useHermite ? hermiteGlide(progress, from, to, m0) : from + (to - from) * smootherstep(progress));
        this.applyDeckRate(audio, next, progress >= 1);
      }

      if (progress >= 1) {
        clearInterval(glide);
        this.glide = null;
        this.glideInfo = null;
        done();
      } else {
        this.glideInfo = {
          progress,
          durationSec: effDur,
          remainingSec: waitingForCalm && calmState?.nextCalmSec != null
            ? Math.max(0, (calmState.nextCalmSec - (audio.currentTime || 0)) / (audio.playbackRate || 1)) + calmDurationSec
            : Math.max(0, (1 - progress) * effDur),
          fromRate: from,
          toRate: to,
          currentRate: audio.playbackRate,
          currentBpm: nativeBpm ? nativeBpm * audio.playbackRate : null,
          targetBpm: nativeBpm ? nativeBpm * to : null,
          waitingForCalm,
          calmActive
        };
      }
    }, GLIDE_MS);
    this.glide = glide;
  }

  /** Drop it now (a skip, or the song changed): the deck goes straight back to normal speed */
  stop(rate = this.baseRate) {
    clearInterval(this.timer);
    clearInterval(this.audioTimer);
    clearInterval(this.glide);
    clearTimeout(this.snapSeekTimer);
    this.snapSeekTimer = null;
    this.glide = null;
    this.glideInfo = null;
    this.onReleased = null;
    this.timer = null;
    this.audioTimer = null;
    this.incoming.playbackRate = rate;
    if (this.bridge?.dualRamp && this.outgoing && !this.outgoing.ended) {
      this.outgoing.playbackRate = rate;
    }
  }
}
