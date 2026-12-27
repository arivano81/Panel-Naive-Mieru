'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseUnitStates, buildVpnServiceStatus } = require('../panel/server/vpnServiceStatus');

const publicDir = path.join(__dirname, '../panel/public');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, '../panel/server/index.js'), 'utf8');
const section = html.match(/<section id="page-monitoring"[\s\S]*?<\/section>/)[0];
const fakeNode = () => ({ textContent: '', innerHTML: '', hidden: false, children: [],
  append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; } });
const nodes = Object.fromEntries([...section.matchAll(/\bid="((?:m-|cascade-monitor-)[^"]+)"/g)]
  .map(([, id]) => [id, fakeNode()]));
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
  document: { addEventListener() {}, createElement: fakeNode },
  fmtMB: String, fmtUptime: String, api: async (_method, endpoint) => {
    if (endpoint === '/api/stats/users') return [];
    if (endpoint === '/api/settings/cascade/monitor') return { sample: { state: 'degraded', reason: 'event-limit',
      at: Date.parse('2026-12-09T08:00:00Z'), component: 'redsocks', checks: { redsocks: { state: 'ok' } },
      proc: { pid: 7, fd: 41, soft: 64 }, tcp: { ESTAB: 3 } } };
    statusRequests++;
    if (response instanceof Error) throw response;
    return response;
  },
  renderTrafficTable: () => { trafficRenders++; }, state: { currentPage: 'monitoring' }, AbortSignal, console });
const monitoring = app.slice(app.indexOf('let monitoringTimer'), app.indexOf('function renderTrafficTable'));
vm.runInContext(monitoring, sandbox);

async function checkUnknownTraffic() {
  let accounting = '';
  const user = { username: 'fixture', protocols: ['mieru', 'hy2'], usedMB: 64 };
  const source = server.slice(server.indexOf('function sendUserTraffic('), server.indexOf('async function readHy2Traffic()'));
  const ctx = vm.createContext({ LOG_CADDY: 'fixture', parseCaddyTraffic: () => ({}),
    getAllUsers: () => [user], parseUserRow: row => row, measuredUsageMB: row => row.usedMB,
    execFileAsync: async () => ({ stdout: accounting }),
  });
  vm.runInContext(source + app.slice(app.indexOf('function fmtNum('), app.indexOf('function fmtUptime(')), ctx);
  let payload;
  const response = { json: result => { payload = result; } };
  const hy2 = { fixture: { uploadMB: 1, downloadMB: 2, usedMB: 3 } };
  ctx.sendUserTraffic(response, [], await ctx.readNaiveTotalMB(), hy2, {});
  const [unavailable] = payload.users;
  assert.equal(payload.naiveServerTotalMB, null);
  assert.equal(unavailable.mieruMB, null);
  assert.equal(unavailable.vlessMB, null);
  assert.equal(unavailable.hy2MB, 3);
  assert.equal(unavailable.uploadMB, null);
  assert.equal(unavailable.usedMB, 64);
  assert.equal(ctx.fmtNum(unavailable.mieruMB), '—');
  accounting = 'IPIngressBytes=18446744073709551615\nIPEgressBytes=0\n';
  assert.equal(await ctx.readNaiveTotalMB(), null);
  accounting = 'IPIngressBytes=0\nIPEgressBytes=0\n';
  ctx.sendUserTraffic(response, [{ username: 'fixture', uploadMB: 0, downloadMB: 0, usedMB: 0 }],
    await ctx.readNaiveTotalMB(), hy2, {});
  assert.equal(payload.naiveServerTotalMB, 0);
  assert.equal(payload.users[0].mieruMB, 0);
  assert.equal(payload.users[0].uploadMB, 1);
  assert.equal(payload.users[0].downloadMB, 2);
  assert.equal(ctx.fmtNum(payload.users[0].mieruMB), '0.0');
}

(async () => {
  await checkUnknownTraffic();
  await sandbox.refreshStats();
  assert.match(nodes['m-hy2'].innerHTML, /state\.error/);
  assert.match(nodes['m-vless'].innerHTML, /state\.active/);
  assert.equal(nodes['m-vless-apply'].hidden, false, 'running service can have an apply failure');
  assert.equal(nodes['m-naive-apply'].hidden, true);
  assert.equal(trafficRenders, 1);
  assert.equal(nodes['cascade-monitor-state'].textContent, 'cascadeMonitor.state.degraded');
  assert.match(nodes['cascade-monitor-summary'].textContent, /event-limit/);
  assert.ok(nodes['cascade-monitor-rows'].children.some(row => /41\/64/.test(row.children[1].textContent)));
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
  console.log('Monitoring preserves stale service status and distinguishes unavailable traffic, measured zero and saved usage');
})().catch(error => { console.error(error); process.exitCode = 1; });
