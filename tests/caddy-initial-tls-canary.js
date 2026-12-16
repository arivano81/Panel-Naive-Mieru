'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { parseAcmeEvents } = require('../panel/server/acmeDiagnostics');
const { inspectCaddyDisks, issueManagedTls } = require('../panel/server/caddyCertificates');
const { defaultTlsProbe } = require('../panel/server/networkDiagnostics');

async function main() {
  const [caddy, work, processId, working, initial, blocked] = process.argv.slice(2);
  const pid = Number(processId);
  const port = 28446;
  const caddyFile = path.join(work, 'Caddyfile');
  const original = await fs.readFile(caddyFile);
  const probe = host => defaultTlsProbe(host, port, 2500, '127.0.0.1');
  const inspect = targets => inspectCaddyDisks({ caddy, caddyFile, dataHome: work, targets });
  const readEvents = async host => {
    const raw = await fs.readFile(path.join(work, 'caddy.log'), 'utf8');
    const journal = raw.split('\n').flatMap(line => {
      try {
        const { ts } = JSON.parse(line);
        return JSON.stringify({ MESSAGE: line, __REALTIME_TIMESTAMP: String(Math.floor(ts * 1000000)) });
      } catch { return []; }
    }).join('\n');
    return { events: parseAcmeEvents(journal, [host]) };
  };
  for (let attempt = 0; attempt < 30; attempt++) {
    if ((await readEvents(initial)).events.some(event => event.type === 'retrying')) break;
    await delay(250);
  }
  assert((await readEvents(initial)).events.some(event => event.type === 'retrying'));
  const workingTls = await probe(working);
  assert.equal(workingTls.ok, true);
  const workingPair = await inspect([{ host: working, port, localCertificate: workingTls }, { host: initial, port }]);
  assert.equal(workingPair[0].certificate, 'valid');
  assert.equal(workingPair[0].key, 'matches');
  assert.equal(workingPair[0].sameAsServed, true);
  assert.deepEqual(workingPair[1], { certificate: 'missing', key: 'missing', validTo: null,
    sameAsServed: null, canIssue: true });

  const reset = await fetch('http://127.0.0.1:8055/clear-servfail', {
    method: 'POST', body: JSON.stringify({ host: initial }),
  });
  assert.equal(reset.ok, true);
  let reloads = 0;
  const request = host => issueManagedTls({
    caddy, caddyFile, dataHome: work, host, port, timeoutMs: 12000,
    withConfigLock: run => run(), readEvents: () => readEvents(host),
    reload: () => { reloads++; process.kill(pid, 'SIGUSR1'); return { ok: true }; },
  });
  const result = await request(initial);
  assert.equal(reloads, 1);
  const issued = await probe(initial);
  assert.equal(issued.ok, true);
  assert.equal(issued.fingerprint, result.fingerprint);
  const [pair] = await inspect([{ host: initial, port, localCertificate: issued }]);
  assert.equal(pair.sameAsServed, true);
  assert.equal(pair.certificate, 'valid');
  assert.equal(pair.key, 'matches');
  await assert.rejects(request(initial), { code: 'pair_exists' });
  assert.equal(reloads, 1, 'issue never reloads for a domain with an existing pair');

  await assert.rejects(request(blocked), { code: 'acme_refused' });
  assert.equal(reloads, 2);
  assert.equal((await probe(working)).fingerprint, workingTls.fingerprint);
  assert.equal((await probe(initial)).fingerprint, issued.fingerprint);
  const [missing] = await inspect([{ host: blocked, port }]);
  assert.equal(missing.certificate, 'missing');
  assert.equal(missing.key, 'missing');
  assert.deepEqual(await fs.readFile(caddyFile), original);
  process.kill(pid, 0);

  const diskFixture = path.join(work, 'disk-checks');
  const pairPath = (data, host) => path.join(data, 'caddy', 'certificates', 'localhost-14000-dir', host, host);
  const detached = pairPath(diskFixture, initial);
  await fs.mkdir(path.dirname(detached), { recursive: true, mode: 0o700 });
  await fs.copyFile(pairPath(work, initial) + '.crt', detached + '.crt');
  const inspectDetached = async () => (await inspectCaddyDisks({
    caddy, caddyFile, dataHome: diskFixture, targets: [{ host: initial, port }],
  }))[0];
  assert.equal((await inspectDetached()).key, 'missing');
  assert.equal((await inspectDetached()).canIssue, false);
  await fs.copyFile(pairPath(work, working) + '.key', detached + '.key');
  const mismatch = await inspectDetached();
  assert.equal(mismatch.certificate, 'valid');
  assert.equal(mismatch.key, 'mismatch');
  assert.equal(mismatch.canIssue, false);
  assert(!JSON.stringify(mismatch).includes('PRIVATE KEY'));
  assert(!JSON.stringify(mismatch).includes(detached));

  const manualFile = path.join(diskFixture, 'Caddyfile');
  const foreign = 'foreign.vertaflux.example.com';
  const publicPath = pairPath(work, initial);
  await fs.writeFile(manualFile, `{\n  admin off\n}\n${foreign} {\n  tls ${publicPath}.crt ${publicPath}.key\n}\n`);
  const [manual] = await inspectCaddyDisks({ caddy, caddyFile: manualFile, dataHome: diskFixture,
    targets: [{ host: foreign, port: 443 }] });
  assert.equal(manual.certificate, 'name_mismatch');
  assert.equal(manual.key, 'matches');
  assert.equal(manual.canIssue, false);
  console.log('Manual first issue retried ACME after DNS recovery and matched the live TLS certificate to a valid disk pair');
  console.log('A fresh ACME refusal left no partial pair and preserved both working TLS domains and the Caddy process');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
