'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { X509Certificate, createPrivateKey } = require('node:crypto');
const { isIP } = require('node:net');
const { readHy2Block } = require('./hy2Auth');
const CADDY_CERT_ROOTS = [
  '/var/lib/caddy/caddy/certificates',
  '/var/lib/caddy/.local/share/caddy/certificates',
  '/home/caddy/.local/share/caddy/certificates',
  '/etc/caddy/certificates',
];

function readPem(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > 256 * 1024) throw new Error('Invalid PEM file');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function tlsPath(block, name) {
  const fields = [...block.matchAll(new RegExp(`^[ \\t]+${name}:[^\\r\\n]*$`, 'gm'))];
  if (fields.length !== 1) return '';
  const value = fields[0][0].slice(fields[0][0].indexOf(':') + 1).trim();
  const match = /^(?:"(\/[^"\\]+)"|'(\/[^']+)'|(\/[^\s#]+))(?:[ \t]+#.*)?$/.exec(value);
  return match && (match[1] || match[2] || match[3]) || '';
}

function readTlsPair(config) {
  const tlsCount = (config.match(/^tls:/gm) || []).length;
  const acmeCount = (config.match(/^acme:/gm) || []).length;
  if (acmeCount === 1 && tlsCount === 0) return { state: 'standalone_acme' };
  if (tlsCount !== 1 || acmeCount) return { state: 'unverified_config' };
  const block = readHy2Block(config, 'tls');
  const certPath = tlsPath(block, 'cert');
  const keyPath = tlsPath(block, 'key');
  if (!certPath || !keyPath) return { state: 'unverified_config' };
  return { block, certPath, keyPath };
}

function inspectHy2Tls(config, host, { readFile = readPem, now = Date.now() } = {}) {
  const { state, certPath, keyPath } = readTlsPair(config);
  if (state) return { state };
  try {
    const cert = new X509Certificate(readFile(certPath));
    const key = createPrivateKey(readFile(keyPath));
    if (!cert.checkPrivateKey(key)) return { state: 'key_mismatch' };
    const dns = String(host || '').replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const expires = Date.parse(cert.validTo);
    const starts = Date.parse(cert.validFrom);
    if (!Number.isFinite(expires) || !Number.isFinite(starts) || now < starts || now >= expires)
      return { state: 'outside_validity' };
    const validTo = new Date(expires).toISOString();
    const matches = isIP(dns) ? cert.checkIP(dns) : dns && cert.checkHost(dns, { subject: 'never' });
    return { state: matches ? 'matches' : 'name_mismatch', validTo };
  } catch { return { state: 'unreadable_pair' }; }
}

function caddyCertRoot(pair) {
  if (pair.state || !pair.certPath.match(/^\/[a-zA-Z0-9._/-]+\.crt$/) ||
      pair.keyPath !== pair.certPath.replace(/\.crt$/, '.key')) return null;
  const root = path.posix.dirname(path.posix.dirname(path.posix.dirname(pair.certPath)));
  return root.endsWith('/caddy/certificates') && path.posix.normalize(pair.certPath) === pair.certPath ? root : null;
}

function planHy2DomainChange(config, host, previousHost) {
  const current = inspectHy2Tls(config, host);
  if (current.state === 'matches') return { state: 'matches' };
  const pair = readTlsPair(config);
  const currentRoot = caddyCertRoot(pair);
  if (!currentRoot) return current;
  if (inspectHy2Tls(config, previousHost).state !== 'matches') return { state: 'previous_pair_unavailable' };
  if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(host)) return current;

  let caddyUid;
  try { caddyUid = Number(execFileSync('id', ['-u', 'caddy'], { encoding: 'utf8', timeout: 2000 }).trim()); }
  catch { return current; }
  for (const root of new Set([currentRoot, ...CADDY_CERT_ROOTS])) {
    let issuers;
    try { issuers = fs.readdirSync(root, { withFileTypes: true }); }
    catch { continue; }
    const previousIssuer = path.posix.basename(path.posix.dirname(path.posix.dirname(pair.certPath)));
    const ordered = issuers.filter(entry => entry.isDirectory() && /^[a-zA-Z0-9_.-]+$/.test(entry.name))
      .sort((a, b) => Number(b.name === previousIssuer) - Number(a.name === previousIssuer) ||
        a.name.localeCompare(b.name));
    for (const issuer of ordered) {
      const base = path.posix.join(root, issuer.name, host, host);
      const cert = base + '.crt', key = base + '.key';
      try {
        if (![cert, key].every(file => fs.realpathSync(file) === file &&
            fs.statSync(file).isFile() && fs.statSync(file).uid === caddyUid)) continue;
        const block = pair.block.replace(/^([ \t]+cert:[^\r\n]*)$/m, line => line.replace(pair.certPath, cert))
          .replace(/^([ \t]+key:[^\r\n]*)$/m, line => line.replace(pair.keyPath, key));
        const candidate = config.replace(pair.block, () => block);
        if (inspectHy2Tls(candidate, host).state !== 'matches') continue;
        execFileSync('openssl', ['verify', '-purpose', 'sslserver', '-verify_hostname', host,
          '-untrusted', cert, cert], { stdio: 'ignore', timeout: 3000 });
        return { state: 'matches', candidate };
      } catch { /* Missing, untrusted or unsuitable pair. */ }
    }
  }
  return { state: 'candidate_missing' };
}

module.exports = { inspectHy2Tls, planHy2DomainChange };
