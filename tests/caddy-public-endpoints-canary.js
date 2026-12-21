'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const { createServer } = require('node:http');
const express = require('../panel/node_modules/express');
const rateLimit = require('../panel/node_modules/express-rate-limit');
const http2 = require('node:http2');
const { request } = require('node:https');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const { setTimeout: delay } = require('node:timers/promises');
const { render } = require('../panel/server/caddyTemplate');
const { CADDY_PROXY_HEADER, configurePanelProxy, loadSessionSecret } = require('../panel/server/panelProxy');
const { checkDnsTls } = require('../panel/server/networkDiagnostics');
const { adoptSubscriptionTls, adoptVpnTls, renderSubscriptionTls, renderVpnTls, LETS_ENCRYPT } = require('../panel/server/subscriptionTls');
const { addAdoptionPolicy } = require('../panel/server/tlsRenewal');

const [binary, work] = process.argv.slice(2);
const host = '127.0.0.1';
const vpn = 'vpn.vertaflux.test';
const subscription = 'sub.vertaflux.test';
const admin = 'panel.vertaflux.test';
const profilePath = '/sub/canary-token';
const profile = JSON.stringify({ outbounds: [{ type: 'http', server: vpn, server_port: 443, tls: { enabled: true } }] });
const panelPage = 'CANARY_PANEL';
const dbPath = path.join(work, 'db.sqlite');
const app = express();
configurePanelProxy(app, loadSessionSecret(dbPath));
app.use((req, res, next) => {
  res.setHeader('X-Canary-Client-Ip', req.ip);
  next();
});
app.get('/sub/rate-check', rateLimit({ limit: 2 }), (_req, res) => res.sendStatus(200));
app.use((req, res) => res.end(req.url === profilePath ? profile : panelPage));
const panel = createServer(app);
const echo = net.createServer(socket => socket.pipe(socket));

function httpsGet(servername, url = '/', { localAddress, headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host, servername, localAddress, path: url, headers: { ...headers, Host: servername },
      signal: AbortSignal.timeout(1500) }, async res => {
      try {
        res.setEncoding('utf8');
        let body = '';
        for await (const chunk of res) body += chunk;
        resolve({ status: res.statusCode, body, clientIp: res.headers['x-canary-client-ip'] });
      } catch (error) { reject(error); }
    });
    req.once('error', reject);
    req.end();
  });
}

async function checkTunnel(profileBody) {
  const { server, server_port: port } = JSON.parse(profileBody).outbounds[0];
  const connection = http2.connect(`https://${server}:${port}`, {
    createConnection: () => tls.connect({ host, port, servername: server, ALPNProtocols: ['h2'] }),
  });
  connection.on('error', () => {});
  try {
    const stream = connection.request({ ':method': 'CONNECT', ':authority': `${host}:${echo.address().port}`,
      'proxy-authorization': `Basic ${Buffer.from('canary:canary-password').toString('base64')}` }, { endStream: false });
    stream.on('error', () => {});
    const [headers] = await once(stream, 'response', { signal: AbortSignal.timeout(3000) });
    assert.equal(headers[':status'], 200);
    const reply = once(stream, 'data', { signal: AbortSignal.timeout(3000) });
    stream.write('through-the-vpn');
    assert.equal(String((await reply)[0]), 'through-the-vpn');
  } finally { connection.destroy(); }
}

