'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const http2 = require('node:http2');
const { execFile, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const [unit, config, cert, domain, origin, updateScript] = process.argv.slice(2);
const sessions = new Set();
const sockets = new Set();
const servers = [];
const property = name => execFileSync('systemctl', ['show', unit, '-p', name, '--value'], { encoding: 'utf8' }).trim();
const limit = setTimeout(() => { throw new Error('HTTP/2 tunnel and panel recovery test exceeded its deadline'); }, 150_000);
const run = promisify(execFile);

function client() {
  const session = http2.connect(`https://${domain}:19130`, { ca: fs.readFileSync(cert) });
  session.on('error', () => {});
  sessions.add(session);
  return session;
}

async function tunnel(session, user, port = 19131) {
  const stream = session.request({ ':method': 'CONNECT', ':authority': `${origin}:${port}`,
    'proxy-authorization': `Basic ${Buffer.from(`${user}:fixture-${user}-secret`).toString('base64')}` }, { endStream: false });
  stream.on('error', () => {});
  const [headers] = await once(stream, 'response');
  assert.equal(headers[':status'], 200);
  return stream;
}

async function echo(stream, bytes) {
  const payload = Buffer.alloc(bytes, 0x41);
  const iter = stream.iterator({ destroyOnReturn: false });
  stream.write(payload);
  let received = 0;
  for await (const chunk of iter) {
    assert.ok(chunk.equals(payload.subarray(received, received + chunk.length)));
    received += chunk.length;
    if (received >= bytes) break;
  }
  assert.equal(received, bytes);
}

async function originServer(port, handle) {
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    handle(socket);
  }).listen(port, origin);
  servers.push(server);
  await once(server, 'listening');
}

async function ready() {
  const session = client();
  try {
    const stream = session.request({ ':path': '/ready' });
    let body = '';
    for await (const chunk of stream) body += chunk;
    return body;
  } finally { session.close(); }
}

async function checkPanelRecovery(keep, peer) {
  const serviceIds = () => execFileSync('systemctl', ['show', unit, 'caddy-naive', 'mita', 'xray',
    '-p', 'MainPID', '-p', 'InvocationID'], { encoding: 'utf8' });
  const initialIds = serviceIds();
  const api = (path, options = {}) => fetch(`https://${domain}:19130/api/${path}`, {
    signal: AbortSignal.timeout(5000), ...options,
  });
  async function login() {
    const response = await api('login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.VERTAFLUX_CANARY_ADMIN_PASSWORD }),
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';', 1)[0];
  }
  async function waitForStatus(probe, expected) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const response = await probe();
      await response.text();
      if (response.status === expected) return;
      await delay(250);
    }
    assert.fail(`Panel did not reach HTTP ${expected}`);
  }

  const oldCookie = await login();
  const oldProbe = () => api('me', { headers: { Cookie: oldCookie } });
  await waitForStatus(oldProbe, 200);
  let running = true;
  const bytes = [0, 0];
  const traffic = Promise.all([keep, peer].map(async (stream, index) => {
    while (running) {
      await echo(stream, 65536);
      bytes[index] += 65536;
      await delay(125);
    }
  }));
  // Capture a failure while the administrative probes are still running.
  const trafficResult = traffic.then(() => null, error => error);
  try {
    await Promise.all(['status', 'stats/users', 'users'].map(path =>
      waitForStatus(() => api(path, { headers: { Cookie: oldCookie } }), 200)));
    await run('pm2', ['stop', 'panel-naive-mieru'], { timeout: 10000 });
    await waitForStatus(oldProbe, 502);
    const duringStop = bytes.slice();
    for (let attempt = 0; attempt < 12; attempt++) {
      await waitForStatus(oldProbe, 502);
      await delay(1000);
    }
    assert.ok(bytes.every((value, index) => value > duringStop[index]), 'both VPN sessions must carry traffic with the backend stopped');
  } finally {
    try { await run('pm2', ['restart', 'panel-naive-mieru'], { timeout: 10000 }); }
    finally { running = false; }
    const error = await trafficResult;
    if (error) throw error;
  }
  // Sessions are held in memory. An actual process restart requires reauthentication.
  await waitForStatus(oldProbe, 401);
  const cookie = await login();
  await waitForStatus(() => api('me', { headers: { Cookie: cookie } }), 200);
  await Promise.all([echo(keep, 65536), echo(peer, 65536)]);
  assert.equal(serviceIds(), initialIds);
  console.log('Panel recovery: HTTP 200, 502 during real PM2 stop, 401 after restart, then 200 after login; both VPN streams stayed live');
}

