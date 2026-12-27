'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { firewall, parseUnitStatus } = require('../panel/server/cascadeDiagnostics');
const { createCascadeMonitor, monitorSettings, eventBatch, recentEvents, health } = require('../panel/server/cascadeMonitor');

const settings = monitorSettings({ ramMiB: 0 });
const at = 600000;
const okay = { state: 'ok' };
const fixture = { at, proc: { soft: 100, fd: 10 }, ramMiB: 512,
  checks: { mita: okay, socks: okay, redsocks: okay, firewall: okay },
  probes: { at, socksHttps: okay, transparent: okay }, events: recentEvents([], at, true, false) };

test('journal counts cursor matches once, parses backoff duration, and stores no raw messages', () => {
  const row = (cursor, message) => JSON.stringify({ __CURSOR: cursor, __REALTIME_TIMESTAMP: String(at * 1000), MESSAGE: message });
  const input = [row('a', 'redsocks reached redsocks_conn_max limit'), row('b', 'accept: backing off for 45093 ms'),
    row('b', 'accept: backing off for 45093 ms'), row('c', 'Connection reset by peer on private.example'),
    row('d', 'Main process exited'), row('e', 'Failed with result oom-kill')].join('\n');
  const batch = eventBatch(input, 'a', 0, at);
  assert.equal(batch.cursor, 'e');
  assert.deepEqual(batch.events, [[at, 'backoff', 45093], [at, 'reset', null], [at, 'crash', null], [at, 'oom', null]]);
  const summary = recentEvents(batch.events, at, true, false);
  assert.equal(summary.counts.backoff, 1);
  assert.equal(summary.maxBackoffMs, 45093);
  assert.equal(recentEvents([], at, false, false).counts.fd, null);
  assert.equal(recentEvents([], at, true, true).counts.fd, null);
  assert.equal(recentEvents([], at, true, false).counts.fd, 0);
});

test('health marks active saturation, journal gaps, unreachable services and hysteresis correctly', () => {
  assert.equal(health(fixture, {}, true, settings).state, 'ok');
  const reset = recentEvents([[at, 'reset', null]], at, true, false);
  assert.equal(health({ ...fixture, events: reset }, {}, true, settings).state, 'ok');
  const limit = recentEvents([[at, 'limit', null]], at, true, false);
  let state = health({ ...fixture, events: limit }, {}, true, settings);
  assert.equal(state.reason, 'event-limit');
  assert.equal(state.state, 'degraded');
  for (let count = 1; count <= 3; count++) {
    state = health(fixture, state, true, settings);
    assert.equal(state.state, count < 3 ? 'degraded' : 'ok');
  }
  assert.equal(health({ ...fixture, events: recentEvents([], at, false, false) }).state, 'unchecked');
  assert.equal(health({ ...fixture, events: recentEvents([], at, false, false),
    checks: { ...fixture.checks, redsocks: { state: 'down', reason: 'serviceDown' } } }).state, 'down');
  const failure = { ...fixture, probes: { ...fixture.probes, transparent: { state: 'down' } } };
  assert.equal(health(failure, { failure: 2 }, true, settings).state, 'down');
  assert.equal(health(failure, { failure: 2 }, false, settings).state, 'degraded');
  assert.equal(health({ ...fixture, proc: { fd: 99, soft: 100 } }).reason, 'fdCritical');
});

test('approves only a transparent destination with an owner match and Exit bypass', () => {
  const rules = `[1:100] -A OUTPUT -p tcp -m owner --uid-owner 1000 -j REDSOCKS
[2:200] -A REDSOCKS -d 127.0.0.0/8 -j RETURN
[3:300] -A REDSOCKS -d 10.0.0.0/8 -j RETURN
[4:400] -A REDSOCKS -d 192.0.2.2/32 -j RETURN
[5:500] -A REDSOCKS -p tcp -m tcp -j REDIRECT --to-ports 12345`;
  assert.deepEqual(firewall(rules, 1000, 12345, '192.0.2.2', '198.51.100.2'), { state: 'ok', packets: 1, proven: true });
  assert.equal(firewall(rules, 1000, 12345, '192.0.2.2', '10.5.0.8').proven, false);
  assert.equal(firewall(rules, 1001, 12345, '192.0.2.2', '198.51.100.2').state, 'down');
  assert.equal(firewall('-A OUTPUT -p tcp -j ACCEPT\n' + rules, 1000, 12345, '192.0.2.2', '198.51.100.2').proven, false);
  const docker = '-A OUTPUT ! -d 127.0.0.0/8 -m addrtype --dst-type LOCAL -j DOCKER\n';
  assert.equal(firewall(docker + rules, 1000, 12345, '192.0.2.2', '198.51.100.2').proven, false);
  assert.equal(firewall(docker + rules, 1000, 12345, '192.0.2.2', '198.51.100.2', true).proven, true);
  assert.equal(firewall(docker.replace('--dst-type LOCAL', '--dst-type LOCAL,UNICAST') + rules,
    1000, 12345, '192.0.2.2', '198.51.100.2', true).proven, false);
  assert.equal(firewall(docker + '-A OUTPUT -p tcp -j ACCEPT\n' + rules,
    1000, 12345, '192.0.2.2', '198.51.100.2', true).proven, false);
  assert.equal(firewall(rules, 1000, 12345, '192.0.2.3', '198.51.100.2').state, 'down');
  assert.throws(() => monitorSettings({ endpoint: 'http://example.test/' }));
  assert.throws(() => monitorSettings({ endpoint: 'https://user:secret@example.test/' }));
  assert.throws(() => monitorSettings({ fd: [85, 70, 95] }));
});

