// App-wide state: the logged in user, what they like / repost / follow, and settings.
import * as api from './api.js';
import { normalizeEqualizer } from './equalizer.js';
import { Emitter } from './dom.js';
import { transitionStyles } from './lab.js';
import { DEFAULT_MAX_BRIDGE, DEFAULT_GLIDE_PROFILE, DEFAULT_OUT_HOLD, DEFAULT_DROP_MODE, normalizeBridgeStretch, normalizeGlideProfile, normalizeOutHold, normalizeDropMode, normalizeMasterBpmSetting } from './beatmatch.js';
import { toast } from './ui.js';
import { isExternal } from './sources.js';

class Store extends Emitter {
  constructor() {
    super();
    this.me = null;
    this.likedTracks = new Set();
    this.likedPlaylists = new Set();
    this.repostedTracks = new Set();
    this.repostedPlaylists = new Set();
    this.following = new Set();
    this.myPlaylists = null; // cached for the add-to-playlist dialog
  }

  async init() {
    this.me = await api.me();
    this.emit('me', this.me);
    // these can load in the background
    const load = (fn, key) => fn().then(ids => { this[key] = new Set(ids); this.emit('change', key); }).catch(() => {});
    load(api.likedTrackIds, 'likedTracks');
    load(api.likedPlaylistIds, 'likedPlaylists');
    load(api.repostedTrackIds, 'repostedTracks');
    load(api.repostedPlaylistIds, 'repostedPlaylists');
    load(() => api.followingIds(this.me.id), 'following');
  }

  isLiked(item) {
    return item.kind === 'playlist' || item.kind === 'system-playlist'
      ? this.likedPlaylists.has(item.id)
      : this.likedTracks.has(item.id);
  }

  isReposted(item) {
    return item.kind === 'playlist' ? this.repostedPlaylists.has(item.id) : this.repostedTracks.has(item.id);
  }

  isFollowing(userId) {
    return this.following.has(userId);
  }

  /** Optimistically flip a Set entry, call the API, roll back on failure */
  async toggle(setName, id, call, messages) {
    const set = this[setName];
    const on = !set.has(id);
    on ? set.add(id) : set.delete(id);
    this.emit('change', setName, id, on);
    try {
      await call(on);
      if (messages) toast(on ? messages[0] : messages[1]);
    } catch (error) {
      on ? set.delete(id) : set.add(id);
      this.emit('change', setName, id, !on);
      toast(error.status === 429 ? 'SoundCloud is rate limiting you. Try again later.' : 'That didn\'t work. Please try again.', 'error');
    }
    return set.has(id);
  }

  toggleLike(item) {
    if (isExternal(item)) return false; // Audius and Bandcamp songs aren't on SoundCloud
    if (item.kind === 'playlist') {
      return this.toggle('likedPlaylists', item.id, on => api.likePlaylist(this.me.id, item.id, on), ['Added to your liked playlists', 'Removed from your liked playlists']);
    }
    return this.toggle('likedTracks', item.id, on => api.likeTrack(this.me.id, item.id, on), ['Added to your Likes', 'Removed from your Likes']);
  }

  toggleRepost(item) {
    if (isExternal(item)) return false;
    if (item.kind === 'playlist') {
      return this.toggle('repostedPlaylists', item.id, on => api.repostPlaylist(item.id, on), ['Reposted to your profile', 'Repost removed']);
    }
    return this.toggle('repostedTracks', item.id, on => api.repostTrack(item.id, on), ['Reposted to your profile', 'Repost removed']);
  }

  toggleFollow(user) {
    return this.toggle('following', user.id, on => api.follow(user.id, on), [`Following ${user.username}`, `Unfollowed ${user.username}`]);
  }

  /** The user's own playlists, cached */
  async getMyPlaylists(force = false) {
    if (!this.myPlaylists || force) {
      const pager = api.myPlaylists(this.me.id);
      let all = [];
      while (!pager.done) all = all.concat(await pager.next());
      this.myPlaylists = all.filter(p => p.user && p.user.id === this.me.id);
    }
    return this.myPlaylists;
  }

  playlistChanged() {
    this.myPlaylists = null;
    this.emit('playlists');
  }
}

export const store = new Store();

// ---------------------------------------------------------------------------
// Persistent settings (localStorage)
// ---------------------------------------------------------------------------

const SETTINGS_KEY = 'quantm.settings';

