#!/usr/bin/env node
// Live test, mode A (docs/ROADMAP.md H2.11): read the RUNNING Quantm mix through Chromium's DevTools protocol,
// in the listener's own session. No Playwright, no test instance: the app must be started with the debug port.
//
//   env -u CHROME_DESKTOP QUANTM_DEBUG_PORT=9229 /opt/Quantm/quantm   # start Quantm (quit it first)
//     (a terminal opened from the Claude app exports CHROME_DESKTOP=com.anthropic.Claude.desktop, which makes
//      Quantm's Chromium zygote crash at start-up whatever the build: `env -u` drops it)
//   node scripts/quantm-live.mjs status                 # song, rate, next song, Smart master, running mix lock
//   node scripts/quantm-live.mjs watch [seconds]        # one line per second (default 90 s), lock details during a mix
//   node scripts/quantm-live.mjs mix                    # start the mix into the next queued song now (DJ Deck "Mix now")
//   node scripts/quantm-live.mjs eval '<expression>'    # evaluate in the page (window.__quantm.player, .settings)
//   option: --port N (default $QUANTM_DEBUG_PORT, else 9229)
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The app's main window among the DevTools targets (`/json/list`). */
export function pickPage(targets) {
  const pages = (targets || []).filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
  return pages.find(t => /^file:.*index\.html/.test(t.url || '')) || pages.find(t => !/^devtools:/.test(t.url || '')) || null;
}

/** Evaluated in the page: a plain snapshot of the player and of the running BeatLock. */
export const SNAPSHOT = `(() => {
  const q = window.__quantm;
  if (!q) return { error: 'no window.__quantm: start Quantm with QUANTM_DEBUG_PORT (build >= seamless27)' };
  const p = q.player, a = p.audio, L = p.lock, ms = v => v == null ? null : Math.round(v * 1000), r3 = v => v == null ? null : Math.round(v * 1000) / 1000;
  const next = p.queue && p.queue[p.index + 1];
  const snap = {
    track: p.current ? p.current.title : null, pos: r3(a && a.currentTime), dur: r3(p.duration), rate: r3(a && a.playbackRate),
    paused: !!(a && a.paused), autoMix: !!p.autoMix, master: p.effectiveMasterBpm ? p.effectiveMasterBpm() : null,
    next: next ? next.title : null, fading: !!p.fading
  };
  if (L) {
    const now = performance.now();
    snap.lock = {
      into: p.fading && p.fading.incoming && p.fading.incoming.track ? p.fading.incoming.track.title : null,
      elapsed: L.startedAt != null ? Math.round((now - L.startedAt) / 100) / 10 : null,
      prelockDone: !!L.prelockDone, calibrated: !!L.audioCalibrated,
      errorMs: ms(L.error), audioMs: L.audioLeadMs != null ? Math.round(L.audioLeadMs) : null,
      audioAgeS: L.audioLeadAt ? Math.round((now - L.audioLeadAt) / 100) / 10 : null,
      biasMs: ms(L.audioPhaseBias || 0), rateBiasPct: +((L.audioBiasRate || 0) * 100).toFixed(2), intPct: +((L.integral || 0) * 100).toFixed(2),
      snaps: L.hardSnapCount || 0, maxAudioMs: Math.round(L.maxObservedAudioMs || 0),
      rateOut: r3(L.outgoing && L.outgoing.playbackRate), rateIn: r3(L.incoming && L.incoming.playbackRate), posIn: r3(L.incoming && L.incoming.currentTime)
    };
  }
  return snap;
})()`;

const sgn = v => (v == null ? '-' : `${v >= 0 ? '+' : ''}${v}`);

/** One readable line per snapshot (watch). */
export function formatLine(s, at = new Date()) {
  const time = at.toISOString().slice(11, 19);
  if (s.error) return `${time} ${s.error}`;
  const head = `${time} ${(s.track || '-').slice(0, 28)} @${s.pos ?? '-'}s x${s.rate ?? '-'}${s.paused ? ' PAUSED' : ''}`;
  if (!s.lock) return `${head} | next: ${(s.next || '-').slice(0, 28)} | master ${s.master ?? '-'}`;
  const l = s.lock;
  return `${head} | MIX t=${l.elapsed ?? '-'}s ${l.prelockDone ? '' : 'prelock '}err=${sgn(l.errorMs)}ms audio=${sgn(l.audioMs)}ms` +
    `${l.audioAgeS != null ? `(${l.audioAgeS}s ago)` : ''} bias=${sgn(l.biasMs)}ms rateBias=${l.rateBiasPct}% int=${l.intPct}%` +
    ` snaps=${l.snaps} max=${l.maxAudioMs}ms rates ${l.rateOut}/${l.rateIn}`;
}

export async function connect(port) {
  let targets;
  try {
    targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  } catch {
    throw new Error(`Quantm is not listening on 127.0.0.1:${port}. Quit Quantm, then start it with: env -u CHROME_DESKTOP QUANTM_DEBUG_PORT=${port} /opt/Quantm/quantm`);
  }
  const page = pickPage(targets);
  if (!page) throw new Error('No Quantm window found among the DevTools targets');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('DevTools connection refused')); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const evaluate = (expression) => new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, (msg) => {
      if (msg.error) return reject(new Error(msg.error.message));
      const r = msg.result;
      if (r.exceptionDetails) return reject(new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      resolve(r.result.value);
    });
    ws.send(JSON.stringify({ id: msgId, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  });
  return { evaluate, close: () => ws.close() };
}

async function main(argv) {
  let port = Number(process.env.QUANTM_DEBUG_PORT) || 9229;
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') port = Number(argv[++i]);
    else args.push(argv[i]);
  }
  const [cmd = 'status', ...rest] = args;
  const cdp = await connect(port);
  try {
    if (cmd === 'status') {
      console.log(JSON.stringify(await cdp.evaluate(SNAPSHOT), null, 2));
    } else if (cmd === 'watch') {
      const until = Date.now() + (Number(rest[0]) || 90) * 1000;
      while (Date.now() < until) {
        console.log(formatLine(await cdp.evaluate(SNAPSHOT)));
        await new Promise(r => setTimeout(r, 1000));
      }
    } else if (cmd === 'mix') {
      console.log(await cdp.evaluate('window.__quantm ? window.__quantm.player.triggerMixNow() : "no window.__quantm"'));
    } else if (cmd === 'eval') {
      console.log(JSON.stringify(await cdp.evaluate(rest.join(' ')), null, 2));
    } else {
      console.log('usage: node scripts/quantm-live.mjs [--port N] status | watch [seconds] | mix | eval <expression>');
    }
  } finally {
    cdp.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
}
