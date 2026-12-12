'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const script = fs.readFileSync(path.join(root, 'panel', 'scripts', 'install_hysteria.sh'), 'utf8');
const hysteria = require('../supply-chain/components.json').components.find(item => item.name === 'hysteria2');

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

console.log('Hysteria2 dependency supply-chain regression test');

ok(script.includes(`HY_VERSION="${hysteria.version}"`), 'Hysteria2 pins the manifest release');
ok(script.includes('https://github.com/HyNetworks/hysteria/releases/download/'), 'installer uses the official release repository');
ok(!script.includes('releases/latest'), 'installer never resolves latest');
ok(!script.includes('releases/download/app/v2.5.2'), 'installer has no legacy release fallback');
const pinnedChecksums = [...script.matchAll(/HY_SHA256="([0-9a-f]+)"/g)].map(match => match[1]);
ok(pinnedChecksums.join(' ') === hysteria.artifacts.map(item => item.sha256).join(' '),
  'amd64, arm64 and armv7 checksums match the audited assets');
ok(pinnedChecksums.length === 3 && pinnedChecksums.every(checksum => /^[0-9a-f]{64}$/.test(checksum)),
  'every architecture checksum is exactly 64 lowercase hexadecimal characters');
ok(script.includes('unsupported architecture for Hysteria2'), 'unknown architectures fail closed');

const downloadAt = script.indexOf('wget -q --timeout=120');
const checksumAt = script.indexOf('HY_ACTUAL_SHA=$(sha256sum');
const smokeAt = script.indexOf('"$HY_CANDIDATE" version');
const installAt = script.indexOf('install -m 0755 "$HY_CANDIDATE"');
const replaceAt = script.indexOf('mv -f /usr/local/bin/hysteria.new');
ok(downloadAt > 0 && checksumAt > downloadAt, 'download is verified by SHA-256');
ok(smokeAt > checksumAt && installAt > smokeAt, 'candidate passes an identity smoke-test before install');
ok(replaceAt > installAt, 'verified candidate is atomically renamed into place');
ok(!/wget[^\n]+-O \/usr\/local\/bin\/hysteria\b/.test(script),
  'network download never writes over the live binary');
ok(!fs.existsSync(path.join(root, 'panel', 'scripts', 'install_naiveproxy.sh')) &&
   !fs.existsSync(path.join(root, 'panel', 'scripts', 'install_mieru.sh')),
  'unused duplicate unverified installers are absent');
ok(script.includes('systemctl is-active --quiet hysteria-server') &&
   script.includes('.components.hysteria2 = {installed:true,version:$version') &&
   script.includes('${COMPONENT_REGISTRY}.hysteria-new'),
  'successful install requires active service and atomically records canonical component state');
ok(script.includes('PASSWORD=$(openssl rand -hex 24)') &&
   !script.includes('echo "    {}" >> /etc/hysteria/config.yaml'),
  'empty user pools receive a one-time bootstrap credential instead of an invalid empty map');

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