async function checkTopology(sub, exposePanel, adoptedTls) {
  const site = path.join(work, 'site');
  const cfg = { domain: vpn, subBaseUrl: `https://${sub}`, panelDomain: admin, exposePanel,
    dbPath, webBasePath: 'canary-panel', adminEmail: 'admin@vertaflux.test', panelPort: panel.address().port,
    fakeSiteDir: site, panelStubPage: path.join(site, 'index.html'), logFile: path.join(work, 'access.log'), ...adoptedTls };
  const caddyfile = path.join(work, 'Public.Caddyfile');
  // Use only the fixture certificate and echo server in this isolated runner.
  const fixtureTls = `  tls ${work}/tls.crt ${work}/tls.key`;
  const content = render(cfg, [{ username: 'canary', password: 'canary-password' }]);
  // The issuer-specific adaptation is checked separately. Serve the fixture
  // certificate for both rebuilt sites so this test never contacts public ACME.
  fs.writeFileSync(caddyfile, content
    .replaceAll(renderVpnTls(cfg), fixtureTls)
    .replaceAll(renderSubscriptionTls(cfg), fixtureTls)
    .replaceAll(`  tls ${cfg.adminEmail}`, fixtureTls)
    .replace('forward_proxy {', 'forward_proxy {\n    acl {\n      allow 127.0.0.1/32\n    }'));
  const log = fs.openSync(path.join(work, 'public-caddy.log'), 'w');
  const caddy = spawn(binary, ['run', '--config', caddyfile, '--adapter', 'caddyfile'],
    { stdio: ['ignore', log, log], env: { ...process.env, XDG_DATA_HOME: work } });
  const closed = once(caddy, 'close');
  closed.catch(() => {});
  fs.closeSync(log);
  try {
    let fetched;
    for (let attempt = 0; attempt < 30; attempt++) {
      try { fetched = await httpsGet(sub, profilePath, { localAddress: '127.0.0.2' }); break; }
      catch (error) {
        if (error.code !== 'ECONNREFUSED' || caddy.exitCode !== null) throw error;
        await delay(100);
      }
    }
    assert.deepEqual(fetched, { status: 200, body: profile, clientIp: '127.0.0.2' });
    assert.deepEqual(await httpsGet(vpn), { status: 200, body: 'CANARY_PUBLIC', clientIp: undefined });
    for (const [server, url] of [[vpn, '/canary-panel/'], [sub, '/api/me']]) {
      const { status, body } = await httpsGet(server, url);
      assert.equal(status, 404);
      assert.ok(!body.includes(panelPage));
    }
    const adminPage = await httpsGet(admin, '/canary-panel/', { localAddress: '127.0.0.2' });
    assert.equal(adminPage.status, exposePanel ? 200 : 404);
    assert.equal(adminPage.body.includes(panelPage), exposePanel);
    if (sub !== vpn) {
      const federated = await httpsGet(sub, '/api/federation/canary', { localAddress: '127.0.0.3' });
      assert.equal(federated.clientIp, '127.0.0.3');
    }
    if (exposePanel && !adoptedTls) {
      for (let i = 0; i < 3; i++) {
        const response = await httpsGet(sub, '/sub/rate-check', {
          localAddress: '127.0.0.2',
          headers: { 'X-Forwarded-For': '192.0.2.' + (10 + i), [CADDY_PROXY_HEADER]: 'foreign token' },
        });
        assert.equal(response.clientIp, '127.0.0.2');
        assert.equal(response.status, i < 2 ? 200 : 429);
      }
      const other = await httpsGet(sub, '/sub/rate-check', { localAddress: '127.0.0.3' });
      assert.equal(other.clientIp, '127.0.0.3');
      assert.equal(other.status, 200);
      assert.equal(adminPage.clientIp, '127.0.0.2');
      console.log('Official Caddy passed per-client rate limits for two addresses');
    }
    const endpoints = await checkDnsTls(cfg, { resolver: { resolve4: async () => [host], resolve6: async () => [] } });
    assert.equal(endpoints.length, new Set([vpn, sub, ...(exposePanel ? [admin] : [])]).size);
    assert.ok(endpoints.every(item => item.dnsOk && item.certificate.ok && item.localCertificate.ok && item.sameCertificate));
    await checkTunnel(fetched.body);
    console.log(`Generated Caddy routes: ${vpn === sub ? 'shared' : 'separate'} host, admin ${exposePanel ? 'enabled' : 'disabled'}, verified TLS, subscription and CONNECT`);
  } catch (error) {
    console.error(fs.readFileSync(path.join(work, 'public-caddy.log'), 'utf8'));
    throw error;
  } finally {
    caddy.kill();
    await closed;
  }
}


