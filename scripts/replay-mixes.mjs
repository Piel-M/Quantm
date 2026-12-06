#!/usr/bin/env node
// Replay bench (docs/ROADMAP.md H2.1): re-run the CURRENT kick aligner and decoder-offset measurement on the
// transitions captured live in ~/.config/Quantm/logs/dj-replay/*.json, and compare with what the build that
// played them decided and with the measured mix outcome (snaps, maxAudio).
//
//   node scripts/replay-mixes.mjs                 # every fiche in the default folder
//   node scripts/replay-mixes.mjs <dir|file...>   # given folders / fiches
//   node scripts/replay-mixes.mjs --last 10       # newest 10 fiches
//   node scripts/replay-mixes.mjs --signal rms    # replay with another kick event (low | attack | rms, dj-tuning.js)
//
// Flags after the ratio: L = ratio locked, C = ratio confirmed by both decks' own kick tempos, A = kick-attack alignment
// (fiches v2 carry mids and highs; v1 fiches replay on the < 200 Hz band only).
// Fiches are local data derived from the user's tracks: never commit them.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { alignTransitionKicks, measureDecodeOffset } from '../src/js/track-analyzer.js';
import { djTuning, KICK_SIGNALS } from '../src/js/dj-tuning.js';

export const DEFAULT_DIR = path.join(os.homedir(), '.config', 'Quantm', 'logs', 'dj-replay');

/** Bands window stored in a fiche -> bands object + origin (seconds) to shift absolute times. */
function windowBands(w) {
  const low = Uint8Array.from(w.low);
  const bands = { rate: w.rate, duration: low.length / w.rate, low };
  // fiches v2 (seamless28) also carry mids and highs: the aligner then works on kick attacks (H1.9)
  if (w.mid?.length === w.low.length && w.high?.length === w.low.length) {
    bands.mid = Uint8Array.from(w.mid);
    bands.high = Uint8Array.from(w.high);
  }
  if (w.rms?.length === w.low.length) bands.rms = Uint8Array.from(w.rms);
  return { bands, origin: w.origin };
}

/**
 * Re-run the current aligner (and decoder-offset measurement when the preroll was captured) on one fiche.
 * `signal`: kick event to align ('low' | 'attack' | 'rms', dj-tuning.js); default the engine's shipped default.
 */
export function replayFiche(fiche, { signal = djTuning.kickSignal } = {}) {
  const out = windowBands(fiche.bandsOut);
  const inn = windowBands(fiche.bandsIn);
  const input = fiche.kaInput;
  const diag = {};
  const ka = alignTransitionKicks(out.bands, inn.bands, {
    ...input,
    startOut: input.startOut - out.origin,
    startIn: input.startIn - inn.origin,
    signal,
    diag
  });
  let decIn = null;
  if (fiche.preIn?.bands && fiche.preIn.samples?.length) {
    const pre = windowBands(fiche.preIn.bands);
    const samples = fiche.preIn.samples.map(([t, v]) => ({ t: t - pre.origin, v }));
    const res = measureDecodeOffset(samples, pre.bands, {
      delayMediaSec: fiche.preIn.delaySec || 0,
      beatPeriod: fiche.in?.grid?.period || 0.4
    });
    decIn = res ? res.offsetSec : null;
  }
  return {
    ka: ka ? {
      ratioDelta: ka.ratioDelta, shiftInSec: ka.shiftInSec, matchedKicks: ka.matchedKicks, totalKicks: ka.totalKicks,
      hitSpanSec: ka.hitSpanSec, ratioLocked: ka.ratioLocked, ratioConfirmed: !!ka.ratioConfirmed, signal: ka.signal
    } : null,
    skip: ka ? null : diag.reason || 'unknown',
    decIn
  };
}

const pct = v => (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%';
const ms = v => (v >= 0 ? '+' : '') + Math.round(v * 1000) + 'ms';
const short = (s, n = 22) => (s || '?').length > n ? (s || '?').slice(0, n - 1) + '…' : (s || '?');
const kaText = ka => ka ? `${pct(ka.ratioDelta)} ${ms(ka.shiftInSec)} ${ka.matchedKicks}/${ka.totalKicks}${ka.ratioLocked ? ' L' : ''}${ka.ratioConfirmed ? ' C' : ''}${ka.signal === 'attack' ? ' A' : ''}` : null;

function listFiches(args) {
  const files = [];
  const targets = args.length ? args : [DEFAULT_DIR];
  for (const t of targets) {
    if (!fs.existsSync(t)) continue;
    if (fs.statSync(t).isDirectory()) {
      for (const f of fs.readdirSync(t).filter(f => f.endsWith('.json')).sort()) files.push(path.join(t, f));
    } else files.push(t);
  }
  return files;
}

function main(argv) {
  let last = 0;
  let signal = djTuning.kickSignal;
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--last') last = Number(argv[++i]) || 0;
    else if (argv[i] === '--signal') {
      signal = argv[++i];
      if (!KICK_SIGNALS.includes(signal)) { console.log(`--signal must be one of ${KICK_SIGNALS.join(', ')}`); return; }
    }
    else args.push(argv[i]);
  }
  let files = listFiches(args);
  if (last > 0) files = files.slice(-last);
  if (!files.length) {
    console.log(`No replay fiche found (${args.length ? args.join(' ') : DEFAULT_DIR}). They are written by builds >= seamless26 at the end of each Seamless DJ transition.`);
    return;
  }
  let changed = 0;
  console.log('date                 out -> in                                      played (ratio shift kicks)      replayed now                    decB live/now     outcome');
  for (const file of files) {
    let fiche;
    try { fiche = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { console.log(`${path.basename(file)}: unreadable`); continue; }
    const now = replayFiche(fiche, { signal });
    const played = kaText(fiche.ka) || `skip ${fiche.kaSkip?.reason || '?'}`;
    const replayed = kaText(now.ka) || `skip ${now.skip}`;
    if (played !== replayed) changed++;
    const decLive = fiche.decOff ? `${ms(fiche.decOff.in)}(${fiche.decOff.src || '?'})` : '?';
    const decNow = now.decIn == null ? '-' : ms(now.decIn);
    const oc = fiche.outcome ? `${fiche.outcome.kind} snaps=${fiche.outcome.snaps} max=${fiche.outcome.maxAudioMs}ms` : 'no outcome';
    console.log([
      (fiche.at || '').slice(0, 19).padEnd(20),
      `${short(fiche.out?.title)} -> ${short(fiche.in?.title)}`.padEnd(47),
      played.padEnd(31),
      replayed.padEnd(31),
      `${decLive}/${decNow}`.padEnd(17),
      oc
    ].join(' '));
  }
  console.log(`\n${files.length} fiche(s), ${changed} where the current aligner decides differently from the build that played it.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
