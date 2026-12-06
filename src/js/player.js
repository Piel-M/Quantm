// Playback engine: queue, HLS streaming, shuffle/repeat, media keys (navigator.mediaSession)
import * as api from './api.js';
import * as cues from './cues.js';
import { offline } from './offline.js';
import { Emitter, artwork } from './dom.js';
import { store, settings, saveSettings } from './store.js';
import { toast } from './ui.js';
import { Normalizer, fadeLevel, bassLevel, eqLevels } from './normalizer.js';
import { applyCurve } from './transition-model.js';
import { BeatWatcher, BeatLock, KeyListener, ANALYZE_SECONDS, ANALYZE_MAX_SECONDS, MAX_MIX_SECONDS, matchTempo, alignedStart, mixSeconds, memoryGrid, phraseMix, labBlendStart, shortenForClash, PHRASE_LEAD, LONG_MIX_SECONDS, LONG_MIX_STRETCH, longBlendFits, longPhraseMix } from './automix.js';
import { isBeatmatchStyle, planTempoBridge, describeBridge, BEATMATCH_MAX_SECONDS, normalizeBridgeStretch, bridgeStretchLimit, normalizeGlideProfile, outHoldProfile, computeOutStart, pickTargetDropOut, normalizeDropMode, planBassRecalls, PRECUE_LEAD_SEC, scoreSmartMatch, pickBestSmartCandidate, computePreCueState, normalizeMasterBpmSetting, masterRateFor, smootherstep, findCalmWindow, computeSmartMasterBpm, planSmartPlaylistOrder } from './beatmatch.js';
import { mergeKey, camelot, keyName } from './keys.js';
import { VocalRecorder, VocalMap, VOCAL_LEVEL, mergeVocals, planVocalClash } from './vocals.js';
import { usableBlend, findCleanBar, loopPlanFor, echoPlan, chooseEnding } from './endings.js';
import { BarLooper, bufferedCovers } from './barloop.js';
import * as mixmemory from './mixmemory.js';
import * as mixlearn from './mixlearn.js';
import * as mixorder from './mixorder.js';
import * as mixpairs from './mixpairs.js';
import { phaseError, inspectDrop, tempoOptions, orientGrid } from './beats.js';
import { planStyle, futureWindow, rollSchedule, dropPhase, confident } from './dropcut.js';
import * as lab from './lab.js';
import { genreTransition, mellowHint, doubleDropPlan, quickCutOptions, QUICK_CUT_BEATS, FILTER_MAX_SECONDS, FILTER_OPEN, lowpassHz, styleName } from './transitions.js';
import { licenseXhrSetup } from './drm.js';
import { isExternal, isAudius, isBandcamp, sourceLabel, audiusStreamUrl } from './sources.js';
import { djTuning } from './dj-tuning.js';
import { analyzeStream, refineGridOffsetToKicks, detectDropsFromBands, alignTransitionKicks, measureDecodeOffset } from './track-analyzer.js';
import { getCachedAnalysis, getCachedAnalyses, putCachedAnalysis } from './analysis-cache.js';

/** The name of a transition style as the feed and the thumbs messages say it (learning keys: blend, dropcut and the genre styles) */
const styleLabel = (style) => ({ dropcut: 'drop cut', quickcut: 'quick cut', doubledrop: 'double drop', filterfade: 'filter fade', beatmatch: 'Seamless DJ blend' })[style] || 'smooth blend';

