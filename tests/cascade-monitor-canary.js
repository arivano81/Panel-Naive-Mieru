'use strict';

const assert = require('node:assert/strict');
const { createCascadeMonitor, journal } = require('../panel/server/cascadeMonitor');

assert.equal(process.env.VERTAFLUX_DISPOSABLE_GUEST, '1');
const scenario = process.argv[2];
const baseline = Number(process.argv[3] || 0);
const config = () => ({ cascadeEnabled: true, cascadeMieru: { host: '192.0.2.2' },
  mieruPortBindings: [{ protocol: 'TCP', port: 19160 }], cascadeMonitor: {
    endpoint: scenario === 'docker-local' ? 'https://192.0.2.1:19443/ip' : 'https://198.51.100.2:19443/ip',
    expectedIp: '198.51.100.1', timeoutMs: 2000, ramMiB: 0,
  } });

async function main() {
  const monitor = createCascadeMonitor({ config,
    journalSource: (cursor, since, until) => journal(cursor, Math.max(since, baseline), until) });
  await monitor.tick();
  await new Promise(resolve => setTimeout(resolve, 300));
  const sample = await monitor.tick();
  console.log(JSON.stringify({ scenario, state: sample.state, reason: sample.reason, proc: sample.proc, tcp: sample.tcp,
    checks: sample.checks, probes: sample.probes, events: sample.events }));
  if (scenario === 'load') {
    assert.equal(sample.state, 'ok');
    assert.ok(sample.proc.fd >= 256 && sample.proc.rssKiB > 0 && sample.proc.cpu !== null);
    assert.ok(sample.tcp.ESTAB >= 256);
    assert.equal(sample.probes.transparent.state, 'ok');
    assert.equal(sample.probes.transparent.expectedIpVerified, true);
    assert.equal(sample.probes.socksHttps.state, 'ok');
    assert.equal(sample.checks.user.reason, 'noAuthorizedClient');
  } else if (scenario === 'docker-local') {
    assert.equal(sample.checks.firewall.state, 'ok');
    assert.equal(sample.probes.transparent.state, 'unchecked');
    assert.equal(sample.probes.transparent.reason, 'routeUnverified');
  } else if (scenario === 'systemd-gap') {
    assert.equal(sample.state, 'unchecked');
    assert.deepEqual(sample.checks.mita, { state: 'unchecked', reason: 'serviceUnknown' });
    assert.deepEqual(sample.checks.redsocks, { state: 'unchecked', reason: 'serviceUnknown' });
    assert.equal(sample.probes.socksHttps.state, 'ok');
  } else if (scenario === 'saturation') {
    assert.equal(sample.state, 'degraded');
    assert.equal(sample.events.available, true, 'the second read must succeed from the journal cursor');
    assert.ok(sample.events.counts.limit > 0 || sample.events.counts.backoff > 0);
    assert.equal(sample.checks.redsocks.state, 'ok');
  } else if (scenario === 'firewall') {
    assert.equal(sample.state, 'down');
    assert.equal(sample.checks.firewall.reason, 'firewallMismatch');
    assert.equal(sample.probes.socksHttps.state, 'ok');
    assert.equal(sample.probes.transparent.state, 'unchecked');
  } else if (scenario === 'redsocks') {
    assert.equal(sample.state, 'down');
    assert.equal(sample.checks.redsocks.reason, 'serviceDown');
    assert.equal(sample.probes.socksHttps.state, 'ok');
  } else if (scenario === 'socks') {
    assert.equal(sample.checks.socks.state, 'ok');
    assert.equal(sample.probes.exit.state, 'ok');
    assert.equal(sample.probes.socksHttps.state, 'down');
    assert.notEqual(sample.state, 'ok');
  } else if (scenario === 'exit') {
    assert.equal(sample.probes.exit.reason, 'exitUnreachable');
    assert.notEqual(sample.state, 'ok');
  } else throw new Error('Unknown fixture');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
