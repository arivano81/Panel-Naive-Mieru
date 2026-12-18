'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { compareVersions } = require('./updateCheck');
const { fetchCatalog } = require('./updateInventory');

const exec = promisify(execFile);
const DIRECTORY = '/var/lib/vertaflux/panel-update';
const UNIT = 'vertaflux-panel-update.service';
const COMMIT = /^[0-9a-f]{40}$/;
const VERSION = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;
const STATES = new Set(['starting', 'running', 'succeeded', 'rolledBack', 'failed', 'recoveryFailed', 'interrupted', 'busy']);
const active = job => job?.status === 'starting' || job?.status === 'running';

function readJob(directory) {
  try {
    const { id, status, fromVersion, version, startedAt, finishedAt } =
      JSON.parse(fs.readFileSync(path.join(directory, 'status.json'), 'utf8'));
    if (STATES.has(status) && VERSION.test(version) && VERSION.test(fromVersion)) {
      return { id, status, fromVersion, version, startedAt, finishedAt };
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
  supported = () => process.platform === 'linux' && process.getuid?.() === 0,
} = {}) {
  let launching = false;

  async function status() {
    const job = readJob(directory);
    if (!active(job) || launching || now() - job.startedAt < 30_000) return job;
    try {
      const { stdout } = await command('/usr/bin/systemctl',
        ['show', '--property=ActiveState', '--value', UNIT], { timeout: 3000 });
      if (!['inactive', 'failed'].includes(stdout.trim())) return job;
    } catch { return job; }
    const current = readJob(directory);
    if (!active(current) || current.id !== job.id) return current;
    const stopped = { ...current, status: 'interrupted', finishedAt: now() };
    writePrivate(directory, 'status.json', stopped);
    fs.rmSync(path.join(directory, 'request.json'), { force: true });
    return stopped;
  }

  return {
    busy: () => launching || active(readJob(directory)),
    status,
    async start({ commit, currentVersion, canStart }) {
      if (!supported())
        throw updateError(503, 'updateUnsupported', 'Panel update requires a root-managed Linux installation');
      if (typeof commit !== 'string' || !COMMIT.test(commit) || commit.length !== 40)
        throw updateError(400, 'updateTarget', 'Select a valid update target');
      if (launching || active(await status()) || launching)
        throw updateError(409, 'updateBusy', 'A panel update is already running');
      launching = true;
      try {
        const catalog = await loadCatalog(token).catch(() => null);
        const version = catalog?.panelVersion;
        const fromVersion = currentVersion();
        if (!catalog || catalog.commit !== commit || !VERSION.test(version) ||
            !VERSION.test(fromVersion) || compareVersions(version, fromVersion) <= 0)
          throw updateError(409, 'updateTarget', 'The update target has changed; refresh the list');
        if (!canStart())
          throw updateError(409, 'updateBusy', 'A configuration operation is still running');

        fs.mkdirSync(directory, { mode: 0o700, recursive: true });
        const job = { id: randomUUID(), status: 'starting', version, fromVersion, startedAt: now() };
        writePrivate(directory, 'request.json', { id: job.id, commit, version, token });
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

async function runUpdate(id, directory = DIRECTORY, run = spawn) {
  const job = readJob(directory);
  if (!job || job.id !== id || job.status !== 'starting') throw new Error('No matching panel update job');
  let result = 'failed';
  const file = path.join(directory, 'request.json');
  try {
    let request;
    try { request = JSON.parse(fs.readFileSync(file, 'utf8')); }
    finally { fs.rmSync(file, { force: true }); }
    if (request.id !== id || request.version !== job.version || !COMMIT.test(request.commit) ||
        request.commit.length !== 40) throw new Error('Invalid panel update request');
    writePrivate(directory, 'status.json', { ...job, status: 'running' });
    const code = await new Promise((resolve, reject) => {
      const worker = run('/bin/bash', [
        path.resolve(__dirname, '../update.sh'), '--panel-only', '-y',
        '--panel-commit', request.commit, '--panel-version', request.version,
      ], { cwd: '/', env: { ...process.env, PANEL_GITHUB_TOKEN: request.token || '' }, stdio: 'inherit' });
      worker.once('error', reject);
      worker.once('close', resolve);
    });
    result = ({ 0: 'succeeded', 2: 'recoveryFailed', 20: 'rolledBack', 75: 'busy' })[code] || 'failed';
  } finally {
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
