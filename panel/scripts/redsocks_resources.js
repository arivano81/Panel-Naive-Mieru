'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const config = '/etc/redsocks.conf';
const state = '/var/lib/vertaflux/cascade-mieru.state';
const saved = '/etc/vertaflux/redsocks-resources.json';
const dropin = '/etc/systemd/system/redsocks.service.d/zz-vertaflux-resources.conf';
const backup = '/etc/vertaflux/backups/redsocks-last-good.json';
const unit = 'redsocks.service';
const maxManagedDescriptors = 1048576;
const [action, listener = '12345', upstream = '1080'] = process.argv.slice(2);

function read(file) {
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile()) throw new Error('Expected a regular file: ' + path.basename(file));
    return { data: fs.readFileSync(file, 'utf8'), mode: info.mode & 0o777, uid: info.uid, gid: info.gid };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function write(file, entry) {
  if (!entry) {
    try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return;
  }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = fs.mkdtempSync(path.join(dir, '.redsocks-'));
  const candidate = path.join(tmp, path.basename(file));
  try {
    fs.writeFileSync(candidate, entry.data, { mode: entry.mode });
    fs.chownSync(candidate, entry.uid, entry.gid);
    fs.chmodSync(candidate, entry.mode);
    fs.renameSync(candidate, file);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function jsonFile(value) {
  return { data: JSON.stringify(value) + '\n', mode: 0o600, uid: 0, gid: 0 };
}

function command(program, args, options = {}) {
  const { status, stdout } = spawnSync(program, args, {
    encoding: 'utf8', timeout: 30000, maxBuffer: 128 * 1024,
    ...options, env: { ...process.env, LC_ALL: 'C', ...options.env },
  });
  return status === 0 ? stdout.trim() : null;
}

function requireCommand(program, args, error, options) {
  const result = command(program, args, options);
  if (result === null) throw new Error(error);
  return result;
}

function number(value) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

function limit(value) {
  if (['unlimited', 'infinity', '18446744073709551615'].includes(value)) return 'infinity';
  return number(value);
}

// Operate only on a known base block. Preserve whitespace, comments and other
// directives verbatim. Ambiguous layouts require administrator review.
function inspect(data, changes) {
  const base = [...data.matchAll(/^([ \t]*base[ \t]*\{[^\S\n]*\n)([\s\S]*?)(^[ \t]*\})/gm)];
  if (base.length !== 1) throw new Error('Cannot identify the redsocks base block');
  const relay = [...data.matchAll(/^[ \t]*redsocks[ \t]*\{[^\S\n]*\n([\s\S]*?)^[ \t]*\}/gm)];
  const settings = { local_ip: '127.0.0.1', local_port: listener, ip: '127.0.0.1', port: upstream, type: 'socks5' };
  if (!relay.some(([, content]) => Object.entries(settings).every(([key, value]) => {
    const found = [...content.matchAll(new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*([^;\\s]+)[ \\t]*;`, 'gm'))];
    return found.length === 1 && found[0][1] === value;
  }))) throw new Error('Redsocks is not configured for the local Mieru cascade');

  let content = base[0][2];
  const profile = {};
  for (const [directive, field] of [['redsocks_conn_max', 'connections'], ['rlimit_nofile', 'rlimit']]) {
    const pattern = new RegExp(`(^[ \\t]*${directive}[ \\t]*=[ \\t]*)([0-9]+)([ \\t]*;)`, 'gm');
    const declarations = [...content.matchAll(new RegExp(`^[ \\t]*${directive}\\b`, 'gm'))];
    const matches = [...content.matchAll(pattern)];
    if (declarations.length !== matches.length || matches.length > 1 ||
        (matches.length && !number(matches[0][2]))) throw new Error('Unsupported or duplicate directive: ' + directive);
    profile[field] = matches.length ? number(matches[0][2]) : null;
    if (changes && changes[field] !== profile[field]) {
      if (changes[field] === null) throw new Error('An explicit descriptor limit is required to make this change');
      content = matches.length ? content.replace(pattern, (_, prefix, value, end) => prefix + changes[field] + end)
        : content + `    ${directive} = ${changes[field]};\n`;
    }
  }
  const start = base[0].index + base[0][1].length;
  return { profile, candidate: data.slice(0, start) + content + data.slice(start + base[0][2].length) };
}

function properties() {
  const result = command('systemctl', ['show', unit, '-p', 'MainPID', '-p', 'ActiveState',
    '-p', 'LimitNOFILESoft', '-p', 'LimitNOFILE', '-p', 'NeedDaemonReload']);
  return Object.fromEntries((result || '').split('\n').filter(line => line.includes('=')).map(line => line.split('=')));
}

function actual(info = properties()) {
  const pid = number(info.MainPID);
  if (!pid || info.ActiveState !== 'active') return null;
  try {
    const line = fs.readFileSync(`/proc/${pid}/limits`, 'utf8').match(/^Max open files[ \t]+(\S+)[ \t]+(\S+)/m);
    if (!line) return null;
    const startup = command('journalctl', ['-b', '-u', unit, `_PID=${pid}`, '--no-pager', '-o', 'cat',
      '-n', '1', '-g', '^redsocks started, conn_max=[0-9]+$']);
    return { pid, soft: limit(line[1]), hard: limit(line[2]), connections: number(startup?.split('=').at(-1)) };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES') return null;
    throw error;
  }
}

function getStatus() {
  const activeCascade = /^enabled=1$/m.test(read(state)?.data || '');
  const diskConfig = read(config);
  const stored = JSON.parse(read(saved)?.data || 'null');
  if (stored && stored.schema !== 1) throw new Error('Unsupported saved redsocks profile');
  const info = properties();
  const live = activeCascade ? actual(info) : null;
  const recovery = JSON.parse(read(backup)?.data || 'null')?.pending === true;
  const generated = activeCascade && diskConfig && !recovery ? {
    ...inspect(diskConfig.data).profile, soft: limit(info.LimitNOFILESoft), hard: limit(info.LimitNOFILE),
  } : null;
  const profile = stored?.profile || null;
  const needsReload = info.NeedDaemonReload === 'yes';
  const matches = !!generated && !needsReload && live?.connections === generated.connections &&
    live?.soft === (generated.rlimit ?? generated.soft) && live?.hard === (generated.rlimit ?? generated.hard);
  const pending = !!profile && !!generated && (Object.keys(profile).some(key => generated[key] !== profile[key]) || !matches);
  const revision = crypto.createHash('sha256').update(JSON.stringify([diskConfig, read(dropin), stored,
    generated, live, needsReload])).digest('hex');
  const kernelLimit = number(fs.readFileSync('/proc/sys/fs/nr_open', 'utf8').trim());
  const memAvailable = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+) kB$/m);
  return { activeCascade, generated, live, profile, needsReload, pending, revision, kernelLimit,
    descriptorCeiling: kernelLimit ? Math.min(kernelLimit, maxManagedDescriptors) : null,
    recovery,
    lowMemory: !!memAvailable && Number(memAvailable[1]) < 128 * 1024,
    legacy: generated?.connections === 128 || live?.connections === 128 };
}

function validate(connections, descriptors, kernelLimit) {
  if (!Number.isInteger(connections) || connections < 1 || connections > 8192)
    throw new Error('Connection limit must be an integer from 1 to 8192');
  const needed = Math.max(connections * 8, connections * 6 + 128);
  const maximum = kernelLimit ? Math.min(kernelLimit, maxManagedDescriptors) : null;
  if (!Number.isInteger(descriptors) || !maximum || descriptors < needed || descriptors > maximum)
    throw new Error(`Descriptor limit must be between ${needed} and ${maximum ?? 'the available system limit'}`);
}

function systemdConfig(profile) {
  return { data: `[Service]\nLimitNOFILE=${profile.soft}:${profile.hard}\n`, mode: 0o644, uid: 0, gid: 0 };
}

function verify(profile, previousPid) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const running = actual();
    if (running?.pid && running.pid !== previousPid && running.connections === profile.connections &&
        running.soft === profile.soft && running.hard === profile.hard) {
      const sockets = command('ss', ['-H', '-ltnp', 'sport', '=', `:${listener}`]);
      if (sockets?.split('\n').some(line => line.includes(`127.0.0.1:${listener}`) && line.includes(`pid=${running.pid},`))) return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  throw new Error('Could not verify the listener, startup connection limit and descriptor limits');
}

function restore(snapshot, retryRestart) {
  write(config, snapshot.config);
  write(dropin, snapshot.dropin);
  requireCommand('systemctl', ['daemon-reload'], 'Could not reload systemd during rollback');
  if (retryRestart || snapshot.restartAttempted) {
    requireCommand('systemctl', ['reset-failed', unit], 'Could not reset the redsocks failure state');
    requireCommand('systemctl', ['restart', unit], 'Could not restart redsocks during rollback');
    verify(snapshot.live);
  } else {
    const running = actual();
    if (!running || running.pid !== snapshot.live.pid) throw new Error('Redsocks changed during rollback');
  }
  write(backup, jsonFile({ ...snapshot, pending: false }));
}

function apply(status) {
  const target = status.profile;
  const running = status.live;
  if (!target || !running || !running.connections || !running.soft || !running.hard || status.needsReload)
    throw new Error('The saved profile and running limits must be verifiable before applying');
  if (!status.pending) return { restarted: false };
  requireCommand('systemctl', ['is-active', '--quiet', 'mieru.service'], 'The Mieru client must be running before changing redsocks');
  const source = status.generated;
  if ((source.connections !== null && source.connections !== running.connections) ||
      (source.rlimit ?? source.soft) !== running.soft || (source.rlimit ?? source.hard) !== running.hard)
    throw new Error('Redsocks configuration on disk differs from the running process; rollback cannot be verified');
  validate(target.connections, target.rlimit ?? target.soft, status.kernelLimit);
  if (!Number.isSafeInteger(target.soft) || target.soft > status.kernelLimit ||
      (target.rlimit !== null && (target.rlimit > target.soft || target.rlimit < 1)) ||
      (target.hard !== 'infinity' && (!Number.isSafeInteger(target.hard) || target.hard < target.soft ||
        target.hard > status.kernelLimit))) throw new Error('Invalid systemd descriptor limits');

  const oldConfig = read(config);
  const candidate = { ...oldConfig, data: inspect(oldConfig.data, target).candidate };
  const limits = systemdConfig(target);
  const staged = fs.mkdtempSync('/run/vertaflux-redsocks-');
  try {
    const stagedConfig = path.join(staged, 'redsocks.conf');
    const stagedDropin = path.join(staged, `${unit}.d`, path.basename(dropin));
    write(stagedConfig, candidate);
    write(stagedDropin, limits);
    requireCommand('redsocks', ['-t', '-c', stagedConfig], 'Installed redsocks rejected the candidate configuration');
    requireCommand('systemd-analyze', ['verify', unit], 'Systemd rejected the candidate unit',
      { env: { SYSTEMD_UNIT_PATH: staged + ':' } });
  } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  if (getStatus().revision !== status.revision)
    throw Object.assign(new Error('Redsocks state changed while validating the candidate'), { code: 'stale' });

  const snapshot = { pending: true, restartAttempted: false, config: oldConfig, dropin: read(dropin), live: running };
  write(backup, jsonFile(snapshot));
  try {
    write(config, candidate);
    write(dropin, limits);
    requireCommand('systemctl', ['daemon-reload'], 'Could not reload systemd');
    const info = properties();
    if (limit(info.LimitNOFILESoft) !== target.soft || limit(info.LimitNOFILE) !== target.hard)
      throw new Error('Another systemd drop-in overrides the requested limits');
    snapshot.restartAttempted = true;
    write(backup, jsonFile(snapshot));
    requireCommand('systemctl', ['restart', unit], 'Redsocks did not restart');
    verify({ connections: target.connections, soft: target.rlimit ?? target.soft, hard: target.rlimit ?? target.hard }, running.pid);
    write(backup, jsonFile({ ...snapshot, pending: false }));
    return { restarted: true };
  } catch (error) {
    try { restore(snapshot, false); }
    catch (failure) { throw Object.assign(new Error(`${error.message}. Rollback failed: ${failure.message}`), { code: 'rollbackFailed' }); }
    throw Object.assign(error, { code: 'rolledBack' });
  }
}

try {
  if (action === 'check') {
    if (JSON.parse(read(backup)?.data || 'null')?.pending) throw new Error('Redsocks recovery is pending');
    inspect(read(config)?.data || '');
  } else {
    const status = getStatus();
    if (action === 'status') console.log(JSON.stringify({ ok: true, ...status }));
    else {
      const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
      if (action === 'recover') {
        if (!status.recovery) throw new Error('No interrupted redsocks operation');
        if (input.confirm !== true) throw new Error('Explicit confirmation is required');
        const snapshot = JSON.parse(read(backup).data);
        restore(snapshot, snapshot.live.pid !== status.live?.pid);
      } else {
        if (status.recovery) throw new Error('Recover the interrupted redsocks operation first');
        if (!status.generated || status.needsReload) throw new Error('Enable the Mieru cascade and verify systemd limits first');
        if (input.revision !== status.revision) throw Object.assign(new Error('Redsocks state changed; refresh the preview'), { code: 'stale' });
        if (action === 'import') {
          if (!status.generated.connections || !status.generated.soft || !status.generated.hard)
            throw new Error('The on-disk profile does not have explicit, verifiable limits');
          write(saved, jsonFile({ schema: 1, profile: status.generated }));
        } else if (action === 'save') {
          const { connections, descriptors } = input;
          validate(connections, descriptors, status.kernelLimit);
          const currentHard = status.generated.hard;
          if (!currentHard) throw new Error('Could not verify the existing systemd hard limit');
          const hard = currentHard === 'infinity' ? currentHard : Math.max(descriptors, currentHard);
          write(saved, jsonFile({ schema: 1, profile: { connections, rlimit: descriptors, soft: descriptors, hard } }));
        } else if (action === 'apply') {
          if (input.confirm !== true) throw new Error('Explicit confirmation is required');
          const applied = apply(status);
          console.log(JSON.stringify({ ok: true, ...getStatus(), ...applied }));
        } else throw new Error('Unknown redsocks operation');
      }
      if (action !== 'apply') console.log(JSON.stringify({ ok: true, ...getStatus() }));
    }
  }
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: error.code || 'invalid', error: error.message }));
  process.exitCode = 1;
}
