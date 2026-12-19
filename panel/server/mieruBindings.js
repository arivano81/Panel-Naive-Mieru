'use strict';

const { execFileSync } = require('node:child_process');
const { isIP } = require('node:net');
const protocols = ['TCP', 'UDP'];

function parseBindings(bindings) {
  if (!Array.isArray(bindings) || !bindings.length)
    throw new Error('Enter at least one Mieru port binding');
  const parsed = bindings.map(item => {
    if (!item || !protocols.includes(item.protocol) || Object.hasOwn(item, 'port') === Object.hasOwn(item, 'portRange'))
      throw new Error('Each Mieru binding needs TCP or UDP and exactly one port or range');
    let start = item.port, end = item.port;
    if (Object.hasOwn(item, 'portRange')) {
      const bounds = typeof item.portRange === 'string' && /^(\d{1,5})-(\d{1,5})$/.exec(item.portRange);
      if (!bounds) throw new Error('Enter a Mieru range in the form 2012-2022');
      start = Number(bounds[1]);
      end = Number(bounds[2]);
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || end < start)
      throw new Error('Mieru port bounds must be in 1–65535 and in ascending order');
    return { protocol: item.protocol, start, end };
  }).sort((a, b) => a.protocol.localeCompare(b.protocol) || a.start - b.start);
  for (let i = 1; i < parsed.length; i++) {
    const previous = parsed[i - 1], current = parsed[i];
    if (previous.protocol === current.protocol && current.start <= previous.end)
      throw new Error(`Overlapping Mieru ${current.protocol} bindings at port ${current.start}`);
  }
  return parsed;
}

function formatMieruBinding({ protocol, start, end }) {
  return start === end ? { port: start, protocol } : { portRange: `${start}-${end}`, protocol };
}

function normalizeMieruBindings(bindings) {
  return parseBindings(bindings).map(formatMieruBinding);
}

function compactMieruBindings(bindings) {
  const ranges = [];
  for (const item of parseBindings(bindings)) {
    const previous = ranges.at(-1);
    if (previous?.protocol === item.protocol && previous.end + 1 === item.start) previous.end = item.end;
    else ranges.push(item);
  }
  return ranges;
}

function mieruBindings(config) {
  if (Object.hasOwn(config, 'mieruPortBindings')) return normalizeMieruBindings(config.mieruPortBindings);
  const first = parseInt(config.mieruPortStart, 10) || 2000;
  const last = parseInt(config.mieruPortEnd, 10) || 2010;
  const bindings = [];
  for (let port = Math.max(1, first); port <= Math.min(last, 65535); port++) {
    bindings.push({ port, protocol: 'TCP' });
    if (config.udpEnabled) bindings.push({ port, protocol: 'UDP' });
  }
  return bindings;
}

function bindingPorts(bindings) {
  const result = [];
  for (const { protocol, start, end } of parseBindings(bindings)) {
    for (let port = start; port <= end; port++) result.push({ port, protocol });
  }
  return result;
}

function bindingIncludes(bindings, protocol, port) {
  return parseBindings(bindings).some(item => item.protocol === protocol && item.start <= port && port <= item.end);
}

function configuredMieruBindings(config) {
  const bindings = mieruBindings(config);
  return Object.hasOwn(config, 'mieruPortBindings') ? bindings : compactMieruBindings(bindings).map(formatMieruBinding);
}

function buildNativeMieruConfig(config, username, password, trafficPattern) {
  const host = config.serverIp || config.domain;
  const address = isIP(host) ? { ipAddress: host } : { domainName: host };
  return {
    profiles: [{
      profileName: 'vertaflux', user: { name: username, password },
      servers: [{ ...address, portBindings: configuredMieruBindings(config) }],
      mtu: Number(config.mtu) || 1400,
      multiplexing: { level: config.mieruTuning?.multiplexing || 'MULTIPLEXING_HIGH' },
      ...(trafficPattern ? { trafficPattern } : {}),
    }],
    activeProfile: 'vertaflux', rpcPort: 8964, socks5Port: 1080, socks5ListenLAN: false,
  };
}

function summarizeMieruPorts(config, bound) {
  const configured = configuredMieruBindings(config);
  if (!bound) return { configured, listening: [], missing: null, state: 'unavailable' };
  const listening = [], absent = [];
  for (const binding of bindingPorts(configured)) {
    const list = bound.has(`${binding.protocol}:${binding.port}`) ? listening : absent;
    list.push(binding);
  }
  const missing = absent.length ? compactMieruBindings(absent).map(formatMieruBinding) : [];
  return { configured, listening, missing, state: !listening.length ? 'closed' : missing.length ? 'partial' : 'open' };
}

function mitaSocketInventory() {
  const raw = execFileSync('ss', ['-H', '-ltnup'], { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
  const mita = new Set(), other = new Set();
  for (const line of raw.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const port = /:(\d+)$/.exec(fields[4] || '')?.[1];
    if (port && ['tcp', 'udp'].includes(fields[0])) {
      const key = `${fields[0].toUpperCase()}:${port}`;
      if (/"mita",pid=/.test(line)) mita.add(key);
      else other.add(key);
    }
  }
  return { mita, other };
}

// Old clients received one TCP binding by default. Keep it when it exists and
// let UDP-only installs publish a binding they can actually serve.
function clientMieruBinding(config, requested, protocol) {
  const ranges = parseBindings(mieruBindings(config));
  const numeric = Number(requested);
  const port = Number.isInteger(numeric) ? numeric : NaN;
  const eligible = protocols.includes(protocol) ? ranges.filter(item => item.protocol === protocol) : ranges;
  const selected = eligible.find(item => item.start <= port && port <= item.end) || eligible[0] || ranges[0];
  return { port: selected.start <= port && port <= selected.end ? port : selected.start, protocol: selected.protocol };
}

function karingMieruEndpoints(config) {
  const bindings = compactMieruBindings(mieruBindings(config));
  return protocols.flatMap(transport => {
    const ranges = bindings.filter(binding => binding.protocol === transport);
    if (!ranges.length) return [];
    if (ranges.length === 1 && ranges[0].start === ranges[0].end)
      return [{ transport, server_port: ranges[0].start }];
    return [{ transport, server_ports: ranges.map(({ start, end }) => `${start}-${end}`) }];
  });
}

module.exports = { normalizeMieruBindings, mieruBindings, compactMieruBindings, bindingPorts, bindingIncludes,
  clientMieruBinding, buildNativeMieruConfig, summarizeMieruPorts, mitaSocketInventory, karingMieruEndpoints,
  configuredMieruBindings };
