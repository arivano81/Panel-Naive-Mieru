'use strict';

const { isIP } = require('node:net');
const diagnostics = require('./cascadeDiagnostics');

const sampleMs = 30000;
const journalWindow = 5 * 60000;
const retention = 7 * 86400000;
const kinds = ['limit', 'backoff', 'fd', 'oom', 'crash', 'reset'];
const pattern = 'reached redsocks_conn_max limit|accept: backing off|too many open files|oom.kill|out of memory|main process exited|failed with result|connection reset by peer';
const defaults = { endpoint: 'https://api.ipify.org/', expectedIp: '', timeoutMs: 4000, interval: 90, fd: [70, 85, 95], ramMiB: 150 };

function monitorSettings(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid cascade monitor settings');
  const { endpoint, expectedIp, timeoutMs, interval, fd, ramMiB } = { ...defaults, ...input };
  let url;
  if (typeof endpoint === 'string' && endpoint.length <= 512) try { url = new URL(endpoint); } catch {}
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('Enter an HTTPS endpoint without embedded credentials or a fragment');
  if (typeof expectedIp !== 'string' || (expectedIp && isIP(expectedIp) !== 4)) throw new Error('Expected egress IP must be IPv4');
  const allowed = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  if (!allowed(timeoutMs, 1000, 10000) || !allowed(interval, 60, 120)) throw new Error('Timeout must be 1–10 seconds and interval 60–120 seconds');
  if (!Array.isArray(fd) || fd.length !== 3 || !fd.every(value => allowed(value, 1, 100)) || !(fd[0] < fd[1] && fd[1] < fd[2]))
    throw new Error('Descriptor thresholds must be three increasing percentages from 1 to 100');
  if (!allowed(ramMiB, 0, 65536)) throw new Error('Memory threshold must be between 0 and 65536 MiB');
  return { endpoint: url.href, expectedIp, timeoutMs, interval, fd, ramMiB };
}

function classify(message) {
  if (/reached redsocks_conn_max limit/i.test(message)) return 'limit';
  if (/accept: backing off/i.test(message)) return 'backoff';
  if (/too many open files/i.test(message)) return 'fd';
  if (/oom.kill|out of memory/i.test(message)) return 'oom';
  if (/main process exited|failed with result/i.test(message)) return 'crash';
  if (/connection reset by peer/i.test(message)) return 'reset';
  return null;
}

function backoffMs(message) {
  const match = /backing off(?: for)?\s+([\d.,]+)\s*(milliseconds?|ms|seconds?|s)\b/i.exec(message);
  if (!match) return null;
  const duration = Number(match[1].replace(',', '.'));
  return Number.isFinite(duration) ? Math.round(duration * (/^m/i.test(match[2]) ? 1 : 1000)) : null;
}

function eventBatch(stdout, cursor, since, until) {
  const rows = stdout.split('\n').filter(Boolean);
  const events = [];
  const seen = new Set();
  let next = cursor;
  let cursorAt = null;
  for (const row of rows) {
    const entry = JSON.parse(row);
    const id = entry.__CURSOR;
    if (typeof id !== 'string' || id === cursor || seen.has(id)) continue;
    seen.add(id);
    next = id;
    const at = Number(entry.__REALTIME_TIMESTAMP) / 1000;
    if (Number.isFinite(at)) cursorAt = at;
    const message = typeof entry.MESSAGE === 'string' ? entry.MESSAGE : '';
    const kind = classify(message);
    if (kind && at >= since && at <= until) events.push([Math.round(at), kind, kind === 'backoff' ? backoffMs(message) : null]);
  }
  return { cursor: next, cursorAt, partial: rows.length >= 4096, events };
}

async function journal(cursor, since, until) {
  const args = ['-u', 'redsocks.service', '--no-pager', '-o', 'json', '--output-fields=MESSAGE',
    '--case-sensitive=no', '--grep', pattern, '-n', '4096', '--until', '@' + (until / 1000).toFixed(3)];
  // journalctl accepts only one start position. The parser also filters by
  // sample time when following a recent cursor.
  const start = cursor ? ['--after-cursor', cursor] : ['--since', '@' + (since / 1000).toFixed(3)];
  const result = await diagnostics.command('journalctl', [...args, ...start], 4500, 4 * 1024 * 1024);
  if (/permission|not seeing|no journal files/i.test(result.stderr)) return null;
  const empty = result.error === 1 && !result.stderr.trim() && /^(?:-- No entries --)?\s*$/.test(result.failedOutput);
  if (result.stdout === null && !empty) return null;
  const output = /^(?:-- No entries --)?\s*$/.test(result.stdout || '') ? '' : result.stdout;
  try { return eventBatch(output, cursor, since, until); } catch { return null; }
}

