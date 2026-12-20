'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { createServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('../panel/node_modules/express');
const rateLimit = require('../panel/node_modules/express-rate-limit');
const { CADDY_PROXY_HEADER, caddyProxyToken, configurePanelProxy, loadSessionSecret } = require('../panel/server/panelProxy');
const { redactLogText } = require('../panel/server/logRedaction');

test('persistent Caddy credential is scoped to the installation and redacted in logs', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vertaflux-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'db.sqlite');
  const secret = loadSessionSecret(db);
  assert.equal(loadSessionSecret(db), secret);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(dir, '.session_secret')).mode & 0o777, 0o600);
  }
  const token = caddyProxyToken(secret);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.notEqual(caddyProxyToken('other installation'), token);
  assert.ok(!redactLogText('header_up ' + CADDY_PROXY_HEADER + ' ' + token).includes(token));
  assert.ok(!redactLogText(JSON.stringify({ [CADDY_PROXY_HEADER]: [token] })).includes(token));
});

test('Express limits use only the authenticated single IP while old Caddy and local tools still work', async t => {
  const reportValidation = t.mock.method(console, 'error', () => {});
  const secret = 'fixture session secret';
  const token = caddyProxyToken(secret);
  const app = express();
  configurePanelProxy(app, secret);
  app.get('/', rateLimit({ limit: 2, windowMs: 60_000 }), (req, res) => {
    res.json({
      ip: req.ip,
      protocol: req.protocol,
      forwardedHeaders: Object.keys(req.headers).filter(header => header === 'forwarded' ||
        header.startsWith('x-forwarded-') || header === CADDY_PROXY_HEADER.toLowerCase()),
    });
  });
  const server = createServer(app).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const url = new URL('http://127.0.0.1:' + server.address().port);
  const get = (ip, marker) => fetch(url, { headers: {
    'X-Forwarded-For': ip,
    'X-Forwarded-Proto': 'https',
    'X-Forwarded-Host': 'example.test',
    Forwarded: 'for=192.0.2.100',
    ...(marker ? { [CADDY_PROXY_HEADER]: marker } : {}),
  } });

  const direct = await get('192.0.2.1', undefined);
  assert.deepEqual(await direct.json(), { ip: '127.0.0.1', protocol: 'http', forwardedHeaders: [] });
  const invalid = await get('192.0.2.2', '0'.repeat(64));
  assert.deepEqual(await invalid.json(), { ip: '127.0.0.1', protocol: 'http', forwardedHeaders: [] });
  assert.equal((await get('192.0.2.1, 192.0.2.2', token)).status, 429);
  assert.equal((await fetch(url)).status, 429);
  for (let attempt = 0; attempt < 2; attempt++) {
    const proxied = await get('192.0.2.1', token);
    assert.deepEqual(await proxied.json(), { ip: '192.0.2.1', protocol: 'http', forwardedHeaders: ['x-forwarded-for'] });
  }
  assert.equal((await get('192.0.2.1', token)).status, 429);
  const otherClient = await get('2001:db8::1', token);
  assert.deepEqual(await otherClient.json(), { ip: '2001:db8::1', protocol: 'http', forwardedHeaders: ['x-forwarded-for'] });
  assert.equal(reportValidation.mock.callCount(), 0);
});
