'use strict';

const assert = require('node:assert/strict');
const Database = require('../panel/node_modules/better-sqlite3');
const { stage } = require('../panel/scripts/import-legacy-mieru');
const { runDatabaseMigrations } = require('../panel/server/databaseMigrations');

const db = new Database(':memory:');
db.exec(`CREATE TABLE panel_settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE, username TEXT UNIQUE NOT NULL,
    passHash TEXT NOT NULL, password TEXT NOT NULL DEFAULT '', expiry TEXT, protocols TEXT,
    quotaMB INTEGER, usedMB REAL, createdAt TEXT, updatedAt TEXT, lastSeen TEXT)`);
runDatabaseMigrations(db, { logger: { log() {} } });
const config = { mieruPortStart: 10000, mieruPortEnd: 10060, stack: { hy2: true, vless: true } };
const original = 'ab'.repeat(32);
const source = {
  portBindings: [{ protocol: 'TCP', portRange: '10000-10060' }],
  mtu: 1400,
  loggingLevel: 'INFO',
  users: [{
    name: 'StaffOne', password: '', hashedPassword: original,
    allowPrivateIP: true, allowLoopbackIP: true,
  }],
};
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
db.close();
console.log('Mieru migration staging and rollback passed');
