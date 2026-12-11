'use strict';

const assert = require('node:assert/strict');
const Database = require('../panel/node_modules/better-sqlite3');
const { accumulateHy2Traffic } = require('../panel/server/hy2Traffic');

const db = new Database(':memory:');
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, usedMB REAL, hy2Traffic TEXT);
  INSERT INTO users VALUES ('u', 'alice', 3, NULL)`);
const mb = 1048576;
const client = 'alice~111111111111111111111111';
const other = 'alice~222222222222222222222222';
const measure = (invocation, at, traffic, boot = 'boot-a') =>
  accumulateHy2Traffic(db, { invocation, boot, at, traffic }).alice;
const usage = () => db.prepare('SELECT usedMB FROM users').get().usedMB;

assert.deepEqual(measure('first', 10, { [client]: { tx: mb, rx: mb } }),
  { uploadMB: 1, downloadMB: 1, usedMB: 2 });
assert.equal(usage(), 3, 'legacy usage remains a floor');
assert.equal(measure('first', 20, { [client]: { tx: mb, rx: mb }, [other]: { tx: 0, rx: mb } }).usedMB, 3);
assert.equal(usage(), 4, 'second credential generation adds only new traffic');
assert.equal(measure('first', 15, { [client]: { tx: 0, rx: 0 } }).usedMB, 3, 'discard out-of-order reads');
assert.equal(measure('first', 30, { [client]: { tx: 0, rx: mb / 2 } }).usedMB, 3.5, 'count traffic after a counter decrease');
assert.equal(measure('second', 40, { [client]: { tx: 2 * mb, rx: mb } }).usedMB, 6.5, 'count all bytes after restart even when the new sample is larger');
assert.equal(measure('second', 50, { [client]: { tx: 2 * mb, rx: mb } }).usedMB, 6.5, 'same counters are idempotent');
assert.equal(accumulateHy2Traffic(db, null).alice.usedMB, 6.5, 'stats remain available during outage');
assert.equal(measure('third', 1, { [client]: { tx: 0, rx: mb } }, 'boot-b').usedMB, 7.5, 'host reboot resets monotonic clock');
assert.equal(usage(), 8.5);
db.close();
console.log('Hysteria2 traffic accumulates across polls, credential changes, restarts, resets and outages');
