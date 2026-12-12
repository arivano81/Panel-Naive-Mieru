'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const manifest = require('../supply-chain/components.json');
const mita = manifest.components.find(item => item.name === 'mita');
const client = manifest.components.find(item => item.name === 'mieru-client');
const digest = (component, arch) => component.artifacts.find(item => item.arch === arch).sha256;
const files = {
  install: fs.readFileSync(path.join(root, 'install.sh'), 'utf8'),
  update: fs.readFileSync(path.join(root, 'update.sh'), 'utf8'),
  cascade: fs.readFileSync(path.join(root, 'panel', 'scripts', 'cascade_mieru.sh'), 'utf8'),
};

let passed = 0;
let failed = 0;
function ok(condition, description) {
  if (condition) {
    console.log(`  \u2713 ${description}`);
    passed += 1;
  } else {
    console.error(`  \u2717 ${description}`);
    failed += 1;
  }
}

console.log('Mieru dependency supply-chain regression test');

for (const [name, source] of Object.entries(files)) {
  const component = name === 'cascade' ? client : mita;
  ok(source.includes(`MIERU_VERSION="${component.version}"`), `${name} matches its manifest version`);
  ok(!source.includes('repos/enfein/mieru/releases/latest'), `${name} does not resolve Mieru through latest`);
}

ok(files.install.includes(digest(mita, 'linux-amd64')) && files.update.includes(digest(mita, 'linux-amd64')),
  'clean install pins the official amd64 mita checksum');
ok(files.update.includes(digest(mita, 'linux-arm64')),
  'updater pins the official arm64 mita checksum');
ok(files.cascade.includes(digest(client, 'linux-amd64')),
  'cascade pins the official amd64 mieru-client checksum');
ok(files.cascade.includes(digest(client, 'linux-arm64')),
  'cascade pins the official arm64 mieru-client checksum');

for (const [name, source] of Object.entries(files)) {
  const checksumAt = source.indexOf('actual_sha=$(sha256sum');
  const installAt = source.indexOf('dpkg -i', checksumAt);
  ok(checksumAt > 0 && installAt > checksumAt, `${name} verifies SHA-256 before dpkg`);
  ok(source.slice(checksumAt, installAt).includes('SHA-256 mismatch'),
    `${name} fails explicitly on a checksum mismatch`);
}

const stopAt = files.update.indexOf('systemctl stop mita', files.update.indexOf('update_mieru()'));
const updateChecksumAt = files.update.indexOf('actual_sha=$(sha256sum', files.update.indexOf('update_mieru()'));
ok(stopAt > updateChecksumAt, 'updater leaves the running service untouched until verification succeeds');
ok(files.update.includes('No pinned Mita asset for $DEB_ARCH'), 'updater fails closed on an unpinned architecture');
ok(files.cascade.includes('unsupported arch: $(uname -m)'), 'cascade fails closed on an unpinned architecture');

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
