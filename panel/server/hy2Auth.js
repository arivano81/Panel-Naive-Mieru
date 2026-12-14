'use strict';

const { createHash, createHmac, timingSafeEqual } = require('node:crypto');

const HY2_AUTH_PATH = '/_vertaflux/hy2';
const USERNAME = /^[a-zA-Z0-9_.-]{1,64}$/;

function equalHy2Secret(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !right) return false;
  const digest = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(left), digest(right));
}

function hy2AuthToken(secret) {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('Local panel secret is unavailable');
  return createHmac('sha256', secret).update('vertaflux-hy2-http-auth-v1').digest('hex');
}

function readHy2Block(text, name) {
  return String(text).match(new RegExp(`^${name}:[ \\t]*\\r?\\n(?:[ \\t].*\\r?\\n?|\\r?\\n)*`, 'm'))?.[0] || '';
}

function hy2AuthMode(text) {
  const block = readHy2Block(text, 'auth');
  const type = block.match(/^\s+type:\s*["']?([a-z]+)["']?\s*$/m)?.[1];
  const url = block.match(/^\s+url:\s*"?(http:\/\/127\.0\.0\.1:\d+\/_vertaflux\/hy2\/[a-f0-9]{64})"?[ \t]*$/m)?.[1];
  return { type, url: type === 'http' ? url : undefined };
}

function hy2StatsAccess(text) {
  const block = readHy2Block(text, 'trafficStats');
  const listen = block.match(/^\s+listen:[ \t]*["']?(\S*?)["']?[ \t]*$/m)?.[1];
  const secret = block.match(/^\s+secret:[ \t]*["']?([^"'\r\n]+)["']?[ \t]*$/m)?.[1]?.trim() || '';
  if (!/^(?:127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(listen || '')) return null;
  return { listen, secret };
}

// Include the current credential generation so a password change can revoke
// only the obsolete sessions. No credential material is put in the client ID.
function hy2ClientId(user, token) {
  const generation = createHmac('sha256', token).update(JSON.stringify([user.id, user.password])).digest('hex').slice(0, 24);
  return `${user.username}~${generation}`;
}

function hy2Username(clientId) {
  return clientId.match(/^([a-zA-Z0-9_.-]{1,64})~[a-f0-9]{24}$/)?.[1] || clientId;
}

function authenticateHy2(auth, token, findUser, allows) {
  if (typeof auth !== 'string') return { ok: false };
  const divider = auth.indexOf(':');
  if (divider < 1 || !USERNAME.test(auth.slice(0, divider))) return { ok: false };
  const user = findUser(auth.slice(0, divider));
  if (!user || !allows(user) || !equalHy2Secret(auth.slice(divider + 1), user.password)) return { ok: false };
  return { ok: true, id: hy2ClientId(user, token) };
}

async function readHy2OnlineClients(config, user, token, fetchOnline = fetch) {
  const { url } = hy2AuthMode(config);
  const access = hy2StatsAccess(config);
  if (!token || !url?.endsWith('/' + token) || !access?.secret || !user?.password) return null;
  try {
    const response = await fetchOnline('http://' + access.listen + '/online', {
      headers: { Authorization: access.secret },
      redirect: 'error', signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const online = await response.json();
    if (!online || typeof online !== 'object' || Array.isArray(online)) return null;
    if (Object.values(online).some(count => !Number.isSafeInteger(count) || count < 0)) return null;
    return online[hy2ClientId(user, token)] ?? 0;
  } catch { return null; }
}

module.exports = { HY2_AUTH_PATH, equalHy2Secret, hy2AuthToken, readHy2Block, hy2AuthMode, hy2StatsAccess, hy2ClientId, hy2Username, authenticateHy2, readHy2OnlineClients };
