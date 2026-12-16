'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { X509Certificate, createPrivateKey } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { defaultTlsProbe } = require('./networkDiagnostics');
const { readAcmeDiagnostics } = require('./acmeDiagnostics');

const exec = promisify(execFile);
const MAX_PEM_BYTES = 256 * 1024;
const dnsName = /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/;

function failure(code, reason) {
  return Object.assign(new Error(code), { code, reason });
}

async function adapt(caddy, config, cwd = path.dirname(config), timeout = 5000) {
  const { stdout } = await exec(caddy, ['adapt', '--config', config, '--adapter', 'caddyfile'],
    { timeout, cwd, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout);
}

function policyFor(config, host) {
  const policies = config.apps?.tls?.automation?.policies || [];
  return policies.find(policy => !policy.subjects?.length || policy.subjects.includes(host));
}

async function inspectPem(file, parse) {
  if (!path.isAbsolute(file) || file.includes('{')) return { state: 'unreadable' };
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const { size, mode } = await handle.stat();
      if ((mode & constants.S_IFMT) !== constants.S_IFREG || size > MAX_PEM_BYTES) {
        return { state: 'unreadable' };
      }
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      try { return { state: 'present', value: parse(buffer.subarray(0, bytesRead)) }; }
      catch { return { state: 'invalid' }; }
      finally { buffer.fill(0); }
    } finally { await handle.close(); }
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

function pairState(cert, key, host) {
  const leaf = cert.value;
  const matches = leaf && leaf.checkHost(host, { subject: 'never' });
  const validFrom = leaf && Date.parse(leaf.validFrom);
  const validTo = leaf && Date.parse(leaf.validTo);
  let certificate = cert.state;
  if (leaf) {
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo)) certificate = 'invalid';
    else if (!matches) certificate = 'name_mismatch';
    else if (Date.now() < validFrom) certificate = 'not_yet_valid';
    else if (Date.now() >= validTo) certificate = 'expired';
    else certificate = 'valid';
  }
  return {
    certificate,
    key: leaf && key.value ? (leaf.checkPrivateKey(key.value) ? 'matches' : 'mismatch') : key.state,
    fingerprint: leaf?.fingerprint256 || null,
    validTo: Number.isFinite(validTo) ? new Date(validTo).toISOString() : null,
  };
}

function supportsInitialIssuance(config, host, port) {
  const tls = config.apps?.tls;
  const policy = policyFor(config, host);
  if (!config.admin?.disabled || config.storage || policy?.storage || policy?.on_demand ||
      policy?.managers?.length || policy?.issuers?.some(issuer => issuer.module !== 'acme') ||
      Object.keys(tls?.certificates || {}).some(loader => !['automate', 'load_files'].includes(loader))) return false;
  const http = config.apps?.http;
  return Object.values(http?.servers || {}).some(server => {
    const auto = server.automatic_https;
    return !auto?.disable && !auto?.disable_certificates && !auto?.skip?.includes(host) &&
      !auto?.skip_certificates?.includes(host) &&
      port !== (http.http_port || 80) && server.listen?.some(address => address.endsWith(':' + port)) &&
      server.routes?.some(route => route.match?.some(matcher => matcher.host?.includes(host)));
  });
}

function tlsTagsFor(config, host) {
  return new Set(Object.values(config?.apps?.http?.servers || {}).flatMap(server =>
    (server.tls_connection_policies || [])
      .filter(policy => policy.match?.sni?.includes(host))
      .flatMap(policy => policy.certificate_selection?.any_tag || [])));
}

async function managedPairs(root, host, issuers) {
  const suffix = host.slice(host.indexOf('.') + 1);
  const names = suffix.includes('.') ? [host, 'wildcard_.' + suffix] : [host];
  return Promise.all(issuers.flatMap(issuer => names.map(async name => {
    const base = path.join(root, issuer, name, name);
    const [cert, key] = await Promise.all([
      inspectPem(base + '.crt', pem => new X509Certificate(pem)), inspectPem(base + '.key', createPrivateKey),
    ]);
    return { ...pairState(cert, key, host), managed: true };
  })));
}

