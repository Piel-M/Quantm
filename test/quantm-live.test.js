import test from 'node:test';
import assert from 'node:assert/strict';
import { pickPage, formatLine } from '../scripts/quantm-live.mjs';

test('live client picks the Quantm window among the DevTools targets', () => {
  const ws = 'ws://127.0.0.1:9229/devtools/page/X';
  assert.equal(pickPage([
    { type: 'service_worker', url: 'file:///opt/Quantm/sw.js', webSocketDebuggerUrl: ws },
    { type: 'page', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: ws },
    { type: 'page', url: 'file:///opt/Quantm/resources/app.asar/index.html', webSocketDebuggerUrl: ws, id: 'main' }
  ]).id, 'main');
  assert.equal(pickPage([{ type: 'page', url: 'file:///x/index.html' }]), null, 'a page already attached elsewhere has no socket');
});

test('live client prints one line per snapshot, with the lock while a mix runs', () => {
  const at = new Date('2026-12-06T15:35:00Z');
  assert.match(formatLine({ track: 'A', pos: 12.5, rate: 1, next: 'B', master: 170 }, at), /^15:35:00 A @12.5s x1 \| next: B \| master 170$/);
  const line = formatLine({ track: 'A', pos: 330, rate: 0.944, lock: { elapsed: 12.2, prelockDone: true, errorMs: 4, audioMs: -12, audioAgeS: 1, biasMs: -97, rateBiasPct: 0.44, intPct: 0.15, snaps: 1, maxAudioMs: 112, rateOut: 0.944, rateIn: 0.923 } }, at);
  assert.match(line, /MIX t=12.2s err=\+4ms audio=-12ms\(1s ago\) bias=-97ms/);
  assert.match(formatLine({ error: 'no window.__quantm' }, at), /no window.__quantm/);
});
