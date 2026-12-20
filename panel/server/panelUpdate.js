'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { fetchCatalog, xrayUpdateTarget, caddyUpdateTarget, isCaddyVersion, isSha256, compareComponentVersions,
  additionalUpdateKinds, additionalUpdateTarget } = require('./updateInventory');

const exec = promisify(execFile);
const DIRECTORY = '/var/lib/vertaflux/panel-update';
const UNIT = 'vertaflux-panel-update.service';
const COMMIT = /^[0-9a-f]{40}$/;
const VERSION = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;
const KINDS = new Set(['panel', 'xray', 'caddy', ...additionalUpdateKinds]);
const JOB_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const STATES = new Set(['starting', 'running', 'succeeded', 'rolledBack', 'failed', 'recoveryFailed', 'interrupted', 'busy', 'deferred']);
const active = job => job?.status === 'starting' || job?.status === 'running';
const validVersion = (kind, value) => kind === 'caddy' ? isCaddyVersion(value) : VERSION.test(value);

function readJob(directory) {
  try {
    const { id, kind = 'panel', status, fromVersion, version, startedAt, finishedAt, seamless } =
      JSON.parse(fs.readFileSync(path.join(directory, 'status.json'), 'utf8'));
    if (typeof id === 'string' && id.length === 36 && JOB_ID.test(id) &&
        KINDS.has(kind) && STATES.has(status) && validVersion(kind, version) && validVersion(kind, fromVersion)) {
      return { id, kind, status, fromVersion, version, startedAt, finishedAt, ...(seamless === true && { seamless: true }) };
    }
  } catch {}
  return null;
}