async function runningCapacity(pid) {
  if (!pid) return null;
  const result = await diagnostics.command('journalctl', ['-b', '-u', 'redsocks.service', `_PID=${pid}`, '--no-pager',
    '-o', 'cat', '-n', '1', '-g', '^redsocks started, conn_max=[0-9]+$']);
  const match = /^redsocks started, conn_max=([0-9]+)$/.exec(result.stdout?.trim());
  return match ? Number(match[1]) : null;
}

function recentEvents(events, now, available, partial) {
  const counts = Object.fromEntries(kinds.map(kind => [kind, available && !partial ? 0 : null]));
  const observed = {};
  let latest = null;
  let maxBackoffMs = null;
  for (const [at, kind, duration] of events) {
    if (at < now - journalWindow || at > now) continue;
    observed[kind] = (observed[kind] || 0) + 1;
    counts[kind] = observed[kind];
    latest = Math.max(latest || 0, at);
    if (duration !== null) maxBackoffMs = Math.max(maxBackoffMs || 0, duration);
  }
  return { available, partial, counts, latest, maxBackoffMs, since: now - journalWindow, until: now };
}

function health(sample, previous = {}, newProbe = false, settings = defaults) {
  const { checks, proc, events, probes, at, ramMiB } = sample;
  const outcome = (state, reason, component) => ({ state, reason, component,
    since: previous.state === state && previous.reason === reason ? previous.since : at });
  for (const name of ['mita', 'redsocks', 'socks', 'firewall']) {
    if (checks[name]?.state === 'down') return { ...outcome('down', checks[name].reason, name), success: 0, failure: 0, needsRecovery: true };
  }
  const transparent = probes?.transparent;
  const success = transparent?.state === 'ok' ? (previous.success || 0) + Number(newProbe) : 0;
  const failure = transparent?.state === 'down' ? (previous.failure || 0) + Number(newProbe) : 0;
  const flags = (state, reason, component) => ({ ...outcome(state, reason, component), success, failure });
  const issue = (state, reason, component) => ({ ...flags(state, reason, component), success: 0, needsRecovery: true });
  const unknownStatus = (reason, component) => ({ ...flags('unchecked', reason, component), success: 0, needsRecovery: !!previous.needsRecovery });
  if (failure >= 3) return issue('down', 'persistentProbeFailure', probes.socksHttps?.state === 'ok' ? 'transparent' : 'cascade');
  const error = ['oom', 'fd', 'limit', 'backoff', 'crash'].find(key => events?.counts[key] > 0);
  if (error) return issue('degraded', 'event-' + error, 'redsocks');
  const fdPercent = proc?.soft > 0 && Number.isFinite(proc.fd) ? 100 * proc.fd / proc.soft : null;
  const priorFdPressure = ['fdPressure', 'fdCritical'].includes(previous.reason);
  if (fdPercent !== null && fdPercent >= settings.fd[2]) return issue('degraded', 'fdCritical', 'redsocks');
  if (fdPercent !== null && fdPercent >= settings.fd[1] - (priorFdPressure ? 5 : 0))
    return issue('degraded', 'fdPressure', 'redsocks');
  if (settings.ramMiB && ramMiB !== null && ramMiB < settings.ramMiB + (previous.reason === 'lowRam' ? 16 : 0))
    return issue('degraded', 'lowRam', 'node');
  if (checks.mita?.partial) return issue('degraded', 'partialBindings', 'mita');
  if (probes?.exit?.state === 'down') return issue('degraded', 'probeFailure', 'exit');
  if (transparent?.state === 'down' || probes?.socksHttps?.state === 'down')
    return issue('degraded', 'probeFailure', probes.socksHttps?.state === 'ok' ? 'transparent' : 'cascade');
  const unknown = ['mita', 'redsocks', 'socks', 'firewall'].find(name => checks[name]?.state !== 'ok');
  if (unknown) return unknownStatus(checks[unknown]?.reason || 'notSampled', unknown);
  if (transparent?.state !== 'ok' || !events?.available || events.partial || fdPercent === null || ramMiB === null ||
      !probes?.at || at - probes.at > settings.interval * 3000) return unknownStatus(!events?.available || events.partial ? 'journalUnknown' : 'observationMissing', 'cascade');
  if (previous.needsRecovery && success < 3)
    return { ...flags('degraded', 'recovering', previous.component), needsRecovery: true };
  return flags('ok', fdPercent >= settings.fd[0] ? 'fdWarning' : 'transparentVerified', 'cascade');
}