// everything the "Reset visualizer" button restores
export const VISUALIZER_DEFAULTS = {
  visualizer: true,
  visualizerStyle: 'bars', // bars | mirror | wave | line | circle | dots
  visualizerColor: 'theme', // theme | accent | rainbow | custom
  visualizerColorA: '#ff5500',
  visualizerColorB: '#8a2be2',
  visualizerBars: 18, // 6-64
  visualizerWidth: 120, // 60-280 px
  visualizerHeight: 34, // 20-56 px
  visualizerSensitivity: 1, // 0.5-2.5
  visualizerSmoothing: 0.78, // 0-0.95
  visualizerPeaks: false,
  visualizerGlow: false,
  visualizerPosition: 'right' // left | center | right
};

const defaults = {
  volume: 0.8,
  muted: false,
  shuffle: false,
  repeat: 'off', // off | all | one
  notifications: true,
  autoplayRelated: true,
  normalize: true,
  eq: { enabled: false, preset: 'Flat', preamp: 0, gains: [0, 0, 0, 0, 0] },
  resumeSession: true,
  discordStatus: true,
  discordIdle: true,        // keep a "Playing Quantm" status while nothing plays
  discordHideWhileGaming: true, // clear the status while another app is fullscreen, so Discord shows the game
  themeEffects: 'auto',     // auto (follow the system's reduce-motion setting) | on | off
  performanceMode: false,   // no blur, animations or visualizer
  performanceWhileGaming: true, // Performance mode on by itself while a game is fullscreen
  pauseWhenHidden: true,    // stop visuals and free memory while minimized
  speedMode: 'normal',      // normal | nightcore | slowed | custom
  playbackSpeed: 1,         // 0.5-2, used by custom
  keepPitch: true,          // custom speed keeps the original pitch
  crossfade: 0,             // seconds (0-12), 0 = off
  autoMix: false,           // DJ-style transitions: beat-matched, bass swap (automix.js)
  transitionStyle: 'blend', // Auto mix: blend / auto / dropcut / beatmatch / Lab DJ styles; pair overrides win
  beatmatchMaxStretch: DEFAULT_MAX_BRIDGE,   // Seamless DJ: max tempo bridge (+/-8% to +/-16%)
  beatmatchGlide: DEFAULT_GLIDE_PROFILE,     // Seamless DJ: tempo return speed (slow | balanced | brisk)
  beatmatchOutHold: DEFAULT_OUT_HOLD,        // Seamless DJ: how long the outgoing track stays audible (short | balanced | long | extended)
  beatmatchDropMode: DEFAULT_DROP_MODE,      // Seamless DJ: drop target mode (last | aggressive | outro)
  beatmatchRecalls: true,                    // Seamless DJ: rhythmic DJ bass tease & post-swap recalls
  beatmatchDualRamp: false,                  // Seamless DJ: default OFF (never change BPM mid-transition; adjust during calm moments after!)
  beatmatchMasterBpm: null,                  // Seamless DJ: null = Libre (default), 'smart' = Smart Match auto BPM, or 60..220 fixed BPM
  beatmatchSkipNoBeat: false,                // Seamless DJ: optionally skip queued tracks with no analyzable BPM
  djSmartMatch: false,                       // Seamless DJ: auto-pick & pre-analyze the best BPM+key matching track in the queue
  djDockAuto: true,                          // Auto-open the live Serato-style DJ Deck during transitions
  djAlternateDecks: true,                    // Alternate Left (A) <-> Right (B) decks after every transition
  djWaveStyle: 'serato',                     // DJ Deck waveform style: serato | rekordbox | minimeters | overlay
  djWaveSmooth: false,                       // Optional smooth Bezier waveform envelopes (default off: crisp 100 Hz bars)
  transitionTab: true,      // a small tab drops in during a transition and shows the fades (transition-tab.js)
  mixOrder: false,          // shuffle orders songs so each blends into the next (needs autoMix; mixorder.js)
  ...VISUALIZER_DEFAULTS
};

const savedSettings = safeParse(localStorage.getItem(SETTINGS_KEY));
export const settings = Object.assign({}, defaults, savedSettings);

const DJ_WAVE_STYLES = ['serato', 'rekordbox', 'minimeters', 'overlay'];
const normalizeDjWaveStyle = v => (DJ_WAVE_STYLES.includes(v) ? v : 'serato');

