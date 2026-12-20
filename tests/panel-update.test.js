'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createPanelUpdater, runUpdate } = require('../panel/server/panelUpdate');
const { xrayUpdateTarget, caddyUpdateTarget, additionalUpdateKinds, additionalUpdateTarget } = require('../panel/server/updateInventory');
const manifest = require('../supply-chain/components.json');

const commit = 'a'.repeat(40);
const options = { commit, currentVersion: () => '1.23.9', canStart: () => true };
const script = path.resolve(__dirname, '../update.sh');

async function fixture(t, changes = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vertaflux-panel-update-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const settings = { directory, supported: () => true, token: 'test-secret',
    loadCatalog: async () => ({ commit, panelVersion: '1.23.10' }),
    command: async () => {}, ...changes };
  return { directory, settings, updater: createPanelUpdater(settings) };
}

test('launches one fixed transient job and preserves status across a new panel process', async t => {
  const commands = [];
  const { directory, settings, updater } = await fixture(t, {
    command: async (binary, args) => { commands.push([binary, ...args]); },
  });
  const result = await Promise.allSettled([updater.start(options), updater.start(options)]);
  assert.equal(result.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(result.find(item => item.status === 'rejected').reason.code, 'updateBusy');
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].slice(0, 5), ['/usr/bin/systemd-run', '--unit=vertaflux-panel-update.service',
    '--quiet', '--collect', '--service-type=exec']);
  assert.ok(!commands[0].join(' ').includes('test-secret'));
  const reader = createPanelUpdater(settings);
  const started = await reader.status();
  assert.equal(started.status, 'starting');
  assert.equal(reader.busy(), true);
  assert.ok(!JSON.stringify(started).includes('test-secret'));
  const binary = path.join(directory, 'request.json');
  assert.equal(JSON.parse(await fs.readFile(binary, 'utf8')).commit, commit);

  await runUpdate(started.id, directory, (command, args, opts) => {
    assert.equal(command, '/bin/bash');
    assert.equal(args[0], path.join(directory, `update-${started.id}.sh`));
    assert.deepEqual(args.slice(1), ['--panel-only', '-y', '--panel-commit', commit, '--panel-version', '1.23.10']);
    assert.ok(!args.join(' ').includes('test-secret'));
    assert.equal(opts.env.PANEL_GITHUB_TOKEN, 'test-secret');
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 0));
    return child;
  }, script);
  await assert.rejects(fs.stat(binary), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(directory, `update-${started.id}.sh`)), { code: 'ENOENT' });
  assert.equal((await reader.status()).status, 'succeeded');
  assert.equal(reader.busy(), false);
});

test('rejects stale targets, non-upgrades and conflicting writes before creating a request', async t => {
  const { directory, updater } = await fixture(t);
  await assert.rejects(updater.start({ ...options, commit: 'b'.repeat(40) }), { code: 'updateTarget' });
  await assert.rejects(updater.start({ ...options, commit: commit + '\n' }), { code: 'updateTarget' });
  await assert.rejects(updater.start({ ...options, currentVersion: () => '1.23.11' }), { code: 'updateTarget' });
  await assert.rejects(updater.start({ ...options, canStart: () => false }), { code: 'updateBusy' });
  assert.deepEqual(await fs.readdir(directory), []);
});

test('resolves the official Xray asset and starts it under the same exclusive job as panel updates', async t => {
  const catalog = { commit, panelVersion: '1.23.11', components: manifest.components };
  const pin = xrayUpdateTarget(catalog);
  assert.ok(pin);
  const { directory, updater } = await fixture(t, { loadCatalog: async () => catalog });
  const target = { ...options, kind: 'xray', currentVersion: async () => '26.10.31' };
  const started = await updater.start(target);
  assert.equal(started.kind, 'xray');
  await assert.rejects(updater.start(options), { code: 'updateBusy' });
  await assert.rejects(updater.start(target), { code: 'updateBusy' });
  await runUpdate(started.id, directory, (command, args, opts) => {
    assert.equal(command, '/bin/bash');
    assert.equal(path.basename(args[0]), 'update_xray_binary.sh');
    assert.deepEqual(args.slice(1), ['--catalog', `v${pin.version}`, pin.sha256, '26.10.31']);
    assert.equal(opts.env.PANEL_GITHUB_TOKEN, '');
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 20));
    return child;
  });
  assert.equal((await updater.status()).status, 'rolledBack');
  await assert.rejects(updater.start({ ...target, currentVersion: () => pin.version }), { code: 'updateTarget' });
  const untrusted = { ...catalog, components: catalog.components.map(item => item.name === 'xray-core' ?
    { ...item, artifacts: item.artifacts.map(asset => ({ ...asset, url: 'https://example.test/xray.zip' })) } : item) };
  assert.equal(xrayUpdateTarget(untrusted), null);
});

