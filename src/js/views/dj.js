// Full-screen Serato-style DJ Booth view (#/dj) — Option B.
// Embeds the full-size live hardware console (dual scrolling waveforms, spinning jog platters,
// 6 animated EQ knobs, filters, motorized pitch & volume faders, phase meter) plus quick mode
// switching and the live queue crate underneath.

import { h, clear, artwork, duration } from '../dom.js';
import { player } from '../player.js';
import { settings, saveSettings, store } from '../store.js';
import { createDjConsole, getDjDock } from '../dj-deck.js';
import { isLocked, openInSoundCloud } from '../ui.js';

const QUICK_STYLES = [
  { id: 'beatmatch', label: 'Seamless DJ' },
  { id: 'blend', label: 'Smooth blend' },
  { id: 'auto', label: 'Auto' },
  { id: 'dropcut', label: 'Drop cut' }
];

export async function render(page) {
  const cleanups = [];
  document.documentElement.setAttribute('data-dj-booth', '');
  getDjDock()?.close();

  const consoleView = createDjConsole(player, { mode: 'booth' });

  // Quick controls strip (Auto mix toggle, style switcher, settings link)
  const autoToggle = h('button.dj-chip', {
    type: 'button',
    onclick: () => saveSettings({ autoMix: settings.autoMix !== true })
  }, 'Auto mix');

  const styleChips = QUICK_STYLES.map(s => h('button.dj-chip', {
    type: 'button',
    dataset: { style: s.id },
    onclick: () => saveSettings({ autoMix: true, transitionStyle: s.id, transitionStyleChosen: true })
  }, s.label));

  const syncControls = () => {
    const on = settings.autoMix === true;
    autoToggle.classList.toggle('active', on);
    autoToggle.setAttribute('aria-pressed', String(on));
    autoToggle.textContent = on ? 'Auto mix: On' : 'Auto mix: Off';
    styleChips.forEach(chip => {
      const active = on && settings.transitionStyle === chip.dataset.style;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-pressed', String(active));
    });
  };
  syncControls();
  cleanups.push(store.on('settings', syncControls));

  const toolbar = h('div.dj-booth-bar',
    h('div.dj-booth-title',
      h('h1', 'DJ Booth'),
      h('span.muted.small', 'Live beatmatch, EQ and tempo glide')),
    h('div.dj-booth-controls',
      autoToggle,
      h('div.dj-chip-group', styleChips),
      h('a.btn.btn-outline.btn-sm', { href: '#/settings/automix' }, 'Auto mix settings')));

  // Live Crate (upcoming queue with BPM & blend notes)
  const crateList = h('div.dj-crate-list', { role: 'list' });
  const crateCount = h('span.muted.small');
  let crateSig = '';

  const renderCrate = () => {
    const queue = player.queue || [];
    const start = Math.max(0, player.index);
    const slice = queue.slice(start, start + 40);
    const sig = `${player.index}|${player.shuffleMode}|${slice.map(t => t.id).join(',')}`;
    if (sig === crateSig) return;
    crateSig = sig;
    clear(crateList);
    crateCount.textContent = `${Math.max(0, queue.length - start)} tracks in queue`;
    if (!slice.length) {
      crateList.append(h('p.muted.small.dj-crate-empty', 'Queue is empty. Play a playlist or track to load the decks.'));
      return;
    }
    slice.forEach((track, offset) => {
      const idx = start + offset;
      const current = idx === player.index;
      const next = idx === player.index + 1;
      const locked = isLocked(track);
      const feat = player.mixFeatures?.(track);
      const note = offset > 0 ? player.blendNote?.(idx - 1) : null;
      const art = h('span.dj-crate-art');
      const src = artwork(track.artwork_url || track.user?.avatar_url, 't120x120');
      if (src) art.append(h('img', { src, alt: '', loading: 'lazy' }));
      crateList.append(h('button.dj-crate-row' + (current ? '.current' : next ? '.next' : ''), {
        type: 'button',
        role: 'listitem',
        onclick: () => locked ? openInSoundCloud(track) : player.jump(idx)
      },
      h('span.dj-crate-idx', current ? 'A' : next ? 'B' : String(offset + 1)),
      art,
      h('span.dj-crate-info',
        h('span.dj-crate-name', track.title || 'Untitled'),
        h('span.dj-crate-artist', track.user?.username || '')),
      note ? h('span.dj-crate-note' + (note.ok === true ? '.good' : note.ok === false ? '.warn' : ''), note.text) : h('span.dj-crate-note'),
      h('span.dj-crate-bpm', feat?.bpm ? `${Math.round(feat.bpm)} BPM` : '—'),
      h('span.dj-crate-dur', duration(track.duration))));
    });
  };

  renderCrate();
  for (const ev of ['queue', 'track', 'modes', 'automix']) cleanups.push(player.on(ev, renderCrate));

  const crateSection = h('section.dj-crate',
    h('header.dj-crate-head', h('h2', 'Up next'), crateCount),
    crateList);

  page.append(h('div.dj-booth-page', toolbar, consoleView.el, crateSection));
  consoleView.start();

  return () => {
    document.documentElement.removeAttribute('data-dj-booth');
    consoleView.destroy();
    cleanups.forEach(fn => fn());
  };
}
