'use strict';

const net = require('net');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { createPrivateKey, createPublicKey } = require('node:crypto');
const { normalizeXrayTuning } = require('./xrayTuning');
const { redactLogText } = require('./logRedaction');
const { allowsVlessProfile, PROFILE_ID_RE, MAX_NAMED_VLESS_PROFILES } = require('./vlessProfiles');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SHORT_ID_RE = /^(?:[0-9a-f]{2}){1,8}$/i;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const XRAY_LOG_LEVELS = new Set(['debug', 'info', 'warning', 'error', 'none']);
const XHTTP_PATH_RE = /^\/[a-zA-Z0-9_-]{16,96}$/;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function normalizeXrayLogLevel(level = 'warning') {
  assert(XRAY_LOG_LEVELS.has(level), 'Unsupported Xray log level');
  return level;
}

function normalizeRealitySettings(input) {
  const port = Number(input.port);
  const serverName = String(input.serverName || '').trim().toLowerCase();
  const target = String(input.target || '').trim().toLowerCase();
  const privateKey = String(input.privateKey || '').trim();
  const publicKey = String(input.publicKey || '').trim();
  const shortId = String(input.shortId || '').trim().toLowerCase();
  assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'VLESS port must be 1024..65535');
  assert(HOST_RE.test(serverName) && net.isIP(serverName) === 0, 'REALITY serverName must be a DNS hostname');
  assert(target === `${serverName}:443`, 'REALITY target must equal serverName:443');
  assert(KEY_RE.test(privateKey), 'REALITY private key must be a 43-character base64url X25519 key');
  if (publicKey) assert(KEY_RE.test(publicKey), 'REALITY public key must be a 43-character base64url X25519 key');
  assert(SHORT_ID_RE.test(shortId), 'REALITY shortId must be 2..16 even hexadecimal characters');
  return { port, serverName, target, privateKey, publicKey, shortId };
}

function realityKeyMatches(privateKey, publicKey) {
  if (typeof privateKey !== 'string' || typeof publicKey !== 'string' ||
      !KEY_RE.test(privateKey) || !KEY_RE.test(publicKey)) return false;
  try {
    const key = createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(privateKey, 'base64url')]),
      format: 'der', type: 'pkcs8' });
    return createPublicKey(key).export({ format: 'jwk' }).x === publicKey;
  } catch { return false; }
}
function normalizeVlessUsers(users) {
  assert(Array.isArray(users), 'VLESS users must be an array');
  const ids = new Set();
  return users.map(user => {
    const id = String(user.id || '').trim().toLowerCase();
    const email = String(user.email || user.username || '').trim();
    assert(UUID_RE.test(id), `invalid VLESS UUID for ${email || 'user'}`);
    assert(email && email.length <= 128 && !/[\r\n]/.test(email), 'VLESS user email is required');
    assert(!ids.has(id), 'duplicate VLESS UUID');
    ids.add(id);
    return { id, email, flow: 'xtls-rprx-vision' };
  });
}

function normalizeXhttpSettings(input) {
  const port = Number(input.port);
  const host = String(input.host || '').trim().toLowerCase();
  const requestPath = String(input.path || '').trim();
  assert(Number.isInteger(port) && port >= 1024 && port <= 65535 && port !== 10085,
    'XHTTP loopback port must be 1024..65535 and not the Stats API port');
  assert(HOST_RE.test(host) && net.isIP(host) === 0, 'XHTTP host must be a DNS hostname');
  assert(XHTTP_PATH_RE.test(requestPath), 'XHTTP path must be / plus 16..96 letters, digits, underscores or hyphens');
  return { port, host, path: requestPath, mode: 'auto' };
}

