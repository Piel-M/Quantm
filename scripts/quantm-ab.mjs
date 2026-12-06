#!/usr/bin/env node
// A/B listening bench (docs/ROADMAP.md H2.12): plays the SAME transition in the running Quantm with two engine
// variants (dj-tuning.js kick signal), records both decks' positions every 20 ms while they mix, and judges each
// transition by itself: offset between the two decks' kicks AS HEARD (positions minus phase delays), per kick
// signal. Piel only listens and says which of #1 / #2 sounded better; the variants stay hidden until `reveal`.
//
//   env -u CHROME_DESKTOP QUANTM_DEBUG_PORT=9229 /opt/Quantm/quantm        # Quantm with the live test port
//   node scripts/quantm-ab.mjs run "Kaika" "Sad Fisherman" [--variants low,rms] [--mute] [--port N]
//   node scripts/quantm-ab.mjs judge <recording.json>     # re-judge a recording
//   node scripts/quantm-ab.mjs reveal [session.json]      # which variant was #1 / #2 (newest session by default)
//
// Both songs must be in the play queue (titles matched case-insensitively). --mute silences the speakers through
// the sleep-timer gain (analysers stay pre-fader), for objective runs without listening.
// Recordings and sessions are local data (~/.config/Quantm/logs/ab/), never committed.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { connect } from './quantm-live.mjs';
import { KICK_SIGNALS } from '../src/js/dj-tuning.js';

export const AB_DIR = path.join(os.homedir(), '.config', 'Quantm', 'logs', 'ab');

// ---------- judge (pure) ----------

const rise = (a, i) => Math.max(0, a[i] - Math.min(a[i - 1], a[i - 2], a[i - 3]));
const EVENT = {
  low: b => i => rise(b.low, i),
  attack: b => (b.mid && b.high ? i => Math.sqrt(rise(b.mid, i) * rise(b.high, i)) : null),
  rms: b => (b.rms ? i => rise(b.rms, i) : null)
};

/** One event per beat (strongest rise within ±45% of a beat) in media seconds [from, to], weak ones dropped. */
export function kickEvents(bands, signal, from, to, period) {
  const fn = EVENT[signal]?.(bands);
  if (!fn) return [];
  const rate = bands.rate, n = bands.low.length;
  const i0 = Math.max(3, Math.floor(from * rate)), i1 = Math.min(n - 1, Math.ceil(to * rate));
  const w = new Float32Array(Math.max(0, i1 - i0 + 1));
  for (let i = i0; i <= i1; i++) w[i - i0] = fn(i);
  const rad = Math.max(3, Math.round(period * 0.45 * rate));
  const out = [];
  for (let k = 0; k < w.length; k++) {
    const x = w[k];
    if (!(x > 0)) continue;
    let ok = true;
    for (let j = Math.max(0, k - rad); j <= Math.min(w.length - 1, k + rad); j++) {
      if ((j < k && w[j] > x) || (j > k && w[j] >= x)) { ok = false; break; }
    }
    if (ok) out.push({ t: (i0 + k - 0.35) / rate, w: x });
  }
  const sorted = out.map(e => e.w).sort((a, b) => a - b);
  const ref = sorted[Math.floor(sorted.length * 0.9)] || 0;
  return out.filter(e => e.w >= ref * 0.25);
}

/** Real time (ms, recorder clock) at which a deck's media time `media` was heard; null outside the recording. */
function heardAt(samples, deck, media) {
  const pos = deck === 'out' ? 1 : 2, rate = deck === 'out' ? 3 : 4, delay = deck === 'out' ? 5 : 6;
  const h = s => s[pos] - s[delay] * s[rate];
  for (let k = 0; k + 1 < samples.length; k++) {
    const h0 = h(samples[k]), h1 = h(samples[k + 1]);
    if (h1 <= h0 || h1 - h0 > 0.5) continue; // pause, seek or phase step: no interpolation across it
    if (media >= h0 && media < h1) return samples[k][0] + (samples[k + 1][0] - samples[k][0]) * (media - h0) / (h1 - h0);
  }
  return null;
}

/**
 * Judge a recorded transition: for each kick signal, B-kick minus A-kick offset (ms, real time) of every A kick
 * that has a B kick within half a beat, per 4 s segment and overall. Positive = B late.
 */
