'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { X509Certificate, createPrivateKey, randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { defaultTlsProbe } = require('./networkDiagnostics');
const { failureKind } = require('./acmeDiagnostics');

const exec = promisify(execFile);
const DEFAULT_CA = 'https://acme-v02.api.letsencrypt.org/directory';

function problem(code, reason) {
  return Object.assign(new Error(code), { code, reason });
}

function policyFor(config, host) {
  const policies = config.apps?.tls?.automation?.policies || [];
  return policies.find(policy => !policy.subjects?.length || policy.subjects.includes(host));
}

function issuerStorageName(ca) {
  const { host, pathname } = new URL(ca || DEFAULT_CA);
  return (host + pathname.replaceAll('/', '-')).toLowerCase().replaceAll(':', '-');
}

async function readPair(file, host) {
  try {
    const pem = await fs.readFile(file + '.crt');
    const leaf = new X509Certificate(pem);
    const key = createPrivateKey(await fs.readFile(file + '.key'));
    if (!leaf.checkHost(host, { wildcards: false }) || !leaf.checkPrivateKey(key) ||
        Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) return null;
    return leaf;
  } catch { return null; }
}

async function verifyChain(file, host, trustFile) {
  const args = ['verify', '-purpose', 'sslserver', '-verify_hostname', host];
  if (trustFile) args.push('-CAfile', trustFile);
  try {
    await exec('openssl', [...args, '-untrusted', file + '.crt', file + '.crt'], { timeout: 5000 });
  } catch { throw problem('untrusted_replacement'); }
}

