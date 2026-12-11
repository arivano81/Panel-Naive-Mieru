'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const http2 = require('node:http2');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const [unit, config, cert, domain, origin] = process.argv.slice(2);
const sessions = new Set();
const sockets = new Set();
const servers = [];
const property = name => execFileSync('systemctl', ['show', unit, '-p', name, '--value'], { encoding: 'utf8' }).trim();
const limit = setTimeout(() => { throw new Error('HTTP/2 tunnel test exceeded its deadline'); }, 25000);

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
  const stream = session.request({ ':path': '/ready' });
  let body = '';
  for await (const chunk of stream) body += chunk;
  session.close();
  return body;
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
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await ready() === 'after') break;
    await delay(100);
  }
  assert.equal(await ready(), 'after');
  assert.equal(property('MainPID'), pid);
  await Promise.all([echo(keep, 262144), echo(peer, 262144)]);
  const fresh = await tunnel(client(), 'beta');
  await echo(fresh, 65536);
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