function writePrivate(directory, file, value) {
  const tmp = path.join(directory, `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, path.join(directory, file));
  } finally { fs.rmSync(tmp, { force: true }); }
}

function updateError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function createPanelUpdater({
  directory = DIRECTORY, loadCatalog = fetchCatalog, command = exec, now = Date.now,
  token = process.env.PANEL_GITHUB_TOKEN || '',
  supported = kind => process.platform === 'linux' && process.getuid?.() === 0 &&
    (kind === 'panel' || process.arch === 'x64'),
} = {}) {
  let launching = false;

  async function status() {
    const job = readJob(directory);
    if (!active(job) || launching || now() - job.startedAt < 30_000) return job;
    try {
      const { stdout } = await command('/usr/bin/systemctl',
        ['show', '--property=ActiveState', '--value', UNIT],
        { timeout: 3000, env: { ...process.env, LANG: 'C', LC_ALL: 'C' } });
      if (!['inactive', 'failed'].includes(stdout.trim())) return job;
    } catch (error) {
      if (error.code !== 1 || !/not found|could not be found/.test(String(error.stderr))) return job;
    }
    const current = readJob(directory);
    if (!active(current) || current.id !== job.id) return current;
    const stopped = { ...current, status: 'interrupted', finishedAt: now() };
    writePrivate(directory, 'status.json', stopped);
    fs.rmSync(path.join(directory, 'request.json'), { force: true });
    fs.rmSync(path.join(directory, `update-${job.id}.sh`), { force: true });
    return stopped;
  }

  return {
    busy: () => launching || active(readJob(directory)),
    status,
    async start({ kind = 'panel', commit, currentVersion, canStart, seamless = false }) {
      if (!KINDS.has(kind) || !supported(kind))
        throw updateError(503, 'updateUnsupported', 'This update is unavailable on the current system');
      if (typeof commit !== 'string' || !COMMIT.test(commit) || commit.length !== 40)
        throw updateError(400, 'updateTarget', 'Select a valid update target');
      if (launching || active(await status()) || launching)
        throw updateError(409, 'updateBusy', 'A panel update is already running');
      launching = true;
      try {
        const catalog = await loadCatalog(token).catch(() => null);
        const target = kind === 'caddy' ? caddyUpdateTarget(catalog) : kind === 'xray' ? xrayUpdateTarget(catalog) :
          kind === 'panel' ? { version: catalog?.panelVersion } : additionalUpdateTarget(catalog, kind);
        const version = target?.version;
        const installed = await currentVersion(catalog);
        const checksDigest = kind !== 'panel' && kind !== 'xray';
        const fromVersion = checksDigest ? installed?.version : installed;
        if (!catalog || catalog.commit !== commit || !validVersion(kind, version) || !validVersion(kind, fromVersion) ||
            (checksDigest && !isSha256(installed?.binarySha256)) ||
            !(compareComponentVersions(fromVersion, version) < 0))
          throw updateError(409, 'updateTarget', 'The update target has changed; refresh the list');
        if (!canStart())
          throw updateError(409, 'updateBusy', 'A configuration operation is still running');

        fs.mkdirSync(directory, { mode: 0o700, recursive: true });
        const preserveSessions = kind === 'caddy' && seamless === true;
        const job = { id: randomUUID(), kind, status: 'starting', version, fromVersion, startedAt: now(),
          ...(preserveSessions && { seamless: true }) };
        writePrivate(directory, 'request.json', { id: job.id, commit, version, seamless: preserveSessions,
          token: kind === 'panel' ? token : '', sha256: target.sha256,
          binarySha256: target.binarySha256, previousSha256: checksDigest ? installed.binarySha256 : undefined });
        try {
          writePrivate(directory, 'status.json', job);
          await command('/usr/bin/systemd-run', [
            `--unit=${UNIT}`, '--quiet', '--collect', '--service-type=exec',
            process.execPath, __filename, job.id,
          ], { timeout: 15_000 });
        } catch {
          const current = readJob(directory);
          if (current?.id === job.id && current.status !== 'starting') return current;
          fs.rmSync(path.join(directory, 'request.json'), { force: true });
          writePrivate(directory, 'status.json', { ...job, status: 'failed', finishedAt: now() });
          throw updateError(503, 'updateFailed', 'Could not start the panel update');
        }
        return readJob(directory) || job;
      } finally { launching = false; }
    },
  };
}

async function runUpdate(id, directory = DIRECTORY, run = spawn, source = path.resolve(__dirname, '../update.sh')) {
  const job = readJob(directory);
  if (!job || job.id !== id || job.status !== 'starting') throw new Error('No matching panel update job');
  let result = 'failed';
  const file = path.join(directory, 'request.json');
  const updater = path.join(directory, `update-${id}.sh`);
  try {
    let request;
    try { request = JSON.parse(fs.readFileSync(file, 'utf8')); }
    finally { fs.rmSync(file, { force: true }); }
    if (request.id !== id || request.version !== job.version || !COMMIT.test(request.commit) ||
        request.commit.length !== 40) throw new Error('Invalid panel update request');
    let args;
    if (job.kind === 'caddy') {
      if (![request.sha256, request.binarySha256, request.previousSha256].every(isSha256))
        throw new Error('Invalid Caddy release checksum');
      args = [path.resolve(__dirname, '../scripts/update_caddy_binary.sh'), '--catalog',
        job.version, request.sha256, request.binarySha256, request.previousSha256];
      if (request.seamless === true) args.splice(1, 0, '--seamless');
    } else if (job.kind === 'xray') {
      if (!isSha256(request.sha256))
        throw new Error('Invalid Xray release checksum');
      args = [path.resolve(__dirname, '../scripts/update_xray_binary.sh'), '--catalog',
        `v${job.version}`, request.sha256, job.fromVersion];
    } else if (job.kind !== 'panel') {
      if (![request.sha256, request.previousSha256].every(isSha256))
        throw new Error('Invalid component release checksum');
      args = [path.resolve(__dirname, '../scripts/update_vpn_component.sh'), job.kind,
        job.version, request.sha256, request.previousSha256];
    } else {
      // The deployment replaces the installed updater while this copy is running.
      fs.copyFileSync(source, updater, fs.constants.COPYFILE_EXCL);
      args = [updater, '--panel-only', '-y', '--panel-commit', request.commit, '--panel-version', request.version];
    }
    writePrivate(directory, 'status.json', { ...job, status: 'running' });
    const code = await new Promise((resolve, reject) => {
      const worker = run('/bin/bash', args, {
        cwd: '/', env: { ...process.env, PANEL_GITHUB_TOKEN: request.token || '' }, stdio: 'inherit',
      });
      worker.once('error', reject);
      worker.once('close', resolve);
    });
    result = ({ 0: 'succeeded', 2: 'recoveryFailed', 20: 'rolledBack', 21: 'deferred', 75: 'busy' })[code] || 'failed';
  } finally {
    fs.rmSync(updater, { force: true });
    writePrivate(directory, 'status.json', { ...job, status: result, finishedAt: Date.now() });
  }
}

if (require.main === module) {
  runUpdate(process.argv[2]).catch(() => {
    console.error('Panel update worker failed');
    process.exitCode = 1;
  });
}

module.exports = { createPanelUpdater, runUpdate };
