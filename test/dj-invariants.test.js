import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Engine invariants (docs/ROADMAP.md §7): each one fixed a regression heard live. These checks read BeatLock's
// source so a refactor (H2.3) cannot silently drop one of them.
const src = fs.readFileSync(new URL('../src/js/automix.js', import.meta.url), 'utf8');

/** Body of a class method (2-space indented `name(` ... first `\n  }\n`). */
function method(name) {
  const start = src.search(new RegExp(`\\n  ${name}\\(`));
  assert.ok(start >= 0, `method ${name}() exists in automix.js`);
  const end = src.indexOf('\n  }\n', start);
  assert.ok(end > start, `method ${name}() is closed`);
  return src.slice(start, end);
}
const code = body => body.split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');

test('invariant 1: an audible snap never resets the PLL integral', () => {
  assert.doesNotMatch(code(method('hardSnapAudible')), /this\.integral\s*=\s*0\b/);
});

test('invariant 2: no grid-only silent resnap after acoustic calibration or an audio resnap', () => {
  const body = code(method('resnapIfSilent'));
  const guard = body.search(/if\s*\(\s*this\.audioCalibrated\s*\|\|\s*this\.audioResnapCount\s*>\s*0\s*\)\s*return null;/);
  assert.ok(guard >= 0, 'guard present');
  const firstAction = body.search(/computePhaseResnap|tryDelayShift|currentTime\s*=/);
  assert.ok(firstAction > guard, 'guard runs before any snap');
});

test('invariant 3: an audible snap never moves the outgoing deck', () => {
  const body = code(method('hardSnapAudible'));
  assert.doesNotMatch(body, /outgoing\.currentTime\s*=/);
  assert.doesNotMatch(body, /tryDelayShift\(\s*outgoing/);
  assert.doesNotMatch(body, /setPhaseDelay\??\.?\(\s*outgoing/);
});

test('invariant 4: RATE_EPS <= 0.0002', () => {
  const m = src.match(/const RATE_EPS\s*=\s*([\d.eE-]+)/);
  assert.ok(m, 'RATE_EPS defined');
  assert.ok(Number(m[1]) <= 0.0002, `RATE_EPS=${m[1]}`);
});

test('invariant 5: first kick entry after a drumless intro needs at most 0.48 confidence', () => {
  const body = code(method('hardSnapAudible'));
  const m = body.match(/const minConf\s*=\s*isInitialEntry\s*\?\s*([\d.]+)/);
  assert.ok(m, 'initial-entry minConf defined');
  assert.ok(Number(m[1]) <= 0.48, `minConf=${m[1]}`);
  assert.match(body, /isInitialEntry\s*\?\s*INITIAL_SNAP_CONFIRM_MS/, 'initial entry uses INITIAL_SNAP_CONFIRM_MS');
});

test('invariant 6: the OLS bias history is only purged on a >55 ms discontinuity, never by an audible snap', () => {
  assert.doesNotMatch(code(method('hardSnapAudible')), /audioBiasHistory\s*(\.length\s*=\s*0|=\s*\[)/);
  const tick = code(method('tick'));
  const purges = [...tick.matchAll(/(\w+)\.length\s*=\s*0/g)].map(m => m[1]);
  assert.deepEqual(purges.filter(v => v === 'hist' || v === 'audioBiasHistory'), ['hist'], 'one purge in tick()');
  assert.match(tick, /if\s*\(\s*prevStep\s*>\s*0\.055\s*\)\s*hist\.length\s*=\s*0/);
});
