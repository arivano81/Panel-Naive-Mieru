'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Database = require('../panel/node_modules/better-sqlite3');
const { stage, handover } = require('../panel/scripts/import-legacy-mieru');
const { adoptedMitaState, mitaWriteVerb } = require('../panel/server/mieruAdoption');
const { runDatabaseMigrations } = require('../panel/server/databaseMigrations');

const initializeOnly = process.argv[2] === '--init-db';
const db = new Database(initializeOnly ? process.argv[3] : ':memory:');
db.exec(`CREATE TABLE panel_settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE, username TEXT UNIQUE NOT NULL,
    passHash TEXT NOT NULL, password TEXT NOT NULL DEFAULT '', expiry TEXT, protocols TEXT,
    quotaMB INTEGER, usedMB REAL, createdAt TEXT, updatedAt TEXT, lastSeen TEXT)`);
runDatabaseMigrations(db, { logger: { log() {} } });
if (initializeOnly) {
  db.close();
  process.exit(0);
}
const config = { mieruPortStart: 10000, mieruPortEnd: 10060, stack: { hy2: true, vless: true } };
const source = process.argv[2] ? JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) : {
  portBindings: [{ protocol: 'TCP', portRange: '10000-10060' }],
  mtu: 1400,
  loggingLevel: 'INFO',
  users: [{
    name: 'StaffOne', password: '', hashedPassword: 'ab'.repeat(32),
    allowPrivateIP: true, allowLoopbackIP: true,
  }],
};
const original = source.users[0].hashedPassword;
assert.match(original, /^[0-9a-f]{64}$/i);
db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON users WHEN NEW.username = 'StaffTwo'
  BEGIN SELECT RAISE(ABORT, 'Synthetic import failure'); END;`);
assert.throws(() => stage(db, {
  ...source, users: [source.users[0], { ...source.users[0], name: 'StaffTwo' }],
}, config, 'organization.example'), /Synthetic import failure/);
assert.equal(db.prepare('SELECT count(*) AS total FROM users').get().total, 0);
assert.equal(stage(db, source, config, 'organization.example'), 1);
const row = db.prepare('SELECT * FROM users').get();
assert.equal(row.username, 'StaffOne');
assert.equal(row.mieruHashedPassword, original);
assert.notEqual(row.password, original);
assert.equal(row.mieruAllowPrivateIP, 1);
assert.equal(row.mieruAllowLoopbackIP, 1);
assert.deepEqual(JSON.parse(row.protocols), ['mieru', 'naive', 'hy2', 'vless']);
assert.throws(() => stage(db, source, config, 'organization.example'), /empty target/);
assert.equal(db.prepare('SELECT count(*) AS total FROM users').get().total, 1);
assert.throws(() => handover(db, { ...source, mtu: 1410 }, () => assert.fail('rollback file written')), /differ/);
assert.throws(() => handover(db, source, () => { throw new Error('disk error'); }), /disk error/);
assert.equal(adoptedMitaState(db).active, false);
let saved;
assert.equal(handover(db, source, snapshot => { saved = snapshot; }), 1);
assert.deepEqual(saved, source);
assert.equal(adoptedMitaState(db).active, true);
assert.throws(() => handover(db, source, () => assert.fail('rollback file overwritten')), /already manages/);
assert.equal(mitaWriteVerb('3.34.0\n'), 'apply');
assert.equal(mitaWriteVerb('v3.38.0\n'), 'replace');
assert.throws(() => mitaWriteVerb('unknown'), /Unsupported/);
db.close();
console.log('Mieru migration staging, handover and rollback passed');
