'use strict';

const { promises: fs } = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { lookup } = require('node:dns').promises;
const { connect, isIP } = require('node:net');
const { performance } = require('node:perf_hooks');
const { summarizeMieruPorts } = require('./mieruBindings');

const exec = promisify(execFile);
const statePath = '/var/lib/vertaflux/cascade-mieru.state';
const clientPath = '/var/lib/vertaflux/mieru-client-config.json';
const dockerLocalRule = /^(?:! -d [\d./]+ )?-m addrtype --dst-type LOCAL -j DOCKER$/;
let clockTicks;

async function command(program, args, timeout = 3000, maxBuffer = 1024 * 1024) {
  try {
    return await exec(program, args, { timeout, maxBuffer, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  } catch (error) {
    return { stdout: null, failedOutput: error.stdout || '', error: error.killed ? 'timeout' : error.code, stderr: error.stderr || '' };
  }
}

function properties(text) {
  return Object.fromEntries((text || '').trim().split('\n').filter(line => line.includes('=')).map(line => {
    const split = line.indexOf('=');
    return [line.slice(0, split), line.slice(split + 1)];
  }));
}

function integer(text) {
  return /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null;
}

function port(text) {
  const value = integer(text);
  return value > 0 && value <= 65535 ? value : null;
}

function parseUnitStatus(text) {
  const info = properties(text);
  const pid = integer(info.MainPID);
  const active = info.LoadState === 'loaded' && ['active', 'reloading', 'refreshing'].includes(info.ActiveState) && pid > 0;
  const stopped = pid === 0 && ((info.LoadState === 'loaded' && ['inactive', 'failed'].includes(info.ActiveState)) ||
    (info.LoadState === 'not-found' && info.ActiveState === 'inactive'));
  if (!active && !stopped) return null;
  return { active, pid: pid || null,
    invocation: info.InvocationID, sinceUs: integer(info.ActiveEnterTimestampMonotonic), restarts: integer(info.NRestarts) };
}

async function getUnit(name) {
  const { stdout } = await command('systemctl', ['show', `${name}.service`, '-p', 'ActiveState', '-p', 'LoadState',
    '-p', 'MainPID', '-p', 'ActiveEnterTimestampMonotonic', '-p', 'InvocationID', '-p', 'NRestarts']);
  return parseUnitStatus(stdout);
}

async function read(path) {
  try { return await fs.readFile(path, 'utf8'); } catch { return null; }
}

function sockets(text) {
  if (text === null) return null;
  return text.trim().split('\n').filter(Boolean).map(line => {
    const [protocol, state, pending, backlog, local] = line.trim().split(/\s+/);
    const owners = [...line.matchAll(/"([^"\n]+)",pid=(\d+)/g)].map(([, name, pid]) => ({ name, pid: Number(pid) }));
    return { protocol, state, pending: integer(pending), backlog: integer(backlog), local,
      port: port(/:(\d+)$/.exec(local)?.[1]), owners };
  });
}

function containsAddress(cidr, address) {
  const [base, prefix = '32'] = (cidr || '').split('/');
  if (isIP(base) !== 4 || isIP(address) !== 4 || !/^\d+$/.test(prefix) || Number(prefix) > 32) return null;
  const mask = Number(prefix) === 0 ? 0 : (0xffffffff << (32 - Number(prefix)));
  const number = ip => ip.split('.').reduce((result, byte) => result * 256 + Number(byte), 0);
  return (number(base) & mask) === (number(address) & mask);
}

function firewall(text, uid, listener, exit, destination, outsideLocalTable = false) {
  if (text === null || uid === null || !listener || isIP(exit) !== 4) return { state: 'unchecked', reason: 'firewallUnknown' };
  const rules = text.split('\n').map(line => /^(?:\[(\d+):\d+\] )?-A (\S+) (.*)$/.exec(line)).filter(Boolean);
  const ruleForUser = rules.find(([, , chain, rule]) => chain === 'OUTPUT' &&
    new RegExp(`^-p tcp (?:-m tcp )?-m owner --uid-owner ${uid} -j REDSOCKS$`).test(rule));
  const redirect = rules.find(([, , chain, rule]) => chain === 'REDSOCKS' &&
    new RegExp(`^-p tcp (?:-m tcp )?-j REDIRECT --to-ports ${listener}$`).test(rule));
  const exclusions = rules.filter(([, , chain], index) => chain === 'REDSOCKS' && index < rules.indexOf(redirect));
  const allowsReturn = address => exclusions.some(([, , , rule]) => {
    const match = /^-d ([\d./]+) -j RETURN$/.exec(rule);
    return match && containsAddress(match[1], address);
  });
  const scoped = ruleForUser && redirect && allowsReturn(exit) && allowsReturn('127.0.0.1');
  if (!scoped) return { state: 'down', reason: 'firewallMismatch' };
  const result = { state: 'ok', packets: integer(ruleForUser[1]), proven: false };
  if (!destination) return result;
  // Only claim the transparent probe when no earlier rule can divert this UID
  // or test destination. Unknown custom matches remain ambiguous.
  const earlier = rules.slice(0, rules.indexOf(ruleForUser)).filter(([, , chain]) => chain === 'OUTPUT');
  const mayIntercept = earlier.some(([, , , rule]) => {
    if (outsideLocalTable && dockerLocalRule.test(rule)) return false;
    const otherOwner = /(?:^| )--uid-owner (\d+)(?: |$)/.exec(rule);
    if (otherOwner && !rule.includes('!') && Number(otherOwner[1]) !== uid) return false;
    const proto = /(?:^| )-p (\w+)(?: |$)/.exec(rule);
    if (proto && !rule.includes('!') && !['tcp', 'all'].includes(proto[1])) return false;
    const dest = /(?:^| )-d ([\d./]+)(?: |$)/.exec(rule);
    return !dest || rule.includes('!') || containsAddress(dest[1], destination) !== false;
  });
  result.proven = !allowsReturn(destination) && !mayIntercept &&
    exclusions.every(([, , , rule]) => /^-d [\d./]+ -j RETURN$/.test(rule));
  return result;
}

async function probeFirewall(rules, { uid, listener, exit }, destination) {
  let outsideLocalTable = false;
  if (isIP(destination) === 4 && rules?.includes('--dst-type LOCAL -j DOCKER')) {
    // The unscoped addrtype LOCAL match uses the IPv4 local routing table.
    // A missing or unreadable table leaves the earlier rule ambiguous.
    const [local, lookup] = await Promise.all([
      command('ip', ['-j', '-4', 'route', 'show', 'table', 'local', 'match', `${destination}/32`]),
      command('ip', ['-j', '-4', 'route', 'get', destination, 'uid', String(uid)]),
    ]);
    if (local.stdout !== null && lookup.stdout !== null) try {
      const routes = JSON.parse(local.stdout);
      const resolved = JSON.parse(lookup.stdout);
      outsideLocalTable = Array.isArray(routes) && routes.length === 0 && Array.isArray(resolved) && resolved.length === 1 &&
        resolved[0].dst === destination && !!resolved[0].dev && resolved[0].dev !== 'lo' &&
        (!resolved[0].type || resolved[0].type === 'unicast');
    } catch {}
  }
  return firewall(rules, uid, listener, exit.exit_ip, destination, outsideLocalTable);
}

async function collectLocal(config, previous, now) {
  const [settings, liveConfig, relayConfig, memory, load, uptime, bound, rules, owner, redsocks, mita, mieru] = await Promise.all([
    read(statePath), read(clientPath), read('/etc/redsocks.conf'), read('/proc/meminfo'), read('/proc/loadavg'), read('/proc/uptime'),
    command('ss', ['-H', '-ltnup']), command('iptables-save', ['-c', '-t', 'nat']), command('id', ['-u', 'mita']),
    getUnit('redsocks'), getUnit('mita'), getUnit('mieru'),
  ]);
  const exit = properties(settings);
  let socksPort = null;
  if (liveConfig) try { socksPort = port(JSON.parse(liveConfig).socks5Port); } catch {}
  const listener = port(/^\s*local_port\s*=\s*(\d+)\s*;/m.exec(relayConfig || '')?.[1]);
  const listening = sockets(bound.stdout);
  const ownsSocket = (row, unit, name) => row.owners.some(owner => unit.active ? owner.pid === unit.pid : owner.name === name);
  const onPort = (number, unit, name) => number && unit && listening ? listening.find(row => row.protocol === 'tcp' &&
    row.local === `127.0.0.1:${number}` && ownsSocket(row, unit, name)) || false : null;
  const rsListener = onPort(listener, redsocks, 'redsocks');
  const socksListener = onPort(socksPort, mieru, 'mieru');
  const mitaBound = listening && mita ? new Set(listening.filter(row => ownsSocket(row, mita, 'mita'))
    .map(row => `${row.protocol.toUpperCase()}:${row.port}`)) : null;
  const ports = summarizeMieruPorts(config, mitaBound);
  const service = (unit, listenerKnown, field) => {
    if (!unit || (!unit.active && listenerKnown)) return { state: 'unchecked', reason: 'serviceUnknown' };
    if (!unit.active) return { state: 'down', reason: 'serviceDown' };
    if (listenerKnown === null) return { state: 'unchecked', reason: 'listenerUnknown' };
    return listenerKnown ? { state: 'ok', ...field } : { state: 'down', reason: 'listenerDown', ...field };
  };
  const connections = {};
  let tcp = null;
  let proc = null;
  let procCounter = null;
  if (redsocks?.pid && listener) {
    const directory = `/proc/${redsocks.pid}`;
    const [start, limits, usage, fds, inputs] = await Promise.all([read(`${directory}/stat`), read(`${directory}/limits`),
      read(`${directory}/status`), fs.readdir(`${directory}/fd`).catch(() => null),
      command('ss', ['-H', '-4', '-tan', '( sport = :' + listener + ' )'], 3000, 4 * 1024 * 1024)]);
    const end = await read(`${directory}/stat`);
    const fields = stat => stat?.slice(stat.lastIndexOf(')') + 2).split(' ');
    const first = fields(start), last = fields(end);
    if (first?.[19] && first[19] === last?.[19]) {
      const descriptors = /^Max open files\s+(\S+)\s+(\S+)/m.exec(limits || '');
      const utime = integer(last[11]), stime = integer(last[12]);
      const ticks = utime === null || stime === null ? null : utime + stime;
      clockTicks ||= command('getconf', ['CLK_TCK']).then(result => integer(result.stdout?.trim()));
      const hz = await clockTicks;
      const sameProcess = previous?.pid === redsocks.pid && previous.start === first[19] &&
        previous.invocation === redsocks.invocation && now > previous.at;
      const cpu = sameProcess && hz && ticks !== null && previous.ticks !== null && ticks >= previous.ticks
        ? Math.round(100000 * (ticks - previous.ticks) / (hz * (now - previous.at))) : null;
      procCounter = { at: now, pid: redsocks.pid, start: first[19], ticks, invocation: redsocks.invocation };
      proc = { pid: redsocks.pid, fd: fds?.length ?? null, soft: integer(descriptors?.[1]), hard: integer(descriptors?.[2]),
        rssKiB: integer(/^VmRSS:\s+(\d+) kB$/m.exec(usage || '')?.[1]), cpu,
        uptime: uptime && redsocks.sinceUs ? Math.max(0, Math.floor(Number(uptime.split(' ')[0]) - redsocks.sinceUs / 1e6)) : null,
        restarts: redsocks.restarts,
        connMaxConfigured: integer(/^\s*redsocks_conn_max\s*=\s*(\d+)\s*;/m.exec(relayConfig || '')?.[1]) };
      if (inputs.stdout !== null) {
        for (const row of inputs.stdout.trim().split('\n')) {
          const [name, , , local] = row.trim().split(/\s+/);
          if (local === `127.0.0.1:${listener}` && /^(ESTAB|SYN-RECV|SYN-SENT|FIN-WAIT-[12]|TIME-WAIT|CLOSE-WAIT|LAST-ACK|CLOSING|CLOSED)$/.test(name))
            connections[name] = (connections[name] || 0) + 1;
        }
        tcp = { ...connections, ESTAB: connections.ESTAB || 0 };
      }
    }
  }
  const availableKiB = integer(/^MemAvailable:\s+(\d+) kB$/m.exec(memory || '')?.[1]);
  return { at: now, proc, tcp, queue: rsListener ? { pending: rsListener.pending, backlog: rsListener.backlog } : null,
    ramMiB: availableKiB === null ? null : Math.round(availableKiB / 1024),
    load: load ? load.trim().split(/\s+/).slice(0, 3).map(Number) : null,
    checks: { mita: service(mita, !mitaBound ? null : ports.listening.length > 0,
      { ports: ports.configured, partial: ports.state === 'partial' }),
    redsocks: service(redsocks, rsListener === null ? null : !!rsListener, { port: listener }),
    socks: service(mieru, socksListener === null ? null : !!socksListener, { port: socksPort }),
    firewall: firewall(rules.stdout, integer(owner.stdout?.trim()), listener, exit.exit_ip),
    user: { state: 'unchecked', reason: 'noAuthorizedClient' } },
    internal: { exit, rules: rules.stdout, listener, socksPort, uid: integer(owner.stdout?.trim()), previous: procCounter } };
}

function tcpProbe(host, target, timeout) {
  return new Promise(resolve => {
    const start = performance.now();
    const socket = connect({ host, port: target });
    const finish = ok => { socket.destroy(); resolve(ok ? Math.round(performance.now() - start) : null); };
    socket.setTimeout(timeout, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('connect', () => finish(true));
  });
}

async function exitProbe(exit, timeout) {
  const first = port(exit.exit_port_start), last = port(exit.exit_port_end) || first;
  if (isIP(exit.exit_ip) !== 4 || !first || last < first) return { state: 'unchecked', reason: 'exitUnknown' };
  const attempts = await Promise.all(Array.from({ length: Math.min(last - first + 1, 3) }, (_, index) =>
    tcpProbe(exit.exit_ip, first + index, timeout)));
  const success = attempts.findIndex(value => value !== null);
  if (success >= 0) return { state: 'ok', tcpMs: attempts[success], port: first + success };
  return last - first >= 3 ? { state: 'unchecked', reason: 'exitPartial' } : { state: 'down', reason: 'exitUnreachable' };
}

async function httpsProbe(settings, options, viaMita) {
  const args = ['-q', '-4', '-sS', '--proto', '=https', '--max-time', String(settings.timeoutMs / 1000),
    '--max-filesize', '4096', '--write-out', '\n%{http_code} %{time_appconnect} %{time_starttransfer} %{time_total}',
    ...options, '--url', settings.endpoint];
  const { stdout, error } = await command(viaMita ? 'runuser' : 'curl',
    viaMita ? ['-u', 'mita', '--', 'curl', ...args] : args, settings.timeoutMs + 1000, 8192);
  if (stdout === null) return { state: 'down', reason: ({ 6: 'dnsFailure', 28: 'timeout', 35: 'tlsFailure',
    60: 'tlsFailure', 97: 'socksFailure', timeout: 'timeout' })[error] || 'httpsFailed' };
  const [body, meta] = [stdout.slice(0, stdout.lastIndexOf('\n')).trim(), stdout.trimEnd().split('\n').at(-1)];
  const [http, tls, ttfb, total] = meta.trim().split(/\s+/).map(Number);
  const ms = time => Number.isFinite(time) ? Math.round(time * 1000) : null;
  const timing = { http, tlsMs: ms(tls), ttfbMs: ms(ttfb), totalMs: ms(total) };
  if (!(http >= 200 && http < 300)) return { ...timing, state: 'down', reason: 'httpFailure' };
  if (settings.expectedIp && !isIP(body)) return { ...timing, state: 'unchecked', reason: 'egressUnreported' };
  if (settings.expectedIp && body !== settings.expectedIp) return { ...timing, state: 'down', reason: 'egressMismatch' };
  return { ...timing, state: 'ok', expectedIpVerified: !!settings.expectedIp };
}

async function probe(local, settings) {
  const { internal, checks } = local;
  const target = new URL(settings.endpoint);
  const host = target.hostname;
  let destination = isIP(host) === 4 ? host : null;
  if (!destination) {
    let timer;
    try { destination = await Promise.race([lookup(host, { family: 4 }).then(value => value.address, () => null),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), settings.timeoutMs); })]); }
    finally { clearTimeout(timer); }
  }
  const path = await probeFirewall(internal.rules, internal, destination);
  const missing = { state: 'unchecked', reason: 'routeUnverified' };
  const [exit, socksHttps, transparent] = await Promise.all([
    exitProbe(internal.exit, Math.min(settings.timeoutMs, 3000)),
    checks.socks.state === 'ok' ? httpsProbe(settings, ['--noproxy', '', '--proxy', `socks5h://127.0.0.1:${internal.socksPort}`], false) : missing,
    path.proven && checks.mita.state === 'ok' && checks.redsocks.state === 'ok' ? httpsProbe(settings,
      ['--noproxy', '*', '--resolve', `${host}:${target.port || '443'}:${destination}`], true) : missing,
  ]);
  if (transparent.state === 'ok') {
    const updated = await command('iptables-save', ['-c', '-t', 'nat']);
    const confirmed = await probeFirewall(updated.stdout, internal, destination);
    if (!confirmed.proven || path.packets == null || confirmed.packets == null || confirmed.packets <= path.packets)
      return { at: Date.now(), exit, socksHttps, transparent: { ...transparent, state: 'unchecked', reason: 'routeUnverified' } };
  }
  return { at: Date.now(), exit, socksHttps, transparent };
}

module.exports = { collectLocal, probe, command, firewall, properties, parseUnitStatus };
