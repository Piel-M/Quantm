// Full-screen Serato-style DJ Booth view (#/dj) — Option B.
// Embeds the full-size live hardware console (dual scrolling waveforms, spinning jog platters,
// 6 animated EQ knobs, filters, motorized pitch & volume faders, phase meter) plus a clean
// minimal header (Auto mix, style switcher, Master BPM Libre/Auto/Fixe, Smart Match, Options popover)
// and the live Up Next crate with one-click Smart Match playlist organization.

import { h, clear, artwork, duration } from '../dom.js';
import { player } from '../player.js';
import { settings, saveSettings, store } from '../store.js';
import { createDjConsole, getDjDock } from '../dj-deck.js';
import { OUT_HOLD_PROFILES, DROP_MODE_PROFILES, normalizeOutHold, normalizeDropMode, normalizeMasterBpmSetting } from '../beatmatch.js';
import { camelot } from '../keys.js';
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
  const crateHint = h('div.dj-crate-hint', {
    title: 'Smart Match et Organiser ne réordonnent que la file d’attente locale en cours, jamais tes playlists SoundCloud.'
  });
  const organizeBtn = h('button.dj-organize-btn', {
    type: 'button',
    title: 'Scanne toute la playlist/favoris (Essentia WASM + cache IndexedDB) et trie la file locale en un set continu (Shuffle ON = ordre libre, Shuffle OFF = ordre souple). Stoppable/reprenable à tout moment sans jamais modifier SoundCloud.',
    onclick: () => {
      if (player.smartOrganize?.active) {
        player.cancelSmartOrganize?.();
      } else {
        if (settings.autoMix !== true) saveSettings({ autoMix: true, transitionStyle: 'beatmatch', transitionStyleChosen: true });
        if (settings.djSmartMatch !== true) saveSettings({ djSmartMatch: true });
        player.organizePlaylistSmartMatch?.();
      }
    }
  }, 'Organiser');

  const crateSection = h('section.dj-crate',
    h('header.dj-crate-head',
      h('div.dj-crate-head-l', h('h2', 'Up next'), crateCount),
      organizeBtn),
    crateHint,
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

  // Master BPM control: cycles cleanly Libre (default) -> Auto (Smart Match) -> Fixe XXX 🔒 (with -/+) -> Libre
  const bpmDecBtn = h('button.dj-bpm-step', {
    type: 'button',
    title: 'Master BPM -1',
    'aria-label': 'Diminuer Master BPM de 1',
    onclick: () => {
      const cur = normalizeMasterBpmSetting(settings.beatmatchMasterBpm);
      if (typeof cur === 'number') saveSettings({ beatmatchMasterBpm: Math.max(60, Math.round(cur - 1)) });
    }
  }, '−');
  const bpmLockBtn = h('button.dj-chip.dj-bpm-lock', {
    type: 'button',
    title: 'Cliquer pour alterner : BPM Libre (recommandé, glisse en temps calme) → BPM Auto Smart → BPM Fixe 🔒',
    onclick: () => {
      const cur = normalizeMasterBpmSetting(settings.beatmatchMasterBpm);
      if (cur == null) {
        saveSettings({ beatmatchMasterBpm: 'smart' });
      } else if (cur === 'smart') {
        const snap = player.djSnapshot?.();
        const outDeck = snap?.activeSide === 'B' ? snap?.deckB : snap?.deckA;
        const measured = player.effectiveMasterBpm?.() || outDeck?.nativeBpm || outDeck?.liveBpm || player.audioBpmOf?.(player.current) || 170;
        const target = Math.max(60, Math.min(220, Math.round(measured)));
        saveSettings({ beatmatchMasterBpm: target });
      } else {
        saveSettings({ beatmatchMasterBpm: null });
      }
    }
  }, 'BPM: Libre');
  const bpmIncBtn = h('button.dj-bpm-step', {
    type: 'button',
    title: 'Master BPM +1',
    'aria-label': 'Augmenter Master BPM de 1',
    onclick: () => {
      const cur = normalizeMasterBpmSetting(settings.beatmatchMasterBpm);
      if (typeof cur === 'number') saveSettings({ beatmatchMasterBpm: Math.min(220, Math.round(cur + 1)) });
    }
  }, '+');
  const masterBpmGroup = h('div.dj-master-bpm', bpmDecBtn, bpmLockBtn, bpmIncBtn);

  const smartMatchToggle = h('button.dj-chip', {
    type: 'button',
    title: 'Mode Auto-DJ facile : analyse en avance la file et choisit le prochain morceau le plus compatible (BPM + tonalité)',
    onclick: () => {
      const next = settings.djSmartMatch !== true;
      saveSettings({ djSmartMatch: next });
      if (next) {
        Promise.resolve(player.ensureFullCollectionLoaded?.({ silent: true })).then(() => {
          player.applySmartMatch?.({ force: true });
          player.scanUpcomingQueue?.();
        });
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
    optRow('Maintien sortante', 'Durée du fondu & hi-hats sortants', holdBtn),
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
    const masterMode = normalizeMasterBpmSetting(settings.beatmatchMasterBpm);
    const effMaster = player.effectiveMasterBpm?.();

    autoToggle.classList.toggle('active', on);
    autoToggle.setAttribute('aria-pressed', String(on));
    autoToggle.textContent = on ? 'Auto mix: On' : 'Auto mix: Off';

    styleChips.forEach(chip => {
      const active = on && settings.transitionStyle === chip.dataset.style;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-pressed', String(active));
    });

    masterBpmGroup.hidden = !isBm;
    const isFixed = typeof masterMode === 'number';
    const isSmart = masterMode === 'smart';
    bpmDecBtn.hidden = !isFixed;
    bpmIncBtn.hidden = !isFixed;
    bpmLockBtn.classList.toggle('active', isFixed || isSmart);
    bpmLockBtn.setAttribute('aria-pressed', String(isFixed || isSmart));
    bpmLockBtn.textContent = isFixed
      ? `BPM: ${masterMode} 🔒`
      : isSmart
        ? (effMaster ? `BPM: Auto (${effMaster})` : 'BPM: Auto')
        : 'BPM: Libre';

    const smartOn = settings.djSmartMatch === true;
    smartMatchToggle.hidden = !isBm;
    smartMatchToggle.classList.toggle('active', smartOn);
    smartMatchToggle.setAttribute('aria-pressed', String(smartOn));
    smartMatchToggle.textContent = smartOn ? 'Smart Match: On' : 'Smart Match';

    const org = player.smartOrganize;
    if (org?.active) {
      organizeBtn.classList.add('running');
      if (org.loadingList) {
        organizeBtn.textContent = 'Chargement…';
        crateHint.textContent = 'Chargement de toute la playlist / favoris SoundCloud…';
      } else {
        organizeBtn.textContent = `Stop (${org.done}/${org.total})`;
        crateHint.textContent = `Scan Essentia (${org.done}/${org.total}) · tri de toute la file locale…`;
      }
    } else {
      organizeBtn.classList.remove('running');
      organizeBtn.textContent = 'Organiser';
      if (org?.organizedMode) {
        const modeTxt = org.organizedMode === 'free' ? 'ordre libre' : 'ordre souple';
        crateHint.textContent = `File locale triée (${modeTxt}) · % = transition chaînée`;
      } else if (smartOn && isBm) {
        crateHint.textContent = 'Smart Match : choisit auto le meilleur dans toute la file locale';
      } else {
        crateHint.textContent = 'File locale dans l’ordre · clique Organiser pour trier';
      }
    }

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
  cleanups.push(player.on('automix', syncControls));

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
    let slice = queue.slice(start, start + 40).map((track, offset) => ({ track, idx: start + offset }));
    // When repeat === 'all' on the last track, mirror the wrap-around track that Deck B actually loads!
    if (!f && player.repeat === 'all' && queue.length > 1 && player.index === queue.length - 1) {
      slice = [...slice, { track: queue[0], idx: 0 }];
    }
    const snap = player.djSnapshot?.();
    const activeSide = snap?.activeSide || 'A';
    const nextSide = snap?.incomingSide || 'B';
    const outDeckSnap = activeSide === 'B' ? snap?.deckB : snap?.deckA;
    const inDeckSnap = activeSide === 'B' ? snap?.deckA : snap?.deckB;
    const smartAnchor = f ? f.to : player.current;
    const isOrganized = !!player.smartOrganize?.organizedMode;
    const promotedId = player.smartPromotedId ?? null;

    const rows = slice.map(({ track, idx }, offset) => {
      const current = offset === 0;
      const next = offset === 1;
      // NEVER display aliased 5 Hz SoundCloud waveform BPM guesses: only real audio/deck/explicit BPMs!
      const liveBpm = current ? outDeckSnap?.nativeBpm : next ? inDeckSnap?.nativeBpm : null;
      const realBpm = player.realBpmOf?.(track) ?? null;
      const bpm = liveBpm || realBpm || null;
      const keyObj = player.keyOf?.(track) || null;
      const keyCode = keyObj ? camelot(keyObj) : null;
      const scanning = !bpm && (!!player.analysisJobs?.has?.(track.id) || (next && snap?.state === 'preroll'));
      const note = offset > 0 && idx > 0 ? player.blendNote?.(idx - 1) : null;
      const compareRow = f ? offset > 1 : offset > 0;
      // When organized via Organiser, show chained transition compatibility (prev track -> this track)
      const prevTrack = isOrganized && offset > 0 ? slice[offset - 1]?.track : smartAnchor;
      const smart = compareRow ? player.smartMatchScore?.(track, prevTrack) : null;
      const smartPicked = !!(next && promotedId != null && track.id === promotedId && settings.djSmartMatch);
      const c = cues.getCues(track.id);
      const hasDrop = c.dropIn != null || c.dropOut != null;
      const side = current ? activeSide : next ? nextSide : null;
      return { track, idx, offset, current, next, side, bpm, keyCode, scanning, note, smart, smartPicked, hasDrop };
    });
    const sig = `${player.index}|${f ? 1 : 0}|${activeSide}|${player.shuffleMode}|${settings.djSmartMatch ? 1 : 0}|${isOrganized ? 1 : 0}|${promotedId ?? ''}|${player.repeat}|${rows.map(r => `${r.track.id}:${r.bpm ? Math.round(r.bpm * 10) : r.scanning ? 's' : ''}:${r.keyCode || ''}:${r.hasDrop ? 'd' : ''}:${r.smart?.score ?? ''}:${r.note?.text || ''}`).join(',')}`;
    if (sig === crateSig) return;
    crateSig = sig;
    clear(crateList);
    crateCount.textContent = `${Math.max(0, queue.length - start)} tracks`;
    if (!rows.length) {
      crateList.append(h('p.muted.small.dj-crate-empty', 'Queue is empty. Play a playlist or track to load the decks.'));
      return;
    }
    rows.forEach(({ track, idx, offset, current, next, side, bpm, keyCode, scanning, note, smart, smartPicked, hasDrop }) => {
      const locked = isLocked(track);
      const art = h('span.dj-crate-art');
      const src = artwork(track.artwork_url || track.user?.avatar_url, 't120x120');
      if (src) art.append(h('img', { src, alt: '', loading: 'lazy' }));
      const sideCls = side === 'A' ? '.side-a' : side === 'B' ? '.side-b' : '';
      const badges = [];
      if (smartPicked) badges.push(h('span.dj-crate-smart', { title: 'Choisi automatiquement par Smart Match dans la file locale' }, '★ Smart'));
      if (smart && (settings.djSmartMatch || isOrganized || next)) {
        const tier = smart.score >= 85 ? '.high' : smart.score >= 65 ? '.mid' : '.low';
        const refLabel = isOrganized ? 'Transition avec la piste précédente' : 'Compatibilité avec la piste en cours';
        const tip = `${refLabel} : ${smart.score}%${smart.stretchPct != null ? ` (tempo ±${smart.stretchPct}%)` : ''}${smart.keyRel?.to ? ` · ${smart.keyRel.to}` : ''}`;
        badges.push(h(`span.dj-crate-match${tier}`, { title: tip }, smart.label));
      }
      if (keyCode) badges.push(h('span.dj-crate-key', keyCode));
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
        h('span.dj-crate-sub',
          h('span.dj-crate-artist', track.user?.username || ''),
          badges.length ? h('span.dj-crate-badges', ...badges) : null)),
      h('span.dj-crate-meta',
        h('span.dj-crate-bpm', bpm ? `${Math.round(bpm)} BPM` : scanning ? 'Scan…' : '—'),
        h('span.dj-crate-dur', duration(track.duration)))));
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
