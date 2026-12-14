#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { buildUserConnectionDiagnostics } = require('../panel/server/connectionDiagnostics');

const user = { id: 'u1', username: 'alice', password: 'secret', vless_uuid: 'uuid',
  protocols: '["naive","vless"]' };
const diagnostics = { services: { caddy: 'active', xray: 'active' },
  ports: { naive: true, vless: true },
  network: [{ role: 'VPN', dnsOk: true, certificate: { ok: true } }] };
const ready = buildUserConnectionDiagnostics(user, { stack: { vless: true } }, diagnostics,
  { active: true, reason: null });
assert(ready.ready && ready.protocols.every(item => item.ready), 'healthy server-side path is ready');
assert(!JSON.stringify(ready).includes('secret') && !JSON.stringify(ready).includes('uuid'),
  'diagnostics never expose passwords or UUIDs');

const withXhttp = buildUserConnectionDiagnostics(user,
  { stack: { vless: true, vlessXhttp: true } },
  { ...diagnostics, ports: { ...diagnostics.ports, vlessXhttp: false } },
  { active: true, reason: null });
assert(withXhttp.protocols.find(item => item.name === 'vless')?.ready &&
  !withXhttp.protocols.find(item => item.name === 'vless-xhttp')?.ready,
  'REALITY and XHTTP readiness are diagnosed independently');

const pausedReality = buildUserConnectionDiagnostics(user, { stack: { vless: true, vlessReality: false, vlessXhttp: true } },
  { ...diagnostics, ports: { ...diagnostics.ports, vlessXhttp: true } }, { active: true });
assert(pausedReality.protocols.some(item => item.name === 'vless' && item.disabled && !item.ready));
assert(pausedReality.protocols.some(item => item.name === 'vless-xhttp' && item.ready));

const blocked = buildUserConnectionDiagnostics(user, { stack: { vless: true } },
  { ...diagnostics, services: { caddy: 'inactive', xray: 'active' } },
  { active: false, reason: 'quota' });
assert(!blocked.ready && blocked.access.reason === 'quota' && blocked.protocols.every(item => !item.ready),
  'access policy and service failures are classified');

const hy2User = { ...user, protocols: ['hy2'] };
const access = { active: true };
const sampled = count => buildUserConnectionDiagnostics(hy2User, {}, diagnostics, access, count);
assert.strictEqual(sampled(2).protocols[0].onlineClients, 2);
assert.strictEqual(sampled(0).protocols[0].onlineClients, 0);
assert.strictEqual(sampled(undefined).protocols[0].onlineClients, null);
assert(!Object.hasOwn(ready.protocols[0], 'onlineClients'));
const hy2Diagnostics = {
  ...diagnostics, services: { ...diagnostics.services, hysteria2: 'active' },
  ports: { ...diagnostics.ports, hy2Installed: true, hy2: true },
};
for (const state of ['matches', 'name_mismatch', 'standalone_acme']) {
  const result = buildUserConnectionDiagnostics(hy2User, { stack: { hy2: true } },
    { ...hy2Diagnostics, hy2Tls: { state } }, access);
  assert.equal(result.ready, state === 'matches', 'Hysteria2 readiness follows its own certificate');
}

const root = path.resolve(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'panel/server/index.js'), 'utf8');
const ui = fs.readFileSync(path.join(root, 'panel/public/app.js'), 'utf8');
assert(server.includes("app.get('/api/users/:id/connection-diagnostics', requireAuth, async"),
  'authenticated read-only endpoint exists');
assert(ui.includes('async function diagnoseUserConnection()') && ui.includes("case 'diagnose-user'"),
  'diagnostics page exposes the per-user check');
console.log('Per-user connection diagnostics regression test passed');