test('only an explicit and consistent systemd result can confirm a stopped service', () => {
  for (const state of [null, '', 'MainPID=0\n', 'LoadState=loaded\nActiveState=inactive\n',
    'LoadState=loaded\nActiveState=activating\nMainPID=0\n', 'LoadState=loaded\nActiveState=inactive\nMainPID=42\n',
    'LoadState=loaded\nActiveState=active\nMainPID=0\n']) assert.equal(parseUnitStatus(state), null);
  for (const state of ['inactive', 'failed'])
    assert.equal(parseUnitStatus(`LoadState=loaded\nActiveState=${state}\nMainPID=0\n`).active, false);
  assert.equal(parseUnitStatus('LoadState=not-found\nActiveState=inactive\nMainPID=0\n').active, false);
  assert.equal(parseUnitStatus('LoadState=loaded\nActiveState=active\nMainPID=42\n').pid, 42);
});

test('collector coalesces requests, expires stale measurements and omits raw network data from history', async () => {
  let now = at;
  let calls = 0;
  const cfg = { cascadeEnabled: true, cascadeMieru: { host: 'exit.internal' }, cascadeMonitor: settings };
  const monitor = createCascadeMonitor({ config: () => cfg, clock: () => now,
    source: { async collectLocal() { calls++; return { ...fixture, at: now, proc: { ...fixture.proc, pid: 7 },
      internal: { rules: 'private targets', previous: { at: now } } }; }, async runningCapacity() { return 100; },
    async probe() { return { ...fixture.probes }; } }, journalSource: async () => ({ cursor: 'a', partial: false, events: [] }) });
  await Promise.all([monitor.tick(), monitor.tick()]);
  assert.equal(calls, 1);
  assert.equal(monitor.status().state, 'ok');
  assert.ok(!JSON.stringify(monitor.status()).includes('private targets'));
  assert.equal(monitor.series('1h').points[0].fd, 10);
  assert.equal(monitor.series('__proto__').points.length, 1);
  now += 90001;
  assert.equal(monitor.status().reason, 'stale');
  cfg.cascadeEnabled = false;
  assert.equal(monitor.status().state, 'off');
});

test('SQLite history aggregates peak values, retains measured zeros and purges old samples', () => {
  const Database = require('../panel/node_modules/better-sqlite3');
  const db = new Database(':memory:');
  db.exec('CREATE TABLE panel_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const now = 10 * 86400000;
  const options = { db, config: () => ({}), clock: () => now };
  assert.deepEqual(createCascadeMonitor(options).series('7d').points, []);
  const save = db.prepare('INSERT INTO cascade_samples (at,snapshot) VALUES (?,?)');
  save.run(now - 8 * 86400000, '{}');
  save.run(now - 30000, JSON.stringify({ proc: { fd: 140, rssKiB: 2048 }, tcp: { ESTAB: 0 },
    probes: { at: now - 30000, transparent: { totalMs: 42 } }, events: { counts: { limit: 0, fd: 0 } } }));
  save.run(now - 20000, JSON.stringify({ proc: { fd: 100 }, events: { counts: { limit: 2, fd: 1 } } }));
  save.run(now, '{}');
  const monitor = createCascadeMonitor(options);
  const { points } = monitor.series('7d');
  assert.deepEqual(points[0], { at: now - 3600000, fd: 140, connections: 0, memoryMiB: 2, rttMs: 42, events: 3 });
  assert.deepEqual(points[1], { at: now, fd: null, connections: null, memoryMiB: null, rttMs: null, events: null });
  assert.equal(db.prepare('SELECT count(*) AS count FROM cascade_samples').get().count, 3);
  db.close();
});
