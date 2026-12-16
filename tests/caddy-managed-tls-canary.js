'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { defaultTlsProbe } = require('../panel/server/networkDiagnostics');
const { renewManagedTls } = require('../panel/server/tlsRenewal');

async function main() {
  const [caddy, work, processId, host] = process.argv.slice(2);
  const pid = Number(processId);
  const caddyFile = path.join(work, 'Caddyfile');
  const original = await fs.readFile(caddyFile, 'utf8');
  const base = path.join(work, 'caddy', 'certificates', 'localhost-14000-dir', host, host);
  const key = await fs.readFile(base + '.key');
  const probe = () => defaultTlsProbe(host, 28446, 2500, '127.0.0.1');
  const old = await probe();
  assert.equal(old.ok, true);
  let reloads = 0;
  const options = {
    caddy, caddyFile, dataHome: work, host, port: 28446,
    trustFile: path.join(work, 'issuer.crt'), timeoutMs: 20000, adoptionMs: 6000,
    withConfigLock: run => run(),
    async applyConfig(content) {
      reloads++;
      const tmp = caddyFile + '.next';
      await fs.writeFile(tmp, content, { mode: 0o640 });
      await fs.rename(tmp, caddyFile);
      process.kill(pid, 'SIGUSR1');
      await delay(500);
      return { ok: true };
    },
  };
  const renewed = await renewManagedTls(options);
  assert.notEqual(renewed.fingerprint, old.fingerprint);
  assert.equal((await probe()).fingerprint, renewed.fingerprint);
  assert.deepEqual(await fs.readFile(base + '.key'), key);
  assert.equal(await fs.readFile(caddyFile, 'utf8'), original);
  assert.equal(reloads, 2);
  const fresh = await fs.readFile(base + '.crt');
  console.log('Managed ACME renewal under admin off served a new trusted certificate with the same private key');
  const mock = await fetch('http://127.0.0.1:8055/set-servfail', {
    method: 'POST', body: JSON.stringify({ host }),
  });
  assert.equal(mock.ok, true);
  await assert.rejects(renewManagedTls(options), error => {
    assert.equal(error.code, 'acme_refused');
    assert(['challenge', 'dns'].includes(error.reason));
    assert.equal(error.previousStillServed, true);
    return true;
  });
  assert.equal(reloads, 2);
  assert.equal(await fs.readFile(caddyFile, 'utf8'), original);
  assert.deepEqual(await fs.readFile(base + '.crt'), fresh);
  assert.deepEqual(await fs.readFile(base + '.key'), key);
  assert.equal((await probe()).fingerprint, renewed.fingerprint);
  const orders = (await fs.readFile(path.join(work, 'pebble.log'), 'utf8')).match(/Added order/g);
  assert.equal(orders?.length, 4, 'one initial order, one automatic renewal and two managed attempts');
  process.kill(pid, 0);
  console.log('ACME refused the same host after DNS SERVFAIL. The trusted live certificate and named pair stayed unchanged');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