async function checkPanelOnlyUpdate(keep, peer) {
  let running = true;
  let cycles = 0;
  const traffic = (async () => {
    while (running) {
      await Promise.all([echo(keep, 65536), echo(peer, 65536)]);
      cycles++;
      await delay(125);
    }
  })().then(() => null, error => error);
  try {
    const report = await run('bash', [updateScript, '-y', '--panel-only'], { timeout: 110_000 });
    assert.match(report.stdout, /proxy processes, executables and configs unchanged/);
  } finally { running = false; }
  const error = await traffic;
  if (error) throw error;
  assert.ok(cycles > 1, 'both existing tunnels must carry traffic during the update');
  await Promise.all([echo(keep, 65536), echo(peer, 65536)]);
  console.log('Panel-only update: both existing HTTP/2 VPN tunnels kept carrying data, and VPN service identities and files were unchanged');
}

async function main() {
  await originServer(19131, socket => socket.pipe(socket));
  await originServer(19132, socket => socket.once('data', () => {
    setTimeout(() => socket.write(Buffer.alloc(65536)), 200);
  }));

  const first = client();
  const other = client();
  const [keep, peer] = await Promise.all([tunnel(first, 'alpha'), tunnel(other, 'beta')]);
  await Promise.all([echo(keep, 1048576), echo(peer, 1048576)]);
  const aborted = await tunnel(first, 'alpha', 19132);
  aborted.write('abort this stream');
  await delay(50);
  const abortedClosed = once(aborted, 'close');
  aborted.close(http2.constants.NGHTTP2_CANCEL);
  await abortedClosed;
  assert.equal(aborted.rstCode, http2.constants.NGHTTP2_CANCEL);
  await delay(300);
  await echo(keep, 65536);

  const refused = await tunnel(other, 'beta', 19133);
  const refusedReply = [];
  for await (const chunk of refused) refusedReply.push(chunk);
  assert.equal(Buffer.concat(refusedReply).length, 0);
  await echo(peer, 65536);

  assert.equal(await ready(), 'before');
  const pid = property('MainPID');
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('respond /ready before', 'respond /ready after'));
  execFileSync('systemctl', ['reload', unit]);
  let reloaded = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      reloaded = await ready() === 'after';
      if (reloaded) break;
    } catch (error) {
      // A readiness probe can open during the listener handoff.
      const code = error.cause?.code || error.code;
      if (!['ECONNRESET', 'ECONNREFUSED', 'ERR_HTTP2_GOAWAY_SESSION'].includes(code)) throw error;
    }
    await delay(100);
  }
  assert(reloaded, 'Caddy never served the reloaded configuration');
  assert.equal(property('MainPID'), pid);
  await Promise.all([echo(keep, 262144), echo(peer, 262144)]);
  const fresh = await tunnel(client(), 'beta');
  await echo(fresh, 65536);
  await checkPanelRecovery(keep, peer);
  await checkPanelOnlyUpdate(keep, peer);
  assert.ok(Number(property('IPIngressBytes')) >= 2 * 1048576);
  assert.ok(Number(property('IPEgressBytes')) >= 2 * 1048576);
  keep.end(); peer.end(); fresh.end();
  console.log('Naive HTTP/2: two live tunnels survived reload, new traffic worked, and systemd counted ingress and egress');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  clearTimeout(limit);
  for (const session of sessions) session.destroy();
  for (const socket of sockets) socket.destroy();
  for (const server of servers) server.close();
});
