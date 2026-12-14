'use strict';

const fs = require('node:fs');
const { X509Certificate, createPrivateKey } = require('node:crypto');
const { isIP } = require('node:net');
const { readHy2Block } = require('./hy2Auth');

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

function inspectHy2Tls(config, host, { readFile = readPem, now = Date.now() } = {}) {
  const tlsCount = (config.match(/^tls:/gm) || []).length;
  const acmeCount = (config.match(/^acme:/gm) || []).length;
  if (acmeCount === 1 && tlsCount === 0) return { state: 'standalone_acme' };
  if (tlsCount !== 1 || acmeCount) return { state: 'unverified_config' };
  const block = readHy2Block(config, 'tls');
  const certPath = tlsPath(block, 'cert');
  const keyPath = tlsPath(block, 'key');
  if (!certPath || !keyPath) return { state: 'unverified_config' };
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

module.exports = { inspectHy2Tls };
