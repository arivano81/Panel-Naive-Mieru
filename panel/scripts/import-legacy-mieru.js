#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const { LATEST_DB_SCHEMA } = require('../server/databaseMigrations');

function sorted(snapshot) {
  return { ...snapshot, users: [...snapshot.users].sort((a, b) => a.name.localeCompare(b.name, 'en') ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
}

function stage(db, source, cfg, domain) {
  const domainLabel = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
  if (!domain || domain.length > 253 || !new RegExp(`^${domainLabel}(?:\\.${domainLabel})+$`).test(domain))
    throw new Error('Invalid organization email domain');
  const { users, ...base } = source;
  const bindings = base.portBindings;
  const start = cfg.mieruPortStart;
  const end = cfg.mieruPortEnd;
  if (!Number.isInteger(start) || !Number.isInteger(end) ||
      start < 1 || end > 65535 || end < start ||
      bindings?.length !== 1 || bindings[0].protocol !== 'TCP' ||
      (bindings[0].portRange !== `${start}-${end}` &&
       !(start === end && bindings[0].port === start)))
    throw new Error('The original TCP binding must match the VertaFlux port settings');
  if (!Array.isArray(users) || !users.length) throw new Error('No source users');
  const names = new Set();
  const emails = new Set();
  const protocols = ['mieru', 'naive'];
  if (cfg.stack?.hy2) protocols.push('hy2');
  if (cfg.stack?.vless) protocols.push('vless');
  const rows = users.map(user => {
    const { name, password, hashedPassword, allowPrivateIP, allowLoopbackIP } = user;
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(name) ||
        name.startsWith('.') || name.endsWith('.') || name.includes('..') || names.has(name))
      throw new Error('Invalid or duplicate source username');
    const email = `${name}@${domain.toLowerCase()}`;
    if (email.length > 254 || emails.has(email.toLowerCase())) throw new Error('Generated email collision or length limit');
    names.add(name);
    emails.add(email.toLowerCase());
    if ((password !== undefined && password !== '') ||
        typeof hashedPassword !== 'string' || !/^[0-9a-f]{64}$/i.test(hashedPassword) ||
        [allowPrivateIP, allowLoopbackIP].some(value => value !== undefined && typeof value !== 'boolean') ||
        Object.keys(user).some(key => !['name', 'password', 'hashedPassword', 'allowPrivateIP', 'allowLoopbackIP'].includes(key)))
      throw new Error('This importer requires hash-only Mieru records with supported user fields');
    return { name, email, hashedPassword, privateIP: Number(allowPrivateIP === true),
      loopbackIP: Number(allowLoopbackIP === true), password: crypto.randomBytes(24).toString('hex') };
  });
  return db.transaction(() => {
    if (db.prepare('SELECT 1 FROM users LIMIT 1').get() ||
        db.prepare("SELECT 1 FROM panel_settings WHERE key = 'mita_adopted_base'").get())
      throw new Error('Import requires an empty target that has not been staged');
    const insert = db.prepare(`INSERT INTO users
      (id, email, username, passHash, password, protocols, createdAt, updatedAt,
       sub_token, vless_uuid, mieruHashedPassword, mieruAllowPrivateIP, mieruAllowLoopbackIP)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const now = new Date().toISOString();
    const read = db.prepare(`SELECT email, mieruHashedPassword, mieruAllowPrivateIP,
      mieruAllowLoopbackIP, protocols FROM users WHERE username = ?`);
    const enabled = JSON.stringify(protocols);
    for (const row of rows) {
      insert.run(crypto.randomUUID(), row.email, row.name, bcrypt.hashSync(row.password, 12),
        row.password, enabled, now, now, crypto.randomBytes(16).toString('hex'), crypto.randomUUID(),
        row.hashedPassword, row.privateIP, row.loopbackIP);
      if (!isDeepStrictEqual(read.get(row.name), {
        email: row.email, mieruHashedPassword: row.hashedPassword, mieruAllowPrivateIP: row.privateIP,
        mieruAllowLoopbackIP: row.loopbackIP, protocols: enabled,
      })) throw new Error('Staged account differs from the source');
    }
    db.prepare("INSERT INTO panel_settings (key,value) VALUES ('mita_adopted_base', ?)").run(JSON.stringify(base));
    return rows.length;
  }).immediate();
}

function main() {
  const [, , sourcePath, emailDomain] = process.argv;
  if (!sourcePath || !emailDomain || process.argv.length !== 4)
    throw new Error('Usage: node panel/scripts/import-legacy-mieru.js EXPORT ORGANIZATION_EMAIL_DOMAIN');
  if (process.getuid?.() !== 0) throw new Error('Run as root');
  const cfg = JSON.parse(fs.readFileSync('/etc/vertaflux/config.json', 'utf8'));
  if (!cfg.mieruAdoptionPending) throw new Error('VertaFlux must be installed in Mieru preservation mode');
  const fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let payload;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o077))
      throw new Error('The export must be a root-owned regular file with mode 0600 or stricter');
    payload = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
  if (payload.format !== 'vertaflux-legacy-mieru' || payload.schema !== 1 || !Array.isArray(payload.mitaConfig?.users))
    throw new Error('Invalid Mieru export');
  const live = JSON.parse(execFileSync('mita', ['describe', 'config'], {
    encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'],
  }));
  if (!isDeepStrictEqual(sorted(live), sorted(payload.mitaConfig)))
    throw new Error('The live Mita configuration differs from the export');
  const db = new Database(cfg.dbPath || '/var/lib/vertaflux/db.sqlite', { fileMustExist: true });
  try {
    if (db.pragma('user_version', { simple: true }) !== LATEST_DB_SCHEMA)
      throw new Error('Initialize the target database with this version of VertaFlux first');
    const count = stage(db, payload.mitaConfig, cfg, emailDomain);
    console.log(`Staged users: ${count}. Mita configuration and process were left intact.`);
  } finally { db.close(); }
}

if (require.main === module) {
  try { main(); }
  catch (err) {
    // JSON errors can quote the input. Never echo parser/SQLite/subprocess details.
    console.error(err.constructor === Error && !err.code ? err.message : 'Migration staging failed');
    process.exitCode = 1;
  }
}

module.exports = { stage };