function readNamedVlessProfiles(config) {
  const profiles = config.vlessNamedProfiles ?? [];
  assert(Array.isArray(profiles) && profiles.length <= MAX_NAMED_VLESS_PROFILES,
    'At most 16 named VLESS profiles are allowed');
  const ports = new Set([10085, 443, ...[
    config.vlessPort || 8443, config.vlessXhttpPort || 10443,
    config.naivePort || 443, config.panelPort || 3000,
  ].map(Number)]);
  const paths = new Set([config.vlessXhttp?.path]);
  const ids = new Set();
  const names = new Set();
  return profiles.map(profile => {
    const { id, type, enabled } = profile;
    const name = typeof profile.name === 'string' ? profile.name.trim().normalize('NFC') : '';
    const port = profile.port;
    assert(typeof id === 'string' && PROFILE_ID_RE.test(id) && !ids.has(id), 'Invalid or duplicate VLESS profile ID');
    assert(type === 'reality' || type === 'xhttp', 'VLESS profile type must be REALITY or XHTTP');
    assert(name.length > 0 && name.length <= 64 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(name) &&
      !names.has(name.toLowerCase()), 'Enter a unique VLESS profile name of 1..64 characters');
    assert(typeof enabled === 'boolean', 'VLESS profile status must be a boolean');
    assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'VLESS profile port must be 1024..65535');
    const first = Number(config.mieruPortStart || 2012);
    const last = Number(config.mieruPortEnd || 2022);
    assert(!ports.has(port) && !(port >= first && port <= last), 'VLESS profile port conflicts with a panel-managed TCP port');
    const normalized = { id, type, enabled, name, port };
    if (type === 'xhttp') {
      const { host, path, mode } = normalizeXhttpSettings({ port, host: config.domain, path: profile.path });
      assert(!paths.has(path), 'XHTTP path is already used by another profile');
      paths.add(path);
      Object.assign(normalized, { host, path, mode });
    }
    ids.add(id);
    names.add(name.toLowerCase());
    ports.add(port);
    return normalized;
  });
}

function buildXhttpInbound(settings, users) {
  const xhttp = normalizeXhttpSettings(settings);
  const clients = normalizeVlessUsers(users.filter(user => allowsVlessProfile(user, 'xhttp', settings.id)))
    .map(({ id, email }) => ({ id, email }));
  return {
    tag: settings.id ? `${settings.id}-in` : 'vless-xhttp-in', listen: '127.0.0.1', port: xhttp.port, protocol: 'vless',
    settings: { clients, decryption: 'none' },
    streamSettings: {
      network: 'xhttp', security: 'none',
      xhttpSettings: { path: xhttp.path, mode: xhttp.mode },
    },
    sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'], routeOnly: true },
  };
}

function buildXrayRealityConfig(settings, users, xhttpSettings, namedProfiles = []) {
  const reality = normalizeRealitySettings(settings);
  const tuning = normalizeXrayTuning(settings.tuning);
  const normalizedUsers = normalizeVlessUsers(users);
  const realityClients = id => normalizedUsers.filter((_client, index) => allowsVlessProfile(users[index], 'reality', id));
  const config = {
    log: { loglevel: normalizeXrayLogLevel(settings.logLevel) },
    api: { tag: 'api', listen: '127.0.0.1:10085', services: ['StatsService'] },
    stats: {},
    policy: {
      levels: { '0': { statsUserUplink: true, statsUserDownlink: true } },
      system: { statsInboundUplink: true, statsInboundDownlink: true },
    },
    inbounds: [{
      tag: 'vless-reality-in', listen: '0.0.0.0', port: reality.port, protocol: 'vless',
      settings: { clients: settings.realityEnabled === false ? [] : realityClients(), decryption: 'none' },
      streamSettings: {
        network: 'tcp', security: 'reality',
        realitySettings: {
          show: false, dest: reality.target, xver: 0,
          serverNames: [reality.serverName], privateKey: reality.privateKey,
          shortIds: [reality.shortId],
        },
      },
      sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'], routeOnly: true },
    }],
    outbounds: [
      { tag: 'direct', protocol: 'freedom' },
      { tag: 'blocked', protocol: 'blackhole' },
    ],
  };
  if (tuning.enabled) {
    const socket = {
      tcpFastOpen: tuning.tcpFastOpen,
      tcpKeepAliveIdle: tuning.tcpKeepAliveIdle,
      tcpKeepAliveInterval: tuning.tcpKeepAliveInterval,
      tcpUserTimeout: tuning.tcpUserTimeout,
    };
    if (tuning.tcpCongestion) socket.tcpcongestion = tuning.tcpCongestion;
    config.inbounds[0].sniffing.enabled = tuning.sniffing;
    config.inbounds[0].streamSettings.sockopt = socket;
    config.outbounds[0].streamSettings = {
      sockopt: { ...socket, domainStrategy: tuning.domainStrategy },
    };
  }
  if (xhttpSettings && xhttpSettings.enabled === true)
    config.inbounds.push(buildXhttpInbound(xhttpSettings, users));
  const [realityInbound] = config.inbounds;
  for (const profile of namedProfiles) {
    if (!profile.enabled) continue;
    config.inbounds.push(profile.type === 'xhttp' ? buildXhttpInbound(profile, users) : {
      ...realityInbound, tag: `${profile.id}-in`, port: profile.port,
      settings: { ...realityInbound.settings, clients: realityClients(profile.id) },
    });
  }
  return config;
}