export function judgeRecording(rec) {
  const s = rec.samples;
  if (!s?.length) return null;
  const hOut = x => x[1] - x[5] * x[3], hIn = x => x[2] - x[6] * x[4];
  const outFrom = Math.min(...s.map(hOut)), outTo = Math.max(...s.map(hOut));
  const inFrom = Math.min(...s.map(hIn)), inTo = Math.max(...s.map(hIn));
  const rateOut = s[Math.floor(s.length / 2)][3] || 1;
  const pOut = rec.out.period, pIn = rec.in.period;
  const beatMs = (pOut / rateOut) * 1000;
  const t0 = s[0][0];
  const result = { beatMs: Math.round(beatMs), durationSec: Math.round((s.at(-1)[0] - t0) / 100) / 10, signals: {} };
  for (const signal of KICK_SIGNALS) {
    const ea = kickEvents(rec.out.bands, signal, outFrom, outTo, pOut).map(e => heardAt(s, 'out', e.t)).filter(v => v != null);
    const eb = kickEvents(rec.in.bands, signal, inFrom, inTo, pIn).map(e => heardAt(s, 'in', e.t)).filter(v => v != null);
    if (!ea.length || !eb.length) { result.signals[signal] = null; continue; }
    const pairs = [];
    let j = 0;
    for (const ta of ea) {
      while (j + 1 < eb.length && Math.abs(eb[j + 1] - ta) <= Math.abs(eb[j] - ta)) j++;
      const off = eb[j] - ta;
      if (Math.abs(off) <= beatMs / 2) pairs.push({ t: (ta - t0) / 1000, off });
    }
    const med = arr => { const v = [...arr].sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
    const segments = [];
    for (let seg = 0; seg < result.durationSec; seg += 4) {
      const offs = pairs.filter(p => p.t >= seg && p.t < seg + 4).map(p => p.off);
      segments.push(offs.length >= 3 ? Math.round(med(offs)) : null);
    }
    result.signals[signal] = {
      kicks: pairs.length,
      medianAbsMs: pairs.length ? Math.round(med(pairs.map(p => Math.abs(p.off)))) : null,
      over50: pairs.length ? Math.round(100 * pairs.filter(p => Math.abs(p.off) > 50).length / pairs.length) : null,
      segments
    };
  }
  return result;
}

export function formatJudge(j) {
  if (!j) return '  (no recording)';
  return KICK_SIGNALS.map(sig => {
    const r = j.signals[sig];
    if (!r) return `  ${sig.padEnd(6)} -`;
    return `  ${sig.padEnd(6)} median |B-A| ${String(r.medianAbsMs).padStart(3)} ms, ${String(r.over50).padStart(3)}% of ${r.kicks} kicks > 50 ms | per 4 s: ${r.segments.map(v => (v == null ? '.' : v)).join(' ')}`;
  }).join('\n');
}

// ---------- driving the app (CDP) ----------

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(cdp, expr, timeoutMs, label) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await cdp.evaluate(expr)) return true;
    await sleep(400);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const PAGE_HELPERS = `(() => {
  const q = window.__quantm; if (!q) throw new Error('no window.__quantm: start Quantm with QUANTM_DEBUG_PORT (build >= seamless29)');
  const p = q.player;
  const find = (title) => p.queue.findIndex(t => t && (t.title || '').toLowerCase().includes(title.toLowerCase()));
  const b64 = u => { let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(s); };
  return { q, p, find, b64 };
})()`;

async function playTransition(cdp, titleA, titleB, signal, { mute = false } = {}) {
  const setup = await cdp.evaluate(`(async () => {
    const { q, p, find } = ${PAGE_HELPERS};
    const iA = find(${JSON.stringify(titleA)});
    if (iA < 0) return { error: 'not in the queue: ' + ${JSON.stringify(titleA)} };
    if (find(${JSON.stringify(titleB)}) < 0) return { error: 'not in the queue: ' + ${JSON.stringify(titleB)} };
    window.__abRec && clearInterval(window.__abRec.timer);
    window.__abRec = null;
    if (p.fading || p.lock) p.stopLock?.('ab-test');
    await p.jump(iA);
    return { a: p.queue[iA].id };
  })()`);
  if (setup?.error) throw new Error(setup.error);
  await waitFor(cdp, `(() => { const p = window.__quantm.player; return p.current?.id === ${setup.a} && !p.loading && p.audio.readyState >= 3 && p.trackAnalyses.has(${setup.a}); })()`, 60000, 'song A loaded and analyzed');
  const ids = await cdp.evaluate(`(() => {
    const { q, p, find } = ${PAGE_HELPERS};
    const j = find(${JSON.stringify(titleB)});
    if (j !== p.index + 1) p.moveInQueue(j, j > p.index ? p.index + 1 : p.index);
    q.tuning.set({ kickSignal: ${JSON.stringify(signal)} });
    if (${mute}) p.normalizer.fadeForSleep(0.05);
    return { a: p.current.id, b: p.queue[p.index + 1].id };
  })()`);
  await waitFor(cdp, `window.__quantm.player.trackAnalyses.has(${ids.b})`, 60000, 'song B analyzed');
  await cdp.evaluate(`(() => {
    const { p } = ${PAGE_HELPERS};
    const rec = { samples: [], timer: 0 };
    rec.timer = setInterval(() => {
      const L = p.lock, n = p.normalizer;
      if (!L || !L.outgoing || !L.incoming) return;
      rec.samples.push([performance.now(), L.outgoing.currentTime, L.incoming.currentTime, L.outgoing.playbackRate || 1, L.incoming.playbackRate || 1,
        n.getPhaseDelay?.(L.outgoing) || 0, n.getPhaseDelay?.(L.incoming) || 0]);
    }, 20);
    window.__abRec = rec;
    return p.jumpToTransition();
  })()`);
  const startedAt = new Date();
  await waitFor(cdp, '!!window.__quantm.player.lock', 60000, 'the mix to start');
  await waitFor(cdp, '!window.__quantm.player.lock', 150000, 'the mix to end');
  const out = await cdp.evaluate(`(() => {
    const { q, p, b64 } = ${PAGE_HELPERS};
    clearInterval(window.__abRec.timer);
    if (${mute}) p.normalizer.restoreSleepVolume();
    const pack = id => { const a = p.trackAnalyses.get(id); const b = a.bands; let period = a.grid.period; if (a.grid.bpm < 105) period /= 2;
      return { id, title: (p.queue.find(t => t.id === id) || {}).title || '', period, bands: { rate: b.rate, low: b64(b.low), mid: b.mid ? b64(b.mid) : null, high: b.high ? b64(b.high) : null, rms: b.rms ? b64(b.rms) : null } }; };
    return { samples: window.__abRec.samples, out: pack(${ids.a}), in: pack(${ids.b}), tuning: q.tuning.get() };
  })()`);
  return { ...out, signal, startedAt: startedAt.toISOString(), endedAt: new Date().toISOString() };
}

