'use strict';

const { X509Certificate } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');

function peerCertificate(host, port, servername) {
  return new Promise((resolve, reject) => {
    // Loopback only. The caller pins the live leaf when probing either instance.
    const socket = tls.connect({ host, port, servername, rejectUnauthorized: false, ALPNProtocols: ['h2', 'http/1.1'] });
    socket.setTimeout(3000, () => socket.destroy(new Error('TLS probe timed out')));
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerX509Certificate();
      const protocol = socket.alpnProtocol;
      socket.end();
      if (!cert?.checkHost(servername) || !['h2', 'http/1.1'].includes(protocol))
        return reject(new Error('Unexpected TLS name or protocol'));
      resolve(cert.fingerprint256);
    });
  });
}

function collectHosts(routes, names = new Set()) {
  for (const route of routes || []) {
    for (const matcher of route.match || []) {
      for (const hostname of matcher.host || []) names.add(hostname);
    }
    for (const handler of route.handle || []) collectHosts(handler.routes, names);
  }
  return names;
}

function certificateFiles(config, storage) {
  const files = [...(config.apps.tls?.certificates?.load_files || [])];
  if (!fs.existsSync(storage)) return files;
  for (const entry of fs.readdirSync(storage, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.crt')) continue;
    const certificate = path.join(entry.parentPath || entry.path, entry.name);
    const key = certificate.slice(0, -4) + '.key';
    if (fs.existsSync(key)) files.push({ certificate, key });
  }
  return files;
}

function layout(config, port) {
  if (config.admin?.disabled !== true) throw new Error('The active Caddy must use admin off');
  const servers = Object.entries(config.apps?.http?.servers || {});
  const entry = servers.find(([, server]) => server.listen?.length === 1 && server.listen[0] === ':' + port);
  if (!entry || servers.some((other) => other !== entry &&
    (other[1].tls_connection_policies || other[1].listen?.some(address => address !== ':80'))))
    throw new Error('Expected one wildcard HTTPS listener and an optional HTTP listener on :80');
  const [name, server] = entry;
  if (config.apps.tls?.automation?.on_demand || config.apps.tls?.ech)
    throw new Error('On-demand certificates and ECH are outside the supported handover topology');
  if (!server.protocols?.includes('h2') || server.protocols.some(protocol => !['h1', 'h2'].includes(protocol)) ||
      server.listener_wrappers?.length)
    throw new Error('The HTTPS listener must use HTTP/1.1 and/or HTTP/2 without listener wrappers');

  const hosts = [...collectHosts(server.routes)];
  if (!hosts.length || hosts.some(host => !/^(?:[a-z0-9][a-z0-9.-]*\.)[a-z0-9-]+$/i.test(host)))
    throw new Error('Seamless updates require named HTTPS sites without wildcard host matchers');
  return { name, server, hosts: hosts.sort() };
}

async function prepare(config, port, temporaryPort, storage, output, accessLog) {
  const { name, server, hosts } = layout(config, port);
  const candidates = certificateFiles(config, storage);
  const loaded = [];
  const pins = {};
  for (const host of hosts) {
    const fingerprint = await peerCertificate('127.0.0.1', port, host);
    pins[host] = fingerprint;
    const found = candidates.find(({ certificate }) => {
      try { return new X509Certificate(fs.readFileSync(certificate)).fingerprint256 === fingerprint; }
      catch { return false; }
    });
    if (!found) throw new Error('The live TLS certificate has no readable certificate and key pair');
    const cert = new X509Certificate(fs.readFileSync(found.certificate));
    if (Date.parse(cert.validTo) - Date.now() < 30 * 60_000)
      throw new Error('The live TLS certificate expires too soon for a handover');
    if (!loaded.some(item => item.source === found.certificate)) {
      const prefix = path.join(output, 'leaf-' + loaded.length);
      fs.copyFileSync(found.certificate, prefix + '.crt');
      fs.copyFileSync(found.key, prefix + '.key');
      fs.chmodSync(prefix + '.key', 0o640);
      loaded.push({ source: found.certificate, certificate: prefix + '.crt', key: prefix + '.key', tags: found.tags });
    }
  }

  config.admin = { disabled: true, config: { persist: false } };
  server.listen = [':' + temporaryPort];
  server.automatic_https = { disable: true };
  server.tls_connection_policies ||= [{}];
  config.apps.http.servers = { [name]: server };
  config.apps.tls = { certificates: { load_files: loaded.map(({ certificate, key, tags }) => ({ certificate, key, tags })) } };
  const writers = Object.values(config.logging?.logs || {}).filter(log => log.writer?.output === 'file');
  if (writers.length > 1 || writers.some(log => log.writer.filename !== accessLog))
    throw new Error('Unsupported file logging configuration for the standby Caddy');
  for (const { writer } of writers)
    writer.filename = accessLog.replace(/\.log$/, '') + '-handover-' + Date.now() + '.log';
  fs.writeFileSync(path.join(output, 'standby.json'), JSON.stringify(config), { mode: 0o640 });
  fs.writeFileSync(path.join(output, 'pins.json'), JSON.stringify(pins), { mode: 0o600 });
}

async function main([command, input, first, second, storage, output, accessLog]) {
  const data = JSON.parse(fs.readFileSync(input));
  if (command === 'prepare') await prepare(data, Number(first), Number(second), storage, output, accessLog);
  else if (command === 'compatible') {
    const next = JSON.parse(fs.readFileSync(first));
    const previousLayout = layout(data, Number(second));
    const nextLayout = layout(next, Number(second));
    if (JSON.stringify(previousLayout.hosts) !== JSON.stringify(nextLayout.hosts))
      throw new Error('A seamless Caddyfile change must keep the existing TLS names');
  } else if (command === 'probe') {
    for (const [name, expected] of Object.entries(data)) {
      if (await peerCertificate(first, Number(second), name) !== expected)
        throw new Error('TLS certificate differs from the original listener');
    }
  } else throw new Error('Unknown handover command');
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error('[CADDY HANDOVER] ' + error.message);
  process.exitCode = 1;
});
