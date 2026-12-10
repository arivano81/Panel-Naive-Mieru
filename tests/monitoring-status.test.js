'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseUnitStates, buildVpnServiceStatus } = require('../panel/server/vpnServiceStatus');

const publicDir = path.join(__dirname, '../panel/public');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
const section = html.match(/<section id="page-monitoring"[\s\S]*?<\/section>/)[0];
const nodes = Object.fromEntries([...section.matchAll(/\bid="(m-[^"]+)"/g)]
  .map(([, id]) => [id, { textContent: '', innerHTML: '', hidden: false }]));
const unitOutput = [
  ['caddy-naive.service', 'loaded', 'active'], ['mita.service', 'loaded', 'inactive'],
  ['hysteria-server.service', 'loaded', 'failed'], ['xray.service', 'loaded', 'active'],
].map(([id, load, active]) => `Id=${id}\nLoadState=${load}\nActiveState=${active}`).join('\n\n');
const stateByUnit = parseUnitStates(unitOutput);
const settings = { hy2: { installed: true, enabled: true }, vless: { installed: true, enabled: true } };
const services = buildVpnServiceStatus(stateByUnit, settings, { at: '2026-12-09T08:00:00Z', xrayOk: false });
assert.equal(services.mieru.state, 'stopped');
assert.equal(services.naive.active, true);
assert.equal(buildVpnServiceStatus({}, settings, {}).naive.state, 'unknown');
assert.equal(buildVpnServiceStatus(stateByUnit, { hy2: { installed: true, enabled: false } }, {}).hy2.state, 'disabled');
assert.equal(buildVpnServiceStatus(stateByUnit, { hy2: { installed: false } }, {}).hy2.state, 'not-installed');
assert.equal(parseUnitStates('Id=xray.service\nLoadState=loaded\nActiveState=activating')['xray.service'], 'starting');
const system = { cpuPercent: 12, ramUsedMB: 80, ramTotalMB: 100, uptime: 30 };
const sample = { services, system, serviceCheckedAt: '2026-12-09T08:00:00Z' };
let response = sample;
let statusRequests = 0;
let trafficRenders = 0;
const sandbox = vm.createContext({ el: id => nodes[id], t: key => key, badge: Boolean,
  fmtMB: String, fmtUptime: String, api: async (_method, endpoint) => {
    if (endpoint === '/api/stats/users') return [];
    statusRequests++;
    if (response instanceof Error) throw response;
    return response;
  },
  renderTrafficTable: () => { trafficRenders++; }, state: { currentPage: 'monitoring' }, AbortSignal, console });
const monitoring = app.slice(app.indexOf('let monitoringTimer'), app.indexOf('function renderTrafficTable'));
vm.runInContext(monitoring, sandbox);

(async () => {
  await sandbox.refreshStats();
  assert.match(nodes['m-hy2'].innerHTML, /state\.error/);
  assert.match(nodes['m-vless'].innerHTML, /state\.active/);
  assert.equal(nodes['m-vless-apply'].hidden, false, 'running service can have an apply failure');
  assert.equal(nodes['m-naive-apply'].hidden, true);
  assert.equal(trafficRenders, 1);
  const last = nodes['m-checked'].textContent;
  assert.notEqual(last, '—');
  response = new Error('network offline');
  await Promise.all([sandbox.refreshMonitoringStatus(), sandbox.refreshMonitoringStatus()]);
  assert.equal(statusRequests, 2, 'concurrent poll/refresh must share a request');
  assert.equal(nodes['m-stale'].hidden, false);
  assert.equal(nodes['m-checked'].textContent, last);
  assert.match(nodes['m-vless'].innerHTML, /state\.active/);
  response = { services: buildVpnServiceStatus({}, settings, {}), serviceCheckedAt: null };
  await sandbox.refreshMonitoringStatus();
  assert.equal(nodes['m-stale'].hidden, false);
  assert.equal(nodes['m-checked'].textContent, last);
  response = { ...sample, serviceCheckedAt: '2026-12-09T08:05:00Z' };
  await sandbox.refreshMonitoringStatus();
  assert.equal(nodes['m-stale'].hidden, true);
  assert.notEqual(nodes['m-checked'].textContent, last);
  for (const language of ['ru', 'en']) {
    const locale = JSON.parse(fs.readFileSync(path.join(publicDir, 'locales', `${language}.json`), 'utf8'));
    for (const key of ['active', 'starting', 'stopping', 'stopped', 'error', 'disabled', 'not-installed', 'unknown']) {
      assert.ok(locale.monitoring.state[key], `${language}: ${key}`);
    }
  }
  console.log('Monitoring renders all VPN services, preserves stale readings and recovers after the next successful check');
})().catch(error => { console.error(error); process.exitCode = 1; });
