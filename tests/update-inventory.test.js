'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createUpdateInventory, fetchCatalog, readServerPlatform, inspectInstalled, compareComponentVersions } =
  require('../panel/server/updateInventory');
const manifest = require('../supply-chain/components.json');

const commit = 'a'.repeat(40);
const catalog = { commit, panelVersion: '1.23.9', components: manifest.components };
const debian = readServerPlatform('ID=debian\nVERSION_ID="13"\n', 'linux', 'x64');

function fixture(options = {}) {
  return createUpdateInventory({
    token: 'test-token',
    loadCatalog: async () => catalog,
    loadRegistry: async () => ({
      caddyNaive: { state: 'installed', version: 'v2.11.7-naive1' },
      mieru: { state: 'installed', version: '3.50.0' },
      hysteria2: { state: 'installed', version: 'v2.14.0' },
      vless: { state: 'installed', version: null },
      wgcf: { state: 'installed', version: '2.3.1' },
    }),
    loadEnvironment: async () => debian,
    inspect: async (_definition, recorded) => recorded || { state: 'absent', version: null },
    ...options,
  });
}

test('reads the panel and component catalog from the same commit', async () => {
  const calls = [];
  const result = await fetchCatalog('test-token', async (url, token) => {
    assert.equal(token, 'test-token');
    assert.equal(new URL(url).origin, 'https://api.github.com');
    calls.push(url);
    if (url.endsWith('/git/ref/heads/main')) return { object: { sha: commit } };
    assert.equal(new URL(url).searchParams.get('ref'), commit);
    const raw = url.includes('/contents/VERSION?') ? catalog.panelVersion : JSON.stringify(manifest);
    return { encoding: 'base64', content: Buffer.from(raw).toString('base64') };
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(result, catalog);
  await assert.rejects(() => fetchCatalog('', async () => ({ object: { sha: 'malformed' } })), /invalid main ref/);
});

test('lists all managed components and compares bundle and protocol versions', async () => {
  const result = await fixture()('1.23.8');
  const components = Object.fromEntries(result.components.map(item => [item.id, item]));
  assert.deepEqual(Object.keys(components), ['panel', 'caddyNaive', 'mieru', 'mieruClient', 'hysteria2', 'vless', 'openflux', 'wgcf']);
  assert.equal(components.panel.status, 'updateAvailable');
  assert.match(components.panel.available.changesUrl, new RegExp(commit));
  assert.equal(components.caddyNaive.status, 'updateAvailable', 'Naive revision is part of the installed bundle version');
  assert.equal(components.mieru.status, 'ahead');
  assert.equal(components.hysteria2.status, 'current', 'the upstream app/v prefix is ignored in comparisons');
  assert.match(components.hysteria2.available.changesUrl, /\/releases\/tag\/app\/v2\.14\.0$/);
  assert.equal(components.vless.status, 'unknown');
  assert.equal(components.openflux.status, 'notInstalled');
  assert.equal(components.openflux.available.version, 'v0.17.1');
  assert.equal(components.mieruClient.status, 'notInstalled');
  assert.equal(components.wgcf.compatibility, 'supported');
  const coreOnly = await fixture({
    inspect: async () => ({ state: 'installed', version: 'v2.11.7', coreVersion: true }),
  })('1.23.8');
  assert.equal(coreOnly.components.find(item => item.id === 'caddyNaive').status, 'unknown');
});

test('distinguishes unsupported hosts, missing assets and missing catalog data', async () => {
  for (const environment of [
    readServerPlatform('ID=debian\nVERSION_ID=13\n', 'linux', 'arm64'),
    readServerPlatform('ID=debian\nVERSION_ID=14\n', 'linux', 'x64'),
    readServerPlatform('', 'win32', 'x64'),
  ]) {
    const report = await fixture({ loadEnvironment: async () => environment })('1.23.8');
    assert.ok(report.components.every(item => item.compatibility === 'unsupported'));
    assert.equal(report.components[0].status, 'unknown');
  }
  const invalidPins = catalog.components.map(pin => pin.name === 'mita' ?
    { ...pin, source: 'javascript:alert(1)' } : { ...pin, artifacts: [] });
  const result = await fixture({ loadCatalog: async () => ({ ...catalog, components: invalidPins }) })('1.23.8');
  const mita = result.components.find(item => item.id === 'mieru');
  assert.equal(mita.available, null);
  assert.equal(mita.compatibility, 'unknown');
  assert.equal(result.components.find(item => item.id === 'vless').compatibility, 'unsupported');
});

test('catalog requests share cache while installed state stays live and errors are retried', async () => {
  let checked = 0, time = 0, online = false;
  const load = fixture({ now: () => time, loadCatalog: async token => {
    assert.equal(token, 'test-token');
    checked++;
    if (!online) throw new Error('test-token must never be in a response');
    return catalog;
  } });
  const [first, second] = await Promise.all([load('1.23.8'), load('1.23.9')]);
  assert.equal(checked, 1);
  assert.equal(first.catalogAvailable, false);
  assert.equal(first.components[0].installed.version, '1.23.8');
  assert.equal(second.components[0].installed.version, '1.23.9');
  assert.ok(first.components.every(item => item.available === null));
  assert.ok(!JSON.stringify(first).includes('test-token'));
  await load('1.23.8');
  assert.equal(checked, 1);
  time += 60_001;
  online = true;
  const recovered = await load('1.23.8');
  assert.equal(recovered.catalogAvailable, true);
  assert.equal(recovered.checkedAt, time);
  assert.equal(checked, 2);
  assert.equal((await load('1.23.9')).components[0].status, 'current');
  assert.equal(checked, 2);
});

test('absent executables do not inherit recorded versions and unidentified files stay unknown', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vertaflux-update-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'wgcf');
  const definition = { id: 'wgcf', binary, rawBinary: true };
  const registry = { installed: true, version: '2.3.0' };
  const bytes = Buffer.from('local fixture');
  const pin = { version: '2.3.1', sha256: createHash('sha256').update(bytes).digest('hex') };
  assert.deepEqual(await inspectInstalled(definition, registry, pin), { state: 'absent', version: null });
  await fs.writeFile(binary, bytes, { mode: 0o755 });
  assert.equal((await inspectInstalled(definition, null, pin)).version, '2.3.1');
  assert.equal((await inspectInstalled(definition, null, { ...pin, sha256: '0'.repeat(64) })).version, null);
  assert.equal((await inspectInstalled(definition, registry, pin)).version, '2.3.0');
});

