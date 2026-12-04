// Full-screen Serato-style DJ Booth view (#/dj) — Option B.
// Embeds the full-size live hardware console (dual scrolling waveforms, spinning jog platters,
// 6 animated EQ knobs, filters, motorized pitch & volume faders, phase meter) plus quick mode
// switching and the live queue crate underneath.

import { h, clear, artwork, duration } from '../dom.js';
import { player } from '../player.js';
import { settings, saveSettings, store } from '../store.js';
import { createDjConsole, getDjDock } from '../dj-deck.js';
import { OUT_HOLD_PROFILES, DROP_MODE_PROFILES, normalizeOutHold, normalizeDropMode } from '../beatmatch.js';
import * as cues from '../cues.js';
import { isLocked, openInSoundCloud } from '../ui.js';

const QUICK_STYLES = [
  { id: 'beatmatch', label: 'Seamless DJ' },
  { id: 'blend', label: 'Smooth blend' },
  { id: 'auto', label: 'Auto' },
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

  // Compact single-row toolbar (Auto mix, style switcher, deck alternation, outgoing hold, skip no-BPM, settings)
  const autoToggle = h('button.dj-chip', {
    type: 'button',
    onclick: () => saveSettings({ autoMix: settings.autoMix !== true })
  }, 'Auto mix');

  const altDecksToggle = h('button.dj-chip', {
    type: 'button',
    title: 'Alterner automatiquement Deck A (gauche) et Deck B (droite) à chaque transition',
    onclick: () => saveSettings({ djAlternateDecks: settings.djAlternateDecks === false })
  }, 'Alternance A/B');

  const dropModeToggle = h('button.dj-chip', {
    type: 'button',
    title: 'Cible de transition Seamless DJ : Dernier drop / Agressif (drop rapide) / Outro',
    onclick: () => {
      const cur = normalizeDropMode(settings.beatmatchDropMode);
      const next = DROP_MODE_ORDER[(DROP_MODE_ORDER.indexOf(cur) + 1) % DROP_MODE_ORDER.length];
      saveSettings({ beatmatchDropMode: next });
      player.mixPlan = null;
      player.checkCrossfade();
    }
  }, 'Drop: Dernier drop');

  const holdToggle = h('button.dj-chip', {
    type: 'button',
    title: 'Durée de maintien de la track sortante dans le mix (cliquer pour changer)',
    onclick: () => {
      const cur = normalizeOutHold(settings.beatmatchOutHold);
      const next = HOLD_ORDER[(HOLD_ORDER.indexOf(cur) + 1) % HOLD_ORDER.length];
      saveSettings({ beatmatchOutHold: next });
      player.mixPlan = null;
      player.checkCrossfade();
    }
  }, 'Sortante: Long');

  const recallsToggle = h('button.dj-chip', {
    type: 'button',
    title: 'Rappels rythmiques des basses (Bass Tease avant le swap + rappel de A après le swap)',
    onclick: () => saveSettings({ beatmatchRecalls: settings.beatmatchRecalls === false })
  }, 'Rappels: On');

  const smartMatchToggle = h('button.dj-chip', {
    type: 'button',
    title: 'Mode Auto-DJ facile : analyse en avance la file et choisit automatiquement le prochain morceau qui match le mieux (BPM + tonalité)',
    onclick: () => {
      const next = settings.djSmartMatch !== true;
      saveSettings({ djSmartMatch: next });
      if (next) {
        player.applySmartMatch?.({ force: true });
        player.scanUpcomingQueue?.();
      }
    }
  }, 'Smart Match');

  const skipNoBpmToggle = h('button.dj-chip', {
    type: 'button',
    title: 'Passer automatiquement les morceaux sans BPM analysable (Seamless DJ)',
    onclick: () => saveSettings({ beatmatchSkipNoBeat: settings.beatmatchSkipNoBeat !== true })
  }, 'Skip no-BPM');

  const styleChips = QUICK_STYLES.map(s => h('button.dj-chip', {
    type: 'button',
    dataset: { style: s.id },
    onclick: () => saveSettings({ autoMix: true, transitionStyle: s.id, transitionStyleChosen: true })
  }, s.label));

  const syncControls = () => {
    const on = settings.autoMix === true;
    const isBm = on && settings.transitionStyle === 'beatmatch';
    const skipOn = settings.beatmatchSkipNoBeat === true;
    const altOn = settings.djAlternateDecks !== false;
    const dropModeId = normalizeDropMode(settings.beatmatchDropMode);
    const dropModeLabel = DROP_MODE_PROFILES[dropModeId].shortLabel;
    const holdId = normalizeOutHold(settings.beatmatchOutHold);
    const holdLabel = OUT_HOLD_PROFILES[holdId].label.replace(' (default)', '');

    autoToggle.classList.toggle('active', on);
    autoToggle.setAttribute('aria-pressed', String(on));
    autoToggle.textContent = on ? 'Auto mix: On' : 'Auto mix: Off';

    altDecksToggle.classList.toggle('active', altOn);
    altDecksToggle.setAttribute('aria-pressed', String(altOn));
    altDecksToggle.textContent = altOn ? 'A/B: Alterné' : 'A/B: Fixe';

    const smartOn = settings.djSmartMatch === true;
    smartMatchToggle.hidden = !isBm;
    smartMatchToggle.classList.toggle('active', smartOn);
    smartMatchToggle.setAttribute('aria-pressed', String(smartOn));
    smartMatchToggle.textContent = smartOn ? 'Smart Match: On' : 'Smart Match';

    dropModeToggle.hidden = !isBm;
    dropModeToggle.classList.toggle('active', dropModeId !== 'outro');
    dropModeToggle.textContent = `Drop: ${dropModeLabel}`;

    holdToggle.hidden = !isBm;
    holdToggle.classList.toggle('active', holdId === 'long' || holdId === 'extended');
    holdToggle.textContent = `Sortante: ${holdLabel}`;

    const recallsOn = settings.beatmatchRecalls !== false;
    recallsToggle.hidden = !isBm;
    recallsToggle.classList.toggle('active', recallsOn);
    recallsToggle.setAttribute('aria-pressed', String(recallsOn));
    recallsToggle.textContent = recallsOn ? 'Rappels: On' : 'Rappels: Off';

    skipNoBpmToggle.hidden = !isBm;
    skipNoBpmToggle.classList.toggle('active', skipOn);
    skipNoBpmToggle.setAttribute('aria-pressed', String(skipOn));
    skipNoBpmToggle.textContent = skipOn ? 'Skip no-BPM: On' : 'Skip no-BPM';

    styleChips.forEach(chip => {
      const active = on && settings.transitionStyle === chip.dataset.style;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-pressed', String(active));
    });
  };
  syncControls();
  cleanups.push(store.on('settings', syncControls));

  const toolbar = h('div.dj-booth-bar',
    h('div.dj-booth-title', h('h1', 'DJ Booth')),
    h('div.dj-booth-controls',
      autoToggle,
      h('div.dj-chip-group', styleChips),
      smartMatchToggle,
      dropModeToggle,
      recallsToggle,
      altDecksToggle,
      holdToggle,
      skipNoBpmToggle,
      h('a.btn.btn-outline.btn-sm', { href: '#/settings/automix' }, 'Settings')));

  let crateSig = '';

  const renderCrate = () => {
    const queue = player.queue || [];
    const start = Math.max(0, player.index);
    const slice = queue.slice(start, start + 40);
    const snap = player.djSnapshot?.();
    const activeSide = snap?.activeSide || 'A';
    const nextSide = snap?.incomingSide || 'B';
    const outDeckSnap = activeSide === 'B' ? snap?.deckB : snap?.deckA;
    const inDeckSnap = activeSide === 'B' ? snap?.deckA : snap?.deckB;

    const rows = slice.map((track, offset) => {
      const idx = start + offset;
      const current = idx === player.index;
      const next = idx === player.index + 1;
      const feat = player.mixFeatures?.(track);
      const liveBpm = current ? outDeckSnap?.nativeBpm : next ? inDeckSnap?.nativeBpm : null;
      const bpm = liveBpm || feat?.bpm || null;
      const scanning = next && !bpm && snap?.state === 'preroll';
      const note = offset > 0 ? player.blendNote?.(idx - 1) : null;
      const smart = offset > 0 ? player.smartMatchScore?.(track) : null;
      const c = cues.getCues(track.id);
      const hasDrop = c.dropIn != null || c.dropOut != null;
      const side = current ? activeSide : next ? nextSide : null;
      return { track, idx, offset, current, next, side, bpm, scanning, note, smart, hasDrop };
    });
    const sig = `${player.index}|${activeSide}|${player.shuffleMode}|${settings.djSmartMatch ? 1 : 0}|${rows.map(r => `${r.track.id}:${r.bpm ? Math.round(r.bpm * 10) : r.scanning ? 's' : ''}:${r.hasDrop ? 'd' : ''}:${r.smart?.score ?? ''}:${r.note?.text || ''}`).join(',')}`;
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
  for (const ev of ['queue', 'track', 'modes', 'automix']) cleanups.push(player.on(ev, renderCrate));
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
