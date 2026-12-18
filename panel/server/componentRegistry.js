'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const VERSION = /^(?:(?:Xray|Mita|Hysteria)(?: version)?:?[ \t]+|Version:[ \t]*)?(v?\d+\.\d+\.\d+(?:-[a-z\d._-]+)?)(?=[ \t\r\n]|$)/im;

function parseBinaryVersion(output) {
  return output.match(VERSION)?.[1] || '';
}

function probeVersion(binary) {
  for (const arg of ['version', '--version']) {
    try {
      const output = execFileSync(binary, [arg], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const version = parseBinaryVersion(output);
      if (version) return version;
    } catch {}
  }
  return '';
}

function installedBinary(binary, service) {
  let installed = false;
  try { fs.accessSync(binary, fs.constants.X_OK); installed = true; } catch {}
  return service ? { installed, path: binary, service } : { installed, path: binary };
}

function verifiedRelease(binary, expected) {
  return binary.installed && Boolean(expected) &&
    createHash('sha256').update(fs.readFileSync(binary.path)).digest('hex') === expected;
}

function writeRegistry(file, panelDir, panelVersion, repository, caddyPath, mitaPath, caddyRelease, caddySha) {
  let previous = {};
  try { previous = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; }
  catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  const caddyNaive = installedBinary(caddyPath);
  const mieru = installedBinary(mitaPath);
  const hysteria2 = installedBinary('/usr/local/bin/hysteria', 'hysteria-server.service');
  const vless = installedBinary('/usr/local/bin/xray', 'xray.service');
  const openflux = installedBinary('/usr/local/bin/openflux', 'openflux-exit@.service');
  for (const entry of [caddyNaive, mieru, hysteria2, vless]) {
    entry.version = entry.installed ? probeVersion(entry.path) : '';
  }
  caddyNaive.binaryVersion = caddyNaive.version;
  const recordedCaddy = previous.components?.caddyNaive;
  const caddyDigest = caddyNaive.installed ? createHash('sha256').update(fs.readFileSync(caddyPath)).digest('hex') : '';
  const knownCaddy = Boolean(caddyDigest && caddyDigest === caddySha);
  const recordedMatches = Boolean(caddyDigest && recordedCaddy?.releaseVerified &&
    recordedCaddy.binarySha256 === caddyDigest && typeof recordedCaddy.version === 'string');
  caddyNaive.releaseVerified = knownCaddy || recordedMatches;
  if (caddyNaive.releaseVerified) {
    caddyNaive.version = knownCaddy ? caddyRelease : recordedCaddy.version;
    caddyNaive.binarySha256 = caddyDigest;
  }
  const openfluxPins = fs.readFileSync(path.join(panelDir, 'scripts/install_openflux.sh'), 'utf8');
  const openfluxSha = openfluxPins.match(/^OPENFLUX_SHA256="([a-f0-9]{64})"/m)?.[1];
  openflux.releaseVerified = verifiedRelease(openflux, openfluxSha);
  openflux.version = openflux.releaseVerified ? openfluxPins.match(/^OPENFLUX_VERSION="([^"]+)"/m)[1] : '';
  openflux.enabled = openflux.installed && previous.components?.openflux?.enabled === true;
  const registry = {
    ...previous, schema: 1, generatedAt: new Date().toISOString(),
    source: { repository, branch: 'main' },
    components: { ...previous.components,
      panel: { installed: true, version: panelVersion, path: panelDir },
      caddyNaive, mieru, hysteria2, vless, openflux,
    },
  };
  const temporary = `${file}.${randomUUID()}.new`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(registry, null, 2) + '\n', { mode: 0o644, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

if (require.main === module) {
  if (process.argv[2] === '--probe') console.log(probeVersion(process.argv[3]));
  else writeRegistry(...process.argv.slice(2));
}

module.exports = { parseBinaryVersion, probeVersion };