test('requires a verified older Caddy build and passes fixed digests to the exclusive worker', async t => {
  const catalog = { commit, components: manifest.components };
  const pin = caddyUpdateTarget(catalog);
  const previous = pin.knownBinaries[0];
  const { directory, updater } = await fixture(t, { loadCatalog: async () => catalog });
  const target = { ...options, kind: 'caddy' };
  for (const installed of [{ version: previous.version }, { version: pin.version, binarySha256: pin.binarySha256 }])
    await assert.rejects(updater.start({ ...target, currentVersion: () => installed }), { code: 'updateTarget' });
  const started = await updater.start({ ...target, currentVersion: () => previous });
  assert.equal(started.kind, 'caddy');
  await assert.rejects(updater.start({ ...options, kind: 'xray' }), { code: 'updateBusy' });
  await runUpdate(started.id, directory, (command, args, opts) => {
    assert.equal(command, '/bin/bash');
    assert.equal(path.basename(args[0]), 'update_caddy_binary.sh');
    assert.deepEqual(args.slice(1), ['--catalog', pin.version, pin.sha256, pin.binarySha256, previous.binarySha256]);
    assert.equal(opts.env.PANEL_GITHUB_TOKEN, '');
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 20));
    return child;
  });
  assert.equal((await updater.status()).status, 'rolledBack');
  const seamless = await updater.start({ ...target, seamless: true, currentVersion: () => previous });
  assert.equal(seamless.seamless, true);
  await runUpdate(seamless.id, directory, (_command, args) => {
    assert.deepEqual(args.slice(1), ['--seamless', '--catalog', pin.version, pin.sha256, pin.binarySha256, previous.binarySha256]);
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 21));
    return child;
  });
  assert.equal((await updater.status()).status, 'deferred');
  const untrusted = { ...catalog, components: catalog.components.map(item => item.name === 'caddy-forwardproxy-naive' ?
    { ...item, artifacts: item.artifacts.map(asset => ({ ...asset, binarySha256: null })) } : item) };
  assert.equal(caddyUpdateTarget(untrusted), null);
});

test('every component selects its official pinned asset and runs the component worker', async t => {
  const catalog = { commit, components: manifest.components };
  for (const kind of additionalUpdateKinds) {
    const pin = additionalUpdateTarget(catalog, kind);
    assert.ok(pin, kind);
    const { directory, updater } = await fixture(t, { loadCatalog: async () => catalog });
    const previousSha256 = 'f'.repeat(64);
    const job = await updater.start({ ...options, kind, currentVersion: async () =>
      ({ version: '0.0.1', binarySha256: previousSha256 }) });
    assert.equal(job.kind, kind);
    await assert.rejects(updater.start(options), { code: 'updateBusy' });
    await runUpdate(job.id, directory, (command, args, opts) => {
      assert.equal(command, '/bin/bash');
      assert.equal(path.basename(args[0]), 'update_vpn_component.sh');
      assert.deepEqual(args.slice(1), [kind, pin.version, pin.sha256, previousSha256]);
      assert.equal(opts.env.PANEL_GITHUB_TOKEN, '');
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
    assert.equal((await updater.status()).status, 'succeeded');
  }
});

test('reports rollback and failed recovery as separate results', async t => {
  for (const [code, status] of [[20, 'rolledBack'], [2, 'recoveryFailed'], [75, 'busy']]) {
    const { directory, updater } = await fixture(t);
    const started = await updater.start(options);
    await runUpdate(started.id, directory, () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', code));
      return child;
    }, script);
    assert.equal((await updater.status()).status, status);
    assert.equal(updater.busy(), false);
  }
});

test('recovers interrupted jobs and removes launch credentials on failure', async t => {
  let time = 0;
  const { directory, updater } = await fixture(t, { now: () => time, command: async () => ({ stdout: 'inactive\n' }) });
  await updater.start(options);
  time = 31_000;
  assert.equal((await updater.status()).status, 'interrupted');
  await assert.rejects(fs.stat(path.join(directory, 'request.json')), { code: 'ENOENT' });

  const failure = await fixture(t, { command: async () => { throw new Error('test-secret'); } });
  await assert.rejects(failure.updater.start(options), { code: 'updateFailed', message: 'Could not start the panel update' });
  assert.equal((await failure.updater.status()).status, 'failed');
  assert.deepEqual(await fs.readdir(failure.directory), ['status.json']);
});
