import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { newer } = createRequire(import.meta.url)('../version-compare.js');

test('updater version compare orders fork pre-releases (1.3.0-seamless.N) and releases like semver', () => {
  assert.equal(newer('1.3.0-seamless.27', '1.3.0-seamless.26'), true);
  assert.equal(newer('1.3.0-seamless.26', '1.3.0-seamless.27'), false);
  assert.equal(newer('1.3.0-seamless.100', '1.3.0-seamless.99'), true, 'numeric, not lexical');
  assert.equal(newer('1.3.0', '1.3.0-seamless.26'), true, 'release beats its pre-releases');
  assert.equal(newer('1.3.0-seamless.26', '1.3.0'), false);
  assert.equal(newer('1.3.0-seamless.26', '1.2.7'), true, 'a fork build is newer than upstream 1.2.7');
  assert.equal(newer('1.2.8', '1.3.0-seamless.26'), false);
  assert.equal(newer('v1.3.1', '1.3.0'), true, 'tag prefix v ignored');
  assert.equal(newer('1.3.0', '1.3.0'), false);
});