function decodeRecording(rec) {
  const dec = b => (b ? Uint8Array.from(Buffer.from(b, 'base64')) : null);
  for (const side of ['out', 'in']) {
    const b = rec[side].bands;
    rec[side].bands = { rate: b.rate, low: dec(b.low), mid: dec(b.mid), high: dec(b.high), rms: dec(b.rms) };
  }
  return rec;
}

const localTime = iso => new Date(iso).toLocaleTimeString('fr-FR');

async function run(args, port) {
  const [titleA, titleB] = args.positional;
  if (!titleA || !titleB) throw new Error('usage: run "<song A>" "<song B>" [--variants low,rms] [--mute]');
  const variants = (args.variants || 'low,rms').split(',');
  for (const v of variants) if (!KICK_SIGNALS.includes(v)) throw new Error(`unknown variant ${v} (${KICK_SIGNALS.join(', ')})`);
  const order = variants.map(v => ({ v, r: Math.random() })).sort((a, b) => a.r - b.r).map(x => x.v);
  fs.mkdirSync(AB_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const session = { at: new Date().toISOString(), pair: [titleA, titleB], runs: [] };
  const cdp = await connect(port);
  try {
    for (let k = 0; k < order.length; k++) {
      console.log(`#${k + 1}: ${titleA} -> ${titleB}${args.mute ? ' (muted)' : ', listen now'}...`);
      const rec = await playTransition(cdp, titleA, titleB, order[k], { mute: !!args.mute });
      const file = path.join(AB_DIR, `${stamp}-${k + 1}.json`);
      fs.writeFileSync(file, JSON.stringify(rec));
      const judged = judgeRecording(decodeRecording(JSON.parse(JSON.stringify(rec))));
      session.runs.push({ label: `#${k + 1}`, variant: order[k], file, startedAt: rec.startedAt, judged });
      console.log(`#${k + 1} played ${localTime(rec.startedAt)} - ${localTime(rec.endedAt)}`);
    }
  } finally {
    cdp.close();
  }
  const sessionFile = path.join(AB_DIR, `${stamp}-session.json`);
  fs.writeFileSync(sessionFile, JSON.stringify(session, null, 2));
  console.log(`\nObjective judge (kick offset as heard, B - A):`);
  for (const r of session.runs) console.log(`${r.label}\n${formatJudge(r.judged)}`);
  console.log(`\nWhich one sounded better, #1 or #2? Then: node scripts/quantm-ab.mjs reveal ${sessionFile}`);
}

function reveal(file) {
  let f = file;
  if (!f) {
    const list = fs.existsSync(AB_DIR) ? fs.readdirSync(AB_DIR).filter(x => x.endsWith('-session.json')).sort() : [];
    if (!list.length) throw new Error(`no session in ${AB_DIR}`);
    f = path.join(AB_DIR, list.at(-1));
  }
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  console.log(`${s.pair.join(' -> ')} (${localTime(s.at)})`);
  for (const r of s.runs) console.log(`${r.label} = ${r.variant} (played ${localTime(r.startedAt)})`);
}

function parseArgs(argv) {
  const out = { positional: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--variants') out.variants = argv[++i];
    else if (argv[i] === '--mute') out.mute = true;
    else if (argv[i] === '--port') out.port = Number(argv[++i]);
    else out.positional.push(argv[i]);
  }
  return out;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const args = parseArgs(rest);
  const port = args.port || Number(process.env.QUANTM_DEBUG_PORT) || 9229;
  if (cmd === 'run') return run(args, port);
  if (cmd === 'judge') return console.log(formatJudge(judgeRecording(decodeRecording(JSON.parse(fs.readFileSync(args.positional[0], 'utf8'))))));
  if (cmd === 'reveal') return reveal(args.positional[0]);
  console.log('usage: node scripts/quantm-ab.mjs run "<song A>" "<song B>" [--variants low,rms] [--mute] | judge <file> | reveal [session]');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
}
