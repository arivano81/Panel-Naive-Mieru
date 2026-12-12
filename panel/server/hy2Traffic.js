'use strict';

const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { hy2StatsAccess, hy2Username } = require('./hy2Auth');
const { advanceCounter } = require('./xrayStats');

const MB = 1048576;
const execFileAsync = promisify(execFile);

function parseState(value) {
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

function accumulateHy2Traffic(db, sample) {
  const save = db.transaction(() => {
    const users = db.prepare('SELECT id, username, usedMB, hy2Traffic FROM users').all();
    const update = db.prepare('UPDATE users SET usedMB = ?, hy2Traffic = ? WHERE id = ?');
    const byName = new Map(users.map(user => [user.username, user]));
    const byClient = new Map();
    for (const user of users) {
      user.stats = parseState(user.hy2Traffic);
      if (user.stats.invocation === sample?.invocation) {
        for (const id of Object.keys(user.stats.last || {})) byClient.set(id, user);
      }
    }
    const changed = new Set();
    for (const [id, counters] of Object.entries(sample?.traffic || {})) {
      const { tx, rx } = counters || {};
      if (![tx, rx].every(value => Number.isSafeInteger(value) && value >= 0)) continue;
      const user = byClient.get(id) || byName.get(hy2Username(id));
      if (!user) continue;
      if (!changed.has(user)) {
        const { stats } = user;
        if (stats.boot === sample.boot && stats.at >= sample.at) continue;
        user.stats = { boot: sample.boot, invocation: sample.invocation, at: sample.at,
          upload: stats.upload || 0, download: stats.download || 0, last: Object.create(null) };
        if (stats.invocation === sample.invocation) Object.assign(user.stats.last, stats.last);
        changed.add(user);
      }
      const stats = user.stats;
      const [oldTx, oldRx] = stats.last[id] || [0, 0];
      stats.upload = advanceCounter(stats.upload, oldTx, tx);
      stats.download = advanceCounter(stats.download, oldRx, rx);
      stats.last[id] = [tx, rx];
    }
    const output = Object.create(null);
    for (const user of users) {
      const { upload = 0, download = 0 } = user.stats;
      if (changed.has(user)) {
        const previous = parseState(user.hy2Traffic);
        const total = (upload + download) / MB;
        const delta = total - ((previous.upload || 0) + (previous.download || 0)) / MB;
        // Old releases kept an aggregate without a Hy2 baseline. Preserve its
        // high-water mark and add only measured increments after the first sample.
        const used = Math.max(total, (Number(user.usedMB) || 0) + (previous.invocation ? delta : 0));
        update.run(used, JSON.stringify(user.stats), user.id);
      }
      if (user.stats.invocation || upload || download) output[user.username] = {
        uploadMB: upload / MB, downloadMB: download / MB, usedMB: (upload + download) / MB,
      };
    }
    return output;
  });
  return sample ? save.immediate() : save();
}

async function collectHy2Sample() {
  const access = hy2StatsAccess(fs.readFileSync('/etc/hysteria/config.yaml', 'utf8'));
  if (!access) return null;
  const serviceInvocation = async () => (await execFileAsync('systemctl',
    ['show', 'hysteria-server.service', '--property=InvocationID', '--value'], { timeout: 1000 })).stdout.trim();
  const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const invocation = await serviceInvocation();
  if (!/^[a-f0-9]{32}$/.test(invocation) || /^0+$/.test(invocation)) return null;
  const at = Number(process.hrtime.bigint()) / 1e6;
  const response = await fetch(`http://${access.listen}/traffic`, {
    headers: access.secret ? { Authorization: access.secret } : {},
    redirect: 'error', signal: AbortSignal.timeout(1500),
  });
  if (!response.ok) return null;
  const traffic = await response.json();
  if (!traffic || typeof traffic !== 'object' || Array.isArray(traffic)) return null;
  // A response from a different systemd invocation must never update this baseline.
  return invocation === await serviceInvocation() ? { boot, invocation, at, traffic } : null;
}

async function checkpointBeforeStop() {
  const sample = await collectHy2Sample();
  if (!sample) return;
  const configPath = ['/etc/vertaflux/config.json', '/etc/panel-naive-mieru/config.json'].find(file => fs.existsSync(file));
  const config = configPath ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
  const Database = require('better-sqlite3');
  const db = new Database(config.dbPath || '/var/lib/vertaflux/db.sqlite', { fileMustExist: true, timeout: 1500 });
  try { accumulateHy2Traffic(db, sample); } finally { db.close(); }
}

if (require.main === module) checkpointBeforeStop().catch(error => {
  console.error(`Hysteria2 traffic checkpoint failed (${error.code || error.name})`);
  process.exitCode = 1;
});

module.exports = { accumulateHy2Traffic, collectHy2Sample };
