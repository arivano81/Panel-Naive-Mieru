'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const Database = createRequire(path.join(__dirname, '../panel/package.json'))('better-sqlite3');
const { runDatabaseMigrations } = require('../panel/server/databaseMigrations');
const { runConfigMigrations } = require('../panel/server/configMigrations');
const { applyFileTransaction } = require('../panel/server/fileTransaction');
const { applyMultiFileTransaction } = require('../panel/server/multiFileTransaction');
const { buildXrayRealityConfig, buildVlessRealityLink, validateXrayConfigFile } = require('../panel/server/xrayConfig');

const binary = path.resolve(process.argv[2]);
const source = fs.readFileSync(path.join(__dirname, '../panel/server/index.js'), 'utf8');
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || require('node:os').tmpdir(), 'xray-upgrade-'));
const quiet = { log() {} };
function code(name) {
  const found = source.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'));
  assert.ok(found, name);
  return found[0];
}
function xray(args) { return spawnSync(binary, args, { encoding: 'utf8', timeout: 15000 }); }
let db;
try {
  assert.match(xray(['version']).stdout, /Xray 26\.11\.9/);
  const keys = xray(['x25519']).stdout;
  const privateKey = keys.match(/^PrivateKey:\s*(\S+)/m)[1];
  const publicKey = keys.match(/^(?:Password(?: \(PublicKey\))?|Public key):\s*(\S+)/m)[1];
  const targetPath = path.join(work, 'config.json');
  const cfg = {
    domain: 'vpn.example.com', subBaseUrl: 'https://sub.example.com', vlessPort: 18443,
    vlessReality: { serverName: 'www.example.com', target: 'www.example.com:443',
      publicKey, shortId: '0123456789abcdef' }, stack: { vless: true },
  };
  const settings = { ...cfg.vlessReality, port: cfg.vlessPort, host: cfg.domain, privateKey };
  const originalDb = path.join(work, 'original.sqlite');
  const copiedDb = path.join(work, 'upgrade.sqlite');
  db = new Database(originalDb);
  db.exec(source.match(/CREATE TABLE IF NOT EXISTS users \([\s\S]*?\n    \);/)[0]);
  runDatabaseMigrations(db, { logger: quiet });
  const insert = db.prepare(`INSERT INTO users (id, username, passHash, password, expiry, protocols,
    createdAt, updatedAt, sub_token, vless_uuid, quotaMB, usedMB) VALUES
    (@id,@name,'fixture-hash','fixture-password',@expiry,@protocols,'now','now',@token,@uuid,@quota,@used)`);
  const users = ['existing', 'pending', 'expired', 'quota', 'naive'].map((name, i) => ({
    id: String(i), name, token: '0123456789abcdef0123456789abcde' + String(i).padStart(2, '0'),
    uuid: `11111111-1111-4111-8111-11111111111${i}`, expiry: i === 2 ? '2000-01-01' : null,
    protocols: i === 4 ? '["naive"]' : '["vless"]', quota: i === 3 ? 10 : 0, used: i === 3 ? 10 : 0,
  }));
  for (const user of users) insert.run(user);
  const rows = () => db.prepare('SELECT * FROM users ORDER BY id').all();
  const context = vm.createContext({ cfg, getAllUsers: rows, fs, XRAY_CONFIG: targetPath, buildXrayRealityConfig,
    ...require('../panel/server/userAccess'), ...require('../panel/server/vlessProfiles') });
  vm.runInContext(['subBaseUrl', 'getVlessUsers', 'parseUserRow', 'normalizeBonusLinks',
    'getVlessRealitySettings',
    'buildManagedXrayConfig'].map(code).join('\n'), context);
  const url = user => `${context.subBaseUrl()}/sub/${user.sub_token}`;
  const profiles = () => rows().map(user => ({ subscription: url(user),
    vless: buildVlessRealityLink(settings, { id: user.vless_uuid, email: user.username }) }));
  const before = rows();
  const links = profiles();
  db.close();
  fs.copyFileSync(originalDb, copiedDb);
  db = new Database(copiedDb);
  const upgraded = runDatabaseMigrations(db, { logger: quiet });
  assert.equal(upgraded.tokensBackfilled, 0);
  runConfigMigrations(cfg, { logger: quiet });
  const oldConfig = JSON.stringify(buildXrayRealityConfig(settings, [{ id: users[0].uuid, email: 'existing' }]));
  fs.writeFileSync(targetPath, oldConfig);
  const content = context.buildManagedXrayConfig();
  const item = { targetPath, content, validate: file => validateXrayConfigFile(binary, file) };
  const oldFailure = applyFileTransaction({ ...item, validate(file) {
    const test = xray(['run', '-test', '-format', 'json', '-config', file]);
    assert.equal(test.status, 23);
    assert.match(test.stdout, /unsupported config file extension/i);
    return false;
  } });
  assert.equal(oldFailure.phase, 'validate');
  assert.equal(fs.readFileSync(targetPath, 'utf8'), oldConfig);
  const invalid = applyFileTransaction({ ...item, content: '{' });
  assert.equal(invalid.phase, 'validate');
  assert.match(invalid.error, /exit 23.*unexpected EOF/i);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), oldConfig);
  assert.equal(applyFileTransaction(item).ok, true);
  const inbounds = JSON.parse(fs.readFileSync(targetPath, 'utf8')).inbounds;
  assert.deepEqual(inbounds[0].settings.clients.map(client => client.id), users.slice(0, 2).map(user => user.uuid));
  assert.equal(inbounds[0].streamSettings.realitySettings.privateKey, privateKey);
  cfg.stack.vlessXhttp = true;
  cfg.vlessXhttpPort = 10443;
  cfg.vlessXhttp = { host: cfg.domain, path: '/xhttp_fixture_path_01' };
  assert.equal(applyMultiFileTransaction({ items: [
    { ...item, content: context.buildManagedXrayConfig() },
    { targetPath: path.join(work, 'Caddyfile'), content: '# fixture' },
  ] }).ok, true);
  assert.deepEqual(rows(), before);
  assert.deepEqual(profiles(), links);
  console.log('Xray 26.11.9: original failure reproduced, config resynced, SQLite users and subscription URLs preserved');
} finally {
  if (db?.open) db.close();
  fs.rmSync(work, { recursive: true, force: true });
}