function buildVlessRealityLink(settings, user, label = '') {
  const reality = normalizeRealitySettings(settings);
  const [client] = normalizeVlessUsers([user]);
  const host = String(settings.host || '').trim().toLowerCase();
  assert(net.isIP(host) !== 0 || HOST_RE.test(host), 'VLESS public host must be an IP address or DNS hostname');
  assert(reality.publicKey, 'REALITY public key is required for a client link');
  const query = new URLSearchParams({
    encryption: 'none', flow: 'xtls-rprx-vision', security: 'reality',
    sni: reality.serverName, fp: 'chrome', pbk: reality.publicKey,
    sid: reality.shortId, type: 'tcp',
  });
  const name = label || client.email;
  const authorityHost = net.isIP(host) === 6 ? `[${host}]` : host;
  return `vless://${client.id}@${authorityHost}:${reality.port}?${query.toString()}#${encodeURIComponent(name)}`;
}

function buildVlessXhttpLink(settings, user, label = '') {
  const xhttp = normalizeXhttpSettings(settings);
  const [client] = normalizeVlessUsers([user]);
  const query = new URLSearchParams({
    encryption: 'none', security: 'tls', sni: xhttp.host,
    type: 'xhttp', host: xhttp.host, path: xhttp.path, mode: 'auto',
  });
  return `vless://${client.id}@${xhttp.host}:443?${query.toString()}#${encodeURIComponent(label || client.email)}`;
}

function buildCaddyXhttpRoute(settings) {
  const xhttp = normalizeXhttpSettings(settings);
  assert(!settings.id || PROFILE_ID_RE.test(settings.id), 'Invalid XHTTP profile ID');
  const matcher = settings.id ? `@vless_${settings.id.replace('-', '_')}` : '@vless_xhttp';
  return `  ${matcher} path ${xhttp.path}/*\n  handle ${matcher} {\n    reverse_proxy h2c://127.0.0.1:${xhttp.port} {\n      flush_interval -1\n    }\n  }\n`;
}

function buildManagedXhttpRoutes(config) {
  if (!config.stack?.vless) return '';
  const routes = readNamedVlessProfiles(config).filter(profile => profile.enabled && profile.type === 'xhttp');
  if (config.stack.vlessXhttp) routes.unshift({ ...config.vlessXhttp, port: config.vlessXhttpPort });
  return routes.map(buildCaddyXhttpRoute).join('');
}

function validateXrayConfigFile(binary, file) {
  try {
    // Xray 26.11.9 rejects transaction filenames ending in .new even with
    // -format json. Validate the candidate bytes over stdin instead.
    execFileSync(binary, ['run', '-test', '-format', 'json', '-config', 'stdin:'], {
      input: fs.readFileSync(file), timeout: 15000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true };
  } catch (error) {
    const stderr = error.stderr?.toString().trim();
    const stdout = error.stdout?.toString().trim();
    const lines = redactLogText([stdout, stderr].filter(Boolean).join('\n')).split(/\r?\n/).filter(Boolean);
    const reason = (lines.find(line => /^Failed to start:/i.test(line)) ||
      lines.slice(-3).join(' ') || error.message).slice(0, 1000);
    const status = Number.isInteger(error.status) ? `exit ${error.status}` : (error.code || 'error');
    return { ok: false, error: `Xray config test (${status}): ${redactLogText(reason)}` };
  }
}

module.exports = {
  normalizeRealitySettings, normalizeXhttpSettings, normalizeVlessUsers, normalizeXrayLogLevel, realityKeyMatches,
  buildXhttpInbound, buildXrayRealityConfig, buildVlessRealityLink, buildVlessXhttpLink,
  buildCaddyXhttpRoute, buildManagedXhttpRoutes, readNamedVlessProfiles, validateXrayConfigFile,
};
