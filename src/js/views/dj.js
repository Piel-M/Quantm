// Full-screen Serato-style DJ Booth view (#/dj) — Option B.
// Embeds the full-size live hardware console (dual scrolling waveforms, spinning jog platters,
// 6 animated EQ knobs, filters, motorized pitch & volume faders, phase meter) plus a clean
// minimal header (Auto mix, style switcher, Master BPM lock, Smart Match, Options popover)
// and the live Up Next crate beside the mixer.

import { h, clear, artwork, duration } from '../dom.js';
import { player } from '../player.js';
import { settings, saveSettings, store } from '../store.js';
import { createDjConsole, getDjDock } from '../dj-deck.js';
import { OUT_HOLD_PROFILES, DROP_MODE_PROFILES, normalizeOutHold, normalizeDropMode, normalizeMasterBpm } from '../beatmatch.js';
import * as cues from '../cues.js';
import { isLocked, openInSoundCloud } from '../ui.js';

const PRIMARY_STYLES = [
  { id: 'beatmatch', label: 'Seamless DJ' },
  { id: 'blend', label: 'Blend' },
  { id: 'dropcut', label: 'Drop cut' }
];
const HOLD_ORDER = ['short', 'balanced', 'long', 'extended'];
const DROP_MODE_ORDER = ['last', 'aggressive', 'outro'];