const historyRanges = { '1h': [3600000, 30000], '24h': [86400000, 600000], '7d': [retention, 3600000] };

function createCascadeMonitor({ db, config, clock = Date.now, source = diagnostics, journalSource = journal } = {}) {
  let latest;
  let pending;
  let lastProc;
  let probes;
  let signature;
  let journalState;
  let events = [];
  let history = [];
  let prunedAt = null;
  if (db) {
    db.exec(`CREATE TABLE IF NOT EXISTS cascade_samples (at INTEGER PRIMARY KEY, snapshot TEXT NOT NULL);
      DELETE FROM cascade_samples WHERE at < ${Math.trunc(clock() - retention)};`);
    try { journalState = JSON.parse(db.prepare("SELECT value FROM panel_settings WHERE key = 'cascade-journal'").get()?.value || 'null'); }
    catch { journalState = null; }
    // The checkpoint carries only bounded, anonymized recent event counters.
    events = journalState?.events || [];
  }

  function prune(now) {
    if (db && (prunedAt === null || Math.abs(now - prunedAt) >= 3600000)) {
      db.prepare('DELETE FROM cascade_samples WHERE at < ?').run(now - retention);
      prunedAt = now;
    }
  }

  async function collect() {
    const current = config();
    const now = clock();
    if (!(current.cascadeEnabled && current.cascadeMieru?.host)) {
      prune(now);
      latest = { state: 'off', reason: 'disabled', at: now };
      probes = lastProc = signature = null;
      return latest;
    }
    const settings = monitorSettings(current.cascadeMonitor);
    const previous = latest;
    const checkpoint = journalState?.at > now - journalWindow && journalState?.at <= now ? journalState : null;
    // Switch to the timestamp when the newest matching error cursor is old.
    // Re-seeking an old error on a quiet service would repeatedly scan logs.
    const cursor = checkpoint?.cursorAt >= now - 2 * sampleMs ? checkpoint.cursor : null;
    const [local, batch] = await Promise.all([source.collectLocal(current, lastProc, now),
      journalSource(cursor, checkpoint?.at ?? now - journalWindow, now)]);
    const { internal, ...sample } = local;
    if (sample.proc) {
      const sameProcess = lastProc?.pid === internal.previous?.pid && lastProc?.start === internal.previous?.start &&
        lastProc?.invocation === internal.previous?.invocation;
      sample.proc.connMax = sameProcess && previous?.proc?.pid === sample.proc.pid && previous.proc.connMax != null
        ? previous.proc.connMax : await (source.runningCapacity || runningCapacity)(sample.proc.pid);
    }
    lastProc = internal.previous;
    const generation = JSON.stringify([settings, internal.exit?.exit_ip, internal.exit?.exit_port_start,
      internal.socksPort, internal.listener]);
    const newProbe = !probes || signature !== generation || now - probes.at >= settings.interval * 1000;
    if (newProbe) {
      probes = await source.probe(local, settings);
      probes.at = now;
      signature = generation;
    }
    if (batch) {
      events = [...(checkpoint ? events : []), ...batch.events].filter(item => item[0] >= now - journalWindow).slice(-4096);
      const partialUntil = batch.partial || events.length >= 4096 ? now + journalWindow : checkpoint?.partialUntil || 0;
      journalState = { cursor: batch.cursor, cursorAt: batch.cursorAt ?? (batch.cursor ? checkpoint?.cursorAt : null),
        at: now, events, partialUntil };
    }
    const summary = recentEvents(events, now, !!batch, (journalState?.partialUntil || 0) > now);
    Object.assign(sample, { probes, events: summary, ...health({ ...sample, probes, events: summary }, previous, newProbe, settings) });
    if (db) {
      db.transaction(() => {
        db.prepare('INSERT OR REPLACE INTO cascade_samples (at, snapshot) VALUES (?, ?)').run(now, JSON.stringify(sample));
        prune(now);
        if (batch) db.prepare("INSERT OR REPLACE INTO panel_settings (key,value) VALUES ('cascade-journal',?)").run(JSON.stringify(journalState));
      })();
    } else {
      history.push(sample);
      history = history.slice(-240);
    }
    latest = sample;
    return sample;
  }

  function tick() {
    if (!pending) pending = collect().catch(() => {
      const now = clock();
      latest = { state: 'unchecked', reason: 'observationMissing', at: now };
      return latest;
    }).finally(() => { pending = null; });
    return pending;
  }

  function status() {
    const current = config();
    const now = clock();
    if (!(current.cascadeEnabled && current.cascadeMieru?.host)) return { state: 'off', reason: 'disabled', at: now };
    if (!latest || latest.state === 'off' || now - latest.at > sampleMs * 3)
      return { ...(latest?.state === 'off' ? {} : latest), state: 'unchecked', reason: 'stale' };
    return latest;
  }

  function series(range) {
    const [span, bucket] = Object.hasOwn(historyRanges, range) ? historyRanges[range] : historyRanges['1h'];
    const from = clock() - span;
    if (db) {
      // Aggregate in SQLite so a week of history does not deserialize thousands
      // of full snapshots on the panel's HTTP thread.
      const faults = ['limit', 'backoff', 'fd', 'oom', 'crash'].map(kind => `json_extract(snapshot, '$.events.counts.${kind}')`);
      const points = db.prepare(`SELECT (at / CAST(@bucket AS INTEGER)) * @bucket AS bucket_at,
        MAX(json_extract(snapshot, '$.proc.fd')) AS fd,
        MAX(json_extract(snapshot, '$.tcp.ESTAB')) AS connections,
        MAX(json_extract(snapshot, '$.proc.rssKiB') / 1024.0) AS memoryMiB,
        MAX(CASE WHEN at = json_extract(snapshot, '$.probes.at') THEN json_extract(snapshot, '$.probes.transparent.totalMs') END) AS rttMs,
        MAX(CASE WHEN coalesce(${faults.join(', ')}) IS NOT NULL THEN ${faults.map(field => `coalesce(${field},0)`).join(' + ')} END) AS events
        FROM cascade_samples WHERE at >= @from GROUP BY bucket_at ORDER BY bucket_at`).all({ bucket, from });
      return { bucket, persisted: true, points: points.map(({ bucket_at, ...values }) => ({ at: bucket_at, ...values })) };
    }
    const rows = history.filter(sample => sample.at >= from);
    const points = new Map();
    const max = (old, value) => value == null ? old : old == null ? value : Math.max(old, value);
    let lastProbeAt;
    for (const item of rows) {
      const time = Math.floor(item.at / bucket) * bucket;
      const point = points.get(time) || { at: time, fd: null, connections: null, memoryMiB: null, rttMs: null, events: null };
      point.fd = max(point.fd, item.proc?.fd);
      point.connections = max(point.connections, item.tcp?.ESTAB);
      point.memoryMiB = max(point.memoryMiB, item.proc?.rssKiB == null ? null : item.proc.rssKiB / 1024);
      if (item.probes?.at && item.probes.at !== lastProbeAt) {
        point.rttMs = max(point.rttMs, item.probes.transparent?.totalMs);
        lastProbeAt = item.probes.at;
      }
      const counts = item.events?.counts;
      if (counts) {
        const failures = ['limit', 'backoff', 'fd', 'oom', 'crash'].map(kind => counts[kind]).filter(value => value != null);
        if (failures.length) point.events = max(point.events, failures.reduce((sum, value) => sum + value, 0));
      }
      points.set(time, point);
    }
    return { bucket, persisted: false, points: [...points.values()] };
  }
  return { tick, status, series };
}

module.exports = { createCascadeMonitor, monitorSettings, health, eventBatch, recentEvents, journal };
