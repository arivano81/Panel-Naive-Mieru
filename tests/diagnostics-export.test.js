#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { parseAcmeEvents, readAcmeDiagnostics } = require('../panel/server/acmeDiagnostics');

let pass = 0, fail = 0;
function ok(value, message) {
  if (value) { console.log('  ✓', message); pass++; }
  else { console.error('  ✗', message); fail++; }
}

console.log('Secret-free diagnostic export regression test');
const server = fs.readFileSync(path.join(__dirname, '../panel/server/index.js'), 'utf8');
const ui = fs.readFileSync(path.join(__dirname, '../panel/public/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../panel/public/index.html'), 'utf8');
const start = server.indexOf('function collectSafeDiagnostics()');
const end = server.indexOf("app.get('/api/diagnostics',", start);
const collector = server.slice(start, end);

ok(start > 0 && end > start, 'diagnostics are built by one shared allowlist collector');
ok(!collector.includes('mita describe config') && !collector.includes('journalctl') &&
   !collector.includes('LOG_PANEL') && !collector.includes('LOG_CADDY'),
  'collector never returns raw config or log command output');
ok(!/cfg\.(admin|federation|cascade|totp)/.test(collector) &&
   !/password|passHash|privateKey|sub_token/.test(collector),
  'collector does not read known secret-bearing config fields');
ok(collector.includes('probeSecretSet: !!(cfg.probeSecret)') &&
   !collector.includes('probeSecret: cfg.probeSecret'),
  'probe secret is reduced to a boolean presence flag');
ok(collector.includes("format: 'vertaflux-diagnostics'") && collector.includes('schema: 1'),
  'download format is explicitly tagged and versioned');
ok(collector.includes('users: Array.isArray(state.users) ? state.users.length : 0') &&
   !collector.includes('state.users.map'), 'Mita users are reduced to a count');
ok(collector.includes("execFileSync('systemctl', ['is-active', unit]") &&
   collector.includes("execFileSync('ss', ['-H', '-tlnup'"),
  'service and port probes use argv-safe process execution');
ok(/app\.get\('\/api\/diagnostics\/export', requireAuth/.test(server) &&
   /Cache-Control', 'no-store'/.test(server) && /Content-Disposition/.test(server.slice(end)),
  'authenticated export is non-cacheable and downloaded as an attachment');
ok(ui.includes("case 'export-diagnostics': exportDiagnostics()") &&
   html.includes('data-action="export-diagnostics"'),
  'diagnostics page exposes the safe report download');
ok(html.includes('id="diag-health"') && ui.includes("healthRow('NaiveProxy / Caddy'") &&
   ui.includes("healthRow('VLESS / Xray'") && ui.includes("healthRow('OpenFlux'"),
  'diagnostics page presents one health overview for core and optional components');
ok(collector.includes('healthyProfiles: profiles.filter(profile => profile.healthy).length') &&
   ui.includes('openflux.activeProfiles === openflux.healthyProfiles'),
  'OpenFlux health distinguishes active profiles from listener-healthy profiles');
ok(ui.includes("data.services?.hysteria2 === 'not-installed' ? 'optional'") &&
   ui.includes("data.services?.xray === 'not-installed' ? 'optional'"),
  'missing optional protocols are informational rather than false failures');

async function checkAcme() {
  const vpn = 'vpn.example.test';
  const sub = 'sub.example.test';
  const journal = (message, seconds) => JSON.stringify({
    MESSAGE: typeof message === 'string' ? message : JSON.stringify(message),
    __REALTIME_TIMESTAMP: String((1797250000 + seconds) * 1000000),
  });
  const event = (identifier, msg, error) => ({ logger: 'tls.obtain', identifier, msg, error });
  const log = [
    'malformed line',
    journal(event(vpn, 'obtaining certificate'), 0),
    journal('2026-12-14T12:00:00Z\tERROR\ttls.obtain\tcould not get certificate from issuer\t' +
      JSON.stringify({ identifier: vpn, error: 'HTTP 429: token=fixture-secret',
        issuer: 'https://ca.example.test/path?secret=fixture-secret' }), 3),
    journal(event(vpn, 'certificate obtained successfully'), 2),
    journal({ logger: 'tls.renew', identifier: sub, msg: 'certificate renewed successfully' }, 4),
    journal(event('other.example.test', 'will retry', 'DNS problem'), 5),
    journal({ ...event(vpn, 'will retry', 'fake event'), logger: 'http.log.access' }, 6),
  ].join('\n');
  const events = parseAcmeEvents(log, [vpn, sub]);
  assert.deepEqual(events.map(({ host, type, reason }) => [host, type, reason]),
    [[vpn, 'failed', 'rate_limit'], [sub, 'renewed', null]]);
  assert(Object.values(events).every(entry => Object.keys(entry).length === 4));
  assert(!JSON.stringify(events).includes('fixture-secret'));
  const retry = parseAcmeEvents(journal({ logger: 'tls.obtain', msg: 'will retry',
    error: `[${vpn}] Obtain: SERVFAIL token=fixture-secret` }, 5), [vpn, sub]);
  assert.deepEqual(retry.map(({ host, type, reason }) => [host, type, reason]),
    [[vpn, 'retrying', 'dns']]);
  assert(!JSON.stringify(retry).includes('fixture-secret'));
  const report = await readAcmeDiagnostics([vpn, sub], async (command, args, options) => {
    assert.equal(command, 'journalctl');
    assert(args.includes('--unit=caddy-naive.service') && args.includes('--lines=400'));
    assert.equal(options.timeout, 5000);
    return { stdout: log };
  });
  assert.deepEqual(report.events, events);
  assert.equal(report.state, 'observed');
  assert.equal((await readAcmeDiagnostics([vpn], async () => ({ stdout: '' }))).state, 'empty');
  assert.deepEqual(await readAcmeDiagnostics([vpn], async () => { throw Error('fixture-secret'); }),
    { state: 'unavailable', windowHours: 48, events: [] });
  assert(server.includes("app.get('/api/diagnostics', requireAuth, async") &&
    server.includes('collectCompleteDiagnostics({ includeAcme: true })'));
  console.log('  ✓ ACME export contains only allowlisted certificate events');
}

checkAcme().then(() => {
  console.log(`\nResult: ${pass} passed, ${fail} failed`);
  process.exitCode = fail === 0 ? 0 : 1;
}).catch(error => { console.error(error); process.exitCode = 1; });