export async function render(page) {
  const cleanups = [];
  document.documentElement.setAttribute('data-dj-booth', '');
  getDjDock()?.close();

  // Live Crate (embedded beside the mixer so the full DJ Booth fits cleanly with zero page scroll)
  const crateList = h('div.dj-crate-list', { role: 'list' });
  const crateCount = h('span.muted.small');
  const crateSection = h('section.dj-crate',
    h('header.dj-crate-head', h('h2', 'Up next'), crateCount),
    crateList);

  const consoleView = createDjConsole(player, { mode: 'booth', sidePanel: crateSection });

  // --- Primary minimal header controls (5 clean controls instead of 12 cluttered chips) ---
  const autoToggle = h('button.dj-chip', {
    type: 'button',
    onclick: () => saveSettings({ autoMix: settings.autoMix !== true })
  }, 'Auto mix');

  const styleChips = PRIMARY_STYLES.map(s => h('button.dj-chip', {
    type: 'button',
    dataset: { style: s.id },
    onclick: () => saveSettings({ autoMix: true, transitionStyle: s.id, transitionStyleChosen: true })
  }, s.label));

  // Master BPM lock control: Libre (auto) or locked fixed BPM (e.g. 170 BPM) with - / + ±1 BPM nudges
  const bpmDecBtn = h('button.dj-bpm-step', {
    type: 'button',
    title: 'Master BPM -1',
    'aria-label': 'Diminuer Master BPM de 1',
    onclick: () => {
      const cur = normalizeMasterBpm(settings.beatmatchMasterBpm);
      if (cur != null) saveSettings({ beatmatchMasterBpm: Math.max(60, Math.round(cur - 1)) });
    }
  }, '−');
  const bpmLockBtn = h('button.dj-chip.dj-bpm-lock', {
    type: 'button',
    title: 'Verrouiller un BPM fixe sur tout le set (cliquer pour verrouiller le BPM actuel ou déverrouiller)',
    onclick: () => {
      const cur = normalizeMasterBpm(settings.beatmatchMasterBpm);
      if (cur != null) {
        saveSettings({ beatmatchMasterBpm: null });
      } else {
        const snap = player.djSnapshot?.();
        const outDeck = snap?.activeSide === 'B' ? snap?.deckB : snap?.deckA;
        const measured = outDeck?.nativeBpm || outDeck?.liveBpm || player.audioBpmOf?.(player.current) || 170;
        const target = Math.max(60, Math.min(220, Math.round(measured)));
        saveSettings({ beatmatchMasterBpm: target });
      }
    }
  }, 'BPM: Libre');
  const bpmIncBtn = h('button.dj-bpm-step', {
    type: 'button',
    title: 'Master BPM +1',
    'aria-label': 'Augmenter Master BPM de 1',
    onclick: () => {
      const cur = normalizeMasterBpm(settings.beatmatchMasterBpm);
      if (cur != null) saveSettings({ beatmatchMasterBpm: Math.min(220, Math.round(cur + 1)) });
    }
  }, '+');
  const masterBpmGroup = h('div.dj-master-bpm', bpmDecBtn, bpmLockBtn, bpmIncBtn);

  const smartMatchToggle = h('button.dj-chip', {
    type: 'button',
    title: 'Mode facile : analyse en avance la file et choisit le prochain morceau le plus compatible (BPM + tonalité)',
    onclick: () => {
      const next = settings.djSmartMatch !== true;
      saveSettings({ djSmartMatch: next });
      if (next) {
        player.applySmartMatch?.({ force: true });
        player.scanUpcomingQueue?.();
      }
    }
  }, 'Smart Match');

  // --- Secondary controls tucked neatly inside the Options ▾ popover ---
  const optRow = (label, hint, valueBtn) => h('div.dj-opt-row',
    h('div.dj-opt-text', h('span.dj-opt-label', label), hint ? h('span.dj-opt-hint', hint) : null),
    valueBtn);

  const dropModeBtn = h('button.dj-opt-val', {
    type: 'button',
    onclick: () => {
      const cur = normalizeDropMode(settings.beatmatchDropMode);
      const next = DROP_MODE_ORDER[(DROP_MODE_ORDER.indexOf(cur) + 1) % DROP_MODE_ORDER.length];
      saveSettings({ beatmatchDropMode: next });
      player.mixPlan = null;
      player.checkCrossfade();
    }
  }, 'Dernier drop');

  const holdBtn = h('button.dj-opt-val', {
    type: 'button',
    onclick: () => {
      const cur = normalizeOutHold(settings.beatmatchOutHold);
      const next = HOLD_ORDER[(HOLD_ORDER.indexOf(cur) + 1) % HOLD_ORDER.length];
      saveSettings({ beatmatchOutHold: next });
      player.mixPlan = null;
      player.checkCrossfade();
    }
  }, 'Long');

  const recallsBtn = h('button.dj-opt-val', {
    type: 'button',
    onclick: () => saveSettings({ beatmatchRecalls: settings.beatmatchRecalls === false })
  }, 'On');

  const altDecksBtn = h('button.dj-opt-val', {
    type: 'button',
    onclick: () => saveSettings({ djAlternateDecks: settings.djAlternateDecks === false })
  }, 'Alterné');

  const skipNoBpmBtn = h('button.dj-opt-val', {
    type: 'button',
    onclick: () => saveSettings({ beatmatchSkipNoBeat: settings.beatmatchSkipNoBeat !== true })
  }, 'Off');

  const autoGenreBtn = h('button.dj-opt-val', {
    type: 'button',
    onclick: () => saveSettings({ autoMix: true, transitionStyle: 'auto', transitionStyleChosen: true })
  }, 'Activer');

  let optsOpen = false;
  const optsPopover = h('div.dj-opts-popover', { hidden: true, role: 'dialog', 'aria-label': 'Options DJ' },
    optRow('Cible de drop', 'Où placer le changement de basses', dropModeBtn),
    optRow('Maintien sortante', 'Durée des aigus / percus sortants', holdBtn),
    optRow('Rappels basses', 'Tease basses avant & après le swap', recallsBtn),
    optRow('Decks A / B', 'Alterner gauche/droite à chaque mix', altDecksBtn),
    optRow('Skip sans BPM', 'Passer les tracks sans kick détectable', skipNoBpmBtn),
    h('div.dj-opt-sep'),
    optRow('Mode Auto (genre)', 'Choisit Blend / Drop cut selon le style', autoGenreBtn),
    h('a.dj-opt-link', { href: '#/settings/automix' }, 'Tous les réglages Auto mix →'));

  const optsBtn = h('button.dj-chip.dj-opts-btn', {
    type: 'button',
    'aria-expanded': 'false',
    'aria-haspopup': 'true',
    onclick: (e) => {
      e.stopPropagation();
      setOptsOpen(!optsOpen);
    }
  }, 'Options ▾');

  const optsWrap = h('div.dj-opts-wrap', optsBtn, optsPopover);

  function setOptsOpen(next) {
    optsOpen = !!next;
    optsPopover.hidden = !optsOpen;
    optsBtn.classList.toggle('active', optsOpen);
    optsBtn.setAttribute('aria-expanded', String(optsOpen));
  }

  const onDocClick = (e) => { if (optsOpen && !optsWrap.contains(e.target)) setOptsOpen(false); };
  const onDocKey = (e) => { if (optsOpen && e.key === 'Escape') setOptsOpen(false); };
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKey);
  cleanups.push(() => {
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onDocKey);
  });

  const syncControls = () => {
    const on = settings.autoMix === true;
    const isBm = on && settings.transitionStyle === 'beatmatch';
    const skipOn = settings.beatmatchSkipNoBeat === true;
    const altOn = settings.djAlternateDecks !== false;
    const dropModeId = normalizeDropMode(settings.beatmatchDropMode);
    const dropModeLabel = DROP_MODE_PROFILES[dropModeId].shortLabel;
    const holdId = normalizeOutHold(settings.beatmatchOutHold);
    const holdLabel = OUT_HOLD_PROFILES[holdId].label.replace(' (default)', '');
    const masterBpm = normalizeMasterBpm(settings.beatmatchMasterBpm);

    autoToggle.classList.toggle('active', on);
    autoToggle.setAttribute('aria-pressed', String(on));
    autoToggle.textContent = on ? 'Auto mix: On' : 'Auto mix: Off';

    styleChips.forEach(chip => {
      const active = on && settings.transitionStyle === chip.dataset.style;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-pressed', String(active));
    });

    masterBpmGroup.hidden = !isBm;
    const locked = masterBpm != null;
    bpmDecBtn.hidden = !locked;
    bpmIncBtn.hidden = !locked;
    bpmLockBtn.classList.toggle('active', locked);
    bpmLockBtn.setAttribute('aria-pressed', String(locked));
    bpmLockBtn.textContent = locked ? `BPM: ${masterBpm} 🔒` : 'BPM: Libre';

    const smartOn = settings.djSmartMatch === true;
    smartMatchToggle.hidden = !isBm;
    smartMatchToggle.classList.toggle('active', smartOn);
    smartMatchToggle.setAttribute('aria-pressed', String(smartOn));
    smartMatchToggle.textContent = smartOn ? 'Smart Match: On' : 'Smart Match';

    dropModeBtn.textContent = dropModeLabel;
    dropModeBtn.classList.toggle('active', dropModeId !== 'outro');

    holdBtn.textContent = holdLabel;
    holdBtn.classList.toggle('active', holdId === 'long' || holdId === 'extended');

    const recallsOn = settings.beatmatchRecalls !== false;
    recallsBtn.textContent = recallsOn ? 'On' : 'Off';
    recallsBtn.classList.toggle('active', recallsOn);

    altDecksBtn.textContent = altOn ? 'Alterné' : 'Fixe';
    altDecksBtn.classList.toggle('active', altOn);

    skipNoBpmBtn.textContent = skipOn ? 'On' : 'Off';
    skipNoBpmBtn.classList.toggle('active', skipOn);

    const autoGenreActive = on && settings.transitionStyle === 'auto';
    autoGenreBtn.textContent = autoGenreActive ? 'Actif' : 'Activer';
    autoGenreBtn.classList.toggle('active', autoGenreActive);
  };
  syncControls();
  cleanups.push(store.on('settings', syncControls));

  const toolbar = h('div.dj-booth-bar',
    h('div.dj-booth-title', h('h1', 'DJ Booth')),
    h('div.dj-booth-controls',
      autoToggle,
      h('div.dj-chip-group', styleChips),
      masterBpmGroup,
      smartMatchToggle,
      optsWrap));

  let crateSig = '';

  const renderCrate = () => {
    const queue = player.queue || [];
    const f = player.fading;
    // During an active crossfade, player.index has already advanced to f.to: keep f.from as row 0 so
    // the Up next crate stays 100% synchronized with Deck A and Deck B instead of shifting by 1!
    const start = f ? Math.max(0, player.index - 1) : Math.max(0, player.index);
    const curIdx = f ? start : player.index;
    const nextIdx = curIdx + 1;
    const slice = queue.slice(start, start + 40);
    const snap = player.djSnapshot?.();
    const activeSide = snap?.activeSide || 'A';
    const nextSide = snap?.incomingSide || 'B';
    const outDeckSnap = activeSide === 'B' ? snap?.deckB : snap?.deckA;
    const inDeckSnap = activeSide === 'B' ? snap?.deckA : snap?.deckB;
    const smartAnchor = f ? f.to : player.current;

    const rows = slice.map((track, offset) => {
      const idx = start + offset;
      const current = idx === curIdx;
      const next = idx === nextIdx;
      // NEVER display aliased 5 Hz SoundCloud waveform BPM guesses: only real audio/deck/explicit BPMs!
      const liveBpm = current ? outDeckSnap?.nativeBpm : next ? inDeckSnap?.nativeBpm : null;
      const realBpm = player.realBpmOf?.(track) ?? null;
      const bpm = liveBpm || realBpm || null;
      const scanning = !bpm && (!!player.analysisJobs?.has?.(track.id) || (next && snap?.state === 'preroll'));
      const note = offset > 0 ? player.blendNote?.(idx - 1) : null;
      const compareRow = f ? idx > nextIdx : offset > 0;
      const smart = compareRow ? player.smartMatchScore?.(track, smartAnchor) : null;
      const c = cues.getCues(track.id);
      const hasDrop = c.dropIn != null || c.dropOut != null;
      const side = current ? activeSide : next ? nextSide : null;
      return { track, idx, offset, current, next, side, bpm, scanning, note, smart, hasDrop };
    });
    const sig = `${player.index}|${f ? 1 : 0}|${activeSide}|${player.shuffleMode}|${settings.djSmartMatch ? 1 : 0}|${rows.map(r => `${r.track.id}:${r.bpm ? Math.round(r.bpm * 10) : r.scanning ? 's' : ''}:${r.hasDrop ? 'd' : ''}:${r.smart?.score ?? ''}:${r.note?.text || ''}`).join(',')}`;
    if (sig === crateSig) return;
    crateSig = sig;
    clear(crateList);
    crateCount.textContent = `${Math.max(0, queue.length - start)} tracks`;
    if (!rows.length) {
      crateList.append(h('p.muted.small.dj-crate-empty', 'Queue is empty. Play a playlist or track to load the decks.'));
      return;
    }
    rows.forEach(({ track, idx, offset, current, next, side, bpm, scanning, note, smart, hasDrop }) => {
      const locked = isLocked(track);
      const art = h('span.dj-crate-art');
      const src = artwork(track.artwork_url || track.user?.avatar_url, 't120x120');
      if (src) art.append(h('img', { src, alt: '', loading: 'lazy' }));
      const sideCls = side === 'A' ? '.side-a' : side === 'B' ? '.side-b' : '';
      const badges = [];
      if (smart && (settings.djSmartMatch || next)) {
        const tier = smart.score >= 85 ? '.high' : smart.score >= 65 ? '.mid' : '.low';
        const tip = `Compatibilité DJ : ${smart.score}%${smart.stretchPct != null ? ` (tempo ±${smart.stretchPct}%)` : ''}${smart.keyRel?.to ? ` · ${smart.keyRel.to}` : ''}`;
        badges.push(h(`span.dj-crate-match${tier}`, { title: tip }, smart.label));
      }
      if (hasDrop) badges.push(h('span.dj-crate-drop', 'DROP'));
      else if (!badges.length && note) badges.push(h('span.dj-crate-note' + (note.ok === true ? '.good' : note.ok === false ? '.warn' : ''), note.text));
      crateList.append(h('button.dj-crate-row' + (current ? '.current' : next ? '.next' : '') + sideCls, {
        type: 'button',
        role: 'listitem',
        onclick: () => locked ? openInSoundCloud(track) : player.jump(idx)
      },
      h('span.dj-crate-idx', side || String(offset + 1)),
      art,
      h('span.dj-crate-info',
        h('span.dj-crate-name', track.title || 'Untitled'),
        h('span.dj-crate-artist', track.user?.username || '')),
      h('span.dj-crate-badges', ...badges),
      h('span.dj-crate-bpm', bpm ? `${Math.round(bpm)} BPM` : scanning ? 'Scan…' : '—'),
      h('span.dj-crate-dur', duration(track.duration))));
    });
  };

  renderCrate();
  for (const ev of ['queue', 'track', 'modes', 'automix', 'transition']) cleanups.push(player.on(ev, renderCrate));
  cleanups.push(cues.cueEvents.on('change', renderCrate));
  const crateTimer = setInterval(renderCrate, 1000);
  cleanups.push(() => clearInterval(crateTimer));

  page.append(h('div.dj-booth-page', toolbar, consoleView.el));
  consoleView.start();

  return () => {
    document.documentElement.removeAttribute('data-dj-booth');
    consoleView.destroy();
    cleanups.forEach(fn => fn());
  };
}