const mmss = (t) => { const s = Math.max(0, Math.round(t || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const quote = (track) => '"' + ((track && track.title) || 'this song').slice(0, 60) + '"';
// KICK-ALIGN log: each deck's own-kick tempo vs its grid (R = kick phase concentration) and the ratio they imply
const selfTempoText = (st) => {
  if (!st) return '';
  const pc = v => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%`;
  return ` selfTempo A=${pc(st.out.delta)}(R${st.out.R.toFixed(2)}) B=${pc(st.in.delta)}(R${st.in.R.toFixed(2)}) implied=${pc(st.impliedRatioDelta)}`;
};

/** Uniformly random order (Fisher-Yates), returns a new array */
function randomOrder(list) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const SESSION_KEY = 'quantm.session';
const PREPARE_LEAD = 8; // seconds before a crossfade starts that the next stream is looked up
const AUTO_LEAD = ANALYZE_SECONDS + 6;
const AUTO_LISTEN = 60;  // seconds before the end that Auto mix starts listening for the beat
const LAB_PICK = 90;     // seconds before the end that Lab DJ picks its recipe for the transition

const clampSpeed = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(2, Math.max(0.5, n)) : 1;
};

class Player extends Emitter {
  constructor() {
    super();
    // two audio elements ("decks"): one plays, the other takes over during a crossfade
    this.decks = [this.makeDeck(), this.makeDeck()];
    this.active = 0;
    this.fading = null;     // { outgoing, incoming, ... } while two songs overlap
    this.prepared = null;   // the next song's stream, looked up ahead of a crossfade
    this.noCrossfade = false;

    // volume is applied in the Web Audio graph (after loudness normalization)
    this.volume = settings.volume;
    this.muted = settings.muted;
    this.normalizer = new Normalizer(this.decks[0].audio);
    this.normalizer.enabled = settings.normalize !== false;
    this.normalizer.setEqualizer(settings.eq);
    this.normalizer.setVolume(this.volume, this.muted);
    this.beats = new BeatWatcher(this.normalizer);
    this.lock = null;       // Auto mix: keeps the incoming song on the beat (automix.js)
    this.replayCapture = null; // replay bench fiche of the running transition (captureReplay / flushReplay)
    this.tempoRelease = null; // independent return to normal speed after phase locking ends
    this.masterGlideTimer = null; // smooth C2 glide when locking/unlocking/nudging Master BPM
    this.smartMasterBpm = null;   // auto-adapted Master BPM chosen by Smart Match ('smart' mode)
    this.smartOrganize = { active: false, done: 0, total: 0, token: 0, organizedMode: null }; // playlist Smart Match organizer state
    this.smartPromotedId = null;  // track id promoted to queue[index+1] by Smart Match (for ★ Smart badge)
    this.rehydratingAnalyses = new Set(); // track ids currently rehydrating full 100 Hz bands from IndexedDB / stream
    this.apiRateLimitedUntil = 0; // timestamp (ms) until which background SoundCloud scans pause after a 429/human_check
    this.mixPlan = null;    // Auto mix: { loadId, grid, span, choice } for the current song's ending
    this.listening = new Map(); // Auto mix song memory: <audio> → { trackId, listener, after, duration }
    this.waves = new Map();     // track id → structure guessed from SoundCloud's waveform (first plays)
    this.trackAnalyses = new Map(); // track id → offline 3-band + BPM + drop profile (track-analyzer.js)
    this.decodeOffsets = new Map(); // track id → { offsetSec, measuredAt, corr } (HTMLAudioElement vs bands.low HLS offset)
    this.decodeOffsetHistory = [];  // last fresh measurements (any track): median = prior for tracks never measured yet
    this.analysisJobs = new Map();  // track id → in-flight offline analysis promise
    this.liveGridCache = new Map(); // track id → last confident live grid (never lose outgoing BPM on breaks)
    this.queueScanToken = 0;        // cancels stale background queue scans when queue/index changes
    this.consecutiveSkips = 0;      // safety cap for Skip unanalyzable tracks
    this.pinnedNextId = null;       // manual Play next / drag-to-next override respected by Smart Match
    this.recentSmartIds = [];       // last 20 played track IDs so Smart Match avoids ping-pong loops
    this.smartVerifiedLoadId = -1;  // loadId whose upcoming track passed initial ensureSmartNextReady check
    this.smartFinalCheckedLoadId = -1; // loadId whose upcoming track passed pre-mix (<= 45 s) safety check
    this._pausedByUser = false;     // tracks explicit user pause vs transient seek buffering
    // Auto mix learning: the last transition, until it is rated or we know it was kept (the setter keeps the rating control in sync)
    this._mixOutcome = null;
    this._ratingShown = null;   // the outcome the thumbs control is showing for
    this.mixLog = [];           // Auto mix activity, newest first (Settings → Auto mix shows it live)
    this.mixAt = null;          // Auto mix: { loadId, at } media time the planned mix starts
    this.mixNowPending = null;  // loadId when the user clicked "Mix now" in the DJ Deck
    this.labPick = null;        // Lab DJ: { loadId, recipe, tier, family, tempo } for the current song's ending, or { loadId, none }
    setInterval(() => this.feedMemory(), 1000);

    this.queue = [];        // tracks in play order
    this.index = -1;        // position in queue
    this.original = null;   // un-shuffled queue, when shuffle is on
    this.context = null;    // { label, href } where the queue came from
    this.shuffle = settings.shuffle;
    this.mixOrder = settings.mixOrder === true; // with shuffle on: order songs to blend (shuffleMode 'mix')
    this.mixFeatureCache = new Map(); // track id → mixorder features (tempo, genre, energy)
    this.queueEpoch = 0;              // bumped when the queue is replaced or cleared: loads started before then must not touch it
    this.dropped = new Set();         // ids removed from the queue since it was replaced, so a late whole-list load can't bring them back
    this.queueRev = 0;                // bumped by every change you make to the queue; background reorders check it
    this.waveSamples = new Map();     // track id → SoundCloud waveform samples (or null), shared by the guesses below
    this.repeat = settings.repeat;
    this.loadId = 0;
    this.loading = false;

    this.decks.forEach(deck => this.bindDeck(deck));
    this.speedKey = '';
    this.syncSpeed();
    this.mixSettingsKey = `${settings.autoMix}|${settings.transitionStyle}`;
    this.masterBpmKey = normalizeMasterBpmSetting(settings.beatmatchMasterBpm);
    this.smartMatchKey = settings.djSmartMatch === true;
    store.on('settings', () => {
      const key = `${settings.autoMix}|${settings.transitionStyle}`;
      const masterKey = normalizeMasterBpmSetting(settings.beatmatchMasterBpm);
      const smartKey = settings.djSmartMatch === true;
      if (key !== this.mixSettingsKey) {
        if (settings.autoMix !== true) {
          this.mixAt = null;
          this.mixPlan = null;
          this.mixNowPending = null;
          this.queueScanToken++;
          this.cancelSmartOrganize();
          if (this.fading && (this.fading.style === 'dropcut' || this.fading.genre === 'beatmatch')) {
            this.cutFade();
            this.stopLock('automix-off');
          } else if (this.fading) {
            this.breakSpecialFade('Auto mix was turned off');
          } else if (this.lock || this.tempoRelease) {
            this.stopLock('automix-off');
          }
          if (this.prepared) {
            this.dropPreroll(this.prepared);
            this.prepared = null;
          }
          this.mixSettingsKey = key;
          this.masterBpmKey = masterKey;
          this.smartMatchKey = smartKey;
          this.syncSpeed();
          this.syncMasterBpm();
          this.normalizer.setEqualizer(settings.eq);
          this.emit('automix');
          return;
        }
        if (this.fading?.style === 'dropcut') {
          this.cutFade(); this.stopLock('dropcut-cut');
        } else {
          this.breakSpecialFade('the mix settings changed');
        }
        if (this.prepared) {
          this.dropPreroll(this.prepared);
          this.prepared = null;
        }
        this.mixPlan = null;
        this.mixAt = null;
        this.mixSettingsKey = key;
        this.masterBpmKey = masterKey;
        this.smartMatchKey = smartKey;
        if (masterKey === 'smart') this.updateSmartMasterBpm({ apply: false });
        this.syncSpeed();
        this.syncMasterBpm({ smooth: true, preferCalm: masterKey === 'smart' });
        this.normalizer.setEqualizer(settings.eq);
        if (this.autoMix && this.beatmatchActive() && this.current && this.playing) {
          this.scanUpcomingQueue();
        }
        this.emit('automix');
        return;
      }
      if (masterKey !== this.masterBpmKey) {
        this.masterBpmKey = masterKey;
        this.mixPlan = null;
        if (masterKey === 'smart') this.updateSmartMasterBpm({ apply: false });
        this.syncMasterBpm({ smooth: true, preferCalm: masterKey === 'smart' });
        this.emit('automix');
      }
      if (smartKey !== this.smartMatchKey) {
        this.smartMatchKey = smartKey;
        if (smartKey && this.autoMix && this.beatmatchActive() && this.current && !this.fading) {
          this.ensureSmartNextReady();
          this.scanUpcomingQueue();
        }
        this.emit('automix');
      }
      this.syncSpeed(); this.normalizer.setEqualizer(settings.eq);
    });
    cues.cueEvents.on('change', id => {
      const f = this.fading;
      if (f?.style === 'dropcut' && [f.from.id, f.to.id].some(trackId => String(trackId) === String(id))) this.cutFade();
      // an edit to the coming transition: a silent pre-play of the next song started from the old times, so redo it
      const prep = this.prepared;
      if (!f && prep?.preroll && prep.loadId === this.loadId && this.current &&
        [this.current.id, prep.track?.id].some(trackId => trackId != null && String(trackId) === String(id))) this.dropPreroll(prep);
    });

    this.setupMediaSession();

    // remember the session: on song / queue / pause changes, every few seconds while playing, and on close
    // saves that land in the same tick (a handoff emits queue and track and saves too) are one write
    this.savePending = false; this.sessionCache = null; this.sessionVersion = 0;
    this.on('queue', () => { this.sessionVersion++; this.queueSave(); });
    this.on('track', () => { this.sessionVersion++; });
    setInterval(() => { if (this.playing) this.saveSession(); }, 5000);
    window.addEventListener('beforeunload', () => { this.saveSession(); this.listening.forEach((v, audio) => this.stopListening(audio)); });
  }

  /** The deck playing the current song (during a crossfade, the incoming one) */
  get deck() { return this.decks[this.active]; }
  get audio() { return this.deck.audio; }
  get current() { return this.queue[this.index] || null; }
  get playing() { return !this.audio.paused; }
  get mixOutcome() { return this._mixOutcome; }
  set mixOutcome(outcome) { this._mixOutcome = outcome; this.syncMixRating(); }
  get duration() {
    const d = this.audio.duration;
    return isFinite(d) && d > 0 ? d : (this.current ? this.current.duration / 1000 : 0);
  }

  makeDeck() {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.crossOrigin = 'anonymous'; // needed to route progressive streams through Web Audio
    return { audio, hls: null, track: null, copy: null };
  }

  /** A stream that was found but won't play (file gone, site down): move on to the song's next backup copy */
  onMediaError(deck) {
    const track = this.current;
    if (!track || deck.track !== track || this.loading) return;
    const mine = this.copyOf?.track === track ? this.copyOf : null;
    const next = this.nextCopy(track, mine ? mine.index : 0);
    if (next === -1) {
      // a blend still waiting on or holding this song must end too, or it would stay forever and the listener hear silence
      this.endFadeInto(deck);
      // every copy is used up: same toast and move on as a stream that would not resolve (once per load)
      if (this.failedLoadId === this.loadId) return;
      this.failedLoadId = this.loadId;
      this.failLoad(track, this.loadId, new Error('The media would not play'));
      return;
    }
    // the backup carries on where this copy stopped: a restored position that never got seeked to, else how far it played
    const heard = deck.audio.currentTime || 0;
    const paused = deck.audio.paused && heard > 0; // paused by the listener, not a stream that never started
    this.load({ autoplay: mine ? mine.autoplay && !paused : !paused, startAt: heard > 0 ? heard : (mine?.startAt || 0), fromCopy: next }).catch(() => {});
  }

  /** The copy of the current song that is actually playing: the song itself, or one of its backups (track.alternates) */
  get playingCopy() {
    const track = this.current;
    if (!track) return null;
    if (this.deck.track === track && this.deck.copy) return this.deck.copy;
    const at = this.copyOf?.track === track ? this.copyOf.index : 0;
    return at > 0 && track.alternates?.[at - 1] || track;
  }

  /** Wire a deck's media events. Only the active deck drives the UI; the fading one stays quiet. */
  bindDeck(deck) {
    const a = deck.audio;
    const live = (fn) => (...args) => { if (this.deck === deck) fn(...args); };
    a.addEventListener('timeupdate', live(() => {
      this.emit('time', a.currentTime, this.duration);
      this.checkCrossfade();
    }));
    a.addEventListener('durationchange', live(() => { this.emit('time', a.currentTime, this.duration); this.emit('timeline'); }));
    a.addEventListener('play', live(() => { this.emit('state'); this.updateMediaSession(); }));
    a.addEventListener('pause', live(() => { this.emit('state'); this.updateMediaSession(); this.saveSession(); }));
    a.addEventListener('pause', () => {
      if (this.fading?.style === 'dropcut' && !this.fading.aborting && (this.fading.incoming === deck || this.fading.outgoing === deck)) this.holdFade();
    });
    a.addEventListener('waiting', live(() => this.emit('buffering', true)));
    // the song fading in ran dry: hold the blend instead of fading the outgoing song out into silence
    for (const type of ['waiting', 'stalled']) a.addEventListener(type, () => {
      const f = this.fading;
      if (f?.incoming === deck && !a.paused && !a.seeking && a.readyState < 3) this.holdBlendForStall(f);
    });
    a.addEventListener('playing', live(() => this.emit('buffering', false)));
    a.addEventListener('ended', live(() => this.onEnded()));
    a.addEventListener('error', live(() => this.onMediaError(deck)));
    a.addEventListener('seeked', live(() => { this.saveSession(); this.emit('timeline'); }));
    a.addEventListener('seeking', () => {
      if (this.deck === deck && this.mixOutcome?.mixEnd != null) this.clearMixOutcome();
      if (this.fading?.dropScheduled && (this.fading.incoming === deck || this.fading.outgoing === deck)) {
        this.cutFade();
        this.stopLock('seek');
      }
      // a delay tail cannot be rewound: a seek ends an echo-out on the spot
      if (this.fading?.echoScheduled && (this.fading.incoming === deck || this.fading.outgoing === deck)) this.cutFade();
    });
    // a new source can reset the rate, so put it back once the media is known (never clobber an active BeatLock!)
    a.addEventListener('loadedmetadata', () => {
      if (this.lock?.incoming === a) {
        a.preservesPitch = this.keepPitchFor(this.lock.target);
        a.playbackRate = this.lock.target;
      } else if (this.lock?.outgoing === a) {
        a.preservesPitch = this.keepPitchFor(this.lock.outTarget);
        a.playbackRate = this.lock.outTarget;
      } else if (this.tempoRelease?.incoming === a || (this.masterGlideTimer && this.audio === a)) {
        a.preservesPitch = this.keepPitchFor(a.playbackRate || this.rate);
      } else {
        this.applySpeed(a);
      }
    });
  }

  // ---- speed: Normal / Nightcore / Slowed / Custom ----------------------------

  /** Rate and pitch behavior for the current Speed settings */
  get speedInfo() {
    switch (settings.speedMode) {
      case 'nightcore': return { rate: 1.25, keepPitch: false };
      case 'slowed': return { rate: 0.8, keepPitch: false };
      case 'custom': return { rate: clampSpeed(settings.playbackSpeed), keepPitch: settings.keepPitch !== false };
      default: return { rate: 1, keepPitch: true };
    }
  }

  get rate() { return this.speedInfo.rate; }

  /** Short text for the player bar button: "1×", "1.25×", "NC", "SL" */
  get speedLabel() {
    if (settings.speedMode === 'nightcore') return 'NC';
    if (settings.speedMode === 'slowed') return 'SL';
    return `${+this.rate.toFixed(2)}×`;
  }

  /**
   * Whether `<audio>.preservesPitch` (Chromium WSOLA) should be enabled for `targetRate`.
   * In Seamless DJ mode (at Normal speed), bypasses Chromium's granular WSOLA time-stretcher within +/-6%
   * in favor of pure vinyl/CDJ varispeed resampling: zero kick smearing, zero metallic phasing, zero WSOLA lag!
   */
  keepPitchFor(targetRate = this.rate) {
    if (settings.speedMode !== 'normal') return this.speedInfo.keepPitch;
    if (this.autoMix && this.beatmatchActive() && Math.abs((targetRate || 1) - 1) <= 0.06) return false;
    return true;
  }

  applySpeed(audio) {
    const { rate } = this.speedInfo;
    const target = audio === this.audio && !this.fading ? this.targetRateForTrack(this.current) : rate;
    audio.preservesPitch = this.keepPitchFor(target);
    audio.defaultPlaybackRate = target; // survives loading a new source
    audio.playbackRate = target;
  }

  /** Active Master BPM lock (60..220) when Auto mix + Seamless DJ is on, else null. */
  effectiveMasterBpm() {
    if (!this.autoMix || !this.beatmatchActive()) return null;
    const setting = normalizeMasterBpmSetting(settings.beatmatchMasterBpm);
    if (setting === 'smart') {
      if (this.smartMasterBpm) return this.smartMasterBpm;
      const curBpm = this.audioBpmOf(this.current);
      return curBpm > 0 ? Math.round(curBpm * 10) / 10 : null;
    }
    return setting;
  }

  /** Recompute Smart Auto Master BPM from the current track & upcoming Smart Match cluster (never changes BPM mid-transition!). */
  updateSmartMasterBpm({ apply = true } = {}) {
    if (!this.current) return null;
    const curFeat = this.smartFeatures(this.current);
    if (!curFeat?.bpm) return this.smartMasterBpm;
    const nextFeats = this.queue.slice(this.index + 1, this.index + 9)
      .filter(Boolean)
      .map(t => this.smartFeatures(t))
      .filter(f => f?.bpm > 0);
    const computed = computeSmartMasterBpm(curFeat, nextFeats);
    if (computed && computed !== this.smartMasterBpm) {
      this.smartMasterBpm = computed;
      if (apply && normalizeMasterBpmSetting(settings.beatmatchMasterBpm) === 'smart' && !this.fading && !this.lock) {
        this.syncMasterBpm({ smooth: true, preferCalm: true });
      }
    }
    return this.smartMasterBpm;
  }

  /** Real audio-measured BPM only (never SoundCloud metadata or 5 Hz waveform guesses). */
  audioBpmOf(track) {
    if (!track) return null;
    const analysis = this.trackAnalyses.get(track.id);
    if (analysis?.grid?.bpm > 0) return analysis.grid.bpm;
    const live = this.liveGridCache.get(track.id);
    if (live?.bpm > 0) return live.bpm;
    const mem = mixmemory.get(track.id, tempoOptions(track));
    if (mem?.bpm > 0 && (mem.confidence ?? 0) >= 0.35) return mem.bpm;
    return null;
  }

  /** Real BPM for DJ display & Smart Match: audio-measured first, else explicit title/tags BPM (never 5 Hz waveform). */
  realBpmOf(track) {
    const audioBpm = this.audioBpmOf(track);
    if (audioBpm > 0) return audioBpm;
    if (!track) return null;
    const txt = mixorder.tempoFromText(track);
    if (txt && (txt.source === 'title' || txt.source === 'tags')) {
      return tempoOptions(track, txt.bpm).bpm || txt.bpm;
    }
    return null;
  }

  /** Target playbackRate for `track` honoring both user Speed settings and Master BPM Lock. */
  targetRateForTrack(track = this.current) {
    const master = this.effectiveMasterBpm();
    if (!master || !track) return this.rate;
    const nativeBpm = this.audioBpmOf(track);
    if (!(nativeBpm > 0)) return this.rate;
    const r = masterRateFor(nativeBpm, master, this.rate);
    // Snap tiny < 0.25% (~0.4 BPM) rounding differences to exact 1.000x during solo playback so audio stays bit-exact!
    if (this.rate === 1 && Math.abs(r - 1) < 0.0025) return 1;
    return r;
  }

  cancelMasterGlide() {
    if (this.masterGlideTimer) {
      clearInterval(this.masterGlideTimer);
      this.masterGlideTimer = null;
    }
  }

  /**
   * Apply or smoothly glide the active deck to its target Master BPM rate (or back to user speed when unlocked).
   * NEVER runs during a transition (`this.fading` / `this.lock`). When `preferCalm` is true (automatic Smart BPM
   * adaptation), waits for a quiet breakdown window or glides imperceptibly at ~0.09%/s so it is never heard!
   */
  syncMasterBpm({ smooth = false, preferCalm = false } = {}) {
    this.cancelMasterGlide();
    if (this.fading || this.lock) return;
    const audio = this.audio;
    if (!audio) return;
    const target = this.targetRateForTrack(this.current);
    audio.preservesPitch = this.keepPitchFor(target);
    audio.defaultPlaybackRate = target;
    const from = audio.playbackRate || this.rate;
    const delta = Math.abs(target - from);
    if (!smooth || audio.paused || !this.current || delta < 0.003) {
      audio.playbackRate = target;
      return;
    }
    const bands = preferCalm ? (this.trackAnalyses.get(this.current?.id)?.bands || null) : null;
    const slowDurSec = preferCalm ? Math.min(45, Math.max(8, delta / 0.0009)) : Math.min(10, Math.max(2.5, delta / 0.006));
    const calmDurSec = Math.max(4, Math.min(slowDurSec, delta / 0.003));
    const maxWaitSec = preferCalm ? 30 : 0;
    let progress = 0;
    let waitedSec = 0;
    let lastNow = performance.now();
    let lastCalmCheckAt = -Infinity;
    let calm = bands ? findCalmWindow(bands, audio.currentTime || 0, maxWaitSec) : null;

    this.masterGlideTimer = setInterval(() => {
      if (this.fading || this.lock || this.audio !== audio) { this.cancelMasterGlide(); return; }
      const now = performance.now();
      if (audio.paused || audio.seeking) { lastNow = now; return; }
      const dt = Math.max(0, (now - lastNow) / 1000);
      lastNow = now;
      let waiting = false;
      let effDur = slowDurSec;
      if (bands) {
        if (now - lastCalmCheckAt >= 250) {
          lastCalmCheckAt = now;
          calm = findCalmWindow(bands, audio.currentTime || 0, Math.max(6, maxWaitSec - waitedSec));
        }
        if (calm?.isCalmNow) effDur = calmDurSec;
        else if (progress < 0.05 && calm?.nextCalmSec != null && waitedSec < maxWaitSec) {
          waiting = true;
          waitedSec += dt;
        }
      }
      if (!waiting) {
        progress = Math.min(1, progress + dt / Math.max(0.5, effDur));
        audio.playbackRate = progress >= 1 ? target : from + (target - from) * smootherstep(progress);
      }
      if (progress >= 1) {
        this.cancelMasterGlide();
        this.emit('automix');
      }
    }, 60);
  }

  /** Apply the speed settings to both decks when they change */
  syncSpeed() {
    const { rate, keepPitch } = this.speedInfo;
    const key = `${settings.speedMode}|${rate}|${keepPitch}`;
    if (key === this.speedKey) return;
    this.speedKey = key;
    // the new rate first: a loop that stops re-times the rest of the blend by how long the song has left at the speed it plays now
    this.decks.forEach(deck => this.applySpeed(deck.audio));
    if (this.fading?.style === 'dropcut') this.cutFade();
    else this.breakSpecialFade('the speed changed');
    if (this.lock) this.lock.setBaseRate(rate); // a beat-matched song follows the new speed too
    if (this.tempoRelease) this.tempoRelease.setBaseRate(rate);
    this.emit('speed', rate);
  }

  setSpeedMode(mode) { saveSettings({ speedMode: mode }); }

  /** A numeric speed always means Custom mode */
  setSpeed(value) { saveSettings({ speedMode: 'custom', playbackSpeed: +clampSpeed(Math.round(value / 0.05) * 0.05).toFixed(2) }); }

  nudgeSpeed(delta) {
    this.setSpeed(this.rate + delta);
    toast(`Speed ${this.speedLabel}`);
  }

  /**
   * Play a list of tracks starting at index.
   * context: { label: 'Likes', href: '#/library/likes' } shown in the queue panel
   */
  playList(tracks, index = 0, context = null) {
    this.queueRev++;
    this.queueEpoch++;
    this.smartOrganize.organizedMode = null;
    this.smartPromotedId = null;
    this.dropped = new Set();
    // something new entirely: says nothing about the last mix
    if (this.mixOutcome) { clearTimeout(this.mixOutcome.timer); this.mixOutcome = null; }
    const playable = tracks.filter(t => t && t.kind !== 'playlist');
    const start = playable.indexOf(tracks[index]);
    this.queue = playable.slice();
    this.index = Math.max(0, start);
    // Automatically attach loadAll when playing a partial page (e.g. Library Overview -> Likes shelf of 20 tracks)
    if (context && !context.loadAll && context.href) {
      const loadAll = api.loadAllFor(context.href, async () => store.me || await api.me());
      this.context = loadAll ? { ...context, loadAll } : context;
    } else {
      this.context = context;
    }
    this.original = null;
    if (this.shuffle) this.applyShuffle();
    this.emit('queue');
    const started = this.load();
    if (this.shuffle) this.shuffleWholeCollection();
    else if (this.autoMix && settings.djSmartMatch === true && this.context?.loadAll) {
      this.ensureFullCollectionLoaded({ silent: true }).then(({ added }) => {
        if (added > 0 && this.autoMix && settings.djSmartMatch === true) {
          this.applySmartMatch();
          this.scanUpcomingQueue();
        }
      });
    }
    return started;
  }

  /** Turn shuffle on and start a random track; the whole collection gets shuffled in */
  async shufflePlay(tracks, context = null) {
    let playable = tracks.filter(t => t && t.kind !== 'playlist');
    // load the whole list first, so the first song is random across all of it, not just the loaded page
    if (context && context.loadAll) {
      const slow = setTimeout(() => toast('Loading the whole list to shuffle…'), 700);
      try {
        const all = (await context.loadAll()).filter(t => t && t.kind !== 'playlist');
        if (all.length > playable.length) playable = all;
      } catch (e) { /* shuffle what's loaded */ } finally {
        clearTimeout(slow);
      }
    }
    if (!playable.length) return;
    if (!this.shuffle) {
      this.shuffle = true;
      saveSettings({ shuffle: true });
      this.emit('modes');
    }
    return this.playList(playable, Math.floor(Math.random() * playable.length), context);
  }

  /** Play a single track (keeps it as a one-item queue unless it's already queued) */
  playTrack(track, context) {
    const existing = this.queue.findIndex(t => t.id === track.id);
    if (existing > -1) return this.jump(existing);
    return this.playList([track], 0, context);
  }

  /** Same track: toggle pause. Otherwise play list from index */
  toggleOrPlay(tracks, index, context) {
    const track = tracks[index];
    if (this.current && track && this.current.id === track.id) return this.toggle();
    return this.playList(tracks, index, context);
  }

  playNext(track) {
    this.queueRev++;
    this.queue.splice(this.index + 1, 0, track);
    if (track?.id != null) this.pinnedNextId = track.id;
    if (this.original) this.original.push(track);
    this.emit('queue');
    if (this.index === -1) { this.index = 0; this.load(); }
    toast(`"${track.title}" will play next`);
  }

  addToQueue(tracks) {
    this.queueRev++;
    tracks = [].concat(tracks);
    this.queue.push(...tracks);
    if (this.original) this.original.push(...tracks);
    this.emit('queue');
    if (this.index === -1) { this.index = 0; this.load(); }
    toast(tracks.length === 1 ? `Added "${tracks[0].title}" to the queue` : `Added ${tracks.length} tracks to the queue`);
  }

  removeFromQueue(position) {
    if (position === this.index) return;
    this.queueRev++;
    const [track] = this.queue.splice(position, 1);
    if (track) this.dropped.add(track.id);
    if (position < this.index) this.index--;
    // keep the un-shuffled copy in sync, or the track comes back when shuffle is turned off
    if (this.original) {
      const at = this.original.indexOf(track);
      if (at !== -1) this.original.splice(at, 1);
    }
    this.emit('queue');
  }

  moveInQueue(from, to) {
    this.queueRev++;
    const [track] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, track);
    if (from === this.index) this.index = to;
    else if (from < this.index && to >= this.index) this.index--;
    else if (from > this.index && to <= this.index) this.index++;
    if (to === this.index + 1 && track?.id != null) this.pinnedNextId = track.id;
    this.emit('queue');
  }

  clearQueue() {
    this.queueRev++;
    this.queueEpoch++;
    this.smartOrganize.organizedMode = null;
    this.smartPromotedId = null;
    this.dropped = new Set();
    const current = this.current;
    this.queue = current ? [current] : [];
    this.index = current ? 0 : -1;
    this.original = null;
    this.emit('queue');
  }

  jump(position) {
    this.noteSkip();
    this.index = position;
    this.emit('queue');
    return this.load();
  }

  /** True when SoundCloud returned HTTP 429 Too Many Requests or a DataDome human check block. */
  isRateLimitError(error) {
    return !!(error && (error.status === 429 || error.data === 'human_check' || error.data === 'human_check_failed'));
  }

  /** Pause all background SoundCloud scans after a 429 / DataDome block so playback quota recovers cleanly. */
  noteRateLimit(cooldownMs = 180000) {
    this.apiRateLimitedUntil = Math.max(this.apiRateLimitedUntil || 0, Date.now() + cooldownMs);
    this.queueScanToken++;
  }

  /** A downloaded file when there is one (works offline, artist's original quality), else the stream */
  async streamOf(track, { forScan = false } = {}) {
    // Bandcamp has no streaming Quantm can use: those entries only open on the site
    if (isBandcamp(track)) throw Object.assign(new Error('Bandcamp songs only play on Bandcamp'), { data: 'bandcamp' });
    if (isAudius(track)) return { url: audiusStreamUrl(track.sourceId), protocol: 'progressive', snipped: false, track };
    await offline.init();
    if (offline.has(track.id)) return offline.streamFor(track.id);
    if (forScan && Date.now() < (this.apiRateLimitedUntil || 0)) return null;
    return api.streamFor(track, forScan ? { reuseMetadata: true } : undefined);
  }

  /** The next backup copy of a song after copy `after` (0 = the song itself) that Quantm can try, or -1 */
  nextCopy(track, after = 0) {
    const copies = (track && track.alternates) || [];
    for (let i = after; i < copies.length; i++) if (!isBandcamp(copies[i])) return i + 1;
    return -1;
  }

  /**
   * Load the current queue entry. autoplay=false is used when restoring the last session.
   * fromCopy > 0 skips the song's own stream and starts at one of its backup copies (track.alternates).
   */
  async load({ autoplay = true, startAt = 0, fromCopy = 0 } = {}) {
    const track = this.current;
    if (!track) return;
    if (autoplay && this.restoredContext) this.finishRestore(); // Next / jump / a new song count as the first play
    const loadId = ++this.loadId;
    this.mixNowPending = null;
    this.cutFade();
    this.stopLock('new-song');
    if (this.mixOutcome && this.mixOutcome.trackId !== track.id) { clearTimeout(this.mixOutcome.timer); this.mixOutcome = null; }
    this.dropPreroll(this.prepared);
    this.decks.forEach(deck => { this.stopListening(deck.audio); this.beats.unwatch(deck.audio); });
    this.prepared = null;
    this.loading = true;
    this.normalizer.init();
    this.normalizer.setActive(this.audio);
    this.normalizer.startTrack(track.id);
    this.emit('track', track);
    this.emit('buffering', true);

    let stream;
    let used = 0;
    let failure = null;
    // the song itself first, then its backup copies in order (a different site's copy of the same song)
    for (let copy = fromCopy; copy !== -1 && !stream; copy = this.nextCopy(track, copy)) {
      try {
        stream = await this.streamOf(copy === 0 ? track : track.alternates[copy - 1]);
        used = copy;
      } catch (error) {
        if (loadId !== this.loadId) return;
        failure = failure || error;
      }
    }
    if (loadId !== this.loadId) return;
    if (!stream) return this.failLoad(track, loadId, failure);

    this.copyOf = { track, index: used, autoplay, startAt };
    if (used > 0) {
      const copy = track.alternates[used - 1];
      toast(`Played the ${sourceLabel(copy)} copy of "${track.title}" (the ${sourceLabel(track)} one is unavailable)`);
    } else Object.assign(track, stream.track);
    if (stream.snipped) toast('Only a 30 second preview is available for this track');
    this.attach(stream, autoplay, startAt, this.deck, track, used > 0 ? track.alternates[used - 1] : track);
    this.loading = false;
    this.consecutiveSkips = 0;
    this.pinnedNextId = null;
    this.noteRecentTrack(track);
    if (this.autoMix && stream && !stream.snipped) {
      this.analyzeTrack(track, stream, { full: true });
      this.ensureSmartNextReady();
      this.scanUpcomingQueue();
    }
    if (!autoplay) this.emit('buffering', false);
    this.updateMediaSession();
    this.emit('track', track);
    if (autoplay) this.notify(track);
    this.queueSave();
  }

  /** Nothing of this song will play (no stream, or every copy failed): say why, then skip on unless rate-limited or last song */
  failLoad(track, loadId, error) {
    this.loading = false;
    this.emit('buffering', false);
    if (this.isRateLimitError(error)) {
      this.noteRateLimit(180000);
      this.cancelSmartOrganize();
      toast('Limite temporaire SoundCloud (429) — patiente quelques minutes avant de relancer la lecture', 'error');
      return; // NEVER auto-skip every 800 ms during a 429: that only extends the block!
    }
    toast(error && error.data === 'protected'
      ? `"${track.title}" is copy-protected and only plays in SoundCloud's own app. Use Open in SoundCloud on the track.`
      : error && error.data === 'bandcamp'
        ? `"${track.title}" only plays on Bandcamp. Use Open on Bandcamp on the track.`
        : `Can't play "${track.title}"`, 'error');
    // skip unplayable tracks, but stop if the whole queue is unplayable
    if (this.index < this.queue.length - 1) setTimeout(() => loadId === this.loadId && this.next(true), 800);
  }

  /** `copy` is the upload actually playing: the queue entry's own, or one of its backups (they have their own ids).
   *  licenseTries counts the Widevine license retries of this attach chain (a new song starts at 0). */
  attach(stream, autoplay = true, startAt = 0, deck = this.deck, track = this.current, copy = track, licenseTries = 0) {
    const sourceId = deck.sourceId = (deck.sourceId || 0) + 1;
    if (deck.metadataSeek) deck.audio.removeEventListener('loadedmetadata', deck.metadataSeek);
    deck.metadataSeek = null;
    if (deck.hls) {
      deck.hls.destroy();
      deck.hls = null;
    }
    const audio = deck.audio;
    this.normalizer.setPhaseDelay?.(audio, 0, { duck: false });
    deck.track = track;
    deck.copy = copy;
    deck.snipped = !!stream.snipped;
    deck.drm = !!stream.drm;
    this.applySpeed(audio);
    if (startAt > 0) {
      deck.metadataSeek = () => {
        if (deck.sourceId !== sourceId || deck.track !== track) return;
        deck.metadataSeek = null;
        audio.currentTime = Math.min(startAt, Math.max(0, audio.duration - 1));
      };
      audio.addEventListener('loadedmetadata', deck.metadataSeek, { once: true });
    }

    if ((stream.protocol === 'hls' || stream.drm) && window.Hls && window.Hls.isSupported()) {
      const options = { maxBufferLength: 60, enableWorker: true };
      if (stream.drm) {
        // the browser's own Widevine module through EME, with SoundCloud's license server
        options.emeEnabled = true;
        options.drmSystems = { 'com.widevine.alpha': { licenseUrl: stream.drm.licenseUrl } };
        options.licenseXhrSetup = licenseXhrSetup(stream.drm.token);
      }
      const hls = new window.Hls(options);
      deck.hls = hls;
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (deck.sourceId === sourceId && autoplay) audio.play().catch(() => {});
      });
      hls.on(window.Hls.Events.ERROR, (event, data) => {
        if (deck.sourceId !== sourceId) return;
        if (!data.fatal) return;
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        else if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          // signed urls expire: re-resolve and resume where we were
          api.streamFor(copy).then((fresh) => {
            if (!this.stillWanted(deck, track, sourceId)) return;
            this.attach(fresh, this.deckInUse(deck) && !audio.paused, audio.currentTime, deck, track, copy, licenseTries);
          }).catch(() => toast('Playback stopped: network error', 'error'));
        } else if (data.type === window.Hls.ErrorTypes.KEY_SYSTEM_ERROR) {
          // an expired or refused license: fetch a fresh token and try again, twice at most
          if (licenseTries >= 2) return this.licenseFailed(deck, track, sourceId);
          api.streamFor(copy).then((fresh) => {
            if (!this.stillWanted(deck, track, sourceId)) return;
            this.attach(fresh, this.deckInUse(deck) && !audio.paused, audio.currentTime, deck, track, copy, licenseTries + 1);
          }).catch(() => {
            if (this.stillWanted(deck, track, sourceId)) this.licenseFailed(deck, track, sourceId);
          });
        }
      });
      hls.loadSource(stream.url);
      hls.attachMedia(audio);
    } else {
      audio.src = stream.url;
      if (autoplay) audio.play().catch(() => {});
    }
  }

  /**
   * Whether a stream refresh started for this deck's song is still wanted when it comes back. A deck keeps its
   * old track and sourceId until the next song attaches, so those alone can't tell that the listener moved on:
   * the active deck must still be on the current song, any other deck must still be the prepared next song's
   * (or part of the running crossfade).
   */
  stillWanted(deck, track, sourceId) {
    if (deck.sourceId !== sourceId || deck.track !== track) return false;
    if (deck === this.deck) return this.current === track;
    const pre = this.prepared?.preroll;
    return (pre?.deck === deck && this.prepared.track === track) || this.fading?.incoming === deck || this.fading?.outgoing === deck;
  }

  /**
   * The song fading in on this deck will not play: end the fade now. The fade's end turned the beat lock into a tempo
   * glide on this dead deck, and a fading-in song is being listened to and beat-watched; drop all three before the
   * deck is unloaded.
   */
  endFadeInto(deck) {
    if (this.fading?.incoming !== deck) return;
    this.clearMixOutcome();
    this.cutFade();
    this.stopLock('skip-into-incoming');
    this.stopListening(deck.audio);
    this.beats.unwatch(deck.audio);
  }

  /** SoundCloud wouldn't license a protected song: say so and leave the player in the state a failed load does */
  licenseFailed(deck, track, sourceId) {
    if (deck.sourceId !== sourceId || deck.track !== track) return;
    toast(`Can't play "${track.title}": SoundCloud didn't grant a license for this song`, 'error');
    if (deck === this.deck && track === this.current) {
      const loadId = this.loadId;
      // the song was fading in (it is already the current one): end the fade now so the outgoing deck is stopped and
      // every gain is restored, instead of fading out onto a dead deck; the skip below then moves past this song
      this.endFadeInto(deck);
      this.releaseDeck(deck);
      this.loading = false;
      this.emit('buffering', false);
      // like failLoad: skip on unless it is the last song
      if (this.index < this.queue.length - 1) setTimeout(() => loadId === this.loadId && this.next(true), 800);
      return;
    }
    // a pre-rolled next song: forget its stream so the crossfade doesn't start on a dead deck, and the normal load path handles it
    const prep = this.prepared;
    if (prep?.track === track && prep.preroll?.deck === deck && this.fading?.incoming !== deck) {
      this.dropPreroll(prep);
      prep.stream = null;
      prep.failed = true;
    }
  }

  /** Stop a deck and let go of its stream */
  releaseDeck(deck) {
    deck.sourceId = (deck.sourceId || 0) + 1;
    if (deck.metadataSeek) deck.audio.removeEventListener('loadedmetadata', deck.metadataSeek);
    deck.metadataSeek = null;
    this.normalizer.clearDropCut(deck.audio);
    this.normalizer.clearEchoOut(deck.audio);
    this.normalizer.setPhaseDelay?.(deck.audio, 0, { duck: false });
    if (deck.filtered) { this.normalizer.clearLowpass(deck.audio); deck.filtered = false; }
    if (deck.hls) {
      deck.hls.destroy();
      deck.hls = null;
    }
    deck.track = null;
    deck.copy = null;
    deck.audio.pause();
    deck.audio.playbackRate = this.rate;
    deck.audio.removeAttribute('src');
    deck.audio.load();
  }

  // ---- crossfade -----------------------------------------------------------------

  crossfadeSeconds() {
    const n = Number(settings.crossfade);
    return Number.isFinite(n) ? Math.min(12, Math.max(0, n)) : 0;
  }

  /** How the current song hands over to the next: its mix points (cues.js), or plain crossfade */
  upcomingTransition() {
    const prep = this.prepared && this.prepared.loadId === this.loadId ? this.prepared : null;
    const next = (prep && prep.track) || this.queue[this.index + 1] || null;
    return cues.transitionFor(this.current.id, next ? next.id : null, this.crossfadeSeconds());
  }

  /** Runs as the song plays: look up the next stream a little early, then start the overlap */
  checkCrossfade() {
    const audio = this.audio;
    if (this.stopAtTrackEnd || this.fading || this.loading || this.noCrossfade || !this.current) return;
    if (this.repeat === 'one' || audio.paused || audio.seeking || !this.normalizer.ctx) return;
    const dur = audio.duration;
    if (!isFinite(dur) || dur <= 0) return;
    const t = this.upcomingTransition();
    const auto = this.autoMix;
    const wantsDrop = auto && this.dropWanted(t);
    // Drop confirmation needs a region around the hint, before the outgoing build starts.
    if (this.prepared && !this.prepared.wrap && this.prepared.track && this.queue[this.index + 1] !== this.prepared.track) {
      this.dropPreroll(this.prepared);
      this.prepared = null;
    }
    if (wantsDrop && !this.prepared) this.prepareNext();
    if (wantsDrop && this.prepared?.stream && !this.prepared.preroll) this.preroll(this.prepared);
    // Seamless DJ: eagerly preload and beat-analyze the next track as soon as the current song settles,
    // so BPM/kicks are known well ahead of the transition (and Mix now / Go to transition are instant).
    const rateNow = audio.playbackRate || 1;
    const eagerBm = auto && this.beatmatchActive() && !t.custom && audio.currentTime >= 3 * rateNow && dur - audio.currentTime > 3 * rateNow;
    if (eagerBm && (!this.prepared || this.prepared.loadId !== this.loadId)) this.prepareNext();
    if (eagerBm && this.prepared?.loadId === this.loadId && this.prepared.stream && !this.prepared.preroll) this.preroll(this.prepared);
    // a double drop is planned long before the usual last-minute plan, and replaces it
    if (auto && !t.custom) this.planDoubleDrop(audio, dur);
    const plan = auto && !t.custom ? this.planMix(audio, dur) : null;
    if (plan && !plan.span) return; // still listening
    // a longer blend is checked against what pre-playing the next song heard, before the launch time is acted on
    if (plan?.long) this.revalidateLong(plan, { audio });
    const span = plan ? plan.span : t.fade * (audio.playbackRate || 1); // media seconds the fade covers
    // a mix-out point wins, unless you've skipped well past it (then the song plays on)
    let mixAt = t.out != null && t.out < dur - 0.25 && audio.currentTime <= t.out + 3 ? t.out : null;
    if (plan) {
      if (dur < span * 2) return;
      mixAt = plan.at ?? dur - span; // a phrase-timed mix starts on its bar line, else it ends with the song
      this.mixAt = { loadId: this.loadId, at: mixAt };
    } else if (mixAt === null) {
      if (!t.fade) {
        if (!t.custom) return; // crossfade off and no mix points
        mixAt = dur - 0.2; // a clean, gapless cut into the next song's mix-in point
      } else {
        if (!t.custom && dur < span * 2) return; // too short to crossfade
        mixAt = dur - span;
      }
    }
    const prep = this.prepared;
    // a loop or an echo-out replaced the blend's timing with a later one, but if it can't be done the plain blend
    // still has to start at its own time: the next song is prepared, and the special ending vetted, in time for that
    const special = !!plan && ['loop', 'echo-out'].includes(plan.ending?.kind);
    const fallbackAt = special ? plan.base.at ?? dur - plan.base.span : mixAt;
    if (auto && prep?.stream && !prep.preroll && Math.min(mixAt, fallbackAt) - audio.currentTime <= AUTO_LEAD * (audio.playbackRate || 1)) this.preroll(prep);
    if (special && this.vetEnding(plan, { audio, dur, fallbackAt })) mixAt = plan.at ?? dur - plan.span;
    if (auto && prep?.stream && prep.preroll?.done) {
      const selected = this.selectMixStyle(prep, t, plan?.grid || this.outgoingGrid(audio, dur));
      if (selected.style === 'dropcut' && prep.selected?.style === 'blend') {
        this.logMix('plan', `Re-planned as a drop cut: ${selected.reason}`);
      }
      prep.selected = selected;
      if (selected.style === 'dropcut') mixAt = selected.window.build;
      if (plan) Object.assign(plan, { style: selected.style, reason: selected.reason, genre: selected.genre || null });
    }
    // a double drop needs the next song ready to meet the drop: wait for it (the plan lapses if it never is)
    if (plan?.doubleDrop && !(prep?.preroll?.done && prep.selected?.doubleDrop)) { if (mixAt - audio.currentTime <= 0) return; }
    this.mixAt = { loadId: this.loadId, at: mixAt };
    const until = mixAt - audio.currentTime;
    // Continuous Smart Match safety gate: verify queue[index + 1] is genuinely a strong match both once the
    // transition is planned AND again ~45 s out (well before the 18 s pre-cue lock window), hydrating IndexedDB if needed.
    if (auto && settings.djSmartMatch === true && this.beatmatchActive() && !t.custom) {
      const mixInSec = until / (audio.playbackRate || 1);
      if (mixInSec > PRECUE_LEAD_SEC + 4) {
        if (this.smartVerifiedLoadId !== this.loadId) {
          this.smartVerifiedLoadId = this.loadId;
          this.ensureSmartNextReady();
        } else if (mixInSec <= 45 && this.smartFinalCheckedLoadId !== this.loadId) {
          this.smartFinalCheckedLoadId = this.loadId;
          this.ensureSmartNextReady();
        }
      }
    }
    if (auto && t.custom && until < AUTO_LISTEN) this.beats.watch(audio); // custom mixes get beat-matched too
    // the look-ahead counts from the earlier of the special ending and its plain blend fallback
    const prepareIn = special && plan.ending.kind !== 'fallback' ? Math.min(until, fallbackAt - audio.currentTime) : until;
    if (prepareIn > (auto ? (wantsDrop ? AUTO_LISTEN : AUTO_LEAD) * (audio.playbackRate || 1) : PREPARE_LEAD)) return;
    // Auto mix was switched on or off after the look-ahead: look again the new way
    if (this.prepared && this.prepared.loadId === this.loadId && this.prepared.auto !== auto) {
      this.dropPreroll(this.prepared);
      this.prepared = null;
    }
    if (!this.prepared || this.prepared.loadId !== this.loadId) { this.prepareNext(); return; }
    if (until > (prep?.selected?.style === 'dropcut' ? prep.selected.window.lead : 0) || !this.prepared.stream) return;
    this.startCrossfade();
  }

  get autoMix() { return settings.autoMix === true && !!this.normalizer.ctx; }

  /**
   * Measure & cache the exact timeline offset (`offsetSec`, ±1 ms) between live `HTMLAudioElement` audio
   * (`hls.js` / MP3 decoder) and offline `decodeAudioData()` 100 Hz `bands.low` for `trackId`.
   */
  decodeOffsetFor(trackId, audio, bands, { samples = null, beatPeriod = 0.4, force = false, delayMediaSec: samplesDelay = 0 } = {}) {
    if (!trackId) return 0;
    const cached = this.decodeOffsets.get(trackId);
    const now = Date.now();
    if (!force && cached && now - cached.measuredAt < 3500) return cached.offsetSec;
    if (!bands?.low?.length) return cached?.offsetSec ?? this.decodeOffsetPrior();
    let live = samples;
    let delayMediaSec = samples ? samplesDelay : 0;
    if (!live && audio && this.beats.isWatching(audio)) {
      const rate = audio.playbackRate || 1;
      live = this.beats.since(audio, (audio.currentTime || 0) - 10 * rate);
      delayMediaSec = (this.normalizer?.getPhaseDelay?.(audio) || 0) * rate;
    }
    const res = live?.length >= 120
      ? measureDecodeOffset(live, bands, { delayMediaSec, beatPeriod })
      : null;
    if (res) {
      const nextOffset = cached && Math.abs(res.offsetSec - cached.offsetSec) < 0.020
        ? cached.offsetSec * 0.5 + res.offsetSec * 0.5
        : res.offsetSec;
      this.decodeOffsets.set(trackId, { offsetSec: nextOffset, measuredAt: now, corr: res.corr });
      if (this.decodeOffsets.size > 64) {
        const firstKey = this.decodeOffsets.keys().next().value;
        if (firstKey !== trackId) this.decodeOffsets.delete(firstKey);
      }
      this.decodeOffsetHistory.push(res.offsetSec);
      if (this.decodeOffsetHistory.length > 24) this.decodeOffsetHistory.shift();
      return nextOffset;
    }
    if (cached) {
      cached.measuredAt = now;
      return cached.offsetSec;
    }
    return this.decodeOffsetPrior();
  }

  /**
   * Decoder offset for a track never measured yet: median of the last fresh measurements on other tracks
   * (seamless25 logs: outgoing decks measured -10..-13 ms while never-measured incoming decks used +0 ms).
   */
  decodeOffsetPrior() {
    const h = this.decodeOffsetHistory;
    if (!h || h.length < 2) return 0;
    const sorted = [...h].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  /** 'measured' (this track), 'prior' (median of other tracks) or 'none' — for dj-mix.log */
  decodeOffsetSource(trackId) {
    if (trackId && this.decodeOffsets.has(trackId)) return 'measured';
    return this.decodeOffsetHistory.length >= 2 ? 'prior' : 'none';
  }

  /**
   * Rich real-time snapshot for the Serato-style DJ Deck & Booth (dj-deck.js).
   * Always maps Deck A = outgoing / currently playing track, Deck B = incoming / up-next track,
   * pulling live Web Audio EQ/fade/filter/VU values directly from normalizer.deckTelemetry().
   */
  djSnapshot() {
    const f = this.fading;
    const L = this.lock || this.tempoRelease;
    const activeLock = !!(L && L.timer);
    const gliding = !!(L && !L.timer && L.glide);
    const queueNext = this.queue[this.index + 1] || (this.repeat === 'all' && this.queue.length > 1 ? this.queue[0] : null);
    const prepMatches = !!(this.prepared?.loadId === this.loadId && (this.prepared.wrap || this.prepared.track?.id === queueNext?.id));
    const pre = prepMatches ? this.prepared.preroll : null;
    const upcoming = (prepMatches && this.prepared.track) || queueNext;

    const trackOut = f ? f.from : this.current;
    const trackIn = f ? f.to : upcoming;
    const audioOut = f ? f.outgoing.audio : this.audio;
    const audioIn = f ? f.incoming.audio : (pre?.deck?.track === trackIn ? pre.deck.audio : null);

    // Physical deck side assignment: by default alternate Left (A) <-> Right (B) after each transition
    // just like real dual decks, or keep outgoing pinned to Left (A) when djAlternateDecks is disabled.
    const alternate = settings.djAlternateDecks !== false;
    const outDeckIdx = f ? Math.max(0, this.decks.indexOf(f.outgoing)) : this.active;
    const flipped = alternate && outDeckIdx === 1;

    // Warm SoundCloud waveforms lazily once per track so the dual-waveform scope has real peaks
    if (trackOut && this.waveSamples.get(trackOut.id) === undefined) this.waveformOf(trackOut);
    if (trackIn && this.waveSamples.get(trackIn.id) === undefined) this.waveformOf(trackIn);
    // Guarantee both active/upcoming decks always retain full 100 Hz bands (re-hydrating from IndexedDB if needed)
    if (trackOut) this.ensureDeckAnalysis(trackOut, { full: true });
    if (trackIn) this.ensureDeckAnalysis(trackIn, { full: true });
    const waveOf = track => {
      const w = track ? this.waveSamples.get(track.id) : null;
      return Array.isArray(w) ? w : null;
    };

    const progress = f ? this.fadeProgress(f) : 0;
    const telFor = (audio, isIncoming) => {
      const live = audio && typeof this.normalizer?.deckTelemetry === 'function' ? this.normalizer.deckTelemetry(audio) : null;
      if (live) return live;
      if (f) {
        const shape = isIncoming ? f.shapeIn : f.shapeOut;
        const fade = fadeLevel(isIncoming, progress, shape);
        const bass = f.bass ? bassLevel(isIncoming, progress, f.bassWidth, f.bassOpts?.bassCenter ?? f.bassOpts?.center ?? 0.5, !!f.bassOpts?.keepBoth) : 0;
        const eq = f.bass ? eqLevels(isIncoming, progress, f.bassOpts?.eq ?? 0, f.bassOpts?.center ?? 0.5, f.bassOpts?.midHold, f.bassOpts?.outStart ?? null) : { mid: 0, high: 0 };
        const lowpass = !isIncoming && f.filter ? lowpassHz(progress) : FILTER_OPEN;
        return { fade, bass, mid: eq.mid, high: eq.high, lowpass, vu: !audio?.paused ? fade * 0.55 : 0 };
      }
      return { fade: isIncoming ? 0 : 1, bass: 0, mid: 0, high: 0, lowpass: FILTER_OPEN, vu: !isIncoming && !audio?.paused ? 0.55 : 0 };
    };

    const telOut = telFor(audioOut, false);
    const telIn = telFor(audioIn, true);
    const rateOut = audioOut?.playbackRate || this.rate || 1;
    const rateIn = audioIn?.playbackRate || this.rate || 1;

    const structOut = trackOut ? this.structureOf(trackOut.id) : null;
    const structIn = trackIn ? this.structureOf(trackIn.id) : null;
    const analysisOut = trackOut ? this.trackAnalyses.get(trackOut.id) : null;
    const analysisIn = trackIn ? this.trackAnalyses.get(trackIn.id) : null;
    const cuesOut = trackOut ? cues.getCues(trackOut.id) : null;
    const cuesIn = trackIn ? cues.getCues(trackIn.id) : null;
    const durOut = isFinite(audioOut?.duration) && audioOut.duration > 0 ? audioOut.duration : ((trackOut?.duration || 0) / 1000);
    const durIn = isFinite(audioIn?.duration) && audioIn.duration > 0 ? audioIn.duration : ((trackIn?.duration || 0) / 1000);
    const cachedGridOut = trackOut ? this.liveGridCache.get(trackOut.id) : null;
    const cachedGridIn = trackIn ? this.liveGridCache.get(trackIn.id) : null;
    const liveGridOut = trackOut && !analysisOut?.grid && this.beats.isWatching(audioOut)
      ? orientGrid(this.beats.grid(audioOut, 20, structOut?.grid?.bpm), tempoOptions(trackOut, structOut?.grid?.bpm)) : null;
    if (trackOut && liveGridOut?.bpm > 0 && (!cachedGridOut || liveGridOut.confidence > (cachedGridOut.confidence || 0) + 0.08)) {
      this.liveGridCache.set(trackOut.id, liveGridOut);
    }
    const listeningGridOut = trackOut && audioOut && !analysisOut?.grid ? this.listening.get(audioOut)?.listener.summary(durOut)?.grid : null;
    if (trackOut && listeningGridOut?.bpm > 0 && !this.liveGridCache.has(trackOut.id)) this.liveGridCache.set(trackOut.id, listeningGridOut);
    const stableCachedOut = trackOut ? this.liveGridCache.get(trackOut.id) : null;
    const gridOut = f ? (L?.match?.gridOut || this.mixPlan?.grid || analysisOut?.grid || structOut?.grid || stableCachedOut) :
      (this.mixPlan?.loadId === this.loadId && this.mixPlan.grid) || analysisOut?.grid || structOut?.grid || stableCachedOut || listeningGridOut || liveGridOut;
    const gridIn = f ? (L?.match?.gridIn || analysisIn?.grid || structIn?.grid || cachedGridIn) :
      (pre?.grid || analysisIn?.grid || structIn?.grid || cachedGridIn);

    const nativeBpmOut = (f && L?.match?.gridOut?.bpm) || gridOut?.bpm || this.realBpmOf(trackOut) || null;
    const nativeBpmIn = (f && (L?.bridge?.nativeBpmIn || L?.match?.gridIn?.bpm)) || gridIn?.bpm || this.realBpmOf(trackIn) || null;
    const keyOut = trackOut ? this.keyOf(trackOut) : null;
    const keyIn = trackIn ? this.keyOf(trackIn) : null;
    const keyRel = trackOut && trackIn ? this.keyRelationTo(trackIn, trackOut) : null;

    const delayOut = this.normalizer?.getPhaseDelay?.(audioOut) || 0;
    const delayIn = this.normalizer?.getPhaseDelay?.(audioIn) || 0;
    const speakerTimeOut = Math.max(0, (audioOut?.currentTime || 0) - delayOut * rateOut);
    const speakerTimeIn = Math.max(0, (audioIn?.currentTime || 0) - delayIn * rateIn);
    const ahead = activeLock
      ? phaseError(
        L.match.gridOut,
        typeof L.speakerTime === 'function' ? L.speakerTime(L.outgoing) : L.outgoing.currentTime,
        L.match.gridIn,
        typeof L.speakerTime === 'function' ? L.speakerTime(L.incoming) : L.incoming.currentTime
      )
      : 0;
    const gridPhaseMs = activeLock && Number.isFinite(ahead) ? (ahead * L.match.gridOut.period / (L.outgoing.playbackRate || 1) + (L.audioPhaseBias || 0)) * 1000 : null;
    const audioPhaseMs = activeLock && Number.isFinite(L.audioLeadMs) ? L.audioLeadMs : null;
    const phaseMs = activeLock && typeof L.livePhaseMs === 'function'
      ? L.livePhaseMs()
      : (audioPhaseMs != null ? audioPhaseMs : gridPhaseMs);
    let rawKickTrace = activeLock && typeof L.recentKicks === 'function' ? L.recentKicks(6.2) : null;
    if (!rawKickTrace && audioOut && this.beats.isWatching(audioOut)) {
      const nowOut = audioOut.currentTime || 0;
      const recentOut = this.beats.since(audioOut, nowOut - 6.4 * rateOut);
      if (recentOut.length >= 2) {
        rawKickTrace = recentOut.map(s => ({ dt: (s.t - nowOut) / rateOut, a: s.v, b: 0 }));
      }
    }
    // Map kickTrace channels (a = top/Left Deck A, b = bottom/Right Deck B) respecting deck alternation
    const kickTrace = rawKickTrace && flipped ? rawKickTrace.map(s => ({ dt: s.dt, a: s.b, b: s.a })) : rawKickTrace;
    const mixInSec = !f && (this.autoMix || this.crossfadeSeconds() > 0) && this.mixAt?.loadId === this.loadId && audioOut
      ? Math.max(0, (this.mixAt.at - audioOut.currentTime) / rateOut) : null;

    const state = f ? 'mixing' : gliding ? 'gliding' : (pre && !pre.done) || this.mixNowPending === this.loadId ? 'preroll' : this.autoMix ? 'standby' : 'off';
    const rawXfade = f ? (telOut.fade + telIn.fade > 1e-4 ? telIn.fade / (telOut.fade + telIn.fade) : progress) : 0;
    const crossfader = flipped ? 1 - rawXfade : rawXfade;
    const swapCenter = f?.bass ? (f.bassOpts?.bassCenter ?? f.bassOpts?.center ?? 0.5) : 0.5;

    const targetDropOut = trackOut
      ? this.targetDropOutOf(trackOut, { dur: durOut, now: audioOut?.currentTime || 0, rate: rateOut, known: structOut, grid: gridOut })
      : null;

    // 15 s synchronized Pre-Cue lead-in: once within 15 s of the planned transition, visually roll the incoming
    // deck in exact beat/drop sync ahead of launch (supporting negative count-in measures before 0:00), and keep
    // the idle deck's audio seeked to the exact launch point so transition start is instantaneous.
    const preCue = !f && trackIn && this.autoMix && this.mixAt?.loadId === this.loadId &&
      mixInSec != null && mixInSec > 0 && mixInSec <= PRECUE_LEAD_SEC && (!pre || pre.done || !!gridIn)
      ? (() => {
        const baseStart = pre?.staged ?? pre?.startAt ?? this.autoStartAt(trackIn, cuesIn?.in || 0);
        const localGridOut = gridOut && analysisOut?.bands ? refineGridOffsetToKicks(gridOut, analysisOut.bands, { centerSec: this.mixAt.at + 8, spanSec: 32, signal: djTuning.kickSignal }) : gridOut;
        const localGridIn = gridIn && analysisIn?.bands ? refineGridOffsetToKicks(gridIn, analysisIn.bands, { centerSec: baseStart + 12, spanSec: 32, signal: djTuning.kickSignal }) : gridIn;
        return computePreCueState({
          outTime: audioOut?.currentTime || 0,
          mixAt: this.mixAt.at,
          outRate: rateOut,
          baseRate: this.rate || 1,
          gridOut: localGridOut,
          gridIn: localGridIn,
          baseStartAt: baseStart,
          nextDropOutTime: targetDropOut?.time ?? null,
          dropInTime: cuesIn?.dropIn ?? analysisIn?.firstDrop ?? null,
          maxStretch: normalizeBridgeStretch(settings.beatmatchMaxStretch),
          dualRamp: settings.beatmatchDualRamp === true,
          masterBpm: this.effectiveMasterBpm(),
          leadSec: PRECUE_LEAD_SEC,
          alignFn: alignedStart
        });
      })()
      : null;

    if (preCue && pre?.done && pre.deck?.track === trackIn && pre.deck.audio?.paused && pre.deck.audio.readyState >= 1) {
      if (Math.abs((pre.staged ?? -1) - preCue.startAt) > 0.25) {
        pre.staged = preCue.startAt;
        pre.deck.audio.currentTime = this.clampStart(pre.deck.audio, preCue.startAt);
      }
    }

    const masterBpmLock = this.effectiveMasterBpm();
    const outDisplayBpm = activeLock
      ? (L.bridge?.lockedMaster ? L.bridge.lockedMaster * (this.rate || 1)
        : L.bridge?.dualRamp && L.masterBpm ? L.masterBpm
          : (nativeBpmOut ? nativeBpmOut * (L.outTarget || rateOut) : null))
      : (masterBpmLock && nativeBpmOut && Math.abs(rateOut - masterRateFor(nativeBpmOut, masterBpmLock, this.rate || 1)) < 0.004
        ? masterBpmLock * (this.rate || 1)
        : (nativeBpmOut ? nativeBpmOut * rateOut : null));

    const liveSamplesOut = activeLock && typeof L.liveBandSamples === 'function' ? L.liveBandSamples(false) : null;
    const liveSamplesIn = activeLock && typeof L.liveBandSamples === 'function' ? L.liveBandSamples(true) : (pre?.kickSamples || null);
    const decodeOffsetOut = trackOut
      ? this.decodeOffsetFor(trackOut.id, liveSamplesOut ? null : audioOut, analysisOut?.bands, { samples: liveSamplesOut, beatPeriod: gridOut?.period || 0.4 })
      : 0;
    const decodeOffsetIn = trackIn
      ? this.decodeOffsetFor(trackIn.id, null, analysisIn?.bands, { samples: liveSamplesIn, beatPeriod: gridIn?.period || 0.4 })
      : 0;

    const outDeckObj = {
      track: trackOut,
      time: speakerTimeOut,
      decodeOffset: decodeOffsetOut,
      duration: durOut,
      rate: rateOut,
      nativeBpm: nativeBpmOut,
      liveBpm: outDisplayBpm,
      grid: gridOut,
      key: keyOut ? { camelot: camelot(keyOut), name: keyName(keyOut) } : null,
      telemetry: telOut,
      waveform: waveOf(trackOut),
      bands: analysisOut?.bands || null,
      dropIn: cuesOut?.dropIn ?? null,
      dropOut: cuesOut?.dropOut ?? null,
      firstDrop: cuesOut?.dropIn ?? analysisOut?.firstDrop ?? null,
      autoDropOut: targetDropOut?.time ?? analysisOut?.bassReturns?.at(-1)?.time ?? structOut?.outroStart ?? null,
      autoDropKind: targetDropOut?.kind || null,
      kickSamples: null,
      playing: !!audioOut && !audioOut.paused,
      role: f ? 'outgoing' : 'on-air',
      isIncoming: false
    };
    const inRateEff = preCue ? preCue.inRate : rateIn;
    const inBpmBase = preCue?.bridge?.nativeBpmIn || nativeBpmIn;
    const inDisplayBpm = activeLock
      ? (L.bridge?.lockedMaster ? L.bridge.lockedMaster * (this.rate || 1)
        : L.bridge?.dualRamp && L.masterBpm ? L.masterBpm
          : (outDisplayBpm || (inBpmBase ? inBpmBase * inRateEff : null)))
      : (preCue?.bridge?.lockedMaster ? preCue.bridge.lockedMaster * (this.rate || 1)
        : (inBpmBase ? inBpmBase * inRateEff : null));
    const inDeckObj = {
      track: trackIn,
      time: preCue ? preCue.virtualTime : (audioIn ? speakerTimeIn : (pre?.staged || 0)),
      decodeOffset: decodeOffsetIn,
      duration: durIn,
      rate: inRateEff,
      nativeBpm: nativeBpmIn,
      liveBpm: inDisplayBpm,
      grid: preCue?.bridge?.gridIn || gridIn,
      key: keyIn ? { camelot: camelot(keyIn), name: keyName(keyIn) } : null,
      telemetry: telIn,
      waveform: waveOf(trackIn),
      bands: analysisIn?.bands || null,
      dropIn: cuesIn?.dropIn ?? null,
      dropOut: cuesIn?.dropOut ?? null,
      firstDrop: cuesIn?.dropIn ?? analysisIn?.firstDrop ?? null,
      autoDropOut: analysisIn?.bassReturns?.at(-1)?.time ?? structIn?.outroStart ?? null,
      kickSamples: (f ? f.inKickSamples : pre?.kickSamples) || null,
      preCue: !!preCue,
      preCueSec: preCue ? preCue.remSec : null,
      preCueStartAt: preCue ? preCue.startAt : null,
      negativeBars: preCue ? preCue.negativeBars : 0,
      playing: preCue ? (!!audioOut && !audioOut.paused) : (!!audioIn && !audioIn.paused),
      role: f ? 'incoming' : preCue ? 'precue' : pre && !pre.done ? 'preroll' : trackIn ? 'queued' : 'empty',
      isIncoming: true
    };

    const deckA = flipped ? inDeckObj : outDeckObj;
    const deckB = flipped ? outDeckObj : inDeckObj;

    return {
      state,
      autoMix: this.autoMix,
      masterBpmMode: normalizeMasterBpmSetting(settings.beatmatchMasterBpm),
      masterBpmLock,
      smartOrganize: {
        active: this.smartOrganize.active,
        done: this.smartOrganize.done,
        total: this.smartOrganize.total,
        organizedMode: this.smartOrganize.organizedMode || null
      },
      smartPromotedId: this.smartPromotedId,
      hardSnap: activeLock ? L.lastHardSnap : null,
      style: settings.transitionStyle || 'blend',
      styleLabel: f ? styleName(f.style, f.lab?.recipe?.id, f.genre) :
        (!this.autoMix ? (this.crossfadeSeconds() > 0 ? 'Crossfade' : 'Auto mix: Off') :
          isBeatmatchStyle(settings.transitionStyle) ? 'Seamless DJ' : styleName(settings.transitionStyle === 'dropcut' ? 'dropcut' : 'blend')),
      reason: f?.reason || null,
      playing: this.playing,
      progress,
      seconds: f?.seconds || 0,
      remainingSec: f ? Math.max(0, f.seconds * (1 - progress)) : 0,
      crossfader,
      activeSide: flipped ? 'B' : 'A',
      incomingSide: flipped ? 'A' : 'B',
      mixDirection: flipped ? 'B->A' : 'A->B',
      alternateDecks: alternate,
      bassSwapCenter: swapCenter,
      bassRecalls: f?.bassOpts?.recalls || null,
      bassSwapped: !!(f?.bass && progress >= swapCenter),
      phaseMs,
      audioPhaseMs,
      audioPhaseBiasSec: activeLock ? (L.audioPhaseBias || 0) : 0,
      audioLocked: !!(activeLock && L.audioCalibrated),
      kickTrace,
      preCue: preCue ? { active: true, remSec: preCue.remSec, negativeBars: preCue.negativeBars, virtualTime: preCue.virtualTime } : null,
      prelocking: !!(f && activeLock && !L.isPrelocked()),
      locked: activeLock && L.isPrelocked() && phaseMs != null && Math.abs(phaseMs) <= 14,
      bridging: !!(activeLock && L.bridge?.dualRamp),
      bridge: f?.bridge || L?.bridge || null,
      glide: L?.glideInfo ? { ...L.glideInfo } : null,
      keyRelation: keyRel,
      mixInSec,
      mixNowPending: this.mixNowPending === this.loadId,
      canMixNow: !f && !!this.current && !!upcoming && this.mixNowPending !== this.loadId,
      canJumpToTransition: !f && !this.loading && !!this.current && !!upcoming && settings.autoMix === true && this.beatmatchActive(),
      rateable: !!this.mixRating,
      deckA,
      deckB
    };
  }

  /**
   * Trigger a live Auto mix transition into the next queued track right now (used by the DJ Deck "Mix now" button).
   * Prepares & pre-rolls the next song if needed, then launches the beat-matched blend immediately.
   */
  triggerMixNow() {
    if (this.fading || this.loading || !this.current) return false;
    const upcoming = this.queue[this.index + 1] || (this.repeat === 'all' && this.queue.length > 1 ? this.queue[0] : null);
    if (!upcoming) {
      toast('Add a next track to the queue to mix now');
      return false;
    }
    if (settings.autoMix !== true) saveSettings({ autoMix: true });
    if (!this.normalizer.ctx) this.normalizer.init();
    const audio = this.audio;
    const dur = this.duration;
    const rate = audio.playbackRate || 1;
    const left = Math.max(0, dur - audio.currentTime);
    if (left < 3 * rate) {
      this.next();
      return true;
    }
    if (audio.paused) this.play();
    this.beats.watch(audio);
    const grid = this.outgoingGrid(audio, dur);
    const bmOn = this.beatmatchActive();
    const choice = mixlearn.choose(mixlearn.bucketFor(grid?.bpm, this.mixFamily(this.current)));
    if (bmOn) choice.params = { ...choice.params, dj: 1, stretch: bridgeStretchLimit(settings.beatmatchMaxStretch) };
    const bmHold = bmOn ? outHoldProfile(settings.beatmatchOutHold) : null;
    const bmCeil = bmOn ? Math.max(BEATMATCH_MAX_SECONDS, bmHold.maxSeconds) : MAX_MIX_SECONDS;
    const maxMix = Math.min(bmCeil, Math.max(4, (left - 1) / rate));
    const span = Math.min(left - 0.5 * rate, mixSeconds(grid, rate, 1, maxMix));
    this.mixPlan = {
      loadId: this.loadId, setting: settings.transitionStyle, nextId: upcoming.id, clashKey: this.clashKey(upcoming),
      grid, span: Math.max(4 * rate, span), at: audio.currentTime, bars: grid ? Math.round(span / (4 * grid.period)) : 0,
      choice, checkedAt: audio.currentTime, clash: null, long: null,
      base: { span: Math.max(4 * rate, span), at: audio.currentTime, bars: 0, phrase: false },
      ending: { kind: 'blend' }, vocalSig: this.vocalSig(upcoming), vocals: null, lab: null
    };
    this.mixNowPending = this.loadId;
    this.emit('automix');
    const prep = this.prepared?.loadId === this.loadId ? this.prepared : null;
    if (prep?.stream && prep.preroll?.done) {
      this.mixNowPending = null;
      this.startCrossfade();
      return true;
    }
    if (prep?.stream && !prep.preroll) {
      this.preroll(prep);
    } else if (!prep) {
      this.prepareNext();
    }
    this.logMix('plan', `Mix now: preparing ${quote(upcoming)}…`);
    return true;
  }

  /**
   * Resolve the target drop-out point for Seamless DJ on `track`:
   *  1) Manual `dropOut` cue always wins.
   *  2) Otherwise, `pickTargetDropOut()` selects the last real breakdown drop (or soft/phrase lift in last/aggressive mode).
   */
  targetDropOutOf(track, { dur, now = 0, rate = 1, known = null, grid = null } = {}) {
    if (!track || !(dur > 0)) return null;
    const manualOut = cues.getCues(track.id).dropOut;
    if (manualOut != null && manualOut > 6 * rate && manualOut < dur - 2 * rate) {
      return { time: manualOut, kind: 'manual', manual: true };
    }
    const analysis = this.trackAnalyses.get(track.id);
    if (!analysis) return null;
    return pickTargetDropOut(analysis, {
      duration: dur,
      now,
      rate,
      mode: settings.beatmatchDropMode,
      grid: grid || known?.grid || analysis.grid,
      outroStart: known?.outroStart ?? analysis.outroStart ?? null
    });
  }

  /**
   * Effective end point for a Seamless DJ blend:
   *  - Anchors onto the manual DROP OUT or auto-detected target drop (last drop / aggressive drop) + outgoing hold tail,
   *    so transitions land ON the drop rather than drifting into an outro fade-out.
   *  - Falls back to `outroStart + 2 bars` or `dur - 10 s` only when past all drops or in `outro` mode.
   */
  beatmatchEnd(dur, rate, known, grid = null, now = 0) {
    const targetDrop = this.targetDropOutOf(this.current, { dur, now, rate, known, grid });
    if (targetDrop) {
      const hold = outHoldProfile(settings.beatmatchOutHold);
      const rawTail = Math.min(34, hold.maxSeconds * (hold.tailFrac ?? 0.65)) * rate;
      const bar = grid?.period > 0 ? 4 * grid.period : 0;
      // Align tail after the drop to clean 4-bar phrase increments so Track A rides for 12-24 s AFTER the drop!
      const tailAfterDrop = bar > 0 ? Math.max(8 * bar, Math.round(rawTail / (4 * bar)) * (4 * bar)) : rawTail;
      return Math.min(dur, targetDrop.time + tailAfterDrop);
    }
    if (known?.outroStart != null && known.outroStart > dur * 0.5 && known.outroStart < dur - 3 * rate) {
      return Math.min(dur, known.outroStart + (grid?.period > 0 ? 8 * grid.period : 4 * rate));
    }
    if (known?.beatToEnd) return dur;
    return dur > 100 * rate ? dur - 10 * rate : Math.max(dur * 0.78, dur - 4 * rate);
  }

  /**
   * Seek near the current song's planned transition (Seamless DJ mode): leaves just enough lead time
   * for pre-roll beat analysis if the next track isn't analyzed yet, or 3 s ahead when it already is.
   */
  jumpToTransition() {
    if (this.fading || this.loading || !this.current || settings.autoMix !== true || !this.beatmatchActive()) return false;
    if (!this.normalizer.ctx) this.normalizer.init();
    if (!this.autoMix) return false;
    // Ensure Smart Match has lined up the best next track BEFORE seeking into the 18 s pre-cue window!
    if (settings.djSmartMatch === true && !this.fading) this.applySmartMatch();
    const upcoming = this.queue[this.index + 1] || (this.repeat === 'all' && this.queue.length > 1 ? this.queue[0] : null);
    if (!upcoming) {
      toast('Add a next track to the queue to jump to the transition');
      return false;
    }
    const audio = this.audio;
    const dur = this.duration;
    if (!(dur > 0)) return false;
    const rate = audio.playbackRate || 1;
    const prep = this.prepared?.loadId === this.loadId ? this.prepared : null;
    const ready = !!(prep?.stream && prep.preroll?.done);
    const hasBpm = !!(this.audioBpmOf(upcoming) > 0 || this.trackAnalyses.has(upcoming.id));
    // 3 s when already pre-rolled, 5 s when BPM is cached (just enough to buffer), 10 s only if uncached
    const leadSec = (ready ? 3 : hasBpm ? 5 : 10) * rate;

    // Force-compute the EXACT same planMix() as checkCrossfade() BEFORE seeking (bypassing the `soon()` guard!),
    // so the VERY FIRST click / press of T lands directly before the real 16-bar/8-bar/drop transition — zero double-jump!
    const t = this.upcomingTransition();
    let mixStart = this.mixAt?.loadId === this.loadId ? this.mixAt.at : null;
    if (mixStart == null && !t.custom) {
      const plan = this.planMix(audio, dur, { forceNow: true });
      if (plan?.span && dur >= plan.span * 2) {
        mixStart = plan.at ?? dur - plan.span;
        this.mixAt = { loadId: this.loadId, at: mixStart };
      }
    }
    if (mixStart == null) {
      const known = this.structureOf(this.current.id);
      const grid = this.outgoingGrid(audio, dur);
      const bmEnd = this.beatmatchEnd(dur, rate, known, grid, 0);
      const bmMaxSec = Math.max(BEATMATCH_MAX_SECONDS, outHoldProfile(settings.beatmatchOutHold).maxSeconds);
      const estSpan = mixSeconds(grid, rate, 1, bmMaxSec);
      const phrase = phraseMix({ grid, dur: bmEnd, now: 0, rate, factor: 1, maxSeconds: bmMaxSec, outroStart: null });
      mixStart = phrase ? phrase.at : Math.max(0, bmEnd - Math.min(estSpan, bmEnd * 0.45));
      this.mixAt = { loadId: this.loadId, at: mixStart };
    }

    const target = Math.max(0, Math.min(dur - 4 * rate, mixStart - leadSec));
    this.beats.watch(audio);
    if (this.restoredContext) {
      if (this.shuffle) this.finishRestore();
      else if (this.autoMix && settings.djSmartMatch === true) {
        this.ensureFullCollectionLoaded({ silent: true }).then(() => {
          this.scanUpcomingQueue();
        });
      }
    }
    this.normalizer.ctx?.resume?.().catch?.(() => {});
    this._pausedByUser = false;
    // Seek FIRST, then resume playback (seeking after play() can abort Chromium/HLS play() and leave the deck paused!)
    this.seek(target);
    this.play();
    // Re-assert playback & crossfade check once an async HLS seek settles
    if (typeof audio.addEventListener === 'function') {
      const expectedLoad = this.loadId;
      const onSeeked = () => {
        if (this.loadId !== expectedLoad || this.audio !== audio || this._pausedByUser) return;
        if (audio.paused) this.play();
        this.checkCrossfade();
      };
      audio.addEventListener('seeked', onSeeked, { once: true });
    }
    if (!prep) this.prepareNext();
    else if (prep.stream && !prep.preroll) this.preroll(prep);
    this.checkCrossfade();
    this.logMix('plan', `Jumped to ${mmss(target)} (approaching transition into ${quote(upcoming)})`);
    return true;
  }

  /** Mirror a diagnostic line to the rolling disk log (~/.config/Quantm/logs/dj-mix.log) when running in Electron. */
  writeDjLog(line) {
    try {
      if (typeof window !== 'undefined') window.native?.dj?.log?.(line);
    } catch { /* non-fatal */ }
  }

  /**
   * Replay bench (docs/ROADMAP.md H2.1): keep what the kick aligner saw for this transition — both decks'
   * 100 Hz `bands.low` around the blend, its inputs/result, decoder offsets and the incoming preroll samples —
   * then write it with the mix outcome to ~/.config/Quantm/logs/dj-replay/ (local only) for scripts/replay-mixes.js.
   */
  captureReplay({ from, track, bandsOut, bandsIn, kaInput, ka, kaDiag, decOffOut, decOffIn, decSrc, match, pre }) {
    this.replayCapture = null;
    try {
      if (typeof window === 'undefined' || !window.native?.dj?.replay) return;
      const cut = (bands, fromSec, toSec) => {
        const r = bands.rate;
        const i0 = Math.max(0, Math.floor(fromSec * r));
        const i1 = Math.min(bands.low.length, Math.ceil(toSec * r));
        const part = arr => Array.from(arr.subarray ? arr.subarray(i0, i1) : arr.slice(i0, i1));
        const w = { rate: r, origin: i0 / r, low: part(bands.low) };
        // fiche v2 (seamless28): mids and highs too, v3 (seamless29): full-band level; the bench replays any kick signal (H1.9, H2.12)
        if (bands.mid?.length === bands.low.length && bands.high?.length === bands.low.length) {
          w.mid = part(bands.mid);
          w.high = part(bands.high);
        }
        if (bands.rms?.length === bands.low.length) w.rms = part(bands.rms);
        return w;
      };
      const spanIn = kaInput.spanSec * kaInput.nominalRatio * 1.04;
      const round = (v, d = 1000) => Math.round(v * d) / d;
      this.replayCapture = {
        v: 3,
        at: new Date().toISOString(),
        tuning: { ...djTuning },
        out: { id: from.id, title: from.title || '', bpm: match.gridOut?.bpm || null, grid: match.gridOut || null },
        in: { id: track.id, title: track.title || '', bpm: match.gridIn?.bpm || null, grid: match.gridIn || null },
        kaInput,
        ka: ka ? { ratio: ka.ratio, ratioDelta: ka.ratioDelta, shiftInSec: ka.shiftInSec, contrast: ka.contrast,
          matchedKicks: ka.matchedKicks, totalKicks: ka.totalKicks, hitSpanSec: ka.hitSpanSec, ratioLocked: ka.ratioLocked,
          ratioConfirmed: !!ka.ratioConfirmed, signal: ka.signal || 'low' } : null,
        kaSkip: ka ? null : { ...kaDiag },
        decOff: { out: decOffOut, in: decOffIn, src: decSrc },
        bandsOut: cut(bandsOut, kaInput.startOut - 3, kaInput.startOut + kaInput.spanSec + 3),
        bandsIn: cut(bandsIn, kaInput.startIn - 3, kaInput.startIn + spanIn + 3),
        preIn: pre?.calibSamples ? {
          delaySec: pre.calibDelaySec || 0,
          samples: pre.calibSamples.map(x => [round(x.t), round(x.v, 10)]),
          bands: cut(bandsIn, pre.calibSamples[0].t - 1, pre.calibSamples.at(-1).t + 1)
        } : null,
        lock: []
      };
    } catch { this.replayCapture = null; }
  }

  flushReplay(lock, outcome) {
    const cap = this.replayCapture;
    this.replayCapture = null;
    if (!cap) return;
    try {
      cap.outcome = {
        kind: outcome,
        snaps: lock?.hardSnapCount || 0,
        maxAudioMs: Math.round(lock?.maxObservedAudioMs || 0),
        finalBiasMs: Math.round((lock?.audioPhaseBias || 0) * 1000)
      };
      window.native?.dj?.replay?.(JSON.stringify(cap));
    } catch { /* never disturb playback */ }
  }

  /** Add a line to the Auto mix activity log (kind: plan, listen, mix, memory, good, bad) */
  logMix(kind, text) {
    this.mixLog.unshift({ at: Date.now(), kind, text });
    if (this.mixLog.length > 40) this.mixLog.length = 40;
    this.writeDjLog(`[${kind}] ${text}`);
    this.emit('automix');
  }

  /** Current 0..1 progress of a running blend */
  fadeProgress(f) {
    if (!f) return 0;
    if (f.startedAt === null || !this.normalizer?.ctx || !(f.seconds > 0)) return f.progress || 0;
    return Math.max(0, Math.min(1, f.progress + (this.normalizer.ctx.currentTime - f.startedAt) / f.seconds));
  }

  /** A snapshot of what Auto mix is doing right now, for the live monitor in Settings */
  autoMixStatus() {
    const status = { on: this.autoMix, enabled: settings.autoMix === true, track: this.current, playing: this.playing };
    if (!this.current) return status;
    const audio = this.audio;
    const rate = audio.playbackRate || 1;
    status.memory = mixmemory.get(this.current.id, tempoOptions(this.current));
    const key = this.keyOf(this.current);
    if (key) status.key = { name: keyName(key), camelot: camelot(key), confidence: key.confidence, heard: this.keyHeard(this.current) };
    status.structure = this.structureOf(this.current.id);
    status.listening = this.listening.has(audio);
    if (this.beats.isWatching(audio)) {
      status.heard = this.beats.heard(audio);
      status.live = orientGrid(this.beats.grid(audio, 20, status.structure.grid?.bpm),
        tempoOptions(this.current, status.structure.grid?.bpm));
    }
    if (this.mixPlan && this.mixPlan.loadId === this.loadId) status.plan = this.mixPlan;
    if (this.mixAt && this.mixAt.loadId === this.loadId && !this.fading) status.mixIn = (this.mixAt.at - audio.currentTime) / rate;
    const pre = this.prepared && this.prepared.loadId === this.loadId && this.prepared.preroll;
    if (pre) status.preroll = { track: pre.track, done: pre.done, grid: pre.grid, startAt: pre.startAt, heard: pre.done ? null : this.beats.heard(pre.deck.audio) };
    const f = this.fading;
    if (f) {
      const progress = this.fadeProgress(f);
      status.mix = { from: f.from, to: f.to, seconds: f.seconds, progress, bass: f.bass, dj: f.shapeIn ? f.shapeIn.dj : 0,
        style: f.style || 'blend', genre: f.genre || null, variant: f.variant || null, looping: !!f.looper, reason: f.reason,
        bridge: f.bridge ? { bpmOut: f.bridge.bpmOut, bpmIn: f.bridge.nativeBpmIn, dualRamp: f.bridge.dualRamp } : null,
        lab: f.lab ? f.lab.recipe.id : null, phase: f.schedule ? dropPhase(f.schedule, this.normalizer.ctx.currentTime) : null };
    }
    const L = this.lock || this.tempoRelease;
    if (L) {
      const active = !!L.timer;
      const ahead = active ? phaseError(L.match.gridOut, L.outgoing.currentTime, L.match.gridIn, L.incoming.currentTime) : 0;
      status.lock = {
        active,
        gliding: !!L.glide,
        tempo: L.match.ratio - 1,
        nudge: active ? L.incoming.playbackRate / (L.target || 1) - 1 : 0,
        integral: L.integral || 0,
        errorMs: active ? ahead * L.match.gridOut.period / (L.outgoing.playbackRate || 1) * 1000 : 0,
        audioErrorMs: active && Number.isFinite(L.audioLeadMs) ? L.audioLeadMs : null,
        audioBiasMs: active ? (L.audioPhaseBias || 0) * 1000 : 0,
        masterBpm: L.masterBpm ?? null,
        bridging: !!(active && L.bridge?.dualRamp),
        bridge: L.bridge ? { bpmOut: L.bridge.bpmOut, bpmIn: L.bridge.nativeBpmIn, bpmBridge: L.bridge.bpmBridge, dualRamp: L.bridge.dualRamp } : null,
        glide: L.glideInfo ? { ...L.glideInfo } : null
      };
    }
    const o = this.mixOutcome;
    if (o) status.outcome = { listened: o.position != null && this.current.id === o.trackId ? Math.max(0, audio.currentTime - o.position) : null, during: !o.mixEnd };
    status.shuffleMode = this.shuffleMode;
    const next = this.queue[this.index + 1];
    if (next && this.autoMix) {
      // the playing song's key includes what this play has heard so far
      const a = { ...this.mixFeatures(this.current), key: key || null };
      const b = this.mixFeatures(next);
      status.upNext = { track: next, bpm: b.bpm, source: b.bpmSource, reasons: mixorder.blendCost(a, b).reasons, key: mixorder.keyRelation(a, b) };
    }
    return status;
  }

  // ---- Auto mix song memory: every play teaches it the song's tempo, beat and structure ----

  /** Start learning the song on this deck (mixmemory.js) */
  startListening(audio, track) {
    this.stopListening(audio);
    const deck = this.decks.find(d => d.audio === audio);
    // a 30 s preview isn't the song: its times don't match the full track
    if (!this.autoMix || !track || !deck || deck.snipped) return;
    this.beats.watch(audio);
    const opts = tempoOptions(track, mixmemory.get(track.id, tempoOptions(track))?.bpm);
    const duration = (track.duration || 0) / 1000;
    const keys = new KeyListener({ duration });
    const vocals = new VocalRecorder({ duration });
    this.listening.set(audio, { trackId: track.id, track, listener: mixmemory.createListener(opts), keys, vocals, after: -Infinity, duration });
    this.beats.listenForKey(audio, keys);
    this.beats.listenForVocals(audio, vocals);
    this.guessFromWaveform(track);
  }

  /** The song stopped on this deck: save what this play taught us */
  stopListening(audio) {
    const l = this.listening.get(audio);
    if (!l) return;
    this.listening.delete(audio);
    this.feedOne(audio, l);
    const duration = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : l.duration;
    try {
      const summary = l.listener.summary(duration);
      if (summary) {
        this.mixFeatureCache.delete(l.trackId);
        // the key heard in this play (null when too little music was heard) is merged into what is remembered
        const heardKey = l.keys.estimate();
        // and where the singing was in the first and last minute (null when too little of it was heard)
        const heardVocals = l.vocals.summary();
        const learned = { ...summary, ...(heardKey ? { key: heardKey } : {}), ...(heardVocals ? { vocals: heardVocals } : {}) };
        const entry = mixmemory.learn(l.trackId, learned, tempoOptions(l.track)) || mixmemory.get(l.trackId);
        if (entry && (summary.grid || summary.drumsIn != null || summary.outroStart != null || heardKey)) {
          const parts = [entry.bpm ? entry.bpm.toFixed(1) + ' BPM' : 'no clear beat'];
          if (entry.key) parts.push(`key ${keyName(entry.key)} (${camelot(entry.key)})`);
          if (entry.drumsIn != null) parts.push(entry.drumsIn > 1 ? 'drums come in at ' + mmss(entry.drumsIn) : 'drums from the start');
          if (entry.outroStart != null) parts.push('outro from ' + mmss(entry.outroStart));
          this.logMix('memory', `Remembered ${quote(l.track)}: ${parts.join(', ')} (heard ${entry.plays} time${entry.plays === 1 ? '' : 's'})`);
        }
      }
    } catch (e) { /* memory is a bonus; never break playback */ }
  }

  /** Once a second: hand the new beat readings to each listening song */
  feedMemory() {
    if (!this.autoMix) return;
    if (this.current && !this.listening.has(this.audio) && !this.loading && this.deck.track === this.current) this.startListening(this.audio, this.current);
    this.listening.forEach((l, audio) => this.feedOne(audio, l));
  }

  feedOne(audio, l) {
    // the key listener rides on the beat watcher's polling: keep it attached, and tell it the length once known
    if (this.beats.isWatching(audio) && !this.beats.keys.has(audio)) this.beats.listenForKey(audio, l.keys);
    if (this.beats.isWatching(audio) && !this.beats.vocals.has(audio)) this.beats.listenForVocals(audio, l.vocals);
    if (!l.keys.duration && isFinite(audio.duration) && audio.duration > 0) { l.keys.duration = audio.duration; l.vocals.setDuration(audio.duration); }
    const fresh = this.beats.since(audio, l.after);
    if (!fresh.length) return;
    l.after = fresh[fresh.length - 1].t;
    try { l.listener.add(fresh); } catch (e) { /* ignore */ }
  }

  /** First plays: a rough intro / outro from SoundCloud's waveform until the song has been heard */
  guessFromWaveform(track) {
    if (!track || this.waves.get(track.id)) return Promise.resolve();
    this.waves.set(track.id, null);
    if (this.waves.size > 200) this.waves.delete(this.waves.keys().next().value);
    return this.waveformOf(track).then((samples) => {
      if (samples) this.waves.set(track.id, mixmemory.fromWaveform({ samples, width: samples.length, height: 1 }, (track.full_duration || track.duration || 0) / 1000));
    });
  }

  /** SoundCloud's waveform for a track (normalized samples), fetched once */
  waveformOf(track) {
    if (!track || isExternal(track)) return Promise.resolve(null); // only SoundCloud has waveforms
    const known = this.waveSamples.get(track.id);
    if (known !== undefined) return Promise.resolve(known instanceof Promise ? known : known);
    const pending = api.waveform(track).catch(() => null).then((samples) => {
      this.waveSamples.set(track.id, samples || null);
      if (this.waveSamples.size > 3000) this.waveSamples.delete(this.waveSamples.keys().next().value);
      this.mixFeatureCache.delete(track.id);
      return samples || null;
    });
    this.waveSamples.set(track.id, pending);
    return pending;
  }

  // ---- Mix order: shuffle that orders songs so each one blends into the next (mixorder.js) ----

  /** off | shuffle | mix (Mix order needs Auto mix) */
  get shuffleMode() {
    if (!this.shuffle) return 'off';
    return this.mixOrder && settings.autoMix === true ? 'mix' : 'shuffle';
  }

  /** The shuffle button: off → shuffle → Mix order (when Auto mix is on) → off */
  cycleShuffle() {
    const mode = this.shuffleMode;
    if (mode === 'shuffle' && settings.autoMix === true) return this.setMixOrder(true);
    if (this.mixOrder) { this.mixOrder = false; saveSettings({ mixOrder: false }); }
    this.toggleShuffle();
  }

  setMixOrder(on) {
    this.mixOrder = !!on;
    saveSettings({ mixOrder: this.mixOrder });
    if (this.shuffle) {
      // reorder what's coming (random or blending), keeping what played and the song already lined up
      this.reorderUpcoming(true);
      this.logMix('plan', this.mixOrder ? 'Mix order on: the queue now flows song to song' : 'Mix order off: back to a random shuffle');
    }
    this.emit('modes');
  }

  /** Turn on Mix order and play these tracks from index, the rest ordered to blend ("Mix from here") */
  mixFrom(tracks, index = 0, context = null) {
    if (settings.autoMix !== true) return this.playList(tracks, index, context);
    this.mixOrder = true;
    this.shuffle = true;
    saveSettings({ mixOrder: true, shuffle: true });
    this.emit('modes');
    return this.playList(tracks, index, context);
  }

  /** What Mix order knows about a track: tempo (memory, title, tags or waveform), genre, energy */
  mixFeatures(track) {
    if (!track) return null;
    const cached = this.mixFeatureCache.get(track.id);
    if (cached) return cached;
    const mem = mixmemory.get(track.id, tempoOptions(track));
    const offline = this.trackAnalyses.get(track.id);
    const live = this.liveGridCache.get(track.id);
    const wave = this.waveSamples.get(track.id);
    const memInfo = mem ? { bpm: mem.bpm, confidence: mem.confidence, drumsIn: mem.drumsIn, beatToEnd: mem.beatToEnd, outroStart: mem.outroStart, drop: mem.drop, key: mem.key } :
      offline?.grid ? { bpm: offline.grid.bpm, confidence: offline.grid.confidence, drumsIn: offline.drumsIn, beatToEnd: offline.beatToEnd, outroStart: offline.outroStart } :
        live?.bpm > 0 ? { bpm: live.bpm, confidence: live.confidence || 0.5 } : null;
    const f = mixorder.features(track, {
      // tempo, plus where the beat starts and stops: Mix order scores how good each transition will sound
      memory: memInfo,
      waveform: Array.isArray(wave) ? wave : null
    });
    this.mixFeatureCache.set(track.id, f);
    if (this.mixFeatureCache.size > 5000) this.mixFeatureCache.delete(this.mixFeatureCache.keys().next().value);
    return f;
  }

  /** The key this play of the song has heard so far (keys.js estimate), or null */
  keyHeard(track) {
    for (const l of this.listening.values()) if (l.trackId === track?.id) return l.keys.estimate();
    return null;
  }

  /** A song's key as Mix order's features carry it, { tonic, mode, confidence }: its memory refined by what is being heard now, or null */
  keyOf(track) {
    if (!track) return null;
    const stored = mixmemory.get(track.id)?.key || this.trackAnalyses.get(track.id)?.key || null;
    const live = this.keyHeard(track);
    const merged = live ? mergeKey(mixmemory.keyEstimate(stored), live) : null;
    return merged ? { ...merged.key, confidence: merged.confidence } : stored;
  }

  /** How `from`'s key (the playing song by default) relates to `next`'s (mixorder.keyRelation), or null while either is unknown */
  keyRelationTo(next, from = this.current) {
    if (!next || !from) return null;
    const relation = mixorder.keyRelation({ key: this.keyOf(from) }, { key: this.keyOf(next) });
    return relation.relation === 'unknown' ? null : relation;
  }

  /** The clash worth hiding in the mix into `next` (both keys known and firm), or null */
  keyClashTo(next, from = this.current) {
    const relation = this.keyRelationTo(next, from);
    return relation?.clash && relation.sure ? relation : null;
  }

  /** The key clash worth hiding in the mix into `next` as a short string ('8A>3B'), or '' when there is none (a plan is remade when it changes) */
  clashKey(next) {
    const clash = this.keyClashTo(next);
    return clash ? `${clash.from}>${clash.to}` : '';
  }

  /** Songs in shuffle order after `after`: random, or in Mix order each blending into the next */
  shuffled(rest, after = this.current) {
    if (this.shuffleMode !== 'mix' || rest.length < 2) return randomOrder(rest);
    const items = after ? [after, ...rest] : rest.slice();
    const order = mixorder.orderForMixing(items.map(t => this.mixFeatures(t)), { start: 0, history: mixpairs.history() });
    const out = order.map(i => items[i]);
    if (after) out.shift();
    this.warmFeatures(rest);
    return out;
  }

  /** A whole new pass through the queue (repeat all): starts where the last song left off */
  wrapOrder() {
    if (this.shuffleMode !== 'mix') return randomOrder(this.queue);
    const current = this.current;
    return [...this.shuffled(this.queue.filter((t, i) => i !== this.index), current), ...(current ? [current] : [])];
  }

  /**
   * Reorder the songs still to come (after the current one, and after the next one when it's
   * already lined up for a crossfade). random: a fresh random order when Mix order is off.
   */
  reorderUpcoming(random = false) {
    if (!this.shuffle || this.index < 0) return;
    if (this.shuffleMode !== 'mix' && !random) return;
    const lined = this.prepared && this.prepared.loadId === this.loadId && this.prepared.track ? 1 : 0;
    const keep = this.index + 1 + (this.fading ? 0 : lined);
    if (this.queue.length - keep < 2) return;
    const anchor = this.queue[keep - 1];
    this.queue = [...this.queue.slice(0, keep), ...this.shuffled(this.queue.slice(keep), anchor)];
    this.emit('queue');
  }

  /**
   * Songs whose tempo isn't known from memory, title or tags: fetch their waveforms (a few at a
   * time, up to 60 per call) for a rough tempo, then reorder what's coming with the new knowledge.
   */
  warmFeatures(tracks) {
    if (this.shuffleMode !== 'mix') return;
    // Never let legacy 5 Hz SoundCloud waveform Mix order scramble the queue when Smart Match is active in Seamless DJ
    if (settings.djSmartMatch === true && this.beatmatchActive()) return;
    const todo = tracks.filter(t => t && this.waveSamples.get(t.id) === undefined && !this.mixFeatures(t).bpm).slice(0, 60);
    if (!todo.length) return;
    this.warmQueue = (this.warmQueue || []).concat(todo);
    this.warmRev = this.queueRev;
    if (this.warming) return;
    this.warming = true;
    const work = async () => {
      let learned = 0;
      while (this.warmQueue.length) {
        const batch = this.warmQueue.splice(0, 4);
        const results = await Promise.all(batch.map(t => this.waveformOf(t)));
        learned += results.filter(Boolean).length;
      }
      this.warming = false;
      // only if you haven't changed the queue yourself meanwhile (moved a song, started another list)
      if (learned && this.shuffleMode === 'mix' && this.warmRev === this.queueRev) this.reorderUpcoming();
    };
    work().catch(() => { this.warming = false; });
  }

  /** How queue[i] blends into queue[i + 1], for the queue panel (Mix order only) */
  blendNote(i) {
    if (this.shuffleMode !== 'mix' || !this.queue[i] || !this.queue[i + 1]) return null;
    try {
      const a = this.mixFeatures(this.queue[i]);
      const b = this.mixFeatures(this.queue[i + 1]);
      const note = mixorder.describeBlend(a, b);
      // unknown tempo: neither a good nor a bad sign
      return a.bpm && b.bpm ? note : { ok: null, text: note.text };
    } catch (e) {
      return null;
    }
  }

  /** Smarter autoplay: hydrates IndexedDB first and chains the best BPM/key Smart Matches when Seamless DJ is active */
  async blendingRelated(related, count = 10) {
    // Hydrate cached Essentia analyses for any related tracks already known in IndexedDB (< 10 ms, zero network!)
    const cachedMap = await getCachedAnalyses(related.map(t => t.id)).catch(() => new Map());
    for (const t of related) {
      const prof = cachedMap.get(t.id);
      if (prof && !this.trackAnalyses.has(t.id)) {
        this.ingestAnalysis(t, prof, { persist: false, replan: false });
      }
    }
    // a rough tempo for related songs without cached analysis or title BPM, bounded to 2.5 s
    const unknown = related.filter(t => !this.realBpmOf(t) && !this.mixFeatures(t).bpm);
    if (unknown.length) {
      await Promise.race([Promise.all(unknown.map(t => this.waveformOf(t))), new Promise(r => setTimeout(r, 2500))]);
    }
    const pool = related.slice();
    const out = [];
    let last = this.current;
    const history = mixpairs.history();
    const useSmart = settings.djSmartMatch === true && this.beatmatchActive();
    const maxStretch = normalizeBridgeStretch(settings.beatmatchMaxStretch);
    while (out.length < count && pool.length) {
      let bestIdx = 0;
      if (useSmart) {
        const lastFeat = this.smartFeatures(last) || this.mixFeatures(last);
        let bestScore = -Infinity;
        for (let i = 0; i < pool.length; i++) {
          const cand = pool[i];
          const sf = this.smartFeatures(cand);
          const feat = sf?.bpm ? sf : this.mixFeatures(cand);
          const s = scoreSmartMatch(lastFeat, feat, {
            maxStretch,
            analyzed: !!this.trackAnalyses.has(cand.id),
            history
          });
          const val = s.score + (s.ok ? 20 : 0);
          if (val > bestScore) { bestScore = val; bestIdx = i; }
        }
      } else {
        const [best] = mixorder.pickNext(this.mixFeatures(last), pool.map(t => this.mixFeatures(t)), { count: 1, history });
        bestIdx = best == null ? 0 : best;
      }
      const pick = pool.splice(bestIdx, 1)[0];
      out.push(pick);
      last = pick;
    }
    if (out[0]) {
      const f = this.smartFeatures(out[0]) || this.mixFeatures(out[0]);
      this.logMix('plan', `Autoplay picked ${out.length} related songs that blend, starting with "${(out[0].title || '').slice(0, 60)}"${f?.bpm ? ` (${Math.round(f.bpm)} BPM)` : ''}`);
    }
    return out;
  }

  /** What Auto mix knows about a song's structure: its memory, else the waveform guess */
  structureOf(trackId) {
    const track = this.queue.find(t => t.id === trackId);
    const remembered = mixmemory.get(trackId);
    const mem = remembered && orientGrid(remembered, tempoOptions(track, remembered.bpm));
    const wave = this.waves.get(trackId);
    return {
      grid: memoryGrid(mem),
      drumsIn: mem && mem.drumsIn != null ? mem.drumsIn : wave ? wave.drumsIn : null,
      outroStart: mem && mem.beatToEnd ? null : mem && mem.outroStart != null ? mem.outroStart : wave ? wave.outroStart : null,
      beatToEnd: !!(mem && mem.beatToEnd)
    };
  }

  /**
   * Where the next song starts in an Auto mix: its own mix-in point if it has one; otherwise, when
   * its intro has no drums for a while, late enough that its drums arrive at the bass swap.
   */
  autoStartAt(track, cueIn, span = null) {
    // span: media seconds of a blend that is not (yet) the plan's own, to see where the next song would start for it
    if (cueIn > 0 || (!this.mixPlan && span == null)) return Math.max(0, cueIn || 0);
    // a double drop starts it a build before its drop, so the two drops meet (planDoubleDrop)
    if (span == null && this.mixPlan.doubleDrop?.trackId === track.id) return this.mixPlan.doubleDrop.startAt;
    const known = this.structureOf(track.id);
    if (!(known.drumsIn > 4)) return 0;
    // an echo-out brings the next song in at full on one beat: its drums should arrive then, not halfway through
    const half = span == null && this.mixPlan.ending?.kind === 'echo-out' ? 0 : (span ?? this.mixPlan.span) / (this.audio.playbackRate || 1) / 2 * this.rate;
    const g = known.grid;
    // never so late that the song can't finish the mix and play on for a while after it
    const length = (track.duration || 0) / 1000;
    const room = length - half * 2 - 30;
    if (g?.phrase) {
      // its drums (bar 1) come in as the mix swaps over: start a whole number of bars before its downbeat
      const bar = 4 * g.period;
      let start = g.downbeat - Math.max(0, Math.min(Math.round(half / bar), Math.floor(g.downbeat / bar + 1e-6))) * bar;
      if (room > 0 && start > room) start = Math.max(0, start - Math.ceil((start - room) / bar - 1e-6) * bar);
      return room > 0 ? Math.max(0, start) : 0;
    }
    let start = Math.max(0, known.drumsIn - half);
    if (g) start = Math.max(0, g.offset + Math.round((start - g.offset) / g.period) * g.period);
    return room > 0 ? Math.min(start, room) : 0;
  }

  // ---- Auto mix learning: did the listener keep the song we mixed into? ----

  /** The listener skipped or went back. A plain skip says nothing about the mix (they may just not want that song): only a thumbs rating counts, so this just ends the listening window. */
  noteSkip() {
    this.clearMixOutcome();
  }

  /** The genre family (mixorder.js) of a track, for learning per genre */
  mixFamily(track) {
    return mixorder.genreFamily({ ...this.mixFeatures(track), title: track?.title });
  }

  /** The transition you can rate right now: { track, style } from when the incoming song takes over until the listening window ends, else null */
  get mixRating() {
    const o = this._mixOutcome;
    return o?.rateable && this.current?.id === o.trackId ? { track: this.current, style: o.choice.style } : null;
  }

  /** Tell the thumbs control when it should appear or disappear */
  syncMixRating() {
    const rating = this.mixRating;
    const shown = rating ? this._mixOutcome : null;
    if (shown === this._ratingShown) return;
    this._ratingShown = shown;
    this.emit('mixrate', rating);
  }

  /** The incoming song has taken over: let the listener rate this transition */
  openMixRating(track) {
    const o = this._mixOutcome;
    if (!o || o.trackId !== track.id) return;
    o.rateable = true;
    this.syncMixRating();
  }

  /** Remember how this pair of songs mixed, whatever the style or recipe (mixpairs.js: Mix order picks by it) */
  recordPair(o, outcome) {
    if (!o?.from || !o.to) return;
    mixpairs.record({ fromId: o.from.id, toId: o.to.id, fromFamily: this.mixFamily(o.from), toFamily: this.mixFamily(o.to) }, outcome);
  }

  /** Thumbs up ('good') or down ('bad') for the transition in the listening window. Records it now and ends the window. Returns false when there is nothing to rate. */
  rateMix(outcome) {
    const rating = this.mixRating;
    if (!rating || (outcome !== 'good' && outcome !== 'bad')) return false;
    const { choice } = this._mixOutcome;
    this.recordPair(this._mixOutcome, outcome);
    this.clearMixOutcome();
    if (choice.lab) {
      lab.recordScore(choice.lab.recipeId, outcome);
      this.logMix(outcome, `You rated Lab DJ recipe ${choice.lab.recipeId} into ${quote(rating.track)}: ${outcome}`);
      return true;
    }
    mixlearn.record(choice, outcome);
    this.logMix(outcome, `You rated the ${styleLabel(choice.style)} into ${quote(rating.track)}: ${outcome} (learning for ${mixlearn.describeBucket(choice.bucket)})`);
    return true;
  }

  clearMixOutcome() {
    if (this.mixOutcome) clearTimeout(this.mixOutcome.timer);
    this.mixOutcome = null;
  }

  /**
   * Auto mix: how long the current song's ending mix lasts. Listens to the last minute of the song,
   * then settles on a length (16 or 32 beats) once the mix is near. { span: 0 } while still listening.
   */
  planMix(audio, dur, { forceNow = false } = {}) {
    // a plan belongs to the transition setting it was made under (a Lab blend shape means nothing to another style)
    const upcoming = (this.prepared?.loadId === this.loadId && this.prepared.track) || this.queue[this.index + 1];
    // ...and to the song it was made for, with what was known of how the two keys relate: a different next song, or a clash
    // found or gone, makes a new plan (a replaced queue entry must not keep the old song's shortened blend or vocal handling)
    const keys = this.autoMix ? this.clashKey(upcoming) : '';
    const bmPlanKey = `${normalizeDropMode(settings.beatmatchDropMode)}:${settings.beatmatchOutHold || 'long'}`;
    const previous = this.mixPlan?.loadId === this.loadId && (this.mixPlan.setting ?? settings.transitionStyle) === settings.transitionStyle &&
      (this.mixPlan.bmPlanKey ?? bmPlanKey) === bmPlanKey &&
      (this.mixPlan.nextId === undefined || this.mixPlan.nextId === upcoming?.id) && (this.mixPlan.clashKey ?? keys) === keys ? this.mixPlan : null;
    // what is known about the next song's singing changes once (its memory, then what pre-playing heard): plan again then
    const vocalSig = previous ? this.vocalSig(upcoming) : null;
    // new knowledge about singing only re-checks the vocal handling of the plan as it stands (its timing is kept)
    const keep = () => previous.vocalSig !== vocalSig && previous.base ? this.replanVocals(previous, { audio, upcoming, vocalSig }) : previous;
    const rate = audio.playbackRate || 1;
    const known = this.structureOf(this.current.id);
    const labOn = this.labActive();
    const bmOn = this.beatmatchActive();
    const earlyEnd = bmOn ? this.beatmatchEnd(dur, rate, known, known.grid, audio.currentTime) : dur;
    const left = earlyEnd - audio.currentTime;
    // decide just before the longest mix's look-ahead would have to begin
    // a filter fade is a long blend: it is looked for a little earlier (tags, memory and the waveform say so before the beat is heard)
    const soon = max => left <= (max + AUTO_LEAD + 1) * rate;
    // a longer blend planned early (before the usual plan's own time) plans its usual fallback again once that time comes,
    // so the fallback is the blend an ordinary song would get
    const staleUsual = !!(previous?.long?.early || previous?.earlyUsual) && soon(MAX_MIX_SECONDS);
    if (previous?.grid && !staleUsual) {
      const oriented = orientGrid(previous.grid, tempoOptions(this.current, this.structureOf(this.current.id).grid?.bpm));
      if (oriented.period === previous.grid.period) return keep();
    } else if (previous && !staleUsual && audio.currentTime - previous.checkedAt < 2) return keep();
    // Lab DJ blends can run over a minute: they need the beat and the decision earlier
    if (left < (labOn ? lab.MAX_BLEND_SECONDS + AUTO_LEAD : AUTO_LISTEN) * rate) this.beats.watch(audio);
    // a pair that may blend long (keys and tempos known to fit) is looked at as early as a filter fade
    const longMaybe = !labOn && this.autoMix && this.longBlendMaybe(upcoming);
    const bmHold = bmOn ? outHoldProfile(settings.beatmatchOutHold) : null;
    const bmMaxSec = bmOn ? Math.max(BEATMATCH_MAX_SECONDS, bmHold.maxSeconds) : BEATMATCH_MAX_SECONDS;
    const earlyCeiling = labOn ? lab.MAX_BLEND_SECONDS : longMaybe ? Math.max(FILTER_MAX_SECONDS, LONG_MIX_SECONDS) : Math.max(FILTER_MAX_SECONDS, bmMaxSec);
    if (!forceNow && !soon(earlyCeiling)) return { span: 0 };
    if (!forceNow && !labOn && !bmOn && !soon(MAX_MIX_SECONDS) && !(longMaybe && soon(LONG_MIX_SECONDS)) && !(this.autoMix && this.genreChoice(upcoming).style === 'filterfade')) return { span: 0 };
    const grid = this.outgoingGrid(audio, dur);
    const bmDropTarget = bmOn ? this.targetDropOutOf(this.current, { dur, now: audio.currentTime, rate, known, grid }) : null;
    const bmEnd = bmOn ? this.beatmatchEnd(dur, rate, known, grid, audio.currentTime) : dur;
    const filter = !labOn && !bmOn && this.autoMix && this.genreChoice(upcoming, { grid }).style === 'filterfade';
    const maxMix = bmOn ? bmMaxSec : filter ? FILTER_MAX_SECONDS : MAX_MIX_SECONDS;
    // learned taste for this genre and tempo: a small variation is tried each time (mixlearn.js).
    // The family is the outgoing song's: its genre and tempo set the mood of the mix.
    let choice = previous && !grid ? previous.choice : mixlearn.choose(mixlearn.bucketFor(grid?.bpm, this.mixFamily(this.current)));
    if (bmOn) {
      choice = { ...choice, params: { ...choice.params, dj: 1, stretch: bridgeStretchLimit(settings.beatmatchMaxStretch) } };
    }
    let span = mixSeconds(grid, rate, bmOn ? 1 : choice.params.length, maxMix);
    // Lab DJ: a recipe that blends sets the overlap in bars (the other recipes plan a normal blend to fall back on). What
    // the DJ measured is a lower bound: the blend lasts at least what Auto mix would play at this tempo and genre.
    const pick = labOn ? this.labPickFor(grid) : null;
    const floorBars = pick?.recipe?.kind === 'blend' && grid ? lab.blendFloorBars({ autoBars: span / (4 * grid.period), family: pick.family, bar: 4 * grid.period, maxSeconds: maxMix * rate }) : 0;
    const labBlend = pick?.recipe?.kind === 'blend' && grid ? lab.blendShape(pick.recipe, grid, Math.min(lab.MAX_BLEND_SECONDS * rate, dur / 2.5), floorBars) : null;
    // ...and it begins on a bar line (a phrase line when the downbeat is known), near where the drums leave, so the
    // incoming song enters on a bar; no bar line to be had: it ends with the song
    const labStart = labBlend ? labBlendStart({ grid, dur, now: audio.currentTime, rate, outroStart: known.outroStart, bars: labBlend.bars }) : null;
    if (labBlend) {
      span = labBlend.span;
      choice = { ...choice, params: { ...choice.params, dj: 1 } };
    }
    // a song whose outro is known: in regular modes mix over the outro; in Seamless DJ we mix BEFORE the outro (bmEnd)
    const outro = !labBlend && !bmOn && known.outroStart != null ? dur - known.outroStart : 0;
    if (outro >= 6 * rate && outro <= maxMix * rate) {
      const bar = grid ? 4 * grid.period : 0;
      span = bar && Math.floor(outro / bar) * bar >= 6 * rate ? Math.floor(outro / bar) * bar : outro;
    }
    // phrase-perfect: begin on a bar line a whole number of phrases into the song and run a whole number of bars
    // (in Seamless DJ, anchor the phrase end to bmEnd so the blend runs while the outgoing kicks are still strong)
    let phrase = labBlend ? (labStart?.phrase ? labStart : null) : phraseMix({ grid, dur: bmOn ? bmEnd : dur, now: audio.currentTime, rate, factor: bmOn ? 1 : choice.params.length, maxSeconds: maxMix,
      outroStart: !bmOn && outro >= 6 * rate && outro <= maxMix * rate ? known.outroStart : null });
    if (phrase) span = phrase.span;
    // Seamless DJ fallback when no downbeat is known yet (first play): still finish at bmEnd, snapped to a beat line
    const bmFallbackAt = bmOn && !phrase ? (() => {
      let at = Math.max(audio.currentTime + 1 * rate, bmEnd - span);
      if (grid?.period > 0) at = grid.offset + Math.round((at - grid.offset) / grid.period) * grid.period;
      return Math.min(dur - span, Math.max(audio.currentTime + 0.5 * rate, at));
    })() : null;
    // a pair that fits well (keys, tempos, grids, learned taste) may blend over a whole 16 or 32 bars, past the usual 24 s
    const long = !labOn && !labBlend && !filter && this.autoMix && !previous?.earlyUsual ? this.planLongBlend({ audio, dur, rate, grid, upcoming, choice, known, genreStyle: this.genreChoice(upcoming, { grid }).style }) : null;
    let longer = long && long.span > (phrase?.span ?? span) + 1e-6 ? long : null;
    // planned this early only for the sake of a longer blend: without one the ordinary plan waits for its own time, as it always did
    const early = !forceNow && !labOn && !bmOn && !filter && !soon(MAX_MIX_SECONDS);
    if (early && !longer) return { span: 0 };
    const usualPhrase = phrase, usualSpan = span;
    // Keys that clash are heard while both songs play their melodies: blend for half as long (the bass and mid
    // hand-over is tightened too, startCrossfade). The key is never shifted: that needs a different playback rate.
    const clash = !labBlend && this.autoMix ? this.keyClashTo(upcoming) : null;
    const outroAt = outro >= 6 * rate && outro <= maxMix * rate ? known.outroStart : null;
    // The rest of the plan: clash shortening, the ending, vocal handling. The usual plan is shaped the same way beside a longer one,
    // so it can stand in whole (launch time, start of the next song, vocals) if the longer blend does not qualify at launch.
    const shape = (ph, sp) => {
      let span = sp, phrase = ph;
      // Seamless DJ keeps its full drop-anchored blend & outgoing hold even on key clashes (EQ handles separation instead of halving the mix!)
      const shorter = !bmOn && clash && shortenForClash({ span, phrase, grid, dur, now: audio.currentTime, rate, factor: choice.params.length, outroStart: outroAt });
      if (shorter) { span = shorter.span; phrase = shorter.phrase; }
      let at = labStart ? labStart.at : phrase ? phrase.at : bmFallbackAt, bars = labStart ? labStart.bars : phrase ? phrase.bars : 0;
      const base = { span, at, bars, phrase: !!phrase }; // the plan before any vocal handling
      // A song whose beat stops just before the end has no outro to blend over: a DJ loops its last clean bars or
      // throws an echo (endings.js). Lab DJ keeps its own plans.
      const ending = labOn || !this.autoMix ? { kind: 'blend' } : this.planEnding({ audio, dur, rate, grid, known, span, at });
      let vocal = null;
      if (ending.kind === 'loop' || ending.kind === 'echo-out') {
        ({ span, at } = ending.plan);
        phrase = null; bars = 0;
      } else if (!labOn && this.autoMix) {
        // two singers at once: wait for the outgoing vocals to end, or hold the incoming mids down until they do
        vocal = this.vocalClash({ dur, rate, grid, span, at, bars, phrase: !!phrase, upcoming, stretch: choice.params.stretch });
        if (vocal?.span) { ({ span, at, bars } = vocal); phrase = phrase && { at, span, bars }; }
      }
      return { span, at, bars, phrase, base, ending, vocal, shorter, vocals: vocal && (vocal.span ? { shift: vocal.shift } : { hold: vocal.hold }) };
    };
    // the usual time has come for a longer blend planned early: only its fallback is made again, the longer blend itself stands
    if (staleUsual && previous.long) {
      const u = shape(usualPhrase, usualSpan);
      Object.assign(previous.long, { early: false, usual: { span: u.span, at: u.at, bars: u.bars, base: u.base, ending: u.ending, vocals: u.vocals } });
      return keep();
    }
    let shaped = shape(longer ? { at: longer.at, span: longer.span, bars: longer.bars } : phrase, longer ? longer.span : span);
    // a loop or echo-out ending replaces the longer blend's timing: no longer blend then
    if (longer && shaped.ending.kind !== 'blend') { longer = null; shaped = shape(usualPhrase, usualSpan); }
    const usual = longer ? shape(usualPhrase, usualSpan) : null;
    // long only if the blend that is left (after clash shortening and vocal handling) is past the usual cap
    const isLong = !!longer && shaped.span > MAX_MIX_SECONDS * rate + 1e-6;
    choice = isLong ? { ...choice, long: true } : choice.long ? { ...choice, long: false } : choice;
    let { at, bars, base, ending, vocal, shorter } = shaped;
    span = shaped.span; phrase = shaped.phrase;
    // Seamless DJ drop-tightening: when targeting a drop on A and incoming B's 1st drop is shorter than the planned
    // pre-drop lead (e.g. 8 s intro on B vs 16 s pre-drop lead on A), start the mix closer to A's drop so B's 1st drop
    // lands ON A's drop instead of arriving too early!
    if (bmOn && bmDropTarget && at != null && upcoming && bmDropTarget.time > at + 4 * rate && bmDropTarget.time < at + span) {
      const manualIn = cues.getCues(upcoming.id).dropIn;
      const dropB = manualIn ?? this.trackAnalyses.get(upcoming.id)?.firstDrop ?? null;
      const gridIn = this.incomingGrid(upcoming);
      const ratio = (grid && gridIn && matchTempo(grid, gridIn, choice.params.stretch)?.ratio) || 1;
      const leadBeforeDrop = bmDropTarget.time - at;
      const maxUsableLead = dropB != null && dropB >= 4 ? (dropB / ratio) : null;
      if (maxUsableLead != null && maxUsableLead < leadBeforeDrop - 1.5 * rate) {
        const minLead = grid?.period > 0 ? Math.min(maxUsableLead, 8 * grid.period) : Math.min(maxUsableLead, 4 * rate);
        const desiredAt = bmDropTarget.time - Math.max(minLead, maxUsableLead);
        const snappedAt = grid?.period > 0
          ? grid.offset + Math.round((desiredAt - grid.offset) / grid.period) * grid.period
          : desiredAt;
        const clampedAt = Math.max(audio.currentTime + 0.5 * rate, Math.min(bmDropTarget.time - 3 * rate, snappedAt));
        // NEVER crush the post-drop outgoing tail when tightening the pre-drop lead: anchor the blend end to bmEnd!
        const desiredEnd = Math.min(dur, Math.max(at + span, bmEnd));
        const newSpan = Math.max(10 * rate, Math.min(maxMix * rate, desiredEnd - clampedAt));
        if (clampedAt > at + 0.5 * rate && newSpan >= 10 * rate) {
          at = clampedAt;
          span = newSpan;
          if (grid?.period > 0) bars = Math.max(4, Math.round(span / (4 * grid.period)));
        }
      }
    }
    this.mixPlan = { loadId: this.loadId, setting: settings.transitionStyle, bmPlanKey, dropTarget: bmDropTarget, nextId: upcoming?.id, clashKey: keys, grid, span, at, bars, choice, checkedAt: audio.currentTime,
      clash: clash && { from: clash.from, to: clash.to, shortened: !!shorter },
      // usual: the whole plan the blend gets if it can't go long after all (restoreUsualPlan)
      long: isLong ? { reason: longer.reason, early, usual: { span: usual.span, at: usual.at, bars: usual.bars, base: usual.base, ending: usual.ending, vocals: usual.vocals } } : null,
      base, ending, vocalSig: vocalSig ?? this.vocalSig(upcoming), vocals: shaped.vocals,
      lab: labBlend && { ...labBlend, recipe: pick.recipe, tier: pick.tier } };
    if ((staleUsual || (bmOn && this.prerollOf(upcoming)?.done)) && upcoming) this.restageIncoming(upcoming);
    if (ending.kind !== 'blend' && ending.kind !== 'fallback' && previous?.ending?.kind !== ending.kind) {
      this.logMix('plan', `The beat stops before the end of ${quote(this.current)}: ${ending.kind === 'loop' ? 'a loop of its last bars will make room for the blend' : ending.reason}`);
    }
    if (vocal && !previous?.vocals) this.logVocals(vocal, rate);
    if (clash && !previous?.clash) this.logMix('plan', `Keys clash (${clash.from} → ${clash.to}): ${shorter ? 'shorter blend' : 'blend is already short'}, bass and mids hand over earlier`);
    const tempo = grid ? `${grid.bpm.toFixed(1)} BPM ${grid.to != null ? 'heard just now' : 'from memory or this play'}` : 'no clear beat';
    const beatsLong = grid ? Math.round(span / grid.period) : 0;
    if (!previous || grid) this.logMix('plan', `Planned the mix out of ${quote(this.current)}: ${tempo}, ${(span / rate).toFixed(1)} s${beatsLong ? ` (${beatsLong} beats)` : ''}${phrase ? `, on the phrase: ${phrase.bars} bars` : labStart ? ', on a bar line' : ''}${!phrase && outro >= 6 * rate && outro <= maxMix * rate ? ' over its outro' : ''}${filter ? ', a long filter fade' : ''}${isLong ? `, ${longer.reason}` : ''}${labBlend ? `, Lab DJ recipe ${pick.recipe.id}${lab.playedNote(pick.recipe, labBlend.bars)}` : `, trying ${Math.round(choice.params.length * 100)}% length`}`);
    return this.mixPlan;
  }

  /** The pre-played listening to `upcoming` (the one `prep` carries; default: the one being prepared), or null */
  prerollOf(upcoming, prep = this.prepared) {
    return prep?.loadId === this.loadId && prep.preroll?.track === upcoming ? prep.preroll : null;
  }

  /** The next song's beat grid as far as it is known (heard while pre-playing, else remembered), with its bar 1 marked when known */
  incomingGrid(upcoming, prep = this.prepared) {
    const pre = this.prerollOf(upcoming, prep);
    const known = this.structureOf(upcoming.id).grid;
    return this.withBars(pre?.grid || known, known);
  }

  /** Cheap early check (before the beat is listened to): could this pair blend long? Keys known and fitting, the next song's beat remembered or heard. */
  longBlendMaybe(upcoming) {
    if (!upcoming || this.genreChoice(upcoming).style || this.longBlocked(upcoming)) return false;
    const relation = this.keyRelationTo(upcoming);
    return !!relation?.sure && !relation.clash && !!this.incomingGrid(upcoming)?.phrase;
  }

  /** A 30 second preview on either side never blends long: its metadata can still claim the full length of the song */
  longBlocked(upcoming, prep = this.prepared) {
    const next = prep?.loadId === this.loadId && prep.track === upcoming ? prep : null;
    return !!(this.deck?.snipped || next?.stream?.snipped || this.prerollOf(upcoming, prep)?.deck?.snipped);
  }

  /** How long the next song really is, in seconds: its metadata, or the loaded audio's own duration when that is shorter (a preview) */
  incomingLength(upcoming, prep = this.prepared) {
    const meta = (upcoming.duration || 0) / 1000;
    const real = this.prerollOf(upcoming, prep)?.deck?.audio?.duration;
    return real > 0 && isFinite(real) ? (meta > 0 ? Math.min(meta, real) : real) : meta;
  }

  /** automix.js longBlendFits with everything the player knows now (`onlyBars`: judge a blend of exactly that many bars) */
  longFit({ grid, upcoming, choice, rate, genreStyle, onlyBars = null, prep = this.prepared }) {
    if (!grid || !upcoming) return { ok: false, why: 'no beat' };
    if (this.longBlocked(upcoming, prep)) return { ok: false, why: 'preview' };
    const gridIn = this.incomingGrid(upcoming, prep);
    const entry = mixmemory.get(upcoming.id, tempoOptions(upcoming));
    const cueIn = cues.transitionFor(this.current.id, upcoming.id, this.crossfadeSeconds()).in || 0;
    return longBlendFits({ grid, gridIn, relation: this.keyRelationTo(upcoming), genreStyle, rate, base: choice.base?.length ?? 1, onlyBars,
      incoming: { downbeat: gridIn?.downbeat, drop: entry?.drop?.time, duration: this.incomingLength(upcoming, prep),
        startFor: span => this.autoStartAt(upcoming, cueIn, span) } });
  }

  /**
   * A blend longer than the usual 24 s for a pair that fits well (automix.js longBlendFits): { at, span, bars, reason } or null.
   * `choice` is the learned try for this genre and tempo: its learned length (base) says whether this listener likes short blends here.
   */
  planLongBlend({ audio, dur, rate, grid, upcoming, choice, known, genreStyle }) {
    if (!grid || !upcoming) return null;
    const fit = this.longFit({ grid, upcoming, choice, rate, genreStyle });
    if (!fit.ok) return null;
    const plan = longPhraseMix({ grid, dur, now: audio.currentTime, rate, outroStart: known.outroStart, askBars: fit.askBars, factor: choice.params.length });
    if (!plan || !(plan.span > MAX_MIX_SECONDS * rate + 1e-6)) return null;
    // the incoming song is judged again on the blend that was really found (it may be shorter than the ask)
    return this.longFit({ grid, upcoming, choice, rate, genreStyle, onlyBars: plan.bars }).ok ? { ...plan, reason: `keys and tempos match: ${plan.bars}-bar blend` } : null;
  }

  /**
   * A planned longer blend, checked again with what is known now (the next song's tempo heard while pre-playing, a preview,
   * its real length and start). When it no longer qualifies the whole usual plan is restored: its launch time, the next
   * song's start position and the vocal handling. True when the longer blend still stands.
   */
  revalidateLong(plan, { audio, prep = this.prepared } = {}) {
    if (!plan?.long) return false;
    const upcoming = (prep?.loadId === this.loadId && prep.track) || this.queue[this.index + 1];
    const rate = audio.playbackRate || 1;
    // the plan's own length against the ceiling at the speed now playing (a slower speed stretches a planned blend)
    const fit = upcoming && plan.span / rate > LONG_MIX_SECONDS + 1e-6 ? { ok: false, why: 'speed' } : upcoming ? this.longFit({ grid: plan.grid, upcoming, choice: plan.choice, rate, onlyBars: plan.bars, prep,
      genreStyle: this.genreChoice(upcoming, { grid: plan.grid }).style }) : { ok: false, why: 'no next song' };
    if (fit.ok) return true;
    this.restoreUsualPlan(plan, { prep, upcoming, why: fit.why });
    return false;
  }

  /** The next song's start position was worked out for another plan: work it out again for the plan as it stands (and move a pre-played deck there) */
  restageIncoming(upcoming, prep = this.prepared) {
    const pre = this.prerollOf(upcoming, prep);
    if (!pre || pre.candidate || pre.drop) return;
    const transition = cues.transitionFor(this.current.id, upcoming.id, this.crossfadeSeconds());
    pre.startAt = this.autoStartAt(upcoming, transition.in || 0);
    if (pre.done && pre.deck.track === pre.track && pre.staged != null) pre.deck.audio.currentTime = this.clampStart(pre.deck.audio, pre.staged = pre.startAt);
  }

  /** Put the usual (not longer) blend back into a plan that was made long, as if it had never been: timing, ending, vocals, and where the next song starts */
  restoreUsualPlan(plan, { prep = this.prepared, upcoming = null, why = '' } = {}) {
    const u = plan.long?.usual;
    if (!u) return plan;
    // an ordinary plan made early only for the sake of the longer blend is made again when its own time comes (planMix)
    Object.assign(plan, { span: u.span, at: u.at, bars: u.bars, base: u.base, ending: u.ending, vocals: u.vocals, long: null, earlyUsual: !!plan.long.early,
      choice: plan.choice.long ? { ...plan.choice, long: false } : plan.choice });
    if (upcoming && plan === this.mixPlan) this.restageIncoming(upcoming, prep);
    this.logMix('plan', `A longer blend no longer fits${why ? ' (' + why + ')' : ''}: the usual blend`);
    return plan;
  }

  /** What a song's remembered singing says, plus what this play (or pre-playing) has heard of it since: a stored summary or null (vocals.js) */
  vocalsOf(track) {
    if (!track) return null;
    let vocals = mixmemory.get(track.id)?.vocals || null;
    for (const l of this.listening.values()) if (l.trackId === track.id) vocals = mergeVocals(vocals, l.vocals.summary(), 1);
    const pre = this.prepared?.loadId === this.loadId ? this.prepared.preroll : null;
    if (pre?.track === track && pre.vocals) vocals = mergeVocals(vocals, pre.vocals.summary(), 1);
    return vocals;
  }

  logVocals(vocal, rate) {
    this.logMix('plan', vocal.span ? `vocals: waited for the outgoing vocals to end (blend starts ${(vocal.shift / rate).toFixed(1)} s later)`
      : 'vocals: both songs sing here, holding the incoming mids down until the outgoing vocals finish');
  }

  /** What is known about the next song's singing changed (its memory arrived, or pre-playing heard its intro): redo the vocal handling of the plan in place */
  replanVocals(plan, { audio, upcoming, vocalSig }) {
    plan.vocalSig = vocalSig;
    if (plan.lab || (plan.ending.kind !== 'blend' && plan.ending.kind !== 'fallback')) return plan;
    const dur = audio.duration, rate = audio.playbackRate || 1;
    const vocal = this.vocalClash({ dur, rate, grid: plan.grid, upcoming, stretch: plan.choice.params.stretch, ...plan.base });
    const was = plan.vocals;
    const moved = vocal?.span ? vocal : plan.base;
    Object.assign(plan, { span: moved.span, at: moved.at, bars: moved.bars,
      vocals: vocal && (vocal.span ? { shift: vocal.shift } : { hold: vocal.hold }) });
    if (vocal && !was) this.logVocals(vocal, rate);
    if (plan.long) {
      // the usual plan kept beside a longer blend gets the same new knowledge
      const u = plan.long.usual;
      const uv = this.vocalClash({ dur, rate, grid: plan.grid, upcoming, stretch: plan.choice.params.stretch, ...u.base });
      const um = uv?.span ? uv : u.base;
      Object.assign(u, { span: um.span, at: um.at, bars: um.bars, vocals: uv && (uv.span ? { shift: uv.shift } : { hold: uv.hold }) });
      // vocal handling may have cut the blend down to the usual length: it is no longer a longer blend
      if (plan.span <= MAX_MIX_SECONDS * rate + 1e-6) Object.assign(plan, { long: null, choice: plan.choice.long ? { ...plan.choice, long: false } : plan.choice });
    }
    return plan;
  }

  /** A cheap fingerprint of how much is known about the next song's singing, to notice when a plan should be made again */
  vocalSig(next) {
    if (!next) return '';
    const pre = this.prepared?.loadId === this.loadId && this.prepared.preroll?.track === next ? this.prepared.preroll : null;
    return `${mixmemory.get(next.id)?.vocals ? 1 : 0}${pre?.done ? 1 : 0}`;
  }

  /**
   * Keep the outgoing and incoming singers apart (vocals.js planVocalClash). Both songs' singing has to be known: the
   * outgoing song's last minute from earlier plays, the incoming song's intro from memory or from pre-playing it.
   * Returns { at, span, bars, shift } (start later), { hold } (hold the incoming mids down) or null.
   */
  vocalClash({ dur, rate, grid, span, at, bars, phrase, upcoming, stretch = 0.08 }) {
    const out = this.vocalsOf(this.current), next = this.vocalsOf(upcoming);
    if (!out || !next) return null;
    const { end, heardTo } = new VocalMap(out).outroEnd();
    // the outgoing song's last minute must have been heard through to (nearly) the end
    if (end == null || heardTo < dur - 6 * rate) return null;
    const pre = this.prepared?.loadId === this.loadId && this.prepared.preroll?.track === upcoming ? this.prepared.preroll : null;
    // where the next song starts playing: its mix-in point, or where its drums arrive; unknown until pre-playing when it has a drumless intro
    const transition = cues.transitionFor(this.current.id, upcoming.id, this.crossfadeSeconds());
    const drums = this.structureOf(upcoming.id).drumsIn;
    if (!pre && drums > 4 && !(transition.in > 0)) return null;
    const from = pre ? pre.startAt : Math.max(0, transition.in || 0);
    const first = new VocalMap(next).introStart(from);
    if (first == null) return null;
    // the incoming song plays `ratio` times faster than the outgoing one once tempo-matched, so its first vocal arrives
    // (first - from) / ratio of the outgoing song's media seconds later. The real match (startCrossfade) is made only on a
    // pre-played song and only within the plan's learned stretch limit: estimate it under the same conditions, else ratio 1
    const gridIn = pre && (pre.grid || this.structureOf(upcoming.id).grid);
    const ratio = (gridIn && grid && matchTempo(grid, gridIn, stretch)?.ratio) || 1;
    return planVocalClash({ at: at ?? dur - span, span, bars, grid, phrase, dur, rate, outEnd: end, inOnset: (first - from) / ratio });
  }

  /**
   * How the song ends when the beat stops before the end (endings.js): the normal blend, a loop of its last clean
   * bars, an echo-out, or today's plan ('fallback'). { kind, plan?, reason? }
   */
  planEnding({ audio, dur, rate, grid, known, span, at }) {
    const gridOk = confident(grid);
    if (usableBlend({ span, at: at ?? dur - span, dur, rate, outroStart: known.outroStart, gridOk })) return { kind: 'blend' };
    const memory = mixmemory.get(this.current.id, tempoOptions(this.current));
    const clean = findCleanBar({ grid, dur, rate, now: audio.currentTime, outroStart: known.outroStart, beatToEnd: !!memory?.beatToEnd,
      vocals: this.vocalsOf(this.current) });
    const loop = clean && loopPlanFor({ clean, dur, rate });
    const echo = echoPlan({ grid, dur, rate, now: audio.currentTime, outroStart: known.outroStart });
    return chooseEnding({ usable: false, loop, loopOk: !!loop && this.canLoop(this.deck, loop, grid), echo, echoOk: !!echo && this.normalizer.canEcho === true });
  }

  /** Whether this deck can loop bars by seeking: progressive media (HLS seeks are slow), a steady tempo, the region buffered */
  canLoop(deck, loop, grid) {
    return !deck.hls && !deck.snipped && grid.confidence >= 0.45 && bufferedCovers(deck.audio, loop.at, loop.b + 1);
  }

  /** Why a planned loop or echo-out can't be carried out whatever the playhead does, or null: the next song must be ready and beat-matched, the deck able to loop or echo */
  endingBlocked(ending, { outgoing, match, pre }) {
    if (!pre || !match) return 'the next song is not beat-matched';
    if (ending.kind === 'echo-out') return this.normalizer.canEcho === true ? null : 'no effects available';
    return outgoing.hls || outgoing.snipped ? 'this song streams in pieces' : null;
  }

  /**
   * Before the plain blend would have to start, check that the special ending (loop or echo-out) can happen. If it can't,
   * the plan goes back to the plain blend's own timing, so the blend isn't squeezed into what is left after the later start.
   * True when the plan was changed back.
   */
  vetEnding(plan, { audio, dur, fallbackAt }) {
    if (plan.vetted) return false;
    const prep = this.prepared, pre = prep?.preroll?.done && prep.preroll.deck !== this.deck ? prep.preroll : null;
    // still waiting for the next song to be listened to: wait until the plain blend's time is nearly here
    if (!pre && audio.currentTime < fallbackAt - 1 * (audio.playbackRate || 1)) return false;
    plan.vetted = true;
    const gridIn = pre && (pre.grid || this.structureOf(prep.track.id).grid);
    const match = gridIn && plan.grid ? matchTempo(plan.grid, gridIn, plan.choice.params.stretch) : null;
    const why = this.endingBlocked(plan.ending, { outgoing: this.deck, match, pre });
    if (!why) return false;
    this.logMix('plan', `${plan.ending.kind === 'loop' ? 'Loop' : 'Echo-out'} skipped (${why}): normal blend`);
    plan.ending = { kind: 'fallback' };
    Object.assign(plan, { span: plan.base.span, at: plan.base.at, bars: plan.base.bars });
    return true;
  }

  /**
   * At the moment a blend starts: whether the planned loop or echo-out can really be carried out. Both need the next
   * song ready and beat-matched; a loop also needs the media still seekable and buffered. null (with the reason
   * in the feed) means a normal blend instead.
   */
  confirmEnding(ending, { outgoing, match, pre }) {
    const audio = outgoing.audio, rate = audio.playbackRate || 1;
    const no = (why) => { this.logMix('plan', `${ending.kind === 'loop' ? 'Loop' : 'Echo-out'} skipped (${why}): normal blend`); return null; };
    const blocked = this.endingBlocked(ending, { outgoing, match, pre });
    if (blocked) return no(blocked);
    if (ending.kind === 'echo-out') return ending;
    const { at, b } = ending.plan;
    if (audio.currentTime > b - 0.3 * rate || audio.currentTime < at - 3 * rate) return no('the playhead moved');
    if (!bufferedCovers(audio, audio.currentTime - 0.1, b + 1)) return no('the bars are not buffered yet');
    return ending;
  }

  /** A loop went wrong or the listener moved the playhead: stop looping and let the blend finish over what is really left of the song */
  abortLoop(f, why) {
    const looper = f.looper;
    if (!looper) return;
    looper.stop();
    f.looper = null;
    this.logMix('mix', `Loop stopped (${why}): finishing with a normal blend`);
    if (this.fading !== f) return;
    const audio = f.outgoing.audio, norm = this.normalizer;
    const remaining = Math.max(0.5, (audio.duration - audio.currentTime) / (audio.playbackRate || 1));
    if (f.startedAt === null) { f.seconds = Math.max(0.5, Math.min(f.seconds, remaining)); return; }
    // re-time the rest of the curves to what is really left (the progress made so far is kept)
    f.progress = Math.min(0.98, f.progress + (norm.ctx.currentTime - f.startedAt) / f.seconds);
    f.startedAt = null;
    clearTimeout(f.timer);
    f.seconds = remaining / (1 - f.progress);
    this.beginFade();
  }

  /** An echo-out or a loop cannot adapt to a speed or settings change: end it (the mix finishes with what is left) */
  breakSpecialFade(why) {
    const f = this.fading;
    if (!f) return;
    if (f.variant === 'echo-out') this.cutFade();
    else if (f.looper) this.abortLoop(f, why);
  }

  /**
   * A beat grid with its bar 1 marked: `known` (a memory or learned grid) says where the downbeat is, and it is
   * moved onto this grid's beat lattice. Left alone when the downbeat isn't known or the tempos disagree.
   */
  withBars(grid, known) {
    if (!grid || !known?.phrase || !Number.isFinite(known.downbeat) || !(grid.period > 0) ||
        Math.abs(grid.period / known.period - 1) > 0.002) return grid;
    return { ...grid, phrase: true, downbeat: grid.offset + Math.round((known.downbeat - grid.offset) / grid.period) * grid.period };
  }

  /** Use a recent drum region, then the grid already learned in this play or memory. */
  outgoingGrid(audio, dur) {
    const known = this.structureOf(this.current.id).grid;
    const l = this.listening.get(audio);
    if (l) this.feedOne(audio, l);
    const learned = l?.listener.summary(dur)?.grid;
    const steady = known || memoryGrid(learned);
    const heard = this.beats.grid(audio, 20, steady?.bpm);
    const grid = orientGrid(heard || steady, tempoOptions(this.current, steady?.bpm));
    if (!grid) return null;
    const anchor = known?.downbeat ?? learned?.downbeat ?? grid.offset;
    // `phrase`: the downbeat was really heard (not just the first beat line), so bar lines can be counted from it
    return { ...grid, downbeat: grid.offset + Math.round((anchor - grid.offset) / grid.period) * grid.period,
      phrase: !!(known?.phrase || learned?.downbeat != null) };
  }

  /** Fit the roll before any confirmed drop, including a short first drop. */
  dropWindow(grid, drop, match, transition, variant = 'roll', audio = this.audio, track = this.current, margin = 0.3, buildBeats = null) {
    return futureWindow(grid, audio.duration, { now: audio.currentTime, rate: audio.playbackRate || 1,
      dropTime: drop.time, ratio: match.ratio, out: transition.out,
      outroStart: this.structureOf(track.id).outroStart, variant, margin, buildBeats });
  }

  // ---- Lab DJ & Seamless DJ helpers ----

  /** A Lab DJ style is chosen */
  labActive() { return lab.isLabStyle(settings.transitionStyle); }

  /** Seamless DJ (true beatmatch + dual-deck tempo bridge + seamless return) is chosen */
  beatmatchActive(transition = null) { return isBeatmatchStyle(transition?.style || settings.transitionStyle); }

  /** Whether to look for the next song's drop ahead of the transition (a Lab DJ recipe only needs one for a drop) */
  dropWanted(transition) {
    const style = transition.style || settings.transitionStyle;
    if (style === 'blend' || isBeatmatchStyle(style)) return false;
    if (!lab.isLabName(style)) return true;
    return (this.labActive() ? this.labPickFor(null) : null)?.recipe?.kind === 'drop';
  }

  /**
   * The recipe for this song's ending: the outgoing song's genre family and tempo choose it, once per song
   * (null while the ending is still far off). { none: true } when no recipes are loaded.
   */
  labPickFor(grid = null) {
    const audio = this.audio;
    // a pick belongs to this song and the Lab style it was made for (Lab smooth blend, Lab drop cut or everything)
    const style = settings.transitionStyle;
    const known = this.labPick?.loadId === this.loadId && this.labPick.style === style ? this.labPick : null;
    if (!known && !grid && audio.duration - audio.currentTime > LAB_PICK * (audio.playbackRate || 1)) return null;
    const where = lab.bucketOf(grid?.bpm ?? this.structureOf(this.current.id).grid?.bpm ?? null, this.mixFamily(this.current));
    // the tempo may only become clear late in the song: choose again then (or once recipes appear), never mid-mix
    const again = known && !this.fading && ((known.tempo === 'nobeat' && where.tempo !== 'nobeat') || (known.none && lab.recipes()));
    if (known && !again) return known;
    const data = lab.recipes();
    const picked = data && lab.pickRecipe(data, { ...where, kinds: lab.labKinds(style) });
    return this.labPick = { loadId: this.loadId, style, ...where, ...(picked || { none: true }), data };
  }

  /**
   * The Lab DJ plan for this transition, in the shape planStyle returns: a drop-cut plan (kinds 'drop' and
   * 'cut'), or a blend. A Smooth blend (with the reason) when there are no recipes or the recipe can't be played.
   */
  selectLab(prep, transition, gridOut) {
    const pick = this.labPickFor(gridOut);
    const smooth = reason => ({ style: 'blend', reason: `Lab DJ: ${reason}` });
    if (!pick) return smooth('too early to pick a recipe');
    if (pick.none) return smooth(pick.data ? 'no recipe fits' : 'no recipes loaded');
    const { recipe } = pick;
    const line = lab.logLine(pick.data, recipe, pick.tier);
    if (recipe.kind === 'blend') {
      const plan = this.mixPlan?.loadId === this.loadId ? this.mixPlan : null;
      const played = plan?.lab && `${line}${lab.playedNote(recipe, plan.lab.bars)}`; // what the DJ measured next to what plays
      return plan?.lab ? { style: 'blend', reason: played, lab: { ...plan.lab, line: played } } :
        smooth(`${recipe.id} needs a beat to count bars, and no custom mix points`);
    }
    const entry = mixmemory.get(prep.track.id, tempoOptions(prep.track));
    const pre = prep.preroll;
    const ready = !!pre?.done && pre.deck !== this.deck && pre.deck.track === prep.track;
    let selected, drop, gridIn;
    if (recipe.kind === 'drop') {
      // like Drop cut: only into a confirmed drop
      drop = pre?.drop || (!pre?.candidate ? entry?.drop : null);
      gridIn = pre?.dropGrid || pre?.grid || memoryGrid(entry);
      selected = planStyle({ style: 'dropcut', drop, gridOut, ready: ready && !prep.dropFailed && !prep.stream.snipped });
      if (selected.style !== 'dropcut') return this.labBlendInstead(pick, selected.reason);
    } else {
      // a cut lands on a downbeat of the next song, far enough in for the silent one-bar pre-roll
      gridIn = pre?.grid || memoryGrid(entry);
      if (!ready) return this.labBlendInstead(pick, 'next song not ready');
      if (!confident(gridIn)) return this.labBlendInstead(pick, 'no steady beat in the next song');
      if (!confident(gridOut)) return this.labBlendInstead(pick, 'no steady beat in the outgoing song');
      const rate = this.audio.playbackRate || 1;
      const drums = this.structureOf(prep.track.id).drumsIn;
      const from = Math.max(transition.in || 0, drums > 4 ? drums : 0, lab.buildBeats(recipe) * gridOut.period * rate + 4);
      const origin = gridIn.downbeat ?? gridIn.offset, bar = 4 * gridIn.period;
      drop = { time: origin + Math.ceil((from - origin) / bar - 1e-8) * bar, confidence: 1 };
      selected = { style: 'dropcut' };
    }
    if (!confident(gridOut)) return this.labBlendInstead(pick, 'no steady beat in the outgoing song');
    const planned = this.planDrop(prep, transition, gridOut, drop, gridIn, {
      ...selected, variant: recipe.kind === 'drop' && recipe.stutter ? 'roll' : 'echo', reason: line, drop,
      lab: { recipe, tier: pick.tier, line, buildBeats: lab.buildBeats(recipe), options: lab.scheduleOptions(recipe) } });
    return planned.style === 'dropcut' ? planned : this.labBlendInstead(pick, planned.reason.replace(/: smooth blend$/, ''));
  }

  /** A recipe that needs more than this pair offers: a blend recipe for the same genre and tempo, fitted to the planned mix */
  labBlendInstead(pick, why) {
    const plan = this.mixPlan?.loadId === this.loadId ? this.mixPlan : null;
    pick.blend ??= lab.pickRecipe(pick.data, { family: pick.family, tempo: pick.tempo, kinds: ['blend'] }) || false;
    const shape = pick.blend && plan?.grid ? lab.blendShape(pick.blend.recipe, plan.grid, plan.span) : null;
    if (!shape) return { style: 'blend', reason: `Lab DJ: ${why} (recipe ${pick.recipe.id})` };
    // the blend runs for the whole planned mix, so its bars are what that holds
    const bars = Math.floor(plan.span / (4 * plan.grid.period) + 1e-6);
    const line = `${lab.logLine(pick.data, pick.blend.recipe, pick.blend.tier)}${lab.playedNote(pick.blend.recipe, bars)} (${pick.recipe.id} can't play here: ${why})`;
    return { style: 'blend', reason: line, lab: { ...shape, bars, span: plan.span, recipe: pick.blend.recipe, tier: pick.blend.tier, line } };
  }

  // ---- genre transitions (transitions.js): in Auto, hip-hop is cut, bass music gets a double drop, slow music a filter fade ----

  /** Whether Auto may pick a genre transition into `next`: the Auto style itself (a pair's own style, Lab DJ, Seamless DJ and custom mix points all win) */
  genreWanted(next) {
    if (!this.autoMix || !next || !this.current || lab.isLabStyle(settings.transitionStyle)) return false;
    const pair = cues.getPair(this.current.id, next.id);
    return (['auto', 'blend', 'dropcut', 'beatmatch'].includes(pair?.style) ? pair.style : settings.transitionStyle) === 'auto';
  }

  /**
   * What genreTransition says about the playing song and `next`, from what is known so far: genre, tempo and energy from
   * the features, plus the extras the caller has { grid (the outgoing beat), dropOut, dropIn, downbeatIn, vocals (look
   * at the outgoing song's singing) }. { style: null } when none applies or Auto isn't in charge.
   */
  genreChoice(next, { grid, dropOut = null, dropIn = null, downbeatIn = null, vocals = false } = {}) {
    if (!this.genreWanted(next)) return { style: null };
    const from = this.current, a = this.mixFeatures(from), b = this.mixFeatures(next);
    const familyOut = this.mixFamily(from), familyIn = this.mixFamily(next);
    const bpmOut = grid?.bpm ?? a.bpm, bpmIn = b.bpm;
    let vocalsOut = false;
    if (vocals && familyOut === 'hiphop') {
      const v = this.vocalsOf(from), end = this.audio.duration - 4 * (this.audio.playbackRate || 1);
      vocalsOut = !!v && new VocalMap(v).levelAt(end) >= VOCAL_LEVEL;
    }
    return genreTransition({ familyOut, familyIn, bpmOut, bpmIn, energyOut: a.energy?.overall ?? null, energyIn: b.energy?.overall ?? null,
      dropOut, dropIn, downbeatIn, vocalsOut, beatOut: grid === undefined ? undefined : !!grid, mellow: mellowHint({ ...a, title: from.title }),
      clash: familyOut === 'bass' && familyIn === 'bass' && !!dropOut && !!this.keyClashTo(next) });
  }

  /**
   * Auto's genre transition for this pair in the shape selectMixStyle returns, or null (Auto's usual choice then
   * applies): a quick cut planned like the Lab DJ cut, the double drop planned earlier by planDoubleDrop, or a filter fade.
   */
  selectGenre(prep, transition, gridOut) {
    if (transition.custom || !this.genreWanted(prep.track)) return null;
    const entry = mixmemory.get(prep.track.id, tempoOptions(prep.track));
    const pre = prep.preroll;
    const ready = !!pre?.done && pre.deck !== this.deck && pre.deck.track === prep.track && !prep.stream.snipped;
    const plan = this.mixPlan?.loadId === this.loadId ? this.mixPlan : null;
    const dd = plan?.doubleDrop?.trackId === prep.track.id ? plan.doubleDrop : null;
    if (dd) {
      if (ready) return { style: 'blend', genre: 'doubledrop', learn: 'doubledrop', doubleDrop: true, reason: dd.reason };
      return null; // the next song isn't ready to meet the drop: checkCrossfade waits, and the plan lapses if it never is
    }
    const gridIn = pre?.dropGrid || pre?.grid || memoryGrid(entry);
    const dropIn = pre?.drop || (!pre?.candidate ? entry?.drop : null);
    const genre = this.genreChoice(prep.track, { grid: gridOut, dropIn, downbeatIn: gridIn?.downbeat ?? null, vocals: true });
    if (genre.style === 'filterfade') return { style: 'blend', genre: 'filterfade', learn: 'filterfade', filter: true, reason: genre.reason };
    if (genre.style !== 'quickcut' || !ready || !confident(gridIn) || !confident(gridOut)) return null;
    // the cut lands on the next song's first downbeat that is far enough in for the silent one-bar pre-roll, and not before its drums
    const rate = this.audio.playbackRate || 1;
    const drums = this.structureOf(prep.track.id).drumsIn;
    const from = Math.max(transition.in || 0, drums > 4 ? drums : 0, QUICK_CUT_BEATS * gridOut.period * rate + 2);
    const origin = gridIn.downbeat ?? gridIn.offset, bar = 4 * gridIn.period;
    const drop = { time: origin + Math.ceil((from - origin) / bar - 1e-8) * bar, confidence: 1 };
    const quick = { buildBeats: QUICK_CUT_BEATS, options: quickCutOptions({ echo: genre.variant === 'echo' }) };
    const planned = this.planDrop(prep, transition, gridOut, drop, gridIn, { style: 'dropcut', variant: 'echo', reason: genre.reason, drop, genre: 'quickcut', learn: 'quickcut', quick });
    if (planned.style !== 'dropcut') return null;
    // the echo tail is for a cut that lands while the outgoing song is still singing
    const v = this.vocalsOf(this.current);
    if (v) quick.options.echo = new VocalMap(v).levelAt(planned.window.cut) >= VOCAL_LEVEL;
    planned.reason = `hip-hop: quick cut on the downbeat${quick.options.echo ? ', short echo tail' : ''}`;
    return planned;
  }

  /**
   * Double drop (bass music, both drops known, tempos matching): decided early, because the blend starts a build
   * before the outgoing song's own drop, which is ahead of the usual last-minute plan. Replaces the mix plan with one
   * that carries the timing (transitions.js doubleDropPlan); runs from checkCrossfade as the song plays. Once per song
   * and next song: if it doesn't fit it is not tried again.
   */
  planDoubleDrop(audio, dur) {
    const prep = this.prepared, plan = this.mixPlan?.loadId === this.loadId ? this.mixPlan : null;
    const rate = audio.playbackRate || 1;
    if (plan?.doubleDrop) {
      // the moment passed without the blend starting (paused, seeked, the next song never ready): carry on as an ordinary blend
      if (!this.fading && audio.currentTime > plan.at + 1.5 * rate) {
        this.logMix('plan', 'Double drop missed its moment: planning an ordinary blend instead');
        this.mixPlan = null;
      }
      return;
    }
    if (!prep?.stream || prep.loadId !== this.loadId || !this.genreWanted(prep.track)) return;
    const key = `${this.loadId}:${prep.track.id}`;
    if (this.doubleDropTried === key) return;
    const pre = prep.preroll;
    if (!pre?.done || pre.deck === this.deck || pre.deck.track !== prep.track || prep.stream.snipped || pre.candidate) return;
    const memory = mixmemory.get(this.current.id, tempoOptions(this.current));
    const dropOut = memory?.drop;
    // cheap to ask every tick: a drop that is ahead with room after it
    if (!(dropOut?.confidence >= 0.65) || dropOut.time < audio.currentTime + 14 * rate || dropOut.time < dur * 0.5) return;
    const entry = mixmemory.get(prep.track.id, tempoOptions(prep.track));
    const dropIn = pre.drop || entry?.drop;
    const gridOut = this.structureOf(this.current.id).grid;
    const gridIn = this.withBars(pre.dropGrid || pre.grid || memoryGrid(entry), memoryGrid(entry));
    if (!dropIn || !confident(gridOut) || !confident(gridIn)) return;
    this.doubleDropTried = key;
    const genre = this.genreChoice(prep.track, { grid: gridOut, dropOut, dropIn, downbeatIn: gridIn.downbeat ?? null });
    if (genre.style !== 'doubledrop') return;
    const match = matchTempo(gridOut, gridIn, 0.06);
    const durIn = pre.deck.audio.duration > 0 ? pre.deck.audio.duration : (prep.track.duration || 0) / 1000 || null;
    const dd = match && doubleDropPlan({ gridOut, dropOut, dropIn, ratio: match.ratio, now: audio.currentTime, dur, rate, durIn, lead: PHRASE_LEAD });
    if (!dd) return;
    const choice = mixlearn.choose(mixlearn.bucketFor(gridOut.bpm, this.mixFamily(this.current)));
    this.mixPlan = { loadId: this.loadId, setting: settings.transitionStyle, nextId: prep.track.id, clashKey: this.clashKey(prep.track), grid: gridOut, span: dd.span, at: dd.at, bars: dd.bars, choice,
      checkedAt: audio.currentTime, clash: null, base: null, ending: { kind: 'blend' }, vocalSig: this.vocalSig(prep.track), vocals: null, lab: null,
      doubleDrop: { ...dd, trackId: prep.track.id, reason: genre.reason } };
    // wind the next song back to where its build starts, ready to be buffered
    pre.startAt = pre.staged = dd.startAt;
    pre.deck.audio.currentTime = this.clampStart(pre.deck.audio, dd.startAt);
    this.logMix('plan', `Double drop into ${quote(prep.track)}: its drop at ${mmss(dropIn.time)} will land on this song's drop at ${mmss(dd.dropAt)}; both play for ${dd.dropBars} bars, then the bass swaps (${dd.bars} bars from ${mmss(dd.at)})`);
  }

  selectMixStyle(prep, transition, gridOut) {
    if (!transition.style && lab.isLabStyle(settings.transitionStyle)) return this.selectLab(prep, transition, gridOut);
    if (this.beatmatchActive(transition)) {
      const pre = prep.preroll;
      const entry = mixmemory.get(prep.track.id, tempoOptions(prep.track));
      const analysisIn = this.trackAnalyses.get(prep.track.id);
      const gridIn = this.withBars(analysisIn?.grid || pre?.grid || memoryGrid(entry), analysisIn?.grid || memoryGrid(entry));
      const bridge = gridOut && gridIn ? planTempoBridge(gridOut, gridIn, {
        maxStretch: normalizeBridgeStretch(settings.beatmatchMaxStretch),
        dualRamp: settings.beatmatchDualRamp === true,
        masterBpm: this.effectiveMasterBpm()
      }) : null;
      return { style: 'blend', genre: 'beatmatch', learn: 'beatmatch', beatmatch: true, bridge,
        reason: bridge ? describeBridge(bridge) : 'phrase-aligned DJ blend' };
    }
    if ((transition.style || settings.transitionStyle) === 'blend') return planStyle({ style: 'blend' });
    const genre = this.selectGenre(prep, transition, gridOut);
    if (genre) return genre;
    const entry = mixmemory.get(prep.track.id, tempoOptions(prep.track));
    const pre = prep.preroll;
    const gridIn = pre?.dropGrid || pre?.grid || memoryGrid(entry);
    const drop = pre?.drop || (!pre?.candidate ? entry?.drop : null);
    if (!drop) return planStyle({ drop: null });
    const selected = planStyle({ style: settings.transitionStyle, pair: transition, drop, gridOut,
      features: [this.current, prep.track].map(track => ({ ...this.mixFeatures(track), title: track.title })),
      rejected: mixlearn.avoidsDropCut(mixlearn.bucketFor(gridOut?.bpm, this.mixFamily(this.current))),
      clash: !!this.keyClashTo(prep.track),
      ready: !prep.dropFailed && !!pre?.done && !prep.stream.snipped && pre.deck !== this.deck && pre.deck.track === prep.track });
    if (selected.style !== 'dropcut') return selected;
    return this.planDrop(prep, transition, gridOut, drop, gridIn, selected);
  }

  /** Time a drop plan on the outgoing phrase grid: the build's window, and whether the next song can be at its drop then. A blend (with the reason) when not. */
  planDrop(prep, transition, gridOut, drop, gridIn, selected) {
    const pre = prep.preroll;
    // There is no audible overlap to tempo-match. Pre-roll at the outgoing rate
    // and position the incoming phrase downbeat at the outgoing cut instead.
    // (Lab DJ recipes always have a steady outgoing grid: they count bars on it.)
    const shape = selected.lab || selected.quick; // Lab DJ recipes and the quick cut both count bars on the outgoing grid
    const timingGrid = selected.variant === 'roll' || shape ? gridOut :
      { bpm: 120 / (this.audio.playbackRate || 1), period: 0.5 * (this.audio.playbackRate || 1), offset: 0, confidence: 0 };
    const match = { gridOut: timingGrid, gridIn: gridIn || timingGrid, ratio: 1 };
    const window = this.dropWindow(timingGrid, drop, match, transition, shape ? 'roll' : selected.variant,
      this.audio, this.current, 0.3, shape?.buildBeats);
    const rate = this.audio.playbackRate || 1, inRate = rate * match.ratio;
    const launch = window && Math.max(this.audio.currentTime, window.build - window.lead);
    const seconds = window && (window.cut - launch) / rate;
    // The audible drop respects mix-in markers; silent pre-roll may precede them.
    if (!window || window.build < this.audio.currentTime - 0.1 ||
        drop.time - seconds * inRate < 0 || drop.time < transition.in || window.cut <= this.audio.currentTime + 2 * rate) {
      return { style: 'blend', reason: 'Not enough room for the drop build: smooth blend' };
    }
    if (!this.dropBuffered(pre.deck.audio, drop.time - seconds * inRate, drop.time + match.gridIn.period * 2)) {
      const staged = drop.time - (window.cut - window.build + window.lead) * match.ratio;
      if (staged >= 0 && (pre.staged == null || Math.abs(pre.staged - staged) > 0.1)) {
        pre.staged = staged;
        pre.deck.audio.currentTime = staged;
      }
      // Buffering and seek completion are checked again before the graph is armed.
    }
    return { ...selected, window, match, transition };
  }

  /** readyState describes the current position only, not a distant seek target. */
  dropBuffered(audio, from, to) {
    const ranges = audio.buffered;
    for (let i = 0; i < (ranges?.length || 0); i++) {
      if (ranges.start(i) <= from + 0.02 && ranges.end(i) >= to) return true;
    }
    return false;
  }

  /** Auto mix: play the next song silently on the idle deck for a few seconds to learn its beat */
  preroll(prep) {
    const norm = this.normalizer;
    const deck = this.decks[1 - this.active];
    if (this.fading || this.audio.paused || !norm.addDeck(deck.audio)) return;
    const transition = cues.transitionFor(this.current.id, prep.track.id);
    const remembered = mixmemory.get(prep.track.id, tempoOptions(prep.track));
    const wantsDrop = !prep.dropFailed && !prep.stream.snipped && this.dropWanted(transition);
    const candidate = wantsDrop ? (remembered?.drop?.confidence >= 0.65 ? null :
      this.waves.get(prep.track.id)?.dropCandidates?.find(c => c.time >= transition.in && !(prep.rejectedDrops || []).includes(c.time))) : null;
    const drop = wantsDrop && remembered?.drop?.confidence >= 0.65 ? remembered.drop : null;
    // Early preparation is for drop candidates and Seamless DJ (which pre-analyzes the next track early).
    // Ordinary intro analysis still waits for the blend plan, so its drums-in start point and normalization stay unchanged.
    if (!candidate && !drop && !transition.custom && !this.mixPlan && !this.beatmatchActive()) return;
    const blendStart = this.autoStartAt(prep.track, transition.in || 0);
    const startAt = candidate ? Math.max(0, candidate.time - 12) : blendStart;
    const opts = tempoOptions(prep.track, remembered?.bpm);
    // Only trust a previously audio-measured BPM as a phase-only lock; NEVER let SoundCloud's track.bpm metadata
    // overwrite the real measured audio tempo (opts is still passed to orientGrid below for octave selection).
    const knownBpm = remembered?.confidence >= 0.45 && remembered?.bpm > 0 ? remembered.bpm : null;
    let lastProgress = Date.now(), lastPosition = startAt;
    this.releaseDeck(deck);
    norm.setFade(deck.audio, 0);
    norm.holdBass(deck.audio, true, 0);
    const pre = prep.preroll = { deck, track: prep.track, startAt: blendStart, candidate, drop, grid: null, done: false, timer: null,
      vocals: new VocalRecorder({ duration: (prep.track.duration || 0) / 1000 }) };
    if (candidate) this.logMix('listen', `Checking drop at ${mmss(candidate.time)} in ${quote(prep.track)} ahead of the transition`);
    this.attach(prep.stream, true, startAt, deck, prep.track);
    this.beats.unwatch(deck.audio);
    this.beats.watch(deck.audio);
    this.beats.listenForVocals(deck.audio, pre.vocals); // the intro's singing, for keeping two voices apart
    pre.timer = setInterval(() => {
      // gone, or stuck (stalled stream, a song shorter than the listening time): give up on the beat
      if (this.audio.paused || deck.audio.currentTime > lastPosition + 0.05) {
        lastProgress = Date.now(); lastPosition = deck.audio.currentTime;
      }
      const stalled = !this.audio.paused && Date.now() - lastProgress > 20000;
      if (prep.preroll !== pre || deck.track !== pre.track) { this.endPreroll(pre); return; }
      if (stalled || deck.audio.ended) {
        if (candidate && prep.preroll === pre && deck.track === pre.track) {
          this.logMix('listen', `Drop at ${mmss(candidate.time)} not confirmed (0.00): analysis stream stalled or ended`);
          prep.dropFailed = true;
          this.dropPreroll(prep);
          this.preroll(prep);
        } else this.endPreroll(pre);
        return;
      }
      const heard = this.beats.heard(deck.audio);
      if (candidate) {
        if (deck.audio.currentTime < candidate.time + 12) return;
        const samples = this.beats.since(deck.audio, -Infinity).filter(s => s.t >= startAt && s.t <= candidate.time + 12);
        const confirmed = inspectDrop(samples, candidate, { ...remembered, ...opts, downbeat: remembered?.drop ? remembered.downbeat : null });
        if (confirmed.drop && confirmed.confidence >= 0.65) {
          pre.drop = confirmed.drop; pre.dropGrid = confirmed.grid;
          mixmemory.rememberDrop(pre.track.id, confirmed);
          this.mixFeatureCache.delete(pre.track.id);
          this.logMix('listen', `Drop at ${mmss(pre.drop.time)} confirmed (${confirmed.confidence.toFixed(2)}): ${confirmed.reason}`);
        } else {
          const reason = confirmed.drop ? 'bass contrast / beat confidence below 0.65' : confirmed.reason;
          this.logMix('listen', `Drop at ${mmss(candidate.time)} not confirmed (${confirmed.confidence.toFixed(2)}): ${reason}`);
          prep.rejectedDrops = [...(prep.rejectedDrops || []), candidate.time];
          // A rejected hint must use the ordinary intro analysis and start point for its blend.
          this.dropPreroll(prep);
          prep.dropFailed = !this.waves.get(prep.track.id)?.dropCandidates?.some(c =>
            c.time >= transition.in && !prep.rejectedDrops.includes(c.time));
          this.preroll(prep);
          return;
        }
        // The confirmed drop's local grid defines its beat spacing and octave.
        pre.grid = pre.dropGrid;
        this.endPreroll(pre);
        return;
      }
      if (heard < ANALYZE_SECONDS) return;
      pre.grid = orientGrid(this.beats.grid(deck.audio, 20, knownBpm), opts);
      const bmActive = this.beatmatchActive();
      const urgent = this.mixNowPending === this.loadId ||
        (this.mixAt?.loadId === this.loadId && this.mixAt.at - this.audio.currentTime <= 14 * (this.audio.playbackRate || 1));
      // Seamless DJ: if a first-play intro has no strong kick yet (< 0.55 confidence), probe forward to the energetic
      // part of the track (from waveform drumsIn or ~24% in) to capture a rock-solid BPM before rewinding.
      if (bmActive && !urgent && (!pre.grid || pre.grid.confidence < 0.55) && !pre.probed) {
        const trackDur = isFinite(deck.audio.duration) && deck.audio.duration > 0 ? deck.audio.duration : (prep.track.duration || 0) / 1000;
        const waveDrums = this.waves.get(prep.track.id)?.drumsIn || 0;
        const probeAt = Math.min(Math.max(0, trackDur - 18), Math.max(waveDrums, Math.min(32, trackDur * 0.24)));
        if (probeAt > deck.audio.currentTime + 3) {
          pre.probed = true;
          this.beats.unwatch(deck.audio);
          this.beats.watch(deck.audio);
          deck.audio.currentTime = probeAt;
          lastPosition = probeAt;
          return;
        }
      }
      // Seamless DJ listens up to 14 s when not urgent so autocorrelation refines BPM to < 0.1 BPM accuracy
      const targetSec = bmActive && !urgent && !knownBpm ? 14 : ANALYZE_MAX_SECONDS;
      const bmNeedMore = bmActive && !urgent && pre.grid && (heard < targetSec && (pre.grid.confidence < 0.72 || heard < 11));
      // a drumless intro: keep listening a little longer for the beat to come in
      if ((pre.grid && !bmNeedMore) || heard >= targetSec) this.endPreroll(pre);
    }, 250);
  }

  /** Stop listening to the pre-played song and wind it back to where it should start */
  endPreroll(pre) {
    if (pre.done) return;
    pre.done = true;
    clearInterval(pre.timer);
    pre.loudness = this.beats.loudness(pre.deck.audio);
    // Keep the pre-analyzed real < 180 Hz kick envelope when it covers the blend start, so the DJ waveform previews incoming kicks!
    const rawPreKicks = this.beats.since(pre.deck.audio, -Infinity);
    pre.kickSamples = rawPreKicks.length >= 2 && rawPreKicks[0].t <= pre.startAt + 3
      ? rawPreKicks.map(s => ({ t: s.t, v: s.v })) : null;
    // Decoder-offset calibration uses EVERYTHING heard (intro or forward probe), not only samples covering the
    // blend start: a drumless intro or a probe past the start used to leave the incoming deck at +0 ms.
    pre.calibSamples = rawPreKicks.length >= 120 ? rawPreKicks.map(s => ({ t: s.t, v: s.v })) : null;
    pre.calibDelaySec = (this.normalizer?.getPhaseDelay?.(pre.deck.audio) || 0) * (pre.deck.audio.playbackRate || 1);
    this.beats.unwatch(pre.deck.audio);
    if (pre.deck.track !== pre.track) return;
    // Merge offline full-track analysis grid when available (more accurate than a short intro listen)
    const offlineProfile = this.trackAnalyses.get(pre.track.id);
    if (pre.calibSamples && offlineProfile?.bands?.low?.length) {
      this.decodeOffsetFor(pre.track.id, null, offlineProfile.bands, {
        samples: pre.calibSamples,
        delayMediaSec: pre.calibDelaySec,
        beatPeriod: offlineProfile.grid?.period || pre.grid?.period || 0.4,
        force: true
      });
    }
    if (offlineProfile?.grid && (!pre.grid || offlineProfile.confidence > pre.grid.confidence)) {
      pre.grid = offlineProfile.grid;
    }
    if (pre.grid?.bpm > 0) {
      this.liveGridCache.set(pre.track.id, pre.grid);
      this.mixFeatureCache.delete(pre.track.id);
    }
    this.logMix('listen', `Listened silently to the start of ${quote(pre.track)}: ${pre.grid ? pre.grid.bpm.toFixed(1) + ' BPM' : 'no beat yet'}${pre.startAt > 0 ? ', will start it at ' + mmss(pre.startAt) : ''}`);
    pre.deck.audio.pause();
    // Optional Seamless DJ mode: skip queued tracks that have no analyzable BPM/beat at all
    if (!pre.grid && settings.beatmatchSkipNoBeat === true && this.beatmatchActive() && this.prepared?.preroll === pre) {
      const pendingJob = this.analysisJobs.get(pre.track.id);
      if (pendingJob) {
        const prepRef = this.prepared;
        pendingJob.finally(() => {
          if (this.prepared === prepRef && !this.fading) {
            const p = this.trackAnalyses.get(pre.track.id);
            if (p?.grid) { pre.grid = p.grid; this.emit('automix'); }
            else this.skipUnanalyzableNext(prepRef);
          }
        });
      } else if (this.skipUnanalyzableNext(this.prepared)) {
        return;
      }
    }
    // Stage the seek early enough for HLS to fetch its pre-roll and drop. The final launch
    // position is recomputed on the outgoing clock, and must be inside one buffered range.
    const gridOut = this.mixPlan?.grid || this.structureOf(this.current.id).grid;
    const match = pre.drop && { ratio: 1 };
    const transition = cues.transitionFor(this.current.id, pre.track.id);
    const window = match && this.dropWindow(gridOut, pre.drop, match, transition);
    // Even without an outgoing grid yet, keep the distant drop in the HLS buffer.
    const dd = this.mixPlan?.loadId === this.loadId && this.mixPlan.doubleDrop?.trackId === pre.track.id;
    const staged = dd ? this.mixPlan.doubleDrop.startAt : pre.drop ? Math.max(0, pre.drop.time - (window ?
      (window.cut - window.build + window.lead) * match.ratio : MAX_MIX_SECONDS * this.rate + 2)) : pre.startAt;
    pre.staged = staged;
    pre.deck.audio.currentTime = this.clampStart(pre.deck.audio, staged);
    // If the user triggered "Mix now", launch the transition immediately once pre-roll finishes
    if (this.mixNowPending === this.loadId && !this.fading && this.prepared?.preroll === pre && this.prepared.stream) {
      this.mixNowPending = null;
      setTimeout(() => { if (!this.fading && this.prepared?.preroll === pre) this.startCrossfade(); }, 0);
    }
  }

  /** A start point inside the song (a saved mix-in point can be past the end of a 30 s preview) */
  clampStart(audio, t) {
    const d = audio.duration;
    return isFinite(d) && d > 0 ? Math.min(t, Math.max(0, d - 1)) : t;
  }

  /** Whether a deck is playing for the listener (or pre-playing for Auto mix) */
  deckInUse(deck) {
    const pre = this.prepared && this.prepared.preroll;
    return deck === this.deck || (!!this.fading && this.fading.incoming === deck) || (!!pre && pre.deck === deck && !pre.done);
  }

  /** A pre-played song that won't be used after all (skip, queue edit): free its deck */
  dropPreroll(prep) {
    const pre = prep && prep.preroll;
    if (!pre) return;
    prep.preroll = null;
    this.endPreroll(pre);
    const busy = pre.deck === this.deck || (this.fading && (pre.deck === this.fading.outgoing || pre.deck === this.fading.incoming));
    if (!busy && pre.deck.track === pre.track) this.releaseDeck(pre.deck);
  }

  /** Track IDs currently loaded on either deck or immediately queued next (never evict their 100 Hz bands). */
  protectedAnalysisIds() {
    const keep = new Set();
    if (this.current?.id != null) keep.add(this.current.id);
    if (this.fading?.from?.id != null) keep.add(this.fading.from.id);
    if (this.fading?.to?.id != null) keep.add(this.fading.to.id);
    if (this.prepared?.track?.id != null) keep.add(this.prepared.track.id);
    if (this.index >= 0) {
      for (let off = 1; off <= 2; off++) {
        const t = this.queue[this.index + off];
        if (t?.id != null) keep.add(t.id);
      }
    }
    return keep;
  }

  /**
   * Ensure a track currently displayed on Deck A or Deck B has its full 100 Hz `bands` in memory
   * (re-hydrating from IndexedDB in < 5 ms if stripped/evicted, or upgrading a 55 s quick-scan to full).
   */
  ensureDeckAnalysis(track, { full = true } = {}) {
    if (!track || !this.autoMix) return;
    const existing = this.trackAnalyses.get(track.id);
    if (existing?.bands?.low?.length && (existing.full || !full)) return;
    if (this.rehydratingAnalyses.has(track.id) || this.analysisJobs.has(track.id)) return;
    this.rehydratingAnalyses.add(track.id);
    (async () => {
      const cached = await getCachedAnalysis(track.id).catch(() => null);
      if (cached?.bands?.low?.length && (cached.full || !full)) {
        this.ingestAnalysis(track, cached, { persist: false, replan: false });
        return;
      }
      if (cached?.bands?.low?.length && !existing?.bands?.low?.length) {
        this.ingestAnalysis(track, cached, { persist: false, replan: false });
      }
      if (!full || Date.now() < (this.apiRateLimitedUntil || 0)) return;
      const stream = (this.prepared?.track?.id === track.id && this.prepared.stream)
        ? this.prepared.stream
        : await this.streamOf(track, { forScan: true }).catch(err => {
          if (this.isRateLimitError(err)) this.noteRateLimit();
          return null;
        });
      if (stream && !stream.drm && !stream.snipped) {
        await this.analyzeTrack(track, stream, { full: true });
      }
    })().catch(() => {}).finally(() => {
      this.rehydratingAnalyses.delete(track.id);
    });
  }

  /** Store a decoded/cached analysis profile into memory, mixmemory, and active preroll/Master BPM. */
  ingestAnalysis(track, profile, { persist = true, replan = true } = {}) {
    if (!track || !profile) return null;
    const prev = this.trackAnalyses.get(track.id);
    // Never downgrade a full-track 100 Hz profile with a shorter 55 s quick-scan!
    const merged = (prev?.full && prev.bands?.low?.length && !profile.full)
      ? { ...profile, ...prev, key: prev.key || profile.key, essentia: prev.essentia || profile.essentia }
      : profile;
    // Refresh drop anchors strictly onto Bar 1 whenever 100 Hz bands are present (upgrades older IndexedDB cache in < 0.5 ms!)
    const refinedMerged = (merged.bands?.low?.length && merged.grid && merged.duration >= 24)
      ? { ...merged, ...detectDropsFromBands(merged.grid, merged.bands, merged.duration, merged.drumsIn) }
      : merged;
    // Refresh insertion order so recently touched / active decks stay at the warm end of the Map
    this.trackAnalyses.delete(track.id);
    this.trackAnalyses.set(track.id, refinedMerged);

    // Protect active/upcoming decks while keeping metadata for up to 2500 tracks (covers 800+ Likes!) and heavy 100 Hz bands for 36 tracks
    const keep = this.protectedAnalysisIds();
    if (this.trackAnalyses.size > 2500) {
      for (const id of this.trackAnalyses.keys()) {
        if (this.trackAnalyses.size <= 2500) break;
        if (!keep.has(id)) this.trackAnalyses.delete(id);
      }
    }
    let withBands = 0;
    for (const entry of this.trackAnalyses.values()) if (entry?.bands) withBands++;
    if (withBands > 36) {
      for (const [id, entry] of this.trackAnalyses) {
        if (withBands <= 36) break;
        if (entry?.bands && !keep.has(id)) {
          this.trackAnalyses.set(id, { ...entry, bands: null });
          withBands--;
        }
      }
    }

    if (persist) putCachedAnalysis(track.id, refinedMerged).catch(() => {});
    if (refinedMerged.grid?.bpm > 0 || refinedMerged.key) {
      if (refinedMerged.grid?.bpm > 0) this.liveGridCache.set(track.id, refinedMerged.grid);
      mixmemory.learn(track.id, {
        grid: refinedMerged.grid,
        drumsIn: refinedMerged.drumsIn,
        outroStart: refinedMerged.outroStart,
        beatToEnd: refinedMerged.beatToEnd,
        key: refinedMerged.key ? { key: { tonic: refinedMerged.key.tonic, mode: refinedMerged.key.mode }, confidence: refinedMerged.key.confidence } : undefined
      }, tempoOptions(track));
      this.mixFeatureCache.delete(track.id);
      if (refinedMerged.grid?.bpm > 0 && this.prepared?.track?.id === track.id && this.prepared.preroll) {
        this.prepared.preroll.grid = refinedMerged.grid;
      }
      if (track.id === this.current?.id) {
        this.updateSmartMasterBpm({ apply: false });
        this.syncMasterBpm({ smooth: true, preferCalm: normalizeMasterBpmSetting(settings.beatmatchMasterBpm) === 'smart' });
      }
    }
    if (replan && !this.fading && this.autoMix && (track.id === this.current?.id || track.id === this.prepared?.track?.id)) {
      this.mixPlan = null;
      if (track.id === this.current?.id) this.ensureSmartNextReady();
      else if (settings.djSmartMatch === true) this.applySmartMatch();
      this.checkCrossfade();
    } else if (replan && !this.fading && this.autoMix && settings.djSmartMatch === true && this.beatmatchActive()) {
      this.applySmartMatch();
    }
    this.emit('automix');
    return refinedMerged;
  }

  /**
   * Fast offline audio analysis (3-band waveform, Peak/RMS, multi-window BPM + Essentia.js WASM + Camelot key,
   * and drop/bass-return detection) backed by IndexedDB cache and dedicated Web Workers.
   */
  analyzeTrack(track, stream, { full = true } = {}) {
    if (!track || !stream || stream.drm || stream.snipped) return Promise.resolve(null);
    const existing = this.trackAnalyses.get(track.id);
    if (existing?.bands?.low?.length && (existing.full || !full)) return Promise.resolve(existing);
    const existingJob = this.analysisJobs.get(track.id);
    if (existingJob) {
      if (!full || existingJob._full) return existingJob;
      // Do not swallow a full-track request behind a 55 s quick-scan: chain the full upgrade immediately after
      const upgraded = existingJob.then(() => {
        const cur = this.trackAnalyses.get(track.id);
        if (cur?.full) return cur;
        return this.analyzeTrack(track, stream, { full: true });
      });
      upgraded._full = true;
      return upgraded;
    }
    if (!this.normalizer?.ctx) this.normalizer?.init?.();
    const ctx = this.normalizer?.ctx;
    if (!ctx || typeof ctx.decodeAudioData !== 'function') return Promise.resolve(null);

    const job = (async () => {
      const cached = await getCachedAnalysis(track.id).catch(() => null);
      if (cached && (cached.full || !full)) {
        return this.ingestAnalysis(track, cached, { persist: false, replan: true });
      }
      const profile = await analyzeStream(stream, track, { ctx, full });
      if (!profile) return null;
      return this.ingestAnalysis(track, profile, { persist: true, replan: true });
    })().catch(() => null).finally(() => {
      if (this.analysisJobs.get(track.id) === job) this.analysisJobs.delete(track.id);
    });
    job._full = !!full;
    this.analysisJobs.set(track.id, job);
    return job;
  }

  /** Rich BPM + key + structure feature vector for Smart Match scoring (real PCM / live / memory / explicit title only, NEVER 5 Hz waveform). */
  smartFeatures(track) {
    if (!track) return null;
    const base = this.mixFeatures(track) || { id: track.id };
    const analysis = this.trackAnalyses.get(track.id);
    const liveGrid = this.liveGridCache.get(track.id);
    const bpm = this.realBpmOf(track);
    const key = this.keyOf(track) || base.key || null;
    const bpmConfidence = analysis?.grid?.bpm ? Math.max(0.85, analysis.confidence || 0.85) :
      liveGrid?.bpm ? Math.max(0.75, liveGrid.confidence || 0.75) :
        bpm ? Math.max(0.55, base.bpmConfidence || 0.6) : 0;
    return { ...base, id: track.id, bpm, bpmConfidence, key };
  }

  /** Score how cleanly `track` mixes after `against` (default current track): returns { score, ok, stretchPct, keyRel, label }. */
  smartMatchScore(track, against = this.current) {
    if (!track || !against) return null;
    const a = this.smartFeatures(against);
    const b = this.smartFeatures(track);
    if (!a?.bpm || !b?.bpm) return null;
    const analysisB = this.trackAnalyses.get(track.id);
    const c = cues.getCues(track.id);
    return scoreSmartMatch(a, b, {
      maxStretch: normalizeBridgeStretch(settings.beatmatchMaxStretch),
      hasDrop: !!(c?.dropIn != null || analysisB?.firstDrop != null),
      analyzed: !!(analysisB?.grid?.bpm || this.liveGridCache.has(track.id)),
      history: mixpairs.history()
    });
  }

  /** Record a played track ID in the recent-play ring buffer so Smart Match avoids short ping-pong repeats. */
  noteRecentTrack(track) {
    const id = track?.id;
    if (id == null) return;
    const idx = this.recentSmartIds.indexOf(id);
    if (idx !== -1) this.recentSmartIds.splice(idx, 1);
    this.recentSmartIds.push(id);
    if (this.recentSmartIds.length > 20) this.recentSmartIds.shift();
  }

  /**
   * Smart Match (continuous Auto-DJ mode): looks across the ENTIRE upcoming queue (e.g. all 823 Likes) and
   * automatically promotes the best BPM + Camelot-key match into `queue[index + 1]` well before the transition
   * (while respecting the final 18 s pre-cue window and any manual `playNext` override).
   */
  applySmartMatch({ force = false } = {}) {
    if (settings.djSmartMatch !== true || !this.current || this.fading) return false;
    if (this.index < 0 || this.queue.length <= this.index + 2) return false;
    const curNext = this.queue[this.index + 1];
    if (!force && this.pinnedNextId != null && curNext?.id === this.pinnedNextId) return false;
    // Lock the lined-up track once we approach the 15 s pre-cue countdown so the deck never swaps last-second
    const rate = this.audio?.playbackRate || 1;
    const mixIn = this.mixAt?.loadId === this.loadId && this.audio ? (this.mixAt.at - this.audio.currentTime) / rate : null;
    if (!force && mixIn != null && mixIn <= PRECUE_LEAD_SEC + 3) return false;

    const currentFeat = this.smartFeatures(this.current);
    if (!currentFeat?.bpm) return false;
    // Always search the ENTIRE upcoming queue (both Shuffle ON and OFF!): tracks beyond index + 30 are included
    // only when they already have a real BPM so scanning 800+ cached tracks stays O(N) (< 0.3 ms).
    const recent = new Set(this.recentSmartIds);
    const candidates = [];
    for (let idx = this.index + 1; idx < this.queue.length; idx++) {
      const t = this.queue[idx];
      if (!t || t.id === this.current.id) continue;
      const analysis = this.trackAnalyses.get(t.id);
      const feat = this.smartFeatures(t);
      if (idx > this.index + 30 && !(feat?.bpm > 0)) continue;
      const c = cues.getCues(t.id);
      let farPenalty = 0;
      if (recent.has(t.id)) farPenalty += 25;
      else if (!this.shuffle && idx > this.index + 25) farPenalty += 2;
      candidates.push({
        idx,
        track: t,
        feat,
        farPenalty,
        hasDrop: !!(c?.dropIn != null || analysis?.firstDrop != null),
        analyzed: !!(analysis?.grid?.bpm || this.liveGridCache.has(t.id))
      });
    }
    if (candidates.length < 2) return false;

    const pick = pickBestSmartCandidate(currentFeat, candidates, {
      maxStretch: normalizeBridgeStretch(settings.beatmatchMaxStretch),
      history: mixpairs.history(),
      minGain: force ? 2 : 3
    });
    if (!pick.shouldPromote || !pick.best) return false;

    const bestIdx = pick.best.idx;
    const [chosen] = this.queue.splice(bestIdx, 1);
    this.queue.splice(this.index + 1, 0, chosen);
    this.smartPromotedId = chosen?.id ?? null;
    this.queueRev++;
    if (this.prepared && this.prepared.loadId === this.loadId && this.prepared.track !== chosen) {
      this.dropPreroll(this.prepared);
      this.prepared = null;
    }
    this.mixPlan = null;
    const bpmTxt = pick.best.feat?.bpm ? ` · ${Math.round(pick.best.feat.bpm)} BPM` : '';
    const keyTxt = pick.best.match.keyRel?.to ? ` · ${pick.best.match.keyRel.to}` : '';
    this.logMix('plan', `Smart Match : ${quote(chosen)} placé en suivant (${pick.best.match.score}%${bpmTxt}${keyTxt})`);
    this.updateSmartMasterBpm({ apply: true });
    this.emit('queue');
    this.emit('automix');
    if (this.autoMix && !this.fading) this.prepareNext();
    return true;
  }

  /**
   * Continuous Smart Match guarantee: synchronously verifies `queue[index + 1]`, ALWAYS hydrates any uncached
   * queue tracks from IndexedDB (< 15 ms, zero network) + pulls the full collection if still on page 1,
   * and promotes the best BPM/key match before the 18 s pre-cue lock window!
   */
  ensureSmartNextReady({ force = false } = {}) {
    if (settings.djSmartMatch !== true || !this.current || this.fading || this.index < 0) return false;
    const curNext = this.queue[this.index + 1];
    if (!force && curNext && this.pinnedNextId != null && curNext.id === this.pinnedNextId) return false;
    const rate = this.audio?.playbackRate || 1;
    const mixIn = this.mixAt?.loadId === this.loadId && this.audio ? (this.mixAt.at - this.audio.currentTime) / rate : null;
    if (!force && mixIn != null && mixIn <= PRECUE_LEAD_SEC + 3) return false;

    const promotedNow = this.applySmartMatch({ force });
    const expectedLoad = this.loadId;
    const ctx = this.context || this.restoredContext;
    const needsFullList = !!(ctx && (ctx.loadAll || ctx.href) && this.queue.length < 60 && !this.fullLoadPromise);
    const missingIds = [];
    for (let i = this.index + 1; i < this.queue.length; i++) {
      const t = this.queue[i];
      if (t && !this.trackAnalyses.has(t.id)) missingIds.push(t.id);
    }
    const nextNow = this.queue[this.index + 1];
    const scoreNow = nextNow ? this.smartMatchScore(nextNow) : null;
    const remainingCount = Math.max(0, this.queue.length - this.index - 1);
    const lowPoolBadMatch = remainingCount <= 1 && this.repeat !== 'all' && settings.autoplayRelated && (!scoreNow || !scoreNow.ok);
    if (!needsFullList && !missingIds.length && !lowPoolBadMatch) return promotedNow;

    (async () => {
      if (needsFullList) {
        await this.ensureFullCollectionLoaded({ silent: true }).catch(() => {});
      }
      if (this.loadId !== expectedLoad || this.fading || settings.djSmartMatch !== true) return;
      if (lowPoolBadMatch) {
        await this.appendRelated().catch(() => false);
      }
      if (this.loadId !== expectedLoad || this.fading || settings.djSmartMatch !== true) return;
      const toHydrate = [];
      for (let i = this.index + 1; i < this.queue.length; i++) {
        const t = this.queue[i];
        if (t && !this.trackAnalyses.has(t.id)) toHydrate.push(t.id);
      }
      if (toHydrate.length) {
        const cachedMap = await getCachedAnalyses(toHydrate).catch(() => new Map());
        if (this.loadId !== expectedLoad || this.fading || settings.djSmartMatch !== true) return;
        for (let i = this.index + 1; i < this.queue.length; i++) {
          const t = this.queue[i];
          const prof = t ? cachedMap.get(t.id) : null;
          if (prof && !this.trackAnalyses.has(t.id)) {
            this.ingestAnalysis(t, prof, { persist: false, replan: false });
          }
        }
      }
      if (this.loadId !== expectedLoad || this.fading || settings.djSmartMatch !== true) return;
      this.applySmartMatch({ force });
      this.updateSmartMasterBpm({ apply: true });
    })().catch(() => {});
    return promotedNow;
  }

  /** Cancel an in-progress "Organiser la playlist (Smart Match)" job cleanly. */
  cancelSmartOrganize() {
    this.smartOrganize.token++;
    if (this.smartOrganize.active) {
      this.smartOrganize.active = false;
      this.emit('automix');
    }
  }

  /**
   * Load EVERY remaining page of the active SoundCloud collection (e.g. all 823 Likes, full playlist, etc.)
   * into `this.queue` — works whether Shuffle is ON or OFF, and whether playback came from a partial shelf
   * (20 tracks) or a restored session!
   */
  async ensureFullCollectionLoaded({ silent = false } = {}) {
    let context = this.context || this.restoredContext;
    if (!context) return { loaded: this.queue.length, added: 0 };
    if (!context.loadAll && context.href) {
      const rebuilt = api.loadAllFor(context.href, async () => store.me || await api.me());
      if (rebuilt) {
        context = { ...context, loadAll: rebuilt };
        this.context = context;
      }
    }
    if (!context.loadAll) return { loaded: this.queue.length, added: 0 };
    if (this.fullLoadPromise && this.fullLoadContext === context) return this.fullLoadPromise;
    const epoch = this.queueEpoch;
    if (this.restoredContext === context) this.restoredContext = null;
    this.fullLoadContext = context;
    this.fullLoadPromise = (async () => {
      let all;
      try {
        all = await context.loadAll();
      } catch {
        return { loaded: this.queue.length, added: 0 };
      } finally {
        if (this.fullLoadContext === context) { this.fullLoadContext = null; this.fullLoadPromise = null; }
      }
      if (this.queueEpoch !== epoch || !Array.isArray(all) || !all.length) {
        return { loaded: this.queue.length, added: 0 };
      }
      const tracks = all.filter(t => t && t.kind !== 'playlist' && !this.dropped.has(t.id));
      const have = new Set(this.queue.map(t => t.id));
      const missing = tracks.filter(t => !have.has(t.id));
      if (!missing.length) return { loaded: this.queue.length, added: 0 };
      this.original = this.wholeList(tracks);
      const tail = this.shuffle ? randomOrder(missing) : missing;
      this.queue = [...this.queue, ...tail];
      this.queueRev++;
      this.emit('queue');
      this.emit('automix');
      if (!silent) toast(`${this.queue.length} morceaux chargés depuis ${context.label || 'la playlist'}`);
      return { loaded: this.queue.length, added: missing.length };
    })();
    return this.fullLoadPromise;
  }

  /**
   * "Organiser la playlist (Smart Match)":
   *  0. Loads the ENTIRE SoundCloud collection (e.g. all 823 Likes) if only the first page was loaded!
   *  1. Hydrates cached Essentia/PCM analyses from IndexedDB across the entire queue in < 30 ms.
   *  2. Analyzes uncached upcoming tracks in parallel (3 workers, Essentia WASM BPM + Camelot key + drops),
   *     re-sorting the ENTIRE queue progressively every 4 tracks (stoppable & resumable via IndexedDB cache!).
   *  3. Solves the optimal continuous DJ set order (`planSmartPlaylistOrder`):
   *     - When Shuffle is ON: ignores original order completely to maximize transition quality!
   *     - When Shuffle is OFF: maximizes transition quality while loosely respecting original playlist progression.
   *  4. Updates `queue[index + 1 ..]` atomically, adapts Smart Master BPM (calm-time only), and prepares the new next track.
   */
  async organizePlaylistSmartMatch({ maxTracks = Infinity, maxNewScans = 80, paceMs = 750 } = {}) {
    if (!this.current || this.index < 0) return false;
    if (!this.normalizer?.ctx) this.normalizer?.init?.();
    const token = ++this.smartOrganize.token;
    this.smartOrganize = { active: true, loadingList: true, done: 0, total: Math.max(0, this.queue.length - this.index - 1), token, organizedMode: null };
    this.emit('automix');

    // 0) Always pull the full SoundCloud collection first (so 823 Likes aren't stuck at 21 tracks!)
    try {
      await this.ensureFullCollectionLoaded({ silent: false });
    } catch { /* proceed with whatever is already queued */ }
    if (token !== this.smartOrganize.token) return false;

    const cap = Number.isFinite(maxTracks) ? Math.max(2, maxTracks) : this.queue.length;
    const upcoming = this.queue.slice(this.index + 1, this.index + 1 + cap).filter(Boolean);
    if (upcoming.length < 2) {
      this.smartOrganize.active = false;
      this.smartOrganize.loadingList = false;
      this.emit('automix');
      toast('Ajoutez au moins 2 morceaux suivants pour organiser la playlist');
      return false;
    }
    this.smartOrganize = { active: true, loadingList: false, done: 0, total: upcoming.length, token, organizedMode: null };
    this.emit('automix');

    const applyOrderNow = (final = false) => {
      if (token !== this.smartOrganize.token || this.fading) return null;
      const startIdx = this.index + 1;
      const tail = this.queue.slice(startIdx);
      if (tail.length < 2) return null;
      // Don't swap the track immediately lined up if we're already inside the final 18 s pre-cue window
      const rate = this.audio?.playbackRate || 1;
      const mixIn = this.mixAt?.loadId === this.loadId && this.audio ? (this.mixAt.at - this.audio.currentTime) / rate : null;
      const lockFirst = !final && mixIn != null && mixIn <= PRECUE_LEAD_SEC + 3;
      const sliceStart = lockFirst ? startIdx + 1 : startIdx;
      const anchorTrack = lockFirst ? this.queue[startIdx] : this.current;
      const anchorFeat = this.smartFeatures(anchorTrack);
      const pool = this.queue.slice(sliceStart);
      if (pool.length < 2) return null;

      const items = pool.map(t => {
        const analysis = this.trackAnalyses.get(t.id);
        const c = cues.getCues(t.id);
        return {
          track: t,
          feat: this.smartFeatures(t),
          hasDrop: !!(c?.dropIn != null || analysis?.firstDrop != null),
          analyzed: !!(analysis?.grid?.bpm || this.liveGridCache.has(t.id))
        };
      });
      const plan = planSmartPlaylistOrder(anchorFeat, items, {
        shuffle: !!this.shuffle,
        maxStretch: normalizeBridgeStretch(settings.beatmatchMaxStretch),
        history: mixpairs.history()
      });
      if (!plan.ordered.length) return plan;

      const reordered = plan.ordered.map(x => x.track);
      const beforeNextId = this.queue[this.index + 1]?.id;
      this.queue.splice(sliceStart, pool.length, ...reordered);
      this.queueRev++;
      if (plan.smartMasterBpm) {
        this.smartMasterBpm = plan.smartMasterBpm;
        if (normalizeMasterBpmSetting(settings.beatmatchMasterBpm) === 'smart') {
          this.syncMasterBpm({ smooth: true, preferCalm: true });
        }
      }
      if (this.queue[this.index + 1]?.id !== beforeNextId) {
        if (this.prepared && this.prepared.loadId === this.loadId) {
          this.dropPreroll(this.prepared);
          this.prepared = null;
        }
        this.mixPlan = null;
        if (this.autoMix && !this.fading) this.prepareNext();
      }
      this.emit('queue');
      this.emit('automix');
      return plan;
    };

    try {
      // 1) Instant batch hydration from IndexedDB cache
      const allIds = [this.current.id, ...upcoming.map(t => t.id)];
      const cachedMap = await getCachedAnalyses(allIds).catch(() => new Map());
      if (token !== this.smartOrganize.token) return false;
      for (const t of [this.current, ...upcoming]) {
        const prof = cachedMap.get(t.id);
        if (prof && !this.trackAnalyses.has(t.id)) {
          this.ingestAnalysis(t, prof, { persist: false, replan: false });
        }
      }

      // 2) Determine which tracks still need real PCM + Essentia analysis
      const needScan = [];
      for (const t of upcoming) {
        if (this.realBpmOf(t) > 0 && this.trackAnalyses.has(t.id)) {
          this.smartOrganize.done++;
        } else {
          needScan.push(t);
        }
      }
      if (this.smartOrganize.done >= 2) applyOrderNow(false);
      this.emit('automix');

      // Ensure current track itself has real analysis if missing
      if (this.current && !this.trackAnalyses.has(this.current.id) && !this.analysisJobs.has(this.current.id) &&
          Date.now() >= (this.apiRateLimitedUntil || 0)) {
        try {
          const curStream = await this.streamOf(this.current, { forScan: true });
          if (token === this.smartOrganize.token && curStream && !curStream.drm && !curStream.snipped) {
            await this.analyzeTrack(this.current, curStream, { full: true });
          }
        } catch (err) {
          if (this.isRateLimitError(err)) this.noteRateLimit();
        }
      }

      // 3) Gentle paced scan of uncached tracks (capped at maxNewScans per click, 2 workers, polite delay)
      //    so SoundCloud api-v2 NEVER triggers HTTP 429 Too Many Requests! Already-cached tracks cost 0 API calls.
      const scanCap = Number.isFinite(maxNewScans) ? Math.max(0, maxNewScans) : needScan.length;
      const toScan = Date.now() < (this.apiRateLimitedUntil || 0) ? [] : needScan.slice(0, scanCap);
      const remainingUncached = Math.max(0, needScan.length - toScan.length);
      this.smartOrganize.total = this.smartOrganize.done + toScan.length;
      this.emit('automix');

      let cursor = 0;
      let sinceReorder = 0;
      let rateLimited = Date.now() < (this.apiRateLimitedUntil || 0) && needScan.length > 0;
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const concurrency = Math.min(2, toScan.length);
      const workers = Array.from({ length: concurrency }, async () => {
        while (cursor < toScan.length && !rateLimited) {
          if (token !== this.smartOrganize.token) return;
          const t = toScan[cursor++];
          try {
            if (!this.trackAnalyses.has(t.id)) {
              const stream = await this.streamOf(t, { forScan: true });
              if (token !== this.smartOrganize.token) return;
              if (stream && !stream.drm && !stream.snipped) {
                await this.analyzeTrack(t, stream, { full: false });
              }
            }
          } catch (err) {
            if (this.isRateLimitError(err)) {
              rateLimited = true;
              this.noteRateLimit(180000);
              return;
            }
          }
          if (token !== this.smartOrganize.token || rateLimited) return;
          this.smartOrganize.done = Math.min(this.smartOrganize.total, this.smartOrganize.done + 1);
          sinceReorder++;
          if (sinceReorder >= 4) {
            sinceReorder = 0;
            applyOrderNow(false);
          } else {
            this.emit('automix');
          }
          if (paceMs > 0 && cursor < toScan.length && !rateLimited) await sleep(paceMs);
        }
      });
      await Promise.all(workers);
      if (token !== this.smartOrganize.token) return false;

      const finalPlan = applyOrderNow(true);
      this.smartOrganize.active = false;
      this.smartOrganize.organizedMode = this.shuffle ? 'free' : 'loose';
      this.smartPromotedId = this.queue[this.index + 1]?.id ?? null;
      this.emit('automix');
      const scoreTxt = finalPlan?.avgScore != null ? ` (compatibilité moyenne ${finalPlan.avgScore}%)` : '';
      const modeTxt = this.shuffle ? 'ordre libre' : 'ordre souple';
      if (rateLimited) {
        const msg = `Limite SoundCloud (429) — pause du scan (${this.smartOrganize.done}/${upcoming.length} en cache, reprise possible dans qqs min)`;
        this.logMix('plan', msg);
        toast(msg, 'error');
      } else if (remainingUncached > 0) {
        const msg = `Playlist organisée (${this.smartOrganize.done}/${upcoming.length} en cache${scoreTxt} — reclique Organiser plus tard pour scanner la suite)`;
        this.logMix('plan', msg);
        toast(msg);
      } else {
        this.logMix('plan', `Playlist organisée par Smart Match (${modeTxt})${scoreTxt}`);
        toast(`Playlist organisée Smart Match${scoreTxt}`);
      }
      return true;
    } catch {
      if (token === this.smartOrganize.token) {
        this.smartOrganize.active = false;
        this.emit('automix');
      }
      return false;
    }
  }

  /** Background-scan upcoming queued tracks: hydrates IndexedDB across the ENTIRE queue (< 30 ms), then scans uncached tracks. */
  scanUpcomingQueue() {
    if (!this.autoMix || !this.normalizer?.ctx || typeof this.normalizer.ctx.decodeAudioData !== 'function') return;
    const token = ++this.queueScanToken;
    const smart = settings.djSmartMatch === true;
    const startIdx = smart ? this.index + 1 : this.index + 2;
    const allRemaining = this.queue.slice(startIdx).filter(Boolean);
    const scanTargets = allRemaining.slice(0, smart ? 28 : 4);
    if (!allRemaining.length) return;
    (async () => {
      // First hydrate ALL cached Essentia analyses from IndexedDB across the entire queue (e.g. 823 Likes in < 30 ms!)
      const cachedMap = await getCachedAnalyses(allRemaining.map(t => t.id)).catch(() => new Map());
      if (token !== this.queueScanToken || !this.autoMix) return;
      let hydrated = 0;
      for (const t of allRemaining) {
        const prof = cachedMap.get(t.id);
        if (prof && !this.trackAnalyses.has(t.id)) {
          this.ingestAnalysis(t, prof, { persist: false, replan: false });
          hydrated++;
        }
      }
      if (smart) {
        this.applySmartMatch();
        if (hydrated) this.updateSmartMasterBpm({ apply: true });
      }
      // Pause background network scanning while rate-limited or while Organiser is already running
      if (Date.now() < (this.apiRateLimitedUntil || 0) || this.smartOrganize?.active) {
        if (smart) this.applySmartMatch();
        return;
      }
      const maxAnalyze = smart ? 6 : 2;
      const pending = scanTargets.filter(t => {
        if (this.trackAnalyses.has(t.id) || this.analysisJobs.has(t.id)) return false;
        const mem = mixmemory.get(t.id, tempoOptions(t));
        return !(mem?.bpm > 0 && mem.confidence >= 0.4);
      }).slice(0, maxAnalyze);
      if (!pending.length) {
        if (smart) this.applySmartMatch();
        return;
      }
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      for (let i = 0; i < pending.length; i++) {
        if (token !== this.queueScanToken || !this.autoMix || this.smartOrganize?.active) return;
        if (Date.now() < (this.apiRateLimitedUntil || 0)) return;
        const t = pending[i];
        if (!t || this.trackAnalyses.has(t.id) || this.analysisJobs.has(t.id)) continue;
        try {
          const stream = await this.streamOf(t, { forScan: true });
          if (token !== this.queueScanToken || !this.autoMix) return;
          if (stream && !stream.drm && !stream.snipped) {
            await this.analyzeTrack(t, stream, { full: false });
            if (smart && token === this.queueScanToken && this.autoMix) {
              this.applySmartMatch();
              this.updateSmartMasterBpm({ apply: true });
            }
          }
        } catch (err) {
          if (this.isRateLimitError(err)) {
            this.noteRateLimit(180000);
            return;
          }
        }
        if (i + 1 < pending.length) await sleep(1200);
      }
    })().catch(() => {});
  }

  /** Optional Seamless DJ mode: skip a queued next track whose BPM/beat cannot be analyzed at all. */
  skipUnanalyzableNext(prep) {
    if (!prep || this.prepared !== prep || this.fading || prep.wrap) return false;
    if (settings.beatmatchSkipNoBeat !== true || !this.beatmatchActive()) return false;
    if (this.consecutiveSkips >= 5 || this.index + 2 >= this.queue.length) return false;
    const nextIdx = this.index + 1;
    if (this.queue[nextIdx] !== prep.track) return false;
    this.consecutiveSkips++;
    const skipped = prep.track;
    this.queue.splice(nextIdx, 1);
    this.queueRev++;
    this.dropPreroll(prep);
    this.prepared = null;
    this.logMix('plan', `Skipped ${quote(skipped)} (no analyzable BPM)`);
    this.emit('queue');
    this.prepareNext();
    return true;
  }

  /** Work out what next() would play, without moving there yet, and resolve its stream */
  async prepareNext() {
    const prep = { loadId: this.loadId, from: this.index, track: null, stream: null, failed: false, wrap: false, order: null, auto: this.autoMix, preroll: null };
    this.prepared = prep;
    try {
      if (settings.djSmartMatch === true && this.beatmatchActive() && !this.fading) {
        this.applySmartMatch();
      }
      if (this.index < this.queue.length - 1) {
        // When Smart Match is active on the very last queued track and it doesn't match BPM, proactively
        // pull related tracks via Autoplay (if enabled) so we never force a 10+ BPM jump at the end of a short list!
        const lastTrackOnly = this.index === this.queue.length - 2;
        if (lastTrackOnly && settings.djSmartMatch === true && this.beatmatchActive() && settings.autoplayRelated && this.repeat !== 'all' && this.current) {
          const sc = this.smartMatchScore(this.queue[this.index + 1]);
          if (sc && !sc.ok) {
            const added = await this.appendRelated();
            if (prep.loadId !== this.loadId || this.index !== prep.from) return;
            if (added) this.applySmartMatch({ force: true });
          }
        }
        prep.track = this.queue[this.index + 1];
      } else if (this.repeat === 'all') {
        prep.wrap = true;
        prep.order = this.shuffle ? this.wrapOrder() : null;
        prep.track = (prep.order || this.queue)[0];
      } else if (settings.autoplayRelated && this.current) {
        const added = await this.appendRelated();
        if (prep.loadId !== this.loadId || this.index !== prep.from) return;
        if (added && settings.djSmartMatch === true && this.beatmatchActive()) {
          this.applySmartMatch({ force: true });
        }
        prep.track = added ? this.queue[this.index + 1] : null;
      }
      if (!prep.track) { prep.failed = true; return; }
      const wave = prep.auto ? this.guessFromWaveform(prep.track) : null;
      const stream = await this.streamOf(prep.track);
      if (wave) {
        let timer;
        await Promise.race([wave, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
        clearTimeout(timer);
      }
      if (this.prepared !== prep) return;
      prep.stream = stream;
      if (prep.auto) {
        if (!stream.drm && !stream.snipped) this.analyzeTrack(prep.track, stream, { full: true });
        this.preroll(prep);
        if (this.beatmatchActive()) this.scanUpcomingQueue();
        // A slow waveform must still start analysis when it arrives after stream resolution.
        wave?.then(() => {
          if (this.prepared === prep && !prep.preroll) this.preroll(prep);
        });
      }
    } catch (e) {
      prep.failed = true; // the normal end-of-song path will deal with it
    }
  }

  /** Bring the next song in on the idle deck while the current one fades out */
  startCrossfade() {
    const prep = this.prepared;
    if (this.fading || !prep?.stream) return;
    this.mixNowPending = null;
    this.prepared = null;
    // the queue may have been edited since we looked ahead; if so, look again
    const valid = prep.wrap
      ? this.repeat === 'all' && (this.index === this.queue.length - 1 ||
        // a drop-cut retry rebuilt against a queue that grew: it starts from the restored song, not the last one
        (prep.dropFailed && prep.order && this.index === prep.from && prep.order[0] === prep.track && prep.order.includes(this.current) &&
          // the queue and shuffle mode must be exactly what the retry order was built from
          prep.shuffleMode === this.shuffleMode && prep.queueSnap?.length === this.queue.length && prep.queueSnap.every((t, i) => t === this.queue[i])))
      : this.queue[this.index + 1] === prep.track && this.index === prep.from;
    if (!valid) { this.dropPreroll(prep); return; }

    const norm = this.normalizer;
    const outgoing = this.deck;
    const incoming = this.decks[1 - this.active];
    if (!norm.addDeck(incoming.audio)) { this.noCrossfade = true; return; }
    const audio = outgoing.audio;
    const rate = audio.playbackRate || 1;
    const left = (audio.duration - audio.currentTime) / rate;
    // where the next song comes in and how long the overlap lasts (0 = a clean cut)
    const transition = cues.transitionFor(this.current.id, prep.track.id, this.crossfadeSeconds());
    const plan = prep.auto && !transition.custom && this.mixPlan && this.mixPlan.loadId === this.loadId ? this.mixPlan : null;
    // a longer blend that does not qualify any more: the usual plan stands in whole (checkCrossfade has usually settled this earlier;
    // launching late, the span and the next song's start position still agree with each other)
    if (plan?.long) this.revalidateLong(plan, { audio, prep });
    const wantsDrop = prep.auto && this.dropWanted(transition);
    const plannedGrid = wantsDrop || this.labActive() ? this.mixPlan?.grid || this.outgoingGrid(audio, audio.duration) : null; // Lab cuts count bars on it too
    const liveGrid = prep.auto && plannedGrid ? this.beats.grid(audio, 20, plannedGrid.bpm) : null;
    const dropGrid = liveGrid?.confidence >= 0.25 && Math.abs(liveGrid.period / plannedGrid.period - 1) < 0.02 ?
      { ...liveGrid, downbeat: liveGrid.offset + Math.round(((plannedGrid.downbeat ?? plannedGrid.offset) - liveGrid.offset) / liveGrid.period) * liveGrid.period } : plannedGrid;
    const selected = prep.auto ? this.selectMixStyle(prep, transition, dropGrid) : { style: 'blend' };
    const dropcut = selected.style === 'dropcut';
    const fade = plan ? plan.span / rate : transition.fade;
    if (!dropcut && prep.selected?.style === 'dropcut') {
      const blendAt = transition.out != null && transition.out < audio.duration - 0.25 && audio.currentTime <= transition.out + 3 ?
        transition.out : plan?.at ?? audio.duration - (fade ? fade * rate : 0.2);
      if (blendAt > audio.currentTime) {
        // Readiness can change between planning and launch. Keep the original blend timing.
        prep.selected = selected;
        this.prepared = prep;
        return;
      }
    }
    let seconds = dropcut ? (selected.window.cut - audio.currentTime) / rate : fade ? Math.max(0.5, Math.min(fade, left)) : 0.1;
    // Auto mix: the next song is already loaded on the idle deck; line its beats up with this one's
    const pre = prep.preroll && prep.preroll.deck === incoming && incoming.track === prep.track ? prep.preroll : null;
    if (!dropcut && pre && (pre.candidate || pre.drop)) pre.startAt = plan ? this.autoStartAt(prep.track, transition.in || 0) : Math.max(0, transition.in || 0);
    // a double drop: the incoming song starts a build before its drop, which then lands on the outgoing song's drop
    const dd = selected.doubleDrop && plan?.doubleDrop?.trackId === prep.track.id ? plan.doubleDrop : null;
    let startAt = dd ? dd.startAt : dropcut ? selected.drop.time - seconds * rate * selected.match.ratio :
      pre ? pre.startAt : plan ? this.autoStartAt(prep.track, transition.in || 0) : Math.max(0, transition.in || 0);
    let choice = plan ? plan.choice : dropcut ? mixlearn.choose(mixlearn.bucketFor(selected.match.gridOut.bpm, this.mixFamily(this.current))) : null;
    let match = null;
    if (pre) this.endPreroll(pre);
    if (prep.auto && !dropcut && (pre || selected.beatmatch)) {
      // Prefer full-track multi-window PCM consensus (`trackAnalyses`) over short intro/outro guesses so
      // both decks lock to the exact same true BPM (never off by 2-4 BPM from an outro breakdown reading!).
      const analysisOut = this.trackAnalyses.get(this.current.id);
      const analysisIn = this.trackAnalyses.get(prep.track.id);
      const planned = this.mixPlan && this.mixPlan.loadId === this.loadId ? this.mixPlan.grid : null;
      const known = this.structureOf(this.current.id).grid;
      const fresh = this.beats.grid(audio, 20, (analysisOut?.grid || planned || known || {}).bpm || null);
      const steady = analysisOut?.grid || planned || known || this.beats.grid(audio, 20, null, 12);
      // Only let `fresh` refine phase/offset when its BPM agrees tightly (< 0.5%) with the full-track consensus!
      let gridOut = analysisOut?.grid
        ? (fresh && Math.abs(fresh.bpm / analysisOut.grid.bpm - 1) < 0.005 ? { ...fresh, bpm: analysisOut.grid.bpm, period: analysisOut.grid.period } : analysisOut.grid)
        : (fresh && (!steady || Math.abs(fresh.bpm / steady.bpm - 1) < 0.015) ? fresh : steady);
      let gridIn = analysisIn?.grid || pre?.grid || this.structureOf(prep.track.id).grid;
      // known downbeats put the bar lines on these beat grids too, so the songs meet bar 1 to bar 1 (alignedStart)
      gridOut = this.withBars(gridOut, analysisOut?.grid || planned || known);
      gridIn = this.withBars(gridIn, analysisIn?.grid || this.structureOf(prep.track.id).grid);
      // Locally refine both beatgrid offsets directly onto the actual 100 Hz kick attacks in the transition zone
      // so kicks start superposed to < 5 ms even if a track drifted slightly over 4-5 minutes!
      if (gridOut && analysisOut?.bands?.low?.length) {
        gridOut = refineGridOffsetToKicks(gridOut, analysisOut.bands, { centerSec: audio.currentTime + Math.min(14, seconds * 0.5), spanSec: 36, signal: djTuning.kickSignal });
      }
      if (gridIn && analysisIn?.bands?.low?.length) {
        gridIn = refineGridOffsetToKicks(gridIn, analysisIn.bands, { centerSec: startAt + Math.min(16, seconds * 0.5), spanSec: 36, signal: djTuning.kickSignal });
      }
      // Normalize half-time cached grids (e.g. 91.4 BPM Tekno cached under old 180 BPM ceiling) onto the
      // true fast-kick octave when the partner track is clearly at double-time (~180 BPM), so BeatLock
      // never wraps on a 656 ms double-kick period!
      if (gridOut?.bpm > 0 && gridIn?.bpm > 0) {
        if (gridOut.bpm < 105 && gridIn.bpm >= 145 && Math.abs(gridIn.bpm / (gridOut.bpm * 2) - 1) < 0.14) {
          gridOut = { ...gridOut, bpm: gridOut.bpm * 2, period: gridOut.period * 0.5 };
        } else if (gridIn.bpm < 105 && gridOut.bpm >= 145 && Math.abs(gridOut.bpm / (gridIn.bpm * 2) - 1) < 0.14) {
          gridIn = { ...gridIn, bpm: gridIn.bpm * 2, period: gridIn.period * 0.5 };
        }
      }
      const rawMaster = this.effectiveMasterBpm();
      const effectiveMaster = rawMaster && gridOut?.bpm >= 145 && rawMaster < 105 && Math.abs(gridOut.bpm / (rawMaster * 2) - 1) < 0.14
        ? rawMaster * 2
        : rawMaster;
      if (selected.beatmatch) {
        const bridge = planTempoBridge(gridOut, gridIn, {
          maxStretch: normalizeBridgeStretch(settings.beatmatchMaxStretch),
          dualRamp: settings.beatmatchDualRamp === true,
          masterBpm: effectiveMaster
        });
        match = bridge;
        selected.bridge = bridge;
        selected.reason = bridge ? describeBridge(bridge) : 'phrase-aligned DJ blend';
      } else if (pre) {
        match = matchTempo(gridOut, gridIn, dd ? 0.06 : choice ? choice.params.stretch : 0.08);
      }
      // the tempo only became clear now: file what this mix teaches under its real tempo range
      if (choice && mixlearn.parseBucket(choice.bucket)?.tempo === 'nobeat' && match) choice = Object.assign({}, choice, { bucket: mixlearn.rebucket(choice.bucket, match.gridOut.bpm) });
    }
    if (dropcut) match = selected.match;
    // A longer blend was planned from what was known earlier. A genre style, a drop cut or Lab DJ blend, or a real beat-match
    // that is not a close same-time one: the usual plan applies, whole (its span, the next song's start, its vocal handling).
    let longBlend = !dropcut && !selected.lab && !!plan?.long;
    if (plan?.long && (!longBlend || (selected.genre && selected.genre !== 'beatmatch') || selected.style !== 'blend' || !match?.bars || Math.abs(match.ratio - 1) > LONG_MIX_STRETCH)) {
      this.restoreUsualPlan(plan, { prep, upcoming: prep.track, why: 'the tempos did not match closely enough' });
      longBlend = false;
      if (!dropcut) {
        seconds = plan.span ? Math.max(0.5, Math.min(plan.span / rate, left)) : seconds;
        if (!dd) startAt = pre ? pre.startAt : this.autoStartAt(prep.track, transition.in || 0);
      }
    }
    if (choice?.long && !longBlend) choice = { ...choice, long: false };
    // a loop or an echo-out planned for a song with no outro: only when the next song is beat-matched and the deck can do it
    const ending = !dropcut && !selected.lab && ['loop', 'echo-out'].includes(plan?.ending?.kind) ? this.confirmEnding(plan.ending, { outgoing, match, pre }) : null;
    // a loop makes the blend longer than what is left of the song: the repeats fill the difference
    if (ending?.kind === 'loop') seconds = ending.plan.span / rate;
    // long only if the blend that really runs (after launch-time clipping) is past the usual cap
    if (longBlend && !(seconds > MAX_MIX_SECONDS + 1e-6)) longBlend = false;
    if (choice?.long && !longBlend) choice = { ...choice, long: false };
    if (choice) choice = { ...choice, style: selected.learn || selected.style };
    // thumbs on a Lab DJ transition score its recipe (lab.js) instead of training the blend settings
    if (choice && selected.lab) choice = { ...choice, lab: { recipeId: selected.lab.recipe.id } };

    const from = this.current, fromIndex = this.index, fromQueue = this.queue;
    // move to the next song exactly like next() would
    if (prep.wrap) {
      if (prep.order) this.queue = prep.order;
      this.index = 0;
    } else {
      this.index++;
    }
    const track = this.current;
    this.loadId++;
    if (!pre) this.releaseDeck(incoming);
    // Auto mix blends like a DJ and swaps the two songs' bass halfway through, over one bar (not for quick cuts)
    const bass = prep.auto && !dropcut && seconds >= 2 && ending?.kind !== 'echo-out';
    const grid = match ? match.gridOut : plan && plan.grid;
    const bar = grid ? 4 * grid.period / rate : 0;
    // clashing keys (Lab DJ blends keep their recipe): hand the bass and mids over in a shorter window, with the full EQ move
    const clashing = bass && !selected.lab && prep.auto ? this.keyClashTo(prep.track, from) : null;
    // the bass swap lasts one bar: on a longer blend that is a smaller share of the mix (a floor of 0.06 would stretch it past a bar)
    let bassWidth = (bar ? Math.min(0.25, Math.max(longBlend ? 0.025 : 0.06, bar / seconds)) : 0.2) * (clashing ? 0.6 : 1);
    // a Lab DJ blend keeps the incoming sub out until its recipe's handover point, not the middle
    const labBlend = bass && selected.style === 'blend' && selected.lab ? selected.lab : null;
    // a double drop keeps the outgoing bass through the shared bars and cuts only the incoming sub until it swaps
    const ddBlend = bass && dd ? dd : null;
    // an ordinary blend swaps the bass on a beat: a crossover of about one beat (never wider than the swap window above), snapped to a bar line in beginFade
    const beatSwap = bass && !labBlend && !ddBlend && !!bar;
    if (beatSwap) bassWidth = Math.min(bassWidth, bar / 4 / seconds * (clashing ? 0.6 : 1));

    // Seamless DJ drop-aligned bass swap & outgoing-track hold:
    //  1) Manual dropOut (on A) & manual dropIn (on B) always take priority over auto-detected drops.
    //  2) If outgoing A has a manual dropOut or a bass-cut -> bass-return (drop) coming during this blend
    //     AND incoming B has a dropIn/1st drop, align B so B's drop hits EXACTLY when A's bass cuts/returns!
    //  3) If A is past its last drop, ignore A bass-returns; bring B's lows in early if A is already bassless.
    //  4) Keep the outgoing track audible longer according to settings.beatmatchOutHold (default 'long').
    let bmBassCenter = null;
    let targetSwapInTime = null;
    let targetSwapOutTime = null;
    let manualDropPair = false;
    const bmHold = selected.beatmatch ? outHoldProfile(settings.beatmatchOutHold) : null;
    if (bass && selected.beatmatch && match && !labBlend && !ddBlend && !transition.custom) {
      const analysisA = this.trackAnalyses.get(from.id);
      const analysisB = this.trackAnalyses.get(track.id);
      const outStruct = this.structureOf(from.id);
      const manualDropOut = cues.getCues(from.id).dropOut;
      const manualDropIn = cues.getCues(track.id).dropIn;
      const dropB = manualDropIn ?? analysisB?.firstDrop ?? null;
      const manualOutInWin = manualDropOut != null && manualDropOut > audio.currentTime + 1 * rate && manualDropOut < audio.currentTime + seconds * rate * 0.92
        ? { time: manualDropOut, manual: true } : null;
      const inMixWin = d => d && d.time > audio.currentTime + 1.5 * rate && d.time < audio.currentTime + seconds * rate * 0.90;
      const plannedDropInWin = inMixWin(plan?.dropTarget) ? plan.dropTarget : null;
      const autoOutInWin = analysisA?.bassReturns?.find(inMixWin) ||
        (settings.beatmatchDropMode !== 'outro' ? (analysisA?.softDrops?.find(inMixWin) || analysisA?.phraseDrops?.find(inMixWin)) : null);
      const nextDropA = manualOutInWin || plannedDropInWin || autoOutInWin;

      if (nextDropA && dropB != null && dropB >= 1) {
        const dropOffsetSec = (nextDropA.time - audio.currentTime) / rate;
        const rawStartB = dropB - dropOffsetSec * rate * match.ratio;
        const targetStartB = Math.max(0, rawStartB);
        if (dropB - targetStartB >= 1.5) {
          startAt = targetStartB;
          targetSwapInTime = dropB;
          targetSwapOutTime = rawStartB >= 0 ? nextDropA.time : null;
          // If targetStartB was clamped to 0 (dropB is closer to start than dropOffsetSec), place the bass swap
          // where B's drop actually arrives rather than leaving it desynchronized.
          const actualSwapSec = rawStartB < 0 ? (dropB / (rate * match.ratio)) : dropOffsetSec;
          bmBassCenter = Math.max(0.15, Math.min(0.85, actualSwapSec / seconds));
          manualDropPair = !!(manualDropIn != null && nextDropA.manual && rawStartB >= 0);
          if (bar > 0) bassWidth = Math.min(bassWidth, bar / 6 / seconds);
          selected.reason = (selected.reason ? `${selected.reason} · ` : '') +
            (manualDropIn != null || nextDropA.manual ? 'manual drop-swap' : "drop-swap on B's 1st drop");
        }
      } else if (nextDropA?.manual) {
        const dropOffsetSec = (nextDropA.time - audio.currentTime) / rate;
        targetSwapOutTime = nextDropA.time;
        bmBassCenter = Math.max(0.15, Math.min(0.85, dropOffsetSec / seconds));
        if (bar > 0) bassWidth = Math.min(bassWidth, bar / 6 / seconds);
        selected.reason = (selected.reason ? `${selected.reason} · ` : '') + 'manual drop-out swap';
      } else {
        // Past A's last drop: ignore bass-return hunting; avoid a bassless gap if A already dropped its lows
        const aAlreadyBassless = outStruct?.outroStart != null && audio.currentTime >= outStruct.outroStart - 1;
        if (dropB != null && dropB >= startAt + 1.5 && dropB <= startAt + seconds * rate * match.ratio * 0.85) {
          targetSwapInTime = dropB;
          bmBassCenter = Math.max(0.18, Math.min(0.8, (dropB - startAt) / (seconds * rate * match.ratio)));
          if (bar > 0) bassWidth = Math.min(bassWidth, bar / 6 / seconds);
        } else if (manualDropIn != null && manualDropIn > seconds * rate * match.ratio * 0.5) {
          // Manual dropIn deeper in B: jump into B ahead of its manual drop so the drop lands cleanly at the swap!
          const swapTarget = Math.min(0.55, bmHold?.outStart ? bmHold.outStart * 0.72 : 0.45);
          startAt = Math.max(0, manualDropIn - swapTarget * seconds * rate * match.ratio);
          targetSwapInTime = manualDropIn;
          bmBassCenter = swapTarget;
          if (bar > 0) bassWidth = Math.min(bassWidth, bar / 6 / seconds);
          selected.reason = (selected.reason ? `${selected.reason} · ` : '') + 'manual drop-in cue';
        } else if (aAlreadyBassless) {
          bmBassCenter = 0.14;
        }
      }
    }
    const bmOutStart = bmHold ? computeOutStart(bmBassCenter ?? 0.5, seconds, bmHold) : null;
    const bmRecalls = selected.beatmatch && bass && bar > 0
      ? planBassRecalls({
        seconds,
        barSec: bar,
        bassCenter: bmBassCenter ?? 0.5,
        outStart: bmOutStart ?? 0.78,
        enabled: settings.beatmatchRecalls !== false
      })
      : [];

    const fading = this.fading = { from, to: track, outgoing, incoming, seconds, bass, bassWidth, shapeIn: null, shapeOut: null,
      inKickSamples: pre?.kickSamples || null,
      fixedBassSwap: bmBassCenter != null,
      outStartAt: audio.currentTime,
      targetSwapInTime,
      targetSwapOutTime,
      bmHold,
      barSec: bar || 0,
      bassOpts: labBlend ? { center: labBlend.center, corner: labBlend.corner, keepBoth: true } :
        ddBlend ? { center: ddBlend.center, corner: 90, keepBoth: true } :
          (bmBassCenter != null || bmOutStart != null || bmRecalls.length) ? {
            ...(bmBassCenter != null ? { bassCenter: bmBassCenter, center: bmBassCenter } : {}),
            ...(bmOutStart != null ? { outStart: bmOutStart } : {}),
            ...(bmRecalls.length ? { recalls: bmRecalls } : {})
          } : null,
      swapGrid: bmBassCenter != null ? null : (beatSwap && ending?.kind !== 'loop' ? grid : null), swapRate: rate,
      genre: selected.genre || null, filter: !!selected.filter, bridge: selected.beatmatch ? match : null,
      progress: 0, startedAt: null, timer: null, fallback: null, style: selected.style, reason: selected.reason,
      variant: ending?.kind === 'echo-out' ? 'echo-out' : null, ending, echoGrid: ending?.kind === 'echo-out' ? match.gridOut : null, looper: null,
      lab: selected.lab || null, dropcut: dropcut ? selected : null, prep, fromIndex, fromQueue };

    if (bass) {
      const baseShape = labBlend ? { dj: 1, center: labBlend.center } :
        ddBlend ? { dj: 1, center: ddBlend.center, inEnd: ddBlend.inEnd } :
          { dj: choice ? choice.params.dj : 1, ...(bmBassCenter != null ? { center: bmBassCenter } : {}) };
      fading.shapeIn = baseShape;
      fading.shapeOut = bmOutStart != null ? { ...baseShape, outStart: bmOutStart } : baseShape;
      // the mid and high EQ moves scale with the same learned DJ-blend amount as the fades (normalizer.js eqLevels); a double drop lets both songs' mids play
      fading.bassOpts = { ...fading.bassOpts, eq: clashing ? 1 : ddBlend ? 0.5 : Number(fading.shapeIn.dj) || 0 };
      // the outgoing song is still singing when the next one would: its mids stay held down longer (vocals.js)
      if (plan?.vocals?.hold && !selected.lab) fading.bassOpts.midHold = plan.vocals.hold;
    }
    // a pair's own volume curve shapes any blend, with Auto mix's bass swap or without it
    if (!dropcut && selected.style === 'blend') applyCurve(fading, transition.curve);
    // learning: was this transition kept? (decided after the mix, see finishFade / noteSkip)
    if (this.mixOutcome) clearTimeout(this.mixOutcome.timer);
    this.mixOutcome = choice ? { choice, trackId: track.id, from, to: track, mixEnd: null, timer: null } : null;
    // each deck has its own loudness level, so the outgoing song keeps its level to the end.
    // A song never heard before starts at the level measured against this one while pre-playing.
    const outLoudness = pre && pre.loudness ? this.beats.loudness(audio) : null;
    const louderDb = outLoudness ? 10 * Math.log10(pre.loudness / outLoudness) : null;
    norm.setActive(incoming.audio);
    norm.startTrack(track.id, louderDb);
    norm.setFade(incoming.audio, 0);
    norm.setFade(outgoing.audio, 1);
    norm.holdBass(incoming.audio, true, bass ? 0 : null, bassWidth, fading.bassOpts);
    norm.holdBass(outgoing.audio, false, bass ? 0 : null, bassWidth, fading.bassOpts);
    Object.assign(track, prep.stream.track);
    if (prep.stream.snipped) toast('Only a 30 second preview is available for this track');
    this.active = 1 - this.active;
    fading.onPlaying = () => { if (this.fading === fading) this.beginFade(); };
    incoming.audio.addEventListener('playing', fading.onPlaying, { once: true });
    // Keep the outgoing rate fixed through the build, including a previous mix's tempo glide or Master BPM Lock.
    this.stopLock('new-mix');
    const outRateStart = match?.outStart != null ? this.rate * match.outStart : this.rate;
    if (dropcut) audio.playbackRate = rate;
    else if (match) audio.playbackRate = outRateStart;
    const outDelaySec = norm.getPhaseDelay?.(audio) || 0;
    const speakerOutNow = Math.max(0, audio.currentTime - outDelaySec * (audio.playbackRate || 1));
    let alignedLaunch = !dropcut && match && !manualDropPair
      ? alignedStart(match, speakerOutNow, dd ? startAt - 0.5 * (match.bars ? 4 : 1) * match.gridIn.period : startAt, {
        nearest: !!(selected.beatmatch && bmBassCenter != null)
      })
      : startAt;
    // Predictive 16-32 bar kick-to-kick alignment directly on both tracks' 100 Hz `< 200 Hz` envelopes:
    // compensates per-deck HLS/MP3 decode offsets first, then jointly optimizes stretch ratio (±3.5%, 0.04 BPM)
    // and initial phase (±2 ms) across the entire upcoming transition BEFORE audio starts!
    if (selected.beatmatch && match && !dropcut && !manualDropPair) {
      const bandsOut = this.trackAnalyses.get(from.id)?.bands;
      const bandsIn = this.trackAnalyses.get(track.id)?.bands;
      if (bandsOut?.low?.length && bandsIn?.low?.length && match.gridOut?.period > 0 && match.gridIn?.period > 0) {
        const decOffOut = this.decodeOffsetFor(from.id, audio, bandsOut, { beatPeriod: match.gridOut.period, force: true });
        const decOffIn = this.decodeOffsetFor(track.id, null, bandsIn, {
          samples: pre?.calibSamples || pre?.kickSamples || null,
          delayMediaSec: pre?.calibSamples ? (pre.calibDelaySec || 0) : 0,
          beatPeriod: match.gridIn.period,
          force: true
        });
        const decSrc = `${this.decodeOffsetSource(from.id)[0]}/${this.decodeOffsetSource(track.id)[0]}`;
        const kaDiag = {};
        const kaInput = {
          startOut: Math.max(0, speakerOutNow + decOffOut),
          startIn: Math.max(0, alignedLaunch + decOffIn),
          spanSec: seconds * outRateStart,
          nominalRatio: match.ratio,
          beatPeriodOut: match.gridOut.period,
          maxRatioDelta: 0.035
        };
        const ka = alignTransitionKicks(bandsOut, bandsIn, { ...kaInput, signal: djTuning.kickSignal, diag: kaDiag });
        this.captureReplay({ from, track, bandsOut, bandsIn, kaInput, ka, kaDiag, decOffOut, decOffIn, decSrc, match, pre });
        if (ka) {
          const tBMatch = Math.max(0, alignedLaunch + ka.shiftInSec);
          const newPeriodEff = match.gridOut.period * ka.ratio;
          const phOut = (((speakerOutNow - match.gridOut.offset) / match.gridOut.period) % 1 + 1) % 1;
          let newOffset = tBMatch - phOut * newPeriodEff;
          if (newOffset < 0) newOffset += Math.ceil(-newOffset / newPeriodEff) * newPeriodEff;
          const newBpmIn = match.gridOut.bpm / ka.ratio;
          const newGridIn = {
            ...match.gridIn,
            bpm: newBpmIn,
            period: newPeriodEff,
            offset: newOffset
          };
          if (Number.isFinite(match.gridIn.downbeat)) {
            const kBar = Math.round((match.gridIn.downbeat - newOffset) / newPeriodEff);
            let newDownbeat = newOffset + kBar * newPeriodEff;
            if (newDownbeat < 0) newDownbeat += Math.ceil(-newDownbeat / newPeriodEff) * newPeriodEff;
            newGridIn.downbeat = newDownbeat;
          }
          const refinedBridge = planTempoBridge(match.gridOut, newGridIn, {
            maxStretch: normalizeBridgeStretch(settings.beatmatchMaxStretch),
            dualRamp: settings.beatmatchDualRamp === true,
            masterBpm: match.lockedMaster || this.effectiveMasterBpm()
          });
          if (refinedBridge) {
            match = refinedBridge;
            fading.bridge = refinedBridge;
            alignedLaunch = tBMatch;
            const bars = Math.round(ka.spanSec / (4 * match.gridOut.period));
            const pct = (ka.ratioDelta * 100).toFixed(2);
            const ms = Math.round(ka.shiftInSec * 1000);
            const dA = Math.round(decOffOut * 1000);
            const dB = Math.round(decOffIn * 1000);
            this.writeDjLog(`KICK-ALIGN ${bars} bars | ratio=${ka.ratio.toFixed(4)} (${ka.ratioDelta >= 0 ? '+' : ''}${pct}% vs grid) shift=${ms >= 0 ? '+' : ''}${ms}ms contrast=${ka.contrast.toFixed(2)} kicks=${ka.matchedKicks}/${ka.totalKicks} hitSpan=${ka.hitSpanSec.toFixed(1)}s${ka.ratioLocked ? ` ratioLocked (rejected ${(ka.rejectedRatioDelta * 100).toFixed(2)}%)` : ''}${ka.ratioConfirmed ? ' ratioConfirmed' : ''}${selfTempoText(ka.selfTempo)} signal=${ka.signal || 'low'} decOff=${dA >= 0 ? '+' : ''}${dA}/${dB >= 0 ? '+' : ''}${dB}ms(${decSrc})`);
          }
        } else {
          const dA = Math.round(decOffOut * 1000);
          const dB = Math.round(decOffIn * 1000);
          this.writeDjLog(`KICK-ALIGN skip (${kaDiag.reason || 'unknown'}${kaDiag.contrast != null ? ` contrast=${kaDiag.contrast}` : ''}${kaDiag.hits != null ? ` hits=${kaDiag.hits}/${kaDiag.minHits}` : ''}${kaDiag.ratioLocked ? ' ratioLocked' : ''}${selfTempoText(kaDiag.selfTempo)}) decOff=${dA >= 0 ? '+' : ''}${dA}/${dB >= 0 ? '+' : ''}${dB}ms(${decSrc})`);
        }
      } else {
        this.writeDjLog(`KICK-ALIGN skip (bandsOut=${!!bandsOut?.low?.length} bandsIn=${!!bandsIn?.low?.length})`);
      }
    }
    // Arm 180 ms neutral DelayNode headroom on the incoming deck (while muted!) so BeatLock has +/-180 ms of
    // instant sub-millisecond (0.02 ms) bi-directional kick alignment with ZERO MP3/AAC frame seek jitter!
    const inRateStart = match ? (match.lockedMaster ? this.rate * match.inStart : outRateStart * match.ratio) : this.rate;
    const canArmDelay = !!(selected.beatmatch && match && !dropcut && norm.hasPhaseDelay?.(incoming.audio));
    const baseDelay = canArmDelay ? 0.18 : 0;
    const launchPos = baseDelay > 0 ? alignedLaunch + baseDelay * inRateStart : alignedLaunch;
    const attachLock = () => {
      if (!match || dropcut) return;
      if (baseDelay > 0) norm.setPhaseDelay(incoming.audio, baseDelay, { duck: false });
      const outBpmTxt = match.gridOut?.bpm ? match.gridOut.bpm.toFixed(1) : '?';
      const inBpmTxt = (fading.bridge?.nativeBpmIn || match.gridIn?.bpm) ? (fading.bridge?.nativeBpmIn || match.gridIn?.bpm).toFixed(1) : '?';
      const bridgeTxt = fading.bridge ? describeBridge(fading.bridge) : `ratio=${match.ratio.toFixed(3)}`;
      this.writeDjLog(`START ${quote(from)} (${outBpmTxt} BPM) -> ${quote(track)} (${inBpmTxt} BPM) | ${bridgeTxt} | delayIn=${Math.round(baseDelay * 1000)}ms | span=${seconds.toFixed(1)}s`);
      this.lock = new BeatLock(audio, incoming.audio, match, this.rate, true, {
        bridge: fading.bridge,
        progress: () => this.fadeProgress(fading),
        blendSeconds: seconds,
        glideProfile: normalizeGlideProfile(settings.beatmatchGlide),
        snapBars: !!selected.beatmatch,
        prelock: !!selected.beatmatch,
        varispeed: settings.speedMode === 'normal' && !!selected.beatmatch,
        normalizer: norm,
        bassCenter: () => fading.bassOpts?.bassCenter ?? fading.bassOpts?.center ?? 0.5,
        outStart: () => fading.bassOpts?.outStart ?? 0.74,
        onHardSnap: (info) => {
          const sign = info.leadMs > 0 ? '+' : '';
          const via = info.method === 'delay' ? 'sub-ms' : 'seek';
          this.logMix('mix', `Recalage net des kicks (${sign}${info.leadMs} ms · ${via} · deck ${info.deck === 'incoming' ? 'entrant' : 'sortant'})`);
          this.emit('automix');
        },
        onTelemetry: (t) => {
          if (this.replayCapture && this.replayCapture.lock.length < 40) this.replayCapture.lock.push(t);
          this.writeDjLog(`LOCK t=${t.elapsedSec}s | grid=${t.gridMs}ms raw=${t.rawMs}ms audio=${t.audioMs ?? '-'}ms bias=${t.biasMs}ms rateBias=${t.rateBiasPct}% int=${t.intPct}% delay=${t.delayInMs}ms snaps=${t.snaps}`);
        },
        onPrelockReady: () => {
          const l = this.lock;
          if (l) {
            this.writeDjLog(`PRELOCK ready | gridSnaps=${l.resnapCount} audioSnaps=${l.audioResnapCount} bias=${Math.round((l.audioPhaseBias || 0) * 1000)}ms delayIn=${Math.round((norm.getPhaseDelay?.(incoming.audio) || 0) * 1000)}ms`);
          }
          if (this.fading === fading) this.beginFade();
        }
      });
    };
    if (pre) {
      // start on the beat; BeatLock then keeps it there and matches the tempo.
      // When the listener placed both manual DROP OUT and manual DROP IN, honor the exact ms-aligned startAt directly!
      incoming.audio.currentTime = this.clampStart(incoming.audio, launchPos);
      attachLock();
      if (dropcut) incoming.audio.playbackRate = rate * match.ratio;
      incoming.audio.play().catch(() => {});
    } else {
      this.attach(prep.stream, true, launchPos, incoming, track);
      attachLock();
    }
    this.startListening(incoming.audio, track);
    if (ending?.kind === 'loop') {
      fading.looper = new BarLooper(audio, { a: ending.plan.at, b: ending.plan.b, loops: ending.plan.loops }, { onAbort: why => this.abortLoop(fading, why) });
      fading.looper.start();
    }
    if (selected.lab) this.logMix('plan', `${selected.lab.line}, into ${quote(track)}${startAt > 0 ? ', from ' + mmss(startAt) : ''}`);
    else this.logMix(dropcut ? 'plan' : 'mix', `${dropcut ? (selected.genre === 'quickcut' ? 'Planning a quick cut…' : 'Planning a drop cut…') : selected.genre === 'beatmatch' ? 'Seamless DJ into' : selected.genre === 'doubledrop' ? 'Double drop into' : selected.genre === 'filterfade' ? 'Filter fade into' : 'Smooth blend into'} ${quote(track)}${selected.reason ? ': ' + selected.reason : ''}${match && !dropcut ? (match.bars ? ', beats matched to the bar' : ', beats matched') : ''}${longBlend && plan?.long ? `, ${plan.long.reason}` : ''}${clashing ? `, keys clash (${clashing.from} → ${clashing.to}): tighter bass and mid hand-over` : ''}${ending ? ', ' + ending.reason : ''}${plan?.vocals?.hold && !selected.lab ? ', incoming mids held down for the outgoing vocals' : ''}${startAt > 0 ? ', from ' + mmss(startAt) : ''}`);
    // the fade starts once the new song is really playing, so no silence in the middle of it
    fading.fallback = setTimeout(() => {
      if (this.fading !== fading) return;
      if (fading.style === 'dropcut') this.beginDropCut(fading);
      else this.beginFade();
    }, dropcut ? 1000 : 3000);
    if (dropcut) this.waitForDropCut(fading);

    this.emit('queue');
    this.emit('track', track);
    this.emit('time', startAt, this.duration);
    this.updateMediaSession();
    this.notify(track);
    this.queueSave();
  }

  beginFade() {
    const f = this.fading;
    if (!f || f.startedAt !== null) return;
    if (this.audio.paused) {
      // the listener's pause waits for play(); a pause from anywhere else (an error path) must not leave a waiting blend to hang
      if (!f.userPaused && f.style !== 'dropcut' && f.variant !== 'echo-out') this.waitForIncoming(f);
      return;
    }
    if (f.style === 'dropcut') { this.beginDropCut(f); return; }
    clearTimeout(f.fallback);
    if (f.variant === 'echo-out') { this.beginEchoOut(f); return; }
    const norm = this.normalizer, a = f.incoming.audio;
    // never fade the outgoing song out before the incoming one is really producing sound; after a stall that sent no
    // event, its time must also have moved; and the outgoing song's ramp back to full level must have finished
    const stuck = f.heldAt != null && Math.abs(a.currentTime - f.heldAt) < 0.2;
    if (a.readyState < 3 || stuck || (f.restoredAt != null && norm.ctx.currentTime < f.restoredAt)) { this.waitForIncoming(f); return; }
    // Silent pre-lock gate (Seamless DJ): keep incoming deck at gain 0 while BeatLock settles the seek
    // and confirms kicks are locked within 12 ms, before opening the audible crossfade.
    if (f.progress === 0 && this.lock?.incoming === a && !this.lock.isPrelocked()) {
      const out = f.outgoing.audio;
      const outLeft = (out.duration - out.currentTime) / (out.playbackRate || 1);
      if (outLeft > 2.5) {
        this.waitForIncoming(f, 50);
        return;
      }
      this.lock.prelockDone = true;
    }
    let left = f.seconds * (1 - f.progress);
    if (f.delayed) {
      // the blend was held up: only the outgoing audio really left can carry it, plus what a loop's unplayed repeats will still add
      if (this.outgoingSpent(f)) {
        this.clearMixOutcome();
        this.logMix('mix', 'The outgoing song ran out while the next one was held up: it starts as a normal song change');
        this.cutFade();
        return;
      }
      const out = f.outgoing.audio;
      const lp = f.looper;
      // a finished or stopped looper stays attached but has no repeats left to play
      const repeats = lp && !lp.finished ? Math.max(0, lp.loops - lp.passes) * (lp.b - lp.a) : 0;
      left = Math.max(0.5, Math.min(left, (out.duration - out.currentTime + repeats) / (out.playbackRate || 1)));
      // seconds stays the length of the whole fade, so a later pause still reads progress as a fraction of it
      f.seconds = left / Math.max(0.02, 1 - f.progress);
    }
    // a blend clipped by the delay is long only if what is left is still past the usual cap (decides how a rating counts)
    if (this.mixOutcome?.choice?.long && !(f.seconds > MAX_MIX_SECONDS + 1e-6)) this.mixOutcome.choice = { ...this.mixOutcome.choice, long: false };
    f.delayed = false;
    f.heldAt = f.restoredAt = null;
    // Cancel HTMLAudioElement.play() startup latency silently while incoming gain is still 0
    // Only run raw grid-only silent resnap when acoustic pre-lock hasn't already calibrated & snapped the DelayNode!
    if (f.progress === 0 && this.lock?.incoming === f.incoming.audio && !this.lock.audioCalibrated && !this.lock.audioResnapCount) {
      this.lock.resnapIfSilent();
    }
    // Live drop-exact bass-swap retiming: subtract the ~2 s silent pre-lock elapsed time and any alignedStart()
    // shift using both decks' ACTUAL speaker positions right now, so B's lows hit 100% ON BEAT 1 OF THE DROP!
    if (f.progress === 0 && f.bass && f.fixedBassSwap && (f.targetSwapInTime != null || f.targetSwapOutTime != null)) {
      const outA = f.outgoing.audio;
      const inB = f.incoming.audio;
      const outRate = outA.playbackRate || f.swapRate || 1;
      const inRate = inB.playbackRate || this.lock?.target || outRate;
      const spkOut = typeof this.lock?.speakerTime === 'function' ? this.lock.speakerTime(outA) : (outA.currentTime || 0);
      const spkIn = typeof this.lock?.speakerTime === 'function' ? this.lock.speakerTime(inB) : (inB.currentTime || 0);
      const prelockElapsed = Number.isFinite(f.outStartAt) ? Math.max(0, (spkOut - f.outStartAt) / outRate) : 0;
      if (!f.delayed && prelockElapsed > 0.15 && prelockElapsed < left * 0.40) {
        left = Math.max(4, left - prelockElapsed);
        f.seconds = left;
      }
      const secToDrop = f.targetSwapInTime != null
        ? (f.targetSwapInTime - spkIn) / inRate
        : (f.targetSwapOutTime - spkOut) / outRate;
      if (Number.isFinite(secToDrop) && secToDrop > 0.3 && secToDrop < left * 0.92) {
        const width = f.barSec > 0 ? Math.min(f.bassWidth, (f.barSec / 6) / left) : f.bassWidth;
        f.bassWidth = width;
        // Lead center by 0.4 * width (~100 ms) so the quick crossover finishes right ON Beat 1 of the drop!
        const newCenter = Math.max(0.06, Math.min(0.86, (secToDrop / left) - width * 0.4));
        const newOutStart = f.bmHold ? computeOutStart(newCenter, left, f.bmHold) : (f.bassOpts?.outStart ?? null);
        const newRecalls = f.genre === 'beatmatch' && f.barSec > 0
          ? planBassRecalls({
            seconds: left,
            barSec: f.barSec,
            bassCenter: newCenter,
            outStart: newOutStart ?? 0.78,
            enabled: settings.beatmatchRecalls !== false
          })
          : [];
        f.bassOpts = {
          ...(f.bassOpts || {}),
          bassCenter: newCenter,
          center: newCenter,
          ...(newOutStart != null ? { outStart: newOutStart } : {}),
          recalls: newRecalls
        };
        if (f.shapeIn) f.shapeIn = { ...f.shapeIn, center: newCenter };
        if (f.shapeOut) f.shapeOut = { ...f.shapeOut, center: newCenter, ...(newOutStart != null ? { outStart: newOutStart } : {}) };
        this.writeDjLog(`SWAP armed | dropIn=${secToDrop.toFixed(2)}s center=${Math.round(newCenter * 100)}% prelock=${prelockElapsed.toFixed(2)}s left=${left.toFixed(1)}s`);
      }
    }
    if (!f.announced) { f.announced = true; this.emit('transition', { phase: 'start', from: f.from, to: f.to }); }
    f.startedAt = norm.ctx.currentTime;
    this.openMixRating(f.to);
    norm.fadeDeck(f.incoming.audio, true, left, f.progress, f.shapeIn);
    norm.fadeDeck(f.outgoing.audio, false, left, f.progress, f.shapeOut);
    if (f.bass) {
      this.snapBassSwap(f);
      norm.swapBass(f.incoming.audio, true, left, f.progress, f.bassWidth, f.bassOpts);
      norm.swapBass(f.outgoing.audio, false, left, f.progress, f.bassWidth, f.bassOpts);
    }
    // filter fade: the outgoing song is low-passed as it leaves
    if (f.filter) {
      norm.sweepLowpass(f.outgoing.audio, left, f.progress);
      f.outgoing.filtered = true;
    }
    clearTimeout(f.timer);
    f.timer = setTimeout(() => this.finishFade(f), left * 1000 + 100);
    this.watchIncoming(f);
  }

  /**
   * Put the bass hand-over of an ordinary blend on a bar line of the outgoing song's grid (on a beat line when only the beats are
   * known), so the bass changes hands on the beat. It moves the swap by under half a bar and only when the whole crossover still lies
   * ahead; with no reliable grid the swap stays at the middle of the blend.
   */
  snapBassSwap(f) {
    // Drop-anchored Seamless DJ swaps already have an exact target bassCenter — never clear or move it!
    if (f.fixedBassSwap) return;
    const g = f.swapGrid, out = f.outgoing.audio;
    const held = f.bassOpts?.bassCenter;
    if (!g || !(g.period > 0) || (g.confidence != null && g.confidence < 0.6)) { if (f.bassOpts) delete f.bassOpts.bassCenter; return; }
    // a swap that has started (a resumed blend) stays where it is
    if (held != null && held - f.bassWidth / 2 < f.progress) return;
    const bars = g.phrase && Number.isFinite(g.downbeat);
    const origin = bars ? g.downbeat : g.offset;
    if (!Number.isFinite(origin) || !Number.isFinite(out.currentTime)) return;
    const step = (bars ? 4 : 1) * g.period, rate = out.playbackRate || f.swapRate || 1;
    // snap around the blend's own handover (a Producer curve or pair setting may move it from the middle)
    const base = f.bassOpts?.center ?? 0.5;
    const at = out.currentTime + (base - f.progress) * f.seconds * rate;
    const snapped = origin + Math.round((at - origin) / step) * step;
    const center = base + (snapped - at) / rate / f.seconds;
    // on a short blend a bar is a big share of it: a snap that moves the bass more than 10% of the blend would split it from the volume and mid handover
    if (Math.abs(center - base) > 0.1 || !(center - f.bassWidth / 2 >= f.progress) || !(center + f.bassWidth / 2 <= 1)) {
      if (held == null && f.bassOpts) delete f.bassOpts.bassCenter;
      return;
    }
    const nextRecalls = f.genre === 'beatmatch' && f.barSec > 0
      ? planBassRecalls({
        seconds: f.seconds,
        barSec: f.barSec,
        bassCenter: center,
        outStart: f.bassOpts?.outStart ?? 0.78,
        enabled: settings.beatmatchRecalls !== false
      })
      : f.bassOpts?.recalls;
    f.bassOpts = {
      ...f.bassOpts,
      bassCenter: center,
      ...(nextRecalls?.length ? { recalls: nextRecalls } : {})
    };
  }

  /** The outgoing song has no audio left to carry a blend */
  outgoingSpent(f) {
    const a = f.outgoing.audio;
    return a.ended || a.currentTime >= a.duration - 0.25;
  }

  /**
   * The incoming song is not playing yet: the outgoing song stays at full level and the blend starts once it plays
   * (checked again on its playing event and every quarter second). If the outgoing song runs out first, this is just a
   * normal song change: the incoming song starts when it can, with the usual buffering indicator.
   */
  waitForIncoming(f, delayMs = 250) {
    const a = f.incoming.audio;
    f.delayed = true;
    if (f.onPlaying) a.removeEventListener('playing', f.onPlaying);
    f.onPlaying = () => { if (this.fading === f) this.beginFade(); };
    a.addEventListener('playing', f.onPlaying, { once: true });
    clearTimeout(f.fallback);
    f.fallback = setTimeout(() => {
      // a listener pause waits for play(), which restarts the blend; the outgoing song's end must not cut it meanwhile
      if (this.fading !== f || f.startedAt !== null || f.userPaused) return;
      if (!this.outgoingSpent(f)) { this.beginFade(); return; }
      this.clearMixOutcome();
      this.logMix('mix', 'The next song was not ready in time: it starts as a normal song change');
      this.cutFade();
    }, delayMs);
  }

  /** While a blend runs, notice an incoming song whose time has stopped moving (a stall that sends no event) */
  watchIncoming(f) {
    clearInterval(f.watch);
    const a = f.incoming.audio;
    let last = a.currentTime, since = performance.now();
    f.watch = setInterval(() => {
      const now = performance.now();
      // a user pause (or a blend already on hold) is not a stall
      if (this.fading !== f || f.startedAt === null || a.paused || a.currentTime !== last) { last = a.currentTime; since = now; return; }
      if (now - since >= 1000) this.holdBlendForStall(f, true);
    }, 250);
  }

  /**
   * The incoming song stalled after the blend began. Put everything back as it was before the blend (the outgoing song
   * ramps back to full level, both decks' scheduled automation is cancelled) and wait for the incoming song to play
   * again; then a fresh plain fade finishes the hand-over (no re-beat-matching). Without outgoing audio left, the
   * incoming song just takes over at full level.
   */
  holdBlendForStall(f, noProgress = false) {
    if (this.fading !== f || f.style === 'dropcut' || f.echoScheduled || f.startedAt === null) return;
    // a stalled mix is never learned as a good one
    this.clearMixOutcome();
    if (this.outgoingSpent(f)) { this.logMix('mix', 'The next song stalled with nothing left to blend: it takes over'); this.cutFade(); return; }
    const norm = this.normalizer, out = f.outgoing.audio, gain = norm.decks?.get(out)?.fade.gain;
    this.logMix('mix', 'The next song stalled: holding the blend');
    f.startedAt = null;
    f.progress = 0;
    clearTimeout(f.timer);
    this.stopLock('incoming-stalled');
    norm.setFade(f.incoming.audio, 0);
    norm.holdBass(f.incoming.audio, true, f.bass ? 0 : null, f.bassWidth, f.bassOpts);
    norm.holdBass(out, false, f.bass ? 0 : null, f.bassWidth, f.bassOpts);
    if (f.filter) norm.clearLowpass(out);
    // a short ramp, not a click
    if (gain) {
      const now = norm.ctx.currentTime, level = gain.value;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(level, now);
      gain.linearRampToValueAtTime(1, now + 0.4);
      f.restoredAt = now + 0.4; // the blend restarts after the ramp, not through it
    } else norm.setFade(out, 1);
    // a stall with no event may leave the media looking ready: wait until its time really moves before blending again
    f.heldAt = noProgress ? f.incoming.audio.currentTime : null;
    if (f.looper) this.abortLoop(f, 'the next song stalled');
    this.waitForIncoming(f);
  }

  /**
   * Echo-out (echoout.js): on the next beat line the outgoing deck's dry signal starts leaving over one beat, its last
   * beat is thrown into a tempo-synced echo that rings for a couple of bars, and the incoming song (already
   * beat-matched, bass in) opens on that beat. The graph runs on the audio clock; a pause or seek ends it.
   */
  beginEchoOut(f) {
    if (this.fading !== f || f.echoScheduled) return;
    const norm = this.normalizer, ctx = norm.ctx, a = f.outgoing.audio, plan = f.ending.plan, grid = f.echoGrid;
    const rate = a.playbackRate || 1, beat = grid.period / rate;
    // the next beat line of the outgoing song, far enough ahead that the audio clock can still reach it
    const line = grid.offset + Math.ceil((a.currentTime + 0.15 * rate - grid.offset) / grid.period - 1e-9) * grid.period;
    const start = ctx.currentTime + (line - a.currentTime) / rate;
    const schedule = { start, beat, delay: plan.delayBeats * beat, feedback: plan.feedback, end: start + beat + plan.tailBars * 4 * beat + 0.4 };
    if (!norm.startEchoOut(f.outgoing.audio, f.incoming.audio, schedule)) {
      // no delay available after all: the incoming song simply fades in over what is left
      f.variant = null;
      f.ending = null;
      this.logMix('mix', 'Echo-out unavailable: plain blend');
      this.beginFade();
      return;
    }
    f.echoScheduled = true;
    f.announced = true;
    f.startedAt = start;
    f.seconds = schedule.end - start;
    this.emit('transition', { phase: 'start', from: f.from, to: f.to });
    this.openMixRating(f.to);
    clearTimeout(f.timer);
    f.timer = setTimeout(() => this.finishFade(f), (schedule.end - ctx.currentTime) * 1000 + 100);
    this.logMix('mix', `Echo-out: ${plan.delayBeats === 0.75 ? '3/4' : '1/2'}-beat echo, ${plan.tailBars} bar tail`);
  }

  /** Retry seeks/buffering until the last possible two-bar build must start. */
  waitForDropCut(f) {
    if (f.armTimer || f.dropScheduled) return;
    const a = f.outgoing.audio, beat = f.dropcut.match.gridOut.period;
    const rate = a.playbackRate || 1;
    f.armDeadline = performance.now() + Math.max(0, (a.duration - a.currentTime - ((f.dropcut.lab || f.dropcut.quick)?.buildBeats ?? 8) * beat - Math.max(beat, 0.5 * rate)) / rate - 0.3) * 1000;
    f.armTimer = setInterval(() => this.beginDropCut(f), 50);
  }

  /** Media elements pre-roll silently; only the graph's clock opens the incoming drop. */
  beginDropCut(f) {
    if (this.fading !== f || f.dropScheduled || f.style !== 'dropcut') return;
    const norm = this.normalizer, ctx = norm.ctx, plan = f.dropcut;
    const a = f.outgoing.audio, b = f.incoming.audio;
    const rate = a.playbackRate || 1, beat = plan.match.gridOut.period / rate;
    this.waitForDropCut(f);
    if (performance.now() > f.armDeadline) {
      this.fallbackDropCut(f, 'Drop audio missed the readiness deadline');
      return;
    }
    const shape = plan.lab || plan.quick;
    if (plan.window.build < a.currentTime + 0.3 * rate) {
      const windowVariant = shape ? 'roll' : plan.variant;
      const window = this.dropWindow(plan.match.gridOut, plan.drop, plan.match, plan.transition || {},
        windowVariant, a, f.from, 1.8, shape?.buildBeats) || this.dropWindow(plan.match.gridOut, plan.drop, plan.match, plan.transition || {},
        windowVariant, a, f.from, 0.3, shape?.buildBeats);
      if (!window) {
        this.fallbackDropCut(f, 'No future drop build fits');
        return;
      }
      plan.window = window;
    }
    const start = ctx.currentTime + (plan.window.build - a.currentTime) / rate;
    const length = (plan.window.cut - plan.window.build) / plan.match.gridOut.period;
    const schedule = rollSchedule(start, beat, length, plan.variant, shape?.options);
    const ready = !a.paused && !b.paused && !a.seeking && !b.seeking && a.readyState >= 3 && b.readyState >= 3;
    if (!schedule) {
      this.fallbackDropCut(f, 'No future drop build fits');
      return;
    }
    if (!ready) return;
    const baseRate = rate * plan.match.ratio;
    const error = (plan.drop.time - b.currentTime) / baseRate - (schedule.drop - ctx.currentTime);
    if (Math.abs(error) > (schedule.drop - ctx.currentTime) * 0.025) {
      // Re-plan/seek only the explicitly captured incoming deck, never this.audio.
      b.currentTime = plan.drop.time - (plan.window.cut - a.currentTime) * plan.match.ratio;
      return;
    }
    if (!this.dropBuffered(b, b.currentTime, plan.drop.time + plan.match.gridIn.period * 2)) return;
    // Both decks have finished seeking; commit only with an audio-clock margin.
    if (start < ctx.currentTime + 0.3) return;
    clearTimeout(f.fallback);
    clearInterval(f.armTimer);
    f.armTimer = null;
    f.schedule = schedule;
    f.seconds = schedule.end - start;
    f.startedAt = start;
    if (!norm.startDropCut(a, b, schedule)) {
      this.fallbackDropCut(f, 'Drop effects unavailable');
      return;
    }
    f.dropScheduled = true;
    f.announced = true;
    this.logMix('mix', `${plan.lab ? 'Lab DJ ' + plan.lab.recipe.kind : plan.quick ? 'Quick cut' : 'Drop cut'} into ${quote(f.to)}: ${plan.lab ? 'armed' : plan.reason || f.reason || 'drop armed'}`);
    this.emit('transition', { phase: 'start', from: f.from, to: f.to, style: 'dropcut' });
    const tick = () => {
      if (this.fading !== f) return;
      const now = ctx.currentTime;
      const remaining = schedule.drop - now;
      if (remaining > 0) {
        const drift = (plan.drop.time - b.currentTime) / baseRate - remaining;
        const outDrift = (plan.window.cut - a.currentTime) / rate - remaining;
        if (a.paused || b.paused || a.seeking || b.seeking || a.readyState < 3 || b.readyState < 3 ||
            Math.abs(a.playbackRate - rate) > 0.0001 ||
            Math.abs(outDrift) > 0.04 || (remaining < beat * 2 && Math.abs(drift) > 0.025)) {
          this.fallbackDropCut(f, 'Stream or beat timing changed');
          return;
        }
        b.playbackRate = baseRate * (1 + Math.max(-0.025, Math.min(0.025, drift / Math.max(beat, remaining))));
      } else if (!f.landed) {
        const drift = (b.currentTime - plan.drop.time) / baseRate - (now - schedule.drop);
        if (b.paused || b.seeking || b.readyState < 3 || Math.abs(drift) > 0.04) {
          this.fallbackDropCut(f, 'Incoming stream missed the drop');
          return;
        }
        f.landed = true;
        this.openMixRating(f.to);
        b.playbackRate = baseRate;
        // Release from the actual matched rate without starting phase correction or resetting it.
        this.lock = new BeatLock(a, b, plan.match, this.rate, false);
        this.releaseLock();
      }
      const phase = dropPhase(schedule, now);
      if (phase !== f.phase) {
        f.phase = phase;
        this.logMix('mix', `${plan.quick ? 'Quick cut' : 'Drop cut'}: ${phase}${phase === 'cut' ? ' · echo tail only' : ''}`);
      }
      if (now >= schedule.end) this.finishFade(f);
    };
    f.monitor = setInterval(tick, 20);
    tick();
  }

  fallbackDropCut(f, reason) {
    if (this.fading !== f) return;
    clearInterval(f.monitor);
    clearInterval(f.armTimer);
    f.armTimer = null;
    clearTimeout(f.fallback);
    if (f.onPlaying) f.incoming.audio.removeEventListener('playing', f.onPlaying);
    // This emergency blend didn't use the sampled blend parameters or complete a drop cut.
    this.clearMixOutcome();
    this.stopLock('emergency-blend');
    this.applySpeed(f.incoming.audio);
    this.normalizer.clearDropCut(f.outgoing.audio);
    this.normalizer.setFade(f.incoming.audio, 0);
    this.normalizer.setFade(f.outgoing.audio, 1);
    if (f.incoming.audio.paused || f.incoming.audio.readyState < 3) {
      // Keep the playing deck when the silent pre-roll stalls. Retry this pair as a blend.
      this.fading = null;
      this.stopLock('preroll-stalled');
      this.stopListening(f.incoming.audio);
      this.releaseDeck(f.incoming);
      this.beats.unwatch(f.incoming.audio);
      // the queue may have been edited during the pre-roll (songs moved, added, or a whole-list load appended
      // to a new array): keep the latest queue and find the outgoing song in it again.
      // Only a wrap's reordered copy (still untouched) is put back to the queue the song came from.
      const edited = this.queue !== f.fromQueue && !(f.prep && f.prep.wrap && this.queue === f.prep.order);
      let at = edited ? this.queue.indexOf(f.from) : -1;
      if (edited && at < 0) at = this.queue.findIndex(t => t.id === f.from.id);
      if (at < 0) {
        this.queue = f.fromQueue;
        at = f.fromQueue.indexOf(f.from);
      }
      this.index = at >= 0 ? at : f.fromIndex;
      let prep = f.prep;
      if (edited && at >= 0 && prep && prep.wrap && prep.order && this.queue !== f.fromQueue && !this.shuffle) {
        prep = null; // shuffle was turned off meanwhile: the old shuffled order must not come back
      } else if (edited && at >= 0 && prep && prep.wrap && prep.order && this.queue !== f.fromQueue) {
        // the wrap order was captured before the queue changed (e.g. a whole-list load added songs): the kept queue
        // is the truth, so build the wrap order again from it. The retried song stays first (its stream is resolved).
        const order = this.wrapOrder();
        let first = order.indexOf(prep.track);
        if (first < 0) first = order.findIndex(t => t.id === prep.track.id); // the load may have kept another object for it
        if (first >= 0) {
          order.unshift(...order.splice(first, 1));
          prep = { ...prep, track: order[0], order, shuffleMode: this.shuffleMode, queueSnap: this.queue.slice() };
        } else {
          prep = null; // the retry song is gone from the queue: look ahead again
        }
      }
      this.active = this.decks.indexOf(f.outgoing);
      this.loadId++;
      this.mixPlan = null;
      this.normalizer.setActive(f.outgoing.audio);
      this.normalizer.startTrack(f.from.id);
      if (this.mixOutcome) clearTimeout(this.mixOutcome.timer);
      this.mixOutcome = null;
      this.prepared = prep && { ...prep, loadId: this.loadId, from: this.index, preroll: null, dropFailed: true };
      if (f.announced) this.emit('transition', { phase: 'end', from: f.from, to: f.to });
      this.logMix('mix', `${reason}: keeping the outgoing song, retrying a smooth blend`);
      this.emit('queue');
      this.emit('track', this.current);
      this.emit('time', this.audio.currentTime, this.duration);
      this.updateMediaSession();
      return;
    }
    f.style = 'blend';
    f.genre = null;
    f.reason = `${reason}: smooth blend`;
    f.dropScheduled = false;
    f.schedule = null;
    f.startedAt = null;
    f.progress = 0;
    f.seconds = Math.max(0.25, Math.min(6, (f.outgoing.audio.duration - f.outgoing.audio.currentTime) / (f.outgoing.audio.playbackRate || 1)));
    this.logMix('mix', f.reason);
    this.beginFade();
  }

  /** Pausing mid-crossfade freezes the blend where it is */
  holdFade() {
    const f = this.fading;
    if (f?.style === 'dropcut') {
      // Delay feedback and scheduled gates cannot be rewound independently of the
      // shared AudioContext. Restore the outgoing song with a flat graph, then pause
      // it. Play resumes that song; the pair is retried as an ordinary blend.
      f.aborting = true;
      f.outgoing.audio.pause();
      f.incoming.audio.pause();
      this.fallbackDropCut(f, 'Drop cut paused; effects reset');
      this.audio.pause();
      return;
    }
    // a delay tail cannot be rewound either: pausing ends an echo-out now (the next song carries on from here)
    if (f?.variant === 'echo-out' && f.echoScheduled) { this.cutFade(); return; }
    if (!f || f.startedAt === null) return;
    const norm = this.normalizer;
    f.progress = Math.min(1, f.progress + (norm.ctx.currentTime - f.startedAt) / f.seconds);
    f.startedAt = null;
    clearTimeout(f.timer);
    norm.holdFade(f.incoming.audio, true, f.progress, f.shapeIn);
    norm.holdFade(f.outgoing.audio, false, f.progress, f.shapeOut);
    if (f.bass) {
      norm.holdBass(f.incoming.audio, true, f.progress, f.bassWidth, f.bassOpts);
      norm.holdBass(f.outgoing.audio, false, f.progress, f.bassWidth, f.bassOpts);
    }
    if (f.filter) norm.holdLowpass(f.outgoing.audio, f.progress);
  }

  /** The fade is over: stop and detach the old deck */
  finishFade(f) {
    if (this.fading !== f) return;
    this.fading = null;
    if (f.announced) this.emit('transition', { phase: 'end', from: f.from, to: f.to });
    clearTimeout(f.timer);
    clearTimeout(f.fallback);
    clearInterval(f.monitor);
    clearInterval(f.watch);
    clearInterval(f.armTimer);
    f.armTimer = null;
    f.looper?.stop();
    f.looper = null;
    if (f.onPlaying) f.incoming.audio.removeEventListener('playing', f.onPlaying);
    // Restoring the bypass must not expose dry outgoing audio while song memory is finalized.
    if (f.style === 'dropcut' || f.echoScheduled) this.normalizer.setFade(f.outgoing.audio, 0);
    this.normalizer.clearDropCut(f.outgoing.audio);
    this.normalizer.clearEchoOut(f.outgoing.audio);
    this.stopListening(f.outgoing.audio);
    this.releaseDeck(f.outgoing);
    this.beats.unwatch(f.outgoing.audio);
    if (f.style === 'dropcut' && !f.landed) this.clearMixOutcome();
    const o = this.mixOutcome;
    if (o && o.trackId === f.to.id && !o.mixEnd) {
      o.mixEnd = performance.now();
      o.position = f.incoming.audio.currentTime;
      // the thumbs window closes once about 20 s more of the song has really played (checked every 10 s;
      // a pause or stall just waits, and it gives up after 5 minutes)
      let checks = 0;
      const check = () => {
        if (this.mixOutcome !== o) return;
        if (!this.current || this.current.id !== o.trackId) { this.mixOutcome = null; return; }
        // listening on is not a rating: it only closes the thumbs window. Mix learning and pair history come from explicit thumbs (rateMix)
        if (this.audio.currentTime - o.position >= 20) { this.mixOutcome = null; return; }
        if (++checks > 30) { this.mixOutcome = null; return; }
        o.timer = setTimeout(check, 10000);
      };
      o.timer = setTimeout(check, 20000);
    }
    this.normalizer.setFade(f.outgoing.audio, 1);
    this.normalizer.setFade(f.incoming.audio, 1);
    this.normalizer.holdBass(f.outgoing.audio, false, null);
    this.normalizer.holdBass(f.incoming.audio, true, null);
    // the incoming song eases back to its own tempo
    if (this.lock?.incoming === f.incoming.audio) this.releaseLock();
    this.pinnedNextId = null;
    this.smartPromotedId = null;
    if (this.current) {
      this.noteRecentTrack(this.current);
      this.ensureDeckAnalysis(this.current, { full: true });
    }
    if (this.autoMix && this.beatmatchActive()) {
      this.ensureSmartNextReady();
      this.scanUpcomingQueue();
    }
  }

  /** Phase locking ends with the blend; tempo return runs imperceptibly during calm/breakdown moments (or stays locked on Master BPM). */
  releaseLock() {
    const lock = this.lock;
    if (!lock) return;
    this.writeDjLog(`END mix | snaps=${lock.hardSnapCount || 0} maxAudio=${Math.round(lock.maxObservedAudioMs || 0)}ms finalBias=${Math.round((lock.audioPhaseBias || 0) * 1000)}ms rateBias=${((lock.audioBiasRate || 0) * 100).toFixed(2)}% int=${((lock.integral || 0) * 100).toFixed(2)}%`);
    this.flushReplay(lock, 'end');
    this.lock = null;
    this.tempoRelease?.stop(this.rate);
    this.tempoRelease = lock;
    if (normalizeMasterBpmSetting(settings.beatmatchMasterBpm) === 'smart') {
      this.updateSmartMasterBpm({ apply: false });
    }
    const targetRate = this.targetRateForTrack(this.current);
    const analysis = this.current ? this.trackAnalyses.get(this.current.id) : null;
    const durLeft = Math.max(0, (this.duration || 0) - (this.audio?.currentTime || 0));
    const maxWaitSec = Math.max(0, Math.min(40, durLeft - 55));
    lock.release(() => {
      if (this.tempoRelease === lock) { this.tempoRelease = null; this.emit('automix'); }
    }, {
      glideProfile: normalizeGlideProfile(settings.beatmatchGlide),
      targetRate,
      bands: analysis?.bands || null,
      maxWaitSec
    });
    if (lock.glideInfo && lock.bridge) {
      const g = lock.glideInfo;
      const bpmText = g.targetBpm ? `${g.targetBpm.toFixed(1)} BPM` : `${targetRate.toFixed(2)}×`;
      this.logMix('mix', g.waitingForCalm
        ? `Attente d'un temps calme pour glisser vers ${bpmText}`
        : `Glissement doux vers ${bpmText} (${g.durationSec.toFixed(1)} s)`);
    }
  }

  /** Drop Auto mix's beat lock straight away (a skip or a new song) */
  stopLock(cause = 'stop') {
    const lock = this.lock;
    // A running mix lock that never reached releaseLock() (no END mix line): trace why in dj-mix.log
    if (lock) {
      const elapsed = Number.isFinite(lock.startedAt) ? ((performance.now() - lock.startedAt) / 1000).toFixed(1) : '?';
      this.writeDjLog(`ABORT mix | cause=${cause} t=${elapsed}s snaps=${lock.hardSnapCount || 0} maxAudio=${Math.round(lock.maxObservedAudioMs || 0)}ms`);
      this.flushReplay(lock, `abort:${cause}`);
    }
    this.cancelMasterGlide();
    this.lock?.stop(this.rate);
    this.tempoRelease?.stop(this.rate);
    this.lock = null;
    this.tempoRelease = null;
  }

  /** Manual skips cut cleanly: drop the fading deck now and bring the active one to full level */
  cutFade() {
    const f = this.fading;
    if (f) {
      this.finishFade(f);
      if (f.style === 'dropcut') { this.stopLock(); this.applySpeed(f.incoming.audio); }
    }
  }

  // ---- remember the session across restarts ----------------------------------

  /** A song's backup copies as saved: up to four (what an import keeps), strings capped, the copy that is playing always among them */
  savedCopies(track) {
    const cap = (v, n) => typeof v === 'string' ? v.slice(0, n) : v;
    const slimCopy = (a) => ({
      id: a.id, kind: 'track', source: a.source, sourceId: cap(a.sourceId, 64), title: cap(a.title, 200), duration: a.duration,
      permalink_url: cap(a.permalink_url, 300), user: a.user && { id: a.user.id, username: cap(a.user.username, 100) }
    });
    const playing = track === this.current && this.copyOf?.track === track && this.copyOf.index > 0 ? track.alternates[this.copyOf.index - 1] : null;
    const list = track.alternates.filter(a => a && a !== playing).slice(0, playing ? 3 : 4);
    if (playing) list.unshift(playing);
    return list.map(slimCopy);
  }

  /** Save the session once at the end of this tick, however many things asked for it */
  queueSave() {
    if (this.savePending) return;
    this.savePending = true;
    queueMicrotask(() => { if (this.savePending) this.saveSession(); });
  }

  /** The slimmed-down queue window that is saved: the songs around the current one, capped so storage never overflows */
  sessionQueue(start) {
    const slim = (t) => ({
      id: t.id, kind: 'track', title: t.title, duration: t.duration, full_duration: t.full_duration,
      artwork_url: t.artwork_url, permalink_url: t.permalink_url, waveform_url: t.waveform_url,
      station_urn: t.station_urn, genre: t.genre, playback_count: t.playback_count,
      likes_count: t.likes_count, reposts_count: t.reposts_count, comment_count: t.comment_count,
      user: t.user && { id: t.user.id, username: t.user.username, avatar_url: t.user.avatar_url, permalink_url: t.user.permalink_url },
      // songs from Audius / Bandcamp, and the other copies to try if this one won't play
      source: t.source, sourceId: t.sourceId,
      alternates: Array.isArray(t.alternates) ? this.savedCopies(t) : undefined
    });
    return this.queue.slice(start, start + 500).map(slim);
  }

  /** Save what's playing, where, and the queue (slimmed down so it fits in storage) */
  saveSession() {
    this.savePending = false;
    if (!this.current) return;
    // keep the queue around the current song
    const start = Math.max(0, this.index - 50);
    // The serialized queue is rebuilt only when the queue, the current song or the playing copy changed (or after 30 s,
    // for like counts and the like); a save in between writes the new position around the cached text.
    const copyAt = this.copyOf?.track === this.current ? this.copyOf.index : 0;
    const now = Date.now(), cache = this.sessionCache;
    let queueJson;
    if (cache && cache.queue === this.queue && cache.length === this.queue.length && cache.index === this.index &&
        cache.copyAt === copyAt && cache.version === this.sessionVersion && now - cache.at < 30000) queueJson = cache.json;
    else {
      queueJson = JSON.stringify(this.sessionQueue(start));
      this.sessionCache = { queue: this.queue, length: this.queue.length, index: this.index, copyAt, version: this.sessionVersion, at: now, json: queueJson };
    }
    const index = this.index - start;
    const text = `{"queue":${queueJson},"index":${index},"position":${Math.floor(this.audio.currentTime || 0)},` +
      `"context":${JSON.stringify(this.context ? { label: this.context.label, href: this.context.href } : null)},"savedAt":${now}}`;
    try { localStorage.setItem(SESSION_KEY, text); } catch (e) {
      // storage full: keep the backup copies of the current song only, then give up
      const queue = this.sessionQueue(start);
      queue.forEach((t, i) => { if (i !== index) delete t.alternates; });
      const session = { queue, index, position: Math.floor(this.audio.currentTime || 0),
        context: this.context ? { label: this.context.label, href: this.context.href } : null, savedAt: now };
      try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch (e2) { /* still full */ }
    }
  }

  /** Put the last session back in the player bar, paused at the same spot */
  restoreSession() {
    if (settings.resumeSession === false || this.current) return false;
    let session;
    try { session = JSON.parse(localStorage.getItem(SESSION_KEY)); } catch (e) { return false; }
    if (!session || !Array.isArray(session.queue) || !session.queue[session.index]) return false;
    this.queue = session.queue;
    this.index = session.index;
    this.context = session.context;
    this.original = null;
    // the saved queue is only a window of the list: rebuild how to load the rest, but load nothing until play
    const loadAll = session.context && api.loadAllFor(session.context.href, async () => store.me || await api.me());
    this.restoredContext = null;
    this.queueEpoch++;
    this.dropped = new Set();
    if (loadAll) {
      this.context = { label: session.context.label, href: session.context.href, loadAll };
      this.restoredContext = this.context;
    }
    this.emit('queue');
    this.load({ autoplay: false, startAt: session.position || 0 });
    return true;
  }

  toggle() {
    if (!this.current) return;
    if (this.audio.paused) this.play();
    else this.pause();
  }

  /** Both decks play / pause together while a crossfade is running */
  play() {
    if (!this.current) return;
    this._pausedByUser = false;
    if (this.restoredContext) {
      if (this.shuffle) this.finishRestore();
      else if (this.autoMix && settings.djSmartMatch === true) {
        this.ensureFullCollectionLoaded({ silent: true }).then(() => {
          this.scanUpcomingQueue();
        });
      }
    }
    this.audio.play().catch(() => {});
    const pre = this.prepared && this.prepared.preroll;
    if (pre && !pre.done && pre.deck.track === pre.track) pre.deck.audio.play().catch(() => {});
    const f = this.fading;
    if (!f) return;
    if (!f.outgoing.audio.ended) f.outgoing.audio.play().catch(() => {});
    f.userPaused = false;
    this.beginFade();
  }

  pause() {
    this._pausedByUser = true;
    this.holdFade();
    this.audio.pause();
    if (this.fading) { this.fading.userPaused = true; this.fading.outgoing.audio.pause(); }
    const pre = this.prepared && this.prepared.preroll;
    if (pre && !pre.done) pre.deck.audio.pause();
  }

  async next(auto = false) {
    const f = this.fading;
    if (!auto && f?.style === 'dropcut' && !f.landed) {
      // The target is already current during silent pre-roll. Next means land
      // this drop now, before queue navigation or related-track fetching.
      this.clearMixOutcome();
      f.aborting = true;
      this.cutFade();
      f.incoming.audio.currentTime = this.clampStart(f.incoming.audio, f.dropcut.drop.time);
      f.incoming.audio.play().catch(() => {});
      this.logMix('mix', 'Next during drop build: cut straight to the incoming drop');
      this.emit('time', this.audio.currentTime, this.duration);
      return;
    }
    if (!this.queue.length) return;
    if (!auto) this.noteSkip();
    if (this.index < this.queue.length - 1) {
      this.index++;
    } else if (this.repeat === 'all') {
      if (this.shuffle) this.queue = this.wrapOrder();
      this.index = 0;
    } else if (settings.autoplayRelated && this.current) {
      // like soundcloud.com: keep playing related tracks
      // two quick presses share one fetch: only the first moves on (the queue and position tell whether someone already did)
      const queue = this.queue, from = this.index;
      const added = await this.appendRelated();
      if (!added || this.queue !== queue || this.index !== from) return;
      this.index++;
    } else {
      return;
    }
    this.emit('queue');
    return this.load();
  }

  appendRelated() {
    const current = this.current;
    // related songs come from SoundCloud's own id for a track, which Audius and Bandcamp copies don't have
    if (isExternal(current)) return Promise.resolve(false);
    const queue = this.queue;
    const rev = this.queueRev;
    // the look-ahead and a press of Next can both ask: share one fetch
    const pending = this.relatedPending;
    if (pending && pending.current === current && pending.queue === queue) return pending.promise;
    let promise = null;
    promise = (async () => {
      try {
        const pager = api.relatedTracks(current.id);
        let related = (await pager.next()).filter(t => !queue.some(q => q.id === t.id));
        if (!related.length) return false;
        // with Auto mix on, keep the ones that blend best, in an order that flows
        related = this.autoMix ? await this.blendingRelated(related) : related.slice(0, 10);
        // something else started meanwhile (another list, a new queue): don't touch it
        if (this.queue !== queue || this.current !== current || this.queueRev !== rev) return false;
        related = related.filter(t => !this.queue.some(q => q.id === t.id));
        if (!related.length) return false;
        this.queue.push(...related);
        if (this.original) this.original.push(...related);
        return true;
      } catch (e) {
        return false;
      } finally {
        if (this.relatedPending && this.relatedPending.promise === promise) this.relatedPending = null;
      }
    })();
    this.relatedPending = { current, queue, promise };
    return promise;
  }

  prev() {
    if (this.audio.currentTime > 3 || this.index <= 0) {
      this.seek(0);
      return;
    }
    this.noteSkip();
    this.index--;
    this.emit('queue');
    return this.load();
  }

  onEnded() {
    if (this.stopAtTrackEnd) { this.emit('sleepend'); return; }
    if (this.repeat === 'one') {
      this.audio.currentTime = 0;
      this.audio.play().catch(() => {});
      return;
    }
    this.next(true);
  }

  seek(seconds) {
    if (!this.current) return;
    this.clearMixOutcome();
    if (this.fading?.style === 'dropcut') { this.cutFade(); this.stopLock(); }
    else if (this.fading?.variant === 'echo-out') this.cutFade();
    else if (this.fading?.looper) this.abortLoop(this.fading, 'you moved the playhead');
    // the beat lock compares the two songs' positions: after a seek mid-blend it would chase a stale phase, so let go
    if (this.fading && this.lock) this.stopLock();
    this.audio.currentTime = Math.max(0, Math.min(seconds, this.duration - 0.25));
  }

  seekBy(delta) { this.seek(this.audio.currentTime + delta); }

  setVolume(value) {
    this.volume = Math.max(0, Math.min(1, value));
    if (this.muted && value > 0) this.muted = false;
    this.normalizer.setVolume(this.volume, this.muted);
    saveSettings({ volume: this.volume, muted: this.muted });
    this.emit('volume', this.volume, this.muted);
  }

  toggleMute() {
    this.muted = !this.muted;
    this.normalizer.setVolume(this.volume, this.muted);
    saveSettings({ muted: this.muted });
    this.emit('volume', this.volume, this.muted);
  }

  setNormalize(on) {
    this.normalizer.setEnabled(on);
    saveSettings({ normalize: on });
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    if (this.shuffle) {
      this.applyShuffle();
      this.shuffleWholeCollection();
    }
    else if (this.original) {
      const current = this.current;
      this.queue = this.original;
      const at = this.queue.indexOf(current);
      this.index = Math.max(0, at !== -1 || !current ? at : this.queue.findIndex(t => t.id === current.id));
      this.original = null;
    }
    saveSettings({ shuffle: this.shuffle });
    if (this.autoMix && settings.djSmartMatch === true && this.current && !this.fading) {
      this.ensureSmartNextReady();
    }
    this.emit('queue');
    this.emit('modes');
  }

  applyShuffle() {
    const current = this.current;
    this.original = this.queue.slice();
    const rest = this.shuffled(this.queue.filter((t, i) => i !== this.index), current);
    this.queue = current ? [current, ...rest] : rest;
    this.index = current ? 0 : -1;
  }

  /**
   * Lists like Likes load in pages. Load every remaining page of the list the queue
   * came from, then put the whole collection (minus the current song) in random order.
   */
  async shuffleWholeCollection() {
    const context = this.context;
    if (!context || !context.loadAll || this.loadingAll === context) return;
    if (this.restoredContext === context) this.restoredContext = null; // this load covers it
    this.loadingAll = context;
    const epoch = this.queueEpoch;
    const rev = this.queueRev;
    let all;
    try {
      all = await context.loadAll();
    } catch (e) {
      return;
    } finally {
      this.loadingAll = null;
    }
    // the user may have started something else, cleared the queue or turned shuffle off meanwhile
    if (this.context !== context || !this.shuffle || this.queueEpoch !== epoch) return;

    const current = this.current;
    const tracks = all.filter(t => t && t.kind !== 'playlist' && !this.dropped.has(t.id));
    if (this.queueRev !== rev) {
      // the queue was edited while this loaded: keep its order exactly as it is and only add what is missing
      const have = new Set(this.queue.map(t => t.id));
      const missing = tracks.filter(t => !have.has(t.id));
      this.original = this.wholeList(tracks);
      if (missing.length) {
        this.queueRev++;
        this.queue = [...this.queue, ...this.shuffled(missing, this.queue[this.queue.length - 1])];
      }
      this.emit('queue');
      if (missing.length) {
        toast(`Shuffling all ${tracks.length} tracks`);
        if (this.autoMix && settings.djSmartMatch === true) {
          this.ensureSmartNextReady();
          this.scanUpcomingQueue();
        }
      }
      return;
    }
    if (tracks.length <= this.queue.length) return;
    const played = this.queue.slice(0, this.index);
    // songs added by hand while this loaded (not part of the list) stay, right after the current song
    const inList = new Set(tracks.map(t => t.id));
    const extras = this.queue.slice(this.index + 1).filter(t => !inList.has(t.id));
    const rest = this.shuffled(tracks.filter(t => (!current || t.id !== current.id) && !played.some(p => p.id === t.id)), current);
    this.original = this.wholeList(tracks);
    this.queue = [...played, ...(current ? [current] : []), ...extras, ...rest.filter(t => !extras.some(e => e.id === t.id))];
    this.queueRev++;
    this.emit('queue');
    toast(`Shuffling all ${tracks.length} tracks`);
    if (this.autoMix && settings.djSmartMatch === true) {
      this.ensureSmartNextReady();
      this.scanUpcomingQueue();
    }
  }

  /** The un-shuffled copy for a whole list: the objects already queued (so the current song is found by identity), plus anything queued by hand */
  wholeList(tracks) {
    const queued = new Map(this.queue.map(t => [t.id, t]));
    const inList = new Set(tracks.map(t => t.id));
    return [...tracks.map(t => queued.get(t.id) || t), ...this.queue.filter(t => !inList.has(t.id))];
  }

  /**
   * After a restart the queue is only a window of the list. On the first play with shuffle on, load the rest
   * in the background and add the songs that are missing after the queue as it was saved.
   */
  async finishRestore() {
    const context = this.restoredContext;
    this.restoredContext = null;
    if (!context || this.context !== context || !this.shuffle || this.loadingAll === context) return;
    this.loadingAll = context;
    const epoch = this.queueEpoch;
    let all;
    try {
      all = await context.loadAll();
    } catch (e) {
      return; // keep the restored queue as it is
    } finally {
      if (this.loadingAll === context) this.loadingAll = null;
    }
    if (this.context !== context || !this.shuffle || this.queueEpoch !== epoch) return;

    // applied to the queue as it is now: everything in it stays in order, only songs that are really missing are added
    const tracks = all.filter(t => t && t.kind !== 'playlist' && !this.dropped.has(t.id));
    if (!tracks.length) return;
    const have = new Set(this.queue.map(t => t.id));
    const missing = tracks.filter(t => !have.has(t.id));
    // turning shuffle off goes back to the whole list, plus anything added by hand
    this.original = this.wholeList(tracks);
    if (missing.length) {
      this.queueRev++;
      this.queue = [...this.queue, ...this.shuffled(missing, this.queue[this.queue.length - 1])];
    }
    this.emit('queue');
    if (missing.length) {
      toast(`Shuffling all ${tracks.length} tracks`);
      if (this.autoMix && settings.djSmartMatch === true) {
        this.ensureSmartNextReady();
        this.scanUpcomingQueue();
      }
    }
  }

  cycleRepeat() {
    this.repeat = { off: 'all', all: 'one', one: 'off' }[this.repeat];
    saveSettings({ repeat: this.repeat });
    this.emit('modes');
  }

  // ---- OS integration -------------------------------------------------------

  setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    ms.setActionHandler('play', () => this.play());
    ms.setActionHandler('pause', () => this.pause());
    ms.setActionHandler('previoustrack', () => this.prev());
    ms.setActionHandler('nexttrack', () => this.next());
    ms.setActionHandler('seekto', (details) => this.seek(details.seekTime));
    ms.setActionHandler('seekbackward', () => this.seekBy(-10));
    ms.setActionHandler('seekforward', () => this.seekBy(10));
  }

  updateMediaSession() {
    if (!('mediaSession' in navigator) || !this.current) return;
    const track = this.current;
    const cover = artwork(track.artwork_url || (track.user && track.user.avatar_url), 't500x500');
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.user ? track.user.username : '',
      album: this.context ? this.context.label : 'SoundCloud',
      artwork: cover ? [{ src: cover, sizes: '500x500', type: 'image/jpeg' }] : []
    });
    navigator.mediaSession.playbackState = this.audio.paused ? 'paused' : 'playing';
  }

  notify(track) {
    if (!settings.notifications || document.hasFocus()) return;
    try {
      new Notification(track.title, {
        body: track.user ? track.user.username : '',
        icon: artwork(track.artwork_url || (track.user && track.user.avatar_url), 't300x300') || undefined,
        silent: true
      });
    } catch (e) { /* notifications unavailable */ }
  }
}

export const player = new Player();