test('recognizes two Caddy builds with the same core from their executable digests', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vertaflux-caddy-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'caddy');
  const definition = { id: 'caddyNaive', binary };
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const previous = { version: 'v2.11.7-naive', binarySha256: digest('old fixture') };
  const modified = { ...catalog, components: catalog.components.map(item => item.name === 'caddy-forwardproxy-naive' ?
    { ...item, knownBinaries: [previous], artifacts: item.artifacts.map(asset =>
      ({ ...asset, binarySha256: digest('new fixture') })) } : item) };
  const recorded = { installed: true, releaseVerified: true, version: previous.version,
    binarySha256: previous.binarySha256, binaryVersion: 'v2.11.7' };
  await fs.writeFile(binary, 'old fixture', { mode: 0o755 });
  assert.equal((await inspectInstalled(definition, null, null, modified)).version, previous.version);
  assert.equal(compareComponentVersions(previous.version, 'v2.11.7-naive1'), 0);
  await fs.writeFile(binary, 'new fixture');
  assert.equal((await inspectInstalled(definition, recorded, null, modified)).version, 'v2.11.7-naive2');
  await fs.writeFile(binary, 'unrecognized fixture');
  assert.deepEqual(await inspectInstalled(definition, recorded, null, modified),
    { state: 'installed', version: 'v2.11.7', coreVersion: true });
});

test('update inventory is exposed only through an authenticated GET and both locales describe each operation', async () => {
  const server = await fs.readFile(path.join(__dirname, '../panel/server/index.js'), 'utf8');
  assert.match(server, /app\.get\('\/api\/updates', requireAuth,/);
  assert.doesNotMatch(server, /app\.(post|put|delete|patch)\('\/api\/updates'/);
  const items = (await fixture()('1.23.8')).components;
  for (const locale of ['ru', 'en']) {
    const phrases = require(`../panel/public/locales/${locale}.json`).updates;
    for (const term of ['caddy-naive.service', 'NaiveProxy', 'XHTTP', 'HTTPS'])
      assert.ok(phrases.confirmCaddy.includes(term));
    for (const { id } of items) {
      assert.ok(phrases.component[id], `missing ${locale} label for ${id}`);
      assert.ok(phrases.restart[id], `missing ${locale} restart guidance for ${id}`);
    }
  }
});