async function inspectCaddyDisks({ caddy, caddyFile, dataHome, targets }) {
  const root = path.join(dataHome, 'caddy', 'certificates');
  const [config, issuers] = await Promise.all([
    adapt(caddy, caddyFile).catch(() => null),
    fs.readdir(root, { withFileTypes: true })
      .then(entries => entries.filter(entry => entry.isDirectory()).map(entry => entry.name))
      .catch(error => error.code === 'ENOENT' ? [] : null),
  ]);
  // The installed service uses the default file store. Explicit PEM files in
  // its Caddyfile may also be inspected. Never return file paths or key material.
  const manual = await Promise.all((config?.apps?.tls?.certificates?.load_files || []).map(async entry => {
    const cert = await inspectPem(entry.certificate, pem => new X509Certificate(pem));
    return { cert, entry };
  }));
  const unknownManual = manual.some(({ cert }) => cert.state !== 'present');
  const byHost = new Map(await Promise.all([...new Set(targets.map(target => target.host))].map(async host => {
    if (!dnsName.test(host)) return [host, null];
    const fromDisk = issuers && await managedPairs(root, host, issuers);
    const tags = tlsTagsFor(config, host);
    const explicit = await Promise.all(manual.filter(({ cert, entry }) => entry.tags?.some(tag => tags.has(tag)) ||
      cert.value?.checkHost(host, { subject: 'never' }))
      .map(async ({ cert, entry }) => pairState(cert, await inspectPem(entry.key, createPrivateKey), host)));
    const pairs = [...(fromDisk || []).filter(pair => pair.certificate !== 'missing' || pair.key !== 'missing'), ...explicit];
    const missing = config && issuers && !config.storage && !policyFor(config, host)?.storage && !unknownManual;
    const defaultState = missing ? 'missing' : 'unavailable';
    return [host, { pairs, defaultState }];
  })));
  return targets.map(target => {
    const data = byHost.get(target.host);
    if (!data) return null;
    const { pairs, defaultState } = data;
    const served = target.localCertificate?.fingerprint;
    const matchesServed = item => served && item.fingerprint === served;
    const validPair = item => item.certificate === 'valid' && item.key === 'matches';
    const pair = pairs.find(item => matchesServed(item) && validPair(item)) ||
      pairs.find(matchesServed) || pairs.find(validPair) || pairs[0];
    return {
      ...(pair || { certificate: defaultState, key: defaultState, validTo: null }),
      sameAsServed: pair?.fingerprint && served ? pair.fingerprint === served : null,
      canIssue: !target.inactive && !pair && defaultState === 'missing' && !target.localCertificate?.hostnameMatches &&
        supportsInitialIssuance(config, target.host, target.port),
    };
  });
}

async function issueManagedTls({ caddy, caddyFile, dataHome, host, port, reload, withConfigLock,
  stillConfigured = () => true, progress = () => {}, timeoutMs = 90000,
  probe = () => defaultTlsProbe(host, port, 2500, '127.0.0.1'),
  readEvents = since => readAcmeDiagnostics([host], undefined, { since }),
}) {
  let since;
  await withConfigLock(async () => {
    if (!stillConfigured()) throw failure('config_changed');
    const [disk] = await inspectCaddyDisks({ caddy, caddyFile, dataHome, targets: [{ host, port }] });
    if (!disk?.canIssue) {
      const code = disk && (disk.certificate !== 'missing' || disk.key !== 'missing') &&
        disk.certificate !== 'unavailable' ? 'pair_exists' : 'unsupported_config';
      throw failure(code);
    }
    const current = await probe();
    if (current.hostnameMatches || current.ok) throw failure('pair_exists');
    progress('requesting');
    since = Date.now();
    if (!(await reload()).ok) throw failure('reload_failed');
  });
  let lastFailure;
  while (Date.now() < since + timeoutMs) {
    if (!stillConfigured()) throw failure('config_changed');
    const tls = await probe();
    if (tls.ok) {
      const [disk] = await inspectCaddyDisks({ caddy, caddyFile, dataHome, targets: [{ host, port, localCertificate: tls }] });
      if (disk?.sameAsServed && disk.certificate === 'valid' && disk.key === 'matches') {
        return { fingerprint: tls.fingerprint, validTo: tls.validTo };
      }
    }
    const report = await readEvents(since);
    const event = report.events.find(item => item.host === host && Date.parse(item.at) >= since);
    if (event?.reason && event.reason !== 'interrupted') {
      lastFailure = event.reason;
      if (event.type === 'retrying') break;
    }
    await delay(500);
  }
  const code = lastFailure ? 'acme_refused' : 'timeout';
  throw failure(code, lastFailure);
}

module.exports = { adapt, policyFor, inspectCaddyDisks, issueManagedTls };
