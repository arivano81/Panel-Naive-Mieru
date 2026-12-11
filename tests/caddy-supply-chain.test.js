'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const install = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
const update = fs.readFileSync(path.join(root, 'update.sh'), 'utf8');
const checksum = 'c273dc07dd79c5919f97639cbdcb559d40ce90475dbd8aac80641b0a8c8065ff';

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

console.log('Caddy Naive dependency supply-chain regression test');

for (const [name, source] of Object.entries({ install, update })) {
  ok(source.includes('CADDY_NAIVE_VERSION="v2.11.7-naive2"'), `${name} pins the reviewed release`);
  ok(source.includes(checksum), `${name} pins the reviewed archive checksum`);
  ok(!source.includes('repos/klzgrad/forwardproxy/releases/latest'), `${name} never resolves latest`);
  const checksumAt = source.indexOf('actual_sha=$(sha256sum', source.indexOf('caddy'));
  const installAt = source.indexOf('install -m 755 "$caddy_found"', checksumAt);
  ok(checksumAt > 0 && installAt > checksumAt, `${name} verifies SHA-256 before binary installation`);
  ok(source.slice(checksumAt, installAt).includes('Caddy SHA-256 mismatch'),
    `${name} fails explicitly on a checksum mismatch`);
}

const binaryUpdate = update.slice(update.indexOf('\nupdate_caddy_naive() {'), update.indexOf('\nupdate_mieru() {'));
const checksumAt = binaryUpdate.indexOf('actual_sha=$(sha256sum');
const validateAt = binaryUpdate.indexOf('validate --config "$CADDY_FILE"');
const replaceAt = binaryUpdate.indexOf('mv -f "$candidate" "$CADDY_BIN"');
const startAt = binaryUpdate.indexOf('systemctl restart caddy-naive');
ok(checksumAt >= 0 && validateAt > checksumAt && replaceAt > validateAt && startAt > replaceAt &&
   !binaryUpdate.includes('systemctl stop caddy-naive'),
  'updater verifies the artifact and live config before replacing or restarting Caddy');
ok(!/\bcd "\$tmp_dir"/.test(update), 'updater does not change the caller working directory');

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