function checkSubscriptionIssuer() {
  const base = { domain: vpn, subBaseUrl: 'https://' + subscription, panelDomain: admin,
    exposePanel: true, webBasePath: 'canary-panel', adminEmail: 'internal' };
  const expected = { ...base, subTlsMode: 'public', subTlsEmail: 'ops@vertaflux.test' };
  const caddyfile = path.join(work, 'SubscriptionTls.Caddyfile');
  const users = [{ username: 'canary', password: 'canary-password' }];
  const policiesFor = content => {
    fs.writeFileSync(caddyfile, content);
    const adapted = JSON.parse(execFileSync(binary, ['adapt', '--config', caddyfile, '--adapter', 'caddyfile'],
      { encoding: 'utf8' }));
    return adapted.apps.tls.automation.policies;
  };
  const prior = policiesFor(render(base, users));
  const content = render(expected, users);
  const updated = policiesFor(content);
  const match = policy => policy.subjects?.includes(subscription);
  for (const host of [vpn, admin]) {
    const issuer = policies => policies.find(policy => policy.subjects?.includes(host))?.issuers;
    assert.deepEqual(issuer(updated), issuer(prior), `TLS issuer for ${host} stays unchanged`);
  }
  assert.equal(prior.find(match).issuers[0].module, 'internal');
  assert.deepEqual(updated.find(match).issuers, [{ module: 'acme', ca: LETS_ENCRYPT, email: expected.subTlsEmail }]);
  assert.equal(adoptSubscriptionTls(base, binary, caddyfile), true);
  assert.deepEqual(base, expected);
  assert.deepEqual(policiesFor(render(base, users)), updated);
  assert.equal(adoptSubscriptionTls(base, binary, caddyfile), false);
  assert.equal(adoptSubscriptionTls({ ...base, subTlsMode: 'internal' }, binary, caddyfile), false);
  const renewal = policiesFor(addAdoptionPolicy(content, subscription, 0.5));
  const onDemand = renewal.filter(policy => policy.on_demand);
  assert.equal(onDemand.length, 1);
  assert.deepEqual(onDemand[0].subjects, [subscription]);
  assert.deepEqual(onDemand[0].issuers, updated.find(match).issuers);
  assert.equal(onDemand[0].renewal_window_ratio, 0.5);
  // Office topology: both existing sites use public TLS on disk, while only
  // the subscription policy was saved by the old panel.
  const vpnPolicy = { vpnTlsMode: 'public', vpnTlsEmail: 'vpn-ops@vertaflux.test' };
  const working = policiesFor(render({ ...expected, ...vpnPolicy }, users));
  const issuerFor = (policies, host) => policies.find(policy => policy.subjects?.includes(host))?.issuers;
  assert.deepEqual(issuerFor(working, vpn), [{ module: 'acme', ca: LETS_ENCRYPT, email: vpnPolicy.vpnTlsEmail }]);
  assert.deepEqual(issuerFor(working, subscription), issuerFor(updated, subscription));
  assert.deepEqual(issuerFor(working, admin), issuerFor(prior, admin));
  assert.equal(issuerFor(updated, vpn)[0].module, 'internal');
  assert.equal(adoptVpnTls({ ...expected, vpnTlsMode: 'internal' }, binary, caddyfile), false);
  assert.equal(adoptVpnTls(base, binary, caddyfile), true);
  assert.deepEqual(base, { ...expected, ...vpnPolicy });
  assert.deepEqual(policiesFor(render(base, users)), working);
  assert.equal(adoptVpnTls(base, binary, caddyfile), false);
  const sharedEmail = { ...expected, vpnTlsMode: 'public', vpnTlsEmail: expected.subTlsEmail };
  const shared = policiesFor(render(sharedEmail, users));
  assert.ok(shared.some(policy => policy.subjects?.length === 2 &&
    policy.subjects.includes(vpn) && policy.subjects.includes(subscription)));
  const office = { ...expected };
  assert.equal(adoptVpnTls(office, binary, caddyfile), true);
  assert.deepEqual(office, sharedEmail);
  assert.deepEqual(policiesFor(render(office, users)), shared);
  console.log('Caddy preserved distinct and shared public TLS policies on rebuild');
  return office;
}

async function main() {
  fs.mkdirSync(path.join(work, 'site'));
  fs.writeFileSync(path.join(work, 'site', 'index.html'), 'CANARY_PUBLIC');
  await Promise.all([once(panel.listen(0, host), 'listening'), once(echo.listen(0, host), 'listening')]);
  try {
    await checkTopology(subscription, false);
    await checkTopology(vpn, false);
    await checkTopology(subscription, true);
    await checkTopology(subscription, true, checkSubscriptionIssuer());
  } finally {
    panel.close();
    echo.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
