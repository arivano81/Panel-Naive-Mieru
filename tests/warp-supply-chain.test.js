#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '../panel/scripts/warp_egress.sh'), 'utf8');
const wgcf = require('../supply-chain/components.json').components.find(item => item.name === 'wgcf');
let passed = 0;
let failed = 0;
function ok(value, message) {
  if (value) { passed++; console.log('  ✓', message); }
  else { failed++; console.error('  ✗', message); }
}

console.log('WARP dependency supply-chain regression test');
ok(source.includes(`WGCF_VERSION="${wgcf.version}"`), 'wgcf release matches the audited manifest');
for (const { arch, sha256 } of wgcf.artifacts) {
  ok(source.includes(`${arch.replace('-', '_')}) echo "${sha256}"`), `${arch} checksum matches the audited asset`);
}
ok(!source.includes('releases/latest'), 'installer never falls back to an unreviewed latest asset');
const checksumAt = source.indexOf('actual="$(sha256sum');
const installAt = source.indexOf('install -m 0755 "$tmp" /usr/local/bin/wgcf');
ok(checksumAt > 0 && checksumAt < installAt, 'checksum is verified before installation');
ok(source.includes('unsupported architecture for wgcf'), 'unknown architectures fail closed');
ok(source.includes('wgcf SHA-256 mismatch'), 'checksum mismatch has an explicit hard failure');
ok(/log "healthcheck OK[^\n]+" >&2\s*\n\s*echo "\$ip"/.test(source),
  'healthcheck keeps captured stdout to the machine-readable IP only');

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