function addAdoptionPolicy(text, host, ratio) {
  const lines = text.split('\n');
  const start = lines.findIndex(line => {
    const match = line.match(/^([^\s#{].*)\s+\{\s*$/);
    if (!match) return false;
    const labels = match[1].split(/[\s,]+/);
    return labels.includes(host) && labels.every(label => label === host || /^:\d+$/.test(label));
  });
  const end = lines.findIndex((line, index) => index > start && /^}\s*$/.test(line));
  if (start < 0 || end < 0) throw problem('unsupported_config');
  const sep = lines[start].endsWith('\r') ? '\r' : '';
  const directives = lines.slice(start + 1, end).filter(line => /^\s+tls(?:\s|$)/.test(line));
  // The generated sites use a single-line tls directive with an ACME contact.
  const tls = directives[0]?.match(/^(\s+tls\s+[^\s{}#]+)\s*$/)?.[1];
  if (directives.length > 1 || (directives.length && !tls)) throw problem('unsupported_config');
  const index = tls ? lines.indexOf(directives[0], start + 1) : start + 1;
  lines.splice(index, tls ? 1 : 0, ...[tls || '  tls', '    on_demand',
    `    renewal_window_ratio ${ratio.toFixed(12)}`, '  }'].map((line, i) => line + (i === 0 ? ' {' : '') + sep));
  return lines.join('\n');
}

function remainingFraction(cert, at) {
  const start = Date.parse(cert.validFrom);
  const end = Date.parse(cert.validTo);
  return (end - at) / (end - start);
}

async function adapt(caddy, config, cwd) {
  const { stdout } = await exec(caddy, ['adapt', '--config', config, '--adapter', 'caddyfile'],
    { timeout: 15000, cwd, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout);
}

function requestRenewal({ caddy, dataHome, storage, workerIdentity, host, issuer, policy, timeoutMs }) {
  const worker = spawn(caddy, ['run', '--config', '-'], {
    ...workerIdentity,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: storage, XDG_DATA_HOME: dataHome,
      XDG_CONFIG_HOME: storage },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let output = '';
    let result;
    const finish = (error) => {
      if (result !== undefined) return;
      result = error || null;
      worker.kill('SIGTERM');
    };
    const deadline = setTimeout(() => finish(problem('timeout')), timeoutMs);
    const kill = setTimeout(() => worker.kill('SIGKILL'), timeoutMs + 5000);
    worker.on('error', () => finish(problem('worker_failed')));
    worker.stdin.on('error', () => finish(problem('worker_failed')));
    worker.stderr.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      const lines = output.split('\n');
      output = lines.pop().slice(-32768);
      for (const line of lines) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.identifier !== host || event.logger !== 'tls.renew') continue;
        if (event.msg === 'certificate renewed successfully') finish();
        if (event.msg === 'could not get certificate from issuer') {
          finish(problem('acme_refused', failureKind(event.error)));
        }
      }
    });
    worker.once('close', () => {
      clearTimeout(deadline);
      clearTimeout(kill);
      if (result === null) resolve();
      else reject(result || problem('worker_failed'));
    });
    worker.stdin.end(JSON.stringify({
      admin: { disabled: true, config: { persist: false } },
      storage: { module: 'file_system', root: storage },
      apps: { tls: { certificates: { automate: [host] }, automation: { policies: [{
        ...policy, subjects: [host], renewal_window_ratio: 1, reuse_private_keys: true,
        issuers: [{ ...issuer, challenges: { ...issuer.challenges, bind_host: '127.0.0.1',
          http: { alternate_port: 18882 }, 'tls-alpn': { disabled: true } } }],
      }] } } },
    }));
  });
}

async function stageRenewal(options, file, old) {
  const { dataHome, workerIdentity, host, trustFile } = options;
  const liveStorage = path.join(dataHome, 'caddy');
  const storage = await fs.mkdtemp(path.join(liveStorage, '.renew-'));
  const stagedFile = path.join(storage, path.relative(liveStorage, file));
  const identity = workerIdentity || { uid: process.getuid(), gid: process.getgid() };
  try {
    await fs.chown(storage, identity.uid, identity.gid);
    await fs.symlink(path.join(liveStorage, 'acme'), path.join(storage, 'acme'));
    for (const dir of ['certificates', path.relative(storage, path.dirname(path.dirname(stagedFile))),
      path.relative(storage, path.dirname(stagedFile))]) {
      const location = path.join(storage, dir);
      await fs.mkdir(location, { mode: 0o700 });
      await fs.chown(location, identity.uid, identity.gid);
    }
    for (const ext of ['.crt', '.key', '.json']) {
      await fs.copyFile(file + ext, stagedFile + ext);
      await fs.chmod(stagedFile + ext, 0o600);
      await fs.chown(stagedFile + ext, identity.uid, identity.gid);
    }
    await requestRenewal({ ...options, storage });
    const leaf = await readPair(stagedFile, host);
    const activeKey = createPrivateKey(await fs.readFile(file + '.key'));
    if (!leaf?.checkPrivateKey(activeKey) || leaf.fingerprint256 === old.fingerprint256 ||
        Date.parse(leaf.validTo) <= Date.parse(old.validTo)) throw problem('replacement_not_newer');
    await verifyChain(stagedFile, host, trustFile);
    return { leaf, pem: await fs.readFile(stagedFile + '.crt'), metadata: await fs.readFile(stagedFile + '.json') };
  } finally { await fs.rm(storage, { recursive: true, force: true }); }
}

async function replaceCaddyAsset(target, content) {
  const temp = target + '.' + randomUUID();
  const previous = await fs.stat(target);
  try {
    await fs.writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    await fs.chown(temp, previous.uid, previous.gid);
    await fs.chmod(temp, previous.mode & 0o777);
    await fs.rename(temp, target);
  } finally { await fs.rm(temp, { force: true }); }
}

async function publishCertificate({ dataHome, file, host, old, staged }) {
  // Use the issuance lock of the pinned CertMagic FileStorage so an ordinary
  // Caddy renewal cannot replace the key between verification and publication.
  const lock = path.join(dataHome, 'caddy', 'locks', `issue_cert_${host}.lock`);
  const timestamp = new Date().toISOString();
  try { await fs.writeFile(lock, JSON.stringify({ created: timestamp, updated: timestamp }), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw problem('config_changed');
    throw error;
  }
  try {
    const saved = await readPair(file, host);
    const activeKey = createPrivateKey(await fs.readFile(file + '.key'));
    if (saved?.fingerprint256 !== old.fingerprint256 || !staged.leaf.checkPrivateKey(activeKey)) {
      throw problem('config_changed');
    }
    // Both the old and new leaf match the same key. Metadata is updated before
    // the leaf so a failed certificate write still leaves a usable TLS pair.
    const metadata = await fs.readFile(file + '.json');
    await replaceCaddyAsset(file + '.json', staged.metadata);
    try { await replaceCaddyAsset(file + '.crt', staged.pem); }
    catch (error) {
      await replaceCaddyAsset(file + '.json', metadata);
      throw error;
    }
  } finally { await fs.unlink(lock); }
}

async function renewManagedTls({ caddy, caddyFile, dataHome, workerIdentity,
  host, port, applyConfig, withConfigLock, stillConfigured = () => true,
  timeoutMs = 90000, adoptionMs = 20000, trustFile,
  probe = () => defaultTlsProbe(host, port, 2500, '127.0.0.1'), progress = () => {},
}) {
  const original = await fs.readFile(caddyFile, 'utf8');
  const cwd = path.dirname(caddyFile);
  const config = await adapt(caddy, caddyFile, cwd);
  const policy = policyFor(config, host);
  if (!config.admin?.disabled || config.storage || !policy || policy.storage || policy.managers ||
      policy.on_demand || policy.subjects?.some(subject => subject.includes('*'))) {
    throw problem('unsupported_config');
  }
  // Check that this host can be reloaded safely before placing an order.
  addAdoptionPolicy(original, host, 0.5);
  const current = await probe();
  if (!current.ok) throw problem('no_working_pair');
  let file, issuer, old;
  for (const candidate of policy.issuers || [{ module: 'acme' }]) {
    if (candidate.module !== 'acme' || candidate.challenges?.http?.disabled ||
        candidate.challenges?.dns) continue;
    const directory = issuerStorageName(candidate.ca);
    const base = path.join(dataHome, 'caddy', 'certificates', directory, host, host);
    const leaf = await readPair(base, host);
    if (leaf?.fingerprint256 !== current.fingerprint) continue;
    file = base;
    old = leaf;
    issuer = candidate;
    break;
  }
  if (!old) throw problem('no_working_pair');
  let staged;
  try {
    progress('requesting');
    staged = await stageRenewal({ caddy, dataHome, workerIdentity, host, issuer, policy, timeoutMs, trustFile }, file, old);
  } catch (error) {
    const served = await probe();
    const saved = await readPair(file, host);
    error.previousStillServed = served.ok && served.fingerprint === old.fingerprint256 &&
      saved?.fingerprint256 === old.fingerprint256;
    throw error;
  }
  progress('verifying');
  const replacement = staged.leaf;
  await withConfigLock(async () => {
    if (!stillConfigured() || await fs.readFile(caddyFile, 'utf8') !== original) throw problem('config_changed');
    const now = Date.now();
    // CertMagic needs to consider the cached leaf due and the new disk leaf
    // fresh for the entire reload. This makes its renewal job load from disk.
    const oldFraction = remainingFraction(old, now);
    const newFraction = remainingFraction(replacement, now + adoptionMs);
    if (newFraction <= oldFraction) throw problem('awaiting_cache');
    const candidate = addAdoptionPolicy(original, host, (newFraction + oldFraction) / 2);
    const staging = await fs.mkdtemp(path.join(cwd, '.tls-adoption-'));
    try {
      const file = path.join(staging, 'Caddyfile');
      await fs.writeFile(file, candidate, { mode: 0o600 });
      const adapted = await adapt(caddy, file, cwd);
      const policies = adapted.apps?.tls?.automation?.policies || [];
      const onDemand = policies.filter(item => item.on_demand);
      if (!adapted.admin?.disabled || onDemand.length !== 1 ||
          onDemand[0].subjects?.length !== 1 || onDemand[0].subjects[0] !== host) {
        throw problem('unsupported_config');
      }
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
    await publishCertificate({ dataHome, file, host, old, staged });
    try {
      if (!(await applyConfig(candidate)).ok) throw problem('reload_failed');
      const deadline = now + adoptionMs;
      while (Date.now() < deadline) {
        const served = await probe();
        if (served.ok && served.fingerprint === replacement.fingerprint256) return;
        await delay(250);
      }
      throw problem('awaiting_cache');
    } finally {
      if (!(await applyConfig(original)).ok) throw problem('restore_failed');
    }
  });
  const verified = await probe();
  if (!verified.ok || verified.fingerprint !== replacement.fingerprint256) throw problem('awaiting_cache');
  return { fingerprint: replacement.fingerprint256, validTo: verified.validTo };
}

module.exports = { renewManagedTls };
