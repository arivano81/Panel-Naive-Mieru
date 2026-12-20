'use strict';

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const { isIP } = require('node:net');
const path = require('node:path');

const CADDY_PROXY_HEADER = 'X-Vertaflux-Proxy-Token';
const tokenHeader = CADDY_PROXY_HEADER.toLowerCase();
const loopback = new Set(['127.0.0.1', '::ffff:127.0.0.1']);

function readSessionSecret(dbPath) {
  return fs.readFileSync(path.join(path.dirname(dbPath), '.session_secret'), 'utf8').trim();
}

function loadSessionSecret(dbPath) {
  try {
    return readSessionSecret(dbPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const dir = path.dirname(dbPath);
  const secret = randomBytes(64).toString('hex');
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, '.session_secret'), secret, { mode: 0o600, flag: 'wx' });
    return secret;
  } catch (error) {
    if (error.code === 'EEXIST') return readSessionSecret(dbPath);
    throw error;
  }
}

function caddyProxyToken(sessionSecret) {
  if (!sessionSecret) return '';
  return createHmac('sha256', sessionSecret).update('vertaflux:caddy-client-ip:v1').digest('hex');
}

function configurePanelProxy(app, sessionSecret) {
  const token = caddyProxyToken(sessionSecret);
  const expected = Buffer.from(token, 'hex');
  // Express sees at most the direct loopback hop and the one verified client IP.
  app.set('trust proxy', (address, hop) => hop === 0 && loopback.has(address));
  app.use((req, res, next) => {
    const supplied = req.headers[tokenHeader];
    const clientIp = req.headers['x-forwarded-for'];
    const authenticated = token && loopback.has(req.socket.remoteAddress) &&
      typeof supplied === 'string' && /^[a-f0-9]{64}$/.test(supplied) &&
      timingSafeEqual(expected, Buffer.from(supplied, 'hex'));

    for (const header of Object.keys(req.headers)) {
      if (header === tokenHeader || header === 'forwarded' || header.startsWith('x-forwarded-'))
        delete req.headers[header];
    }
    if (authenticated && typeof clientIp === 'string' && isIP(clientIp))
      req.headers['x-forwarded-for'] = clientIp;
    next();
  });
}

module.exports = { CADDY_PROXY_HEADER, caddyProxyToken, configurePanelProxy, loadSessionSecret, readSessionSecret };