settings.eq = normalizeEqualizer(settings.eq);
settings.transitionStyle = transitionStyles().includes(settings.transitionStyle) ? settings.transitionStyle : defaults.transitionStyle;
settings.beatmatchMaxStretch = normalizeBridgeStretch(settings.beatmatchMaxStretch);
settings.beatmatchGlide = normalizeGlideProfile(settings.beatmatchGlide);
settings.beatmatchOutHold = normalizeOutHold(settings.beatmatchOutHold);
settings.beatmatchDropMode = normalizeDropMode(settings.beatmatchDropMode);
settings.beatmatchRecalls = settings.beatmatchRecalls !== false;
settings.beatmatchDualRamp = settings.beatmatchDualRamp === true;
settings.beatmatchMasterBpm = normalizeMasterBpmSetting(settings.beatmatchMasterBpm);
settings.beatmatchSkipNoBeat = settings.beatmatchSkipNoBeat === true;
settings.djSmartMatch = settings.djSmartMatch === true;
settings.djDockAuto = settings.djDockAuto !== false;
settings.djAlternateDecks = settings.djAlternateDecks !== false;
settings.djWaveStyle = normalizeDjWaveStyle(settings.djWaveStyle);
settings.djWaveSmooth = settings.djWaveSmooth === true;
// 1.2.2-dev.3 saved 'auto' as the default; smooth blend is the default now unless 'auto' was picked on purpose
if (savedSettings?.transitionStyle === 'auto' && !savedSettings.transitionStyleChosen) settings.transitionStyle = 'blend';
// Seamless DJ upgraded its default bridge cap from 0.14 to 'any' so no track is left un-beatmatched
if (savedSettings?.beatmatchMaxStretch === 0.14 && !savedSettings.beatmatchMaxStretchChosen) settings.beatmatchMaxStretch = 'any';
// Crisp 100 Hz bars are now the default unless the user explicitly enabled Smooth mode
if (savedSettings?.djWaveSmooth === true && !savedSettings.djWaveSmoothChosen) settings.djWaveSmooth = false;
// Never ramp BPM mid-transition by default (tempo adjustments happen in calm moments after the mix)
if (savedSettings?.beatmatchDualRamp === true && !savedSettings.beatmatchDualRampChosen) settings.beatmatchDualRamp = false;

export function saveSettings(patch) {
  if ('transitionStyle' in patch && !transitionStyles().includes(patch.transitionStyle)) patch = { ...patch, transitionStyle: defaults.transitionStyle };
  if ('beatmatchMaxStretch' in patch) patch = { ...patch, beatmatchMaxStretch: normalizeBridgeStretch(patch.beatmatchMaxStretch) };
  if ('beatmatchGlide' in patch) patch = { ...patch, beatmatchGlide: normalizeGlideProfile(patch.beatmatchGlide) };
  if ('beatmatchOutHold' in patch) patch = { ...patch, beatmatchOutHold: normalizeOutHold(patch.beatmatchOutHold) };
  if ('beatmatchDropMode' in patch) patch = { ...patch, beatmatchDropMode: normalizeDropMode(patch.beatmatchDropMode) };
  if ('beatmatchRecalls' in patch) patch = { ...patch, beatmatchRecalls: !!patch.beatmatchRecalls };
  if ('beatmatchDualRamp' in patch) patch = { ...patch, beatmatchDualRamp: !!patch.beatmatchDualRamp };
  if ('beatmatchMasterBpm' in patch) patch = { ...patch, beatmatchMasterBpm: normalizeMasterBpmSetting(patch.beatmatchMasterBpm) };
  if ('beatmatchSkipNoBeat' in patch) patch = { ...patch, beatmatchSkipNoBeat: !!patch.beatmatchSkipNoBeat };
  if ('djSmartMatch' in patch) patch = { ...patch, djSmartMatch: !!patch.djSmartMatch };
  if ('djDockAuto' in patch) patch = { ...patch, djDockAuto: !!patch.djDockAuto };
  if ('djAlternateDecks' in patch) patch = { ...patch, djAlternateDecks: !!patch.djAlternateDecks };
  if ('djWaveStyle' in patch) patch = { ...patch, djWaveStyle: normalizeDjWaveStyle(patch.djWaveStyle) };
  if ('djWaveSmooth' in patch) patch = { ...patch, djWaveSmooth: !!patch.djWaveSmooth };
  if (patch.eq) patch = { ...patch, eq: normalizeEqualizer(patch.eq) };
  Object.assign(settings, patch);
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  store.emit('settings', settings);
}

export function safeParse(text) {
  try { return JSON.parse(text) || {}; } catch (e) { return {}; }
}
