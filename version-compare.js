'use strict';

// Semver-style comparison used by the updater (pure, no Electron): x.y.z, then pre-releases
// (1.3.0-seamless.26 < 1.3.0-seamless.27 < 1.3.0), identifiers compared numerically when both are numbers.

function parse(v) {
  const [core, pre = ''] = String(v || '').trim().replace(/^v/, '').split('+')[0].split(/-(.*)/s);
  const nums = core.split('.').map(n => parseInt(n, 10) || 0);
  return { nums: [nums[0] || 0, nums[1] || 0, nums[2] || 0], pre: pre ? pre.split('.') : [] };
}

/** true when version a is newer than b */
function newer(a, b) {
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i];
  }
  // same x.y.z: a release beats any pre-release of it
  if (!pa.pre.length || !pb.pre.length) return !pa.pre.length && pb.pre.length > 0;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return false;
    if (y === undefined) return true;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y);
    if (nx !== ny) return !nx; // numeric identifiers sort before alphanumeric ones
    return x > y;
  }
  return false;
}

module.exports = { newer, parse };
