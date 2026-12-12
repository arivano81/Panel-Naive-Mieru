'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID, createHash, randomBytes } = require('node:crypto');
const vm = require('node:vm');
const Database = require('../panel/node_modules/better-sqlite3');
const express = require('../panel/node_modules/express');
const yauzl = require('../panel/node_modules/yauzl');
const { ZipFile } = require('../panel/node_modules/yazl');
const { writeWorkbook } = require('../panel/server/userExport');
const importer = require('../panel/server/userImport');
const { csrfProtection } = require('../panel/server/csrf');
const { operationLabel } = require('../panel/server/operationBackup');

const heading = ['username', 'email', 'password', 'mieru', 'quota_gb', 'expires_on', 'mieru_allow_private_ip'];
const syntheticPassword = '0000example-secret';
const records = count => Array.from({ length: count }, (_, n) =>
  ['user-' + n, 'user-' + n + '@example.org', n ? undefined : syntheticPassword, 'TRUE', '2,5', '2028-02-29', 'TRUE']);
const workbook = rows => buffer(writeWorkbook([{ name: 'Users', rows: [heading, ...rows] }]));
async function buffer(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function rewrite(input, transform, extra = {}) {
  const a = await yauzl.fromBufferPromise(input);
  const zip = new ZipFile();
  try {
    for await (const entry of a.eachEntry()) {
      const bytes = await buffer(await a.openReadStreamPromise(entry));
      zip.addBuffer(Buffer.from(transform(entry.fileName, bytes.toString()) ?? bytes), entry.fileName);
    }
    for (const [file, contents] of Object.entries(extra)) zip.addBuffer(Buffer.from(contents), file);
  } finally { a.close(); }
  zip.end();
  return buffer(zip.outputStream);
}

async function run() {
  const template = await buffer(importer.writeImportTemplate());
  assert.deepEqual(await importer.readImport(template), []);
  const file = await workbook(records(10));
  for (const count of [10, 100, 500])
    assert.equal((await importer.readImport(await workbook(records(count)))).length, count);
  await assert.rejects(importer.readImport(await workbook(records(501))), /500 users/);
  await assert.rejects(importer.readImport(Buffer.alloc(importer.UPLOAD_LIMIT + 1)), /up to 2 MB/);
  await assert.rejects(importer.readImport(Buffer.from('not Excel')), /Invalid XLSX/);
  const fileWith = transform => rewrite(file, (name, value) =>
    name === 'xl/worksheets/sheet1.xml' ? transform(value) : undefined);
  const formula = await fileWith(source => source.replace('<c r="A2" t="inlineStr">', '<c r="A2" t="inlineStr"><f>1+1</f>'));
  await assert.rejects(importer.readImport(formula), /Formulas/);
  const doctype = await fileWith(source => source.replace('<worksheet ', '<!DOCTYPE worksheet><worksheet '));
  await assert.rejects(importer.readImport(doctype), /DTD/);
  await assert.rejects(importer.readImport(await rewrite(file, () => undefined, {
    'xl/vbaProject.bin': 'fixture',
  })), /unsupported/);
  await assert.rejects(importer.readImport(await rewrite(file, () => undefined, {
    'ignored.bin': Buffer.alloc(4 * 1024 * 1024 + 1),
  })), /too large/);
  const sharedFile = await rewrite(file, (name, source) =>
    name === 'xl/worksheets/sheet1.xml'
      ? source.replace(/<c r="C2" t="inlineStr">.*?<\/c>/, '<c r="C2" t="s"><v>0</v></c>')
        .replace(/<c r="F2" t="inlineStr">.*?<\/c>/, '<c r="F2"><v>46812</v></c>')
      : undefined, { 'xl/sharedStrings.xml': '<sst><si><r><t>0000</t></r><r><t>example-secret</t></r></si></sst>' });
  const [shared] = await importer.readImport(sharedFile);
  assert.equal(shared.values.password.value, syntheticPassword);
  assert.equal(shared.values.expires_on.value, '46812');

  const db = new Database(':memory:');
  db.exec('CREATE TABLE users (username TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, passHash TEXT, sub_token TEXT, vless_uuid TEXT, expiry TEXT, quotaMB INT, privateIP INT)');
  db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('user-0', 'old@example.org', 'preexisting', 'old-hash', 'preserved-link', 'preserved-id', null, 0, 0);
  const getUserByUsername = username => db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  const getAllUsers = () => db.prepare('SELECT * FROM users ORDER BY username').all();
  const app = express();
  const sessions = new Map([
    ['one', { authenticated: true, csrfToken: 'one-csrf' }],
    ['two', { authenticated: true, csrfToken: 'two-csrf' }],
  ]);
  let applies = 0;
  let backups = 0;
  let insertFailure = false;
  app.use((req, _res, next) => {
    req.sessionID = req.get('X-Test-Session');
    req.session = sessions.get(req.sessionID);
    next();
  });
  app.use('/api', csrfProtection);
  const ctx = vm.createContext({ ...importer, app, express, Buffer, db, getAllUsers, getUserByUsername,
    XLSX_TYPE: require('../panel/server/userExport').XLSX_TYPE,
    USERNAME_RE: /^[a-zA-Z0-9_.-]{1,64}$/, EMAIL_RE: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    VALID_PROTOCOLS: ['naive', 'mieru', 'hy2', 'vless'], cfg: { stack: {} }, exclusiveConfigOperation: null,
    xrayInstalled: () => false, hy2Installed: () => false,
    requireAuth: (req, res, next) => req.session ? next() : res.sendStatus(401),
    bcrypt: { hash: async password => createHash('sha256').update(password).digest('hex') },
    crypto: { createHash, randomBytes }, uuidv4: randomUUID,
    generateSafePassword: () => 'synthetic-generated-password',
    writeSafetyBackup: () => { backups++; },
    applyAllConfigsAsync: async () => { applies++; return { caddyOk: true, mitaOk: true, hy2Ok: true, xrayOk: true }; },
    userSubscriptionLink: user => 'https://sub.example.org/sub/' + user.sub_token,
    createUserAtomic(user) {
      if (insertFailure && user.username === 'rollback-b') throw new Error('injected insertion failure');
      db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(user.username,
        user.email, user.password, user.passHash, user.sub_token, user.vless_uuid,
        user.expiry, user.quotaMB, user.mieruAllowPrivateIP);
      return { created: true, user };
    }, setTimeout,
  });
  const source = fs.readFileSync(require.resolve('../panel/server/index.js'), 'utf8');
  function block(start, end) {
    return source.slice(source.indexOf(start), source.indexOf(end));
  }
  vm.runInContext(block('function validateUserInput(', 'function parseUserRow(') +
    block('const importJobs = ', "app.get('/api/users/export.xlsx'") +
    block('function newUserRecord(', "app.post('/api/users',"), ctx);
  const listener = app.listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  const base = 'http://127.0.0.1:' + listener.address().port + '/api/users/import';
  function request(path, { session = 'one', csrf = session + '-csrf', body } = {}) {
    return fetch(base + path, { method: body ? 'POST' : 'GET', body,
      headers: { 'X-Test-Session': session, 'X-CSRF-Token': csrf, 'Content-Type': 'application/octet-stream' } });
  }
  async function finish(id) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const state = await (await request('/jobs/' + id)).json();
      if (state.status !== 'running') return state;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Import was not completed');
  }
  try {
    assert.equal(operationLabel({ method: 'POST', originalUrl: '/api/users/import/preview' }), '');
    assert.equal((await request('/template.xlsx', { session: 'guest' })).status, 401);
    assert.equal((await request('/preview', { csrf: '', body: file })).status, 403);
    assert.equal((await request('/commit', { body: file })).status, 409);
    const invalid = await workbook([
      ['duplicate', 'dup@example.org'], ['duplicate', 'DUP@example.org'], ['bad-date', '', '', 'TRUE', -1, '2026-02-29'],
    ]);
    const validation = await (await request('/preview', { body: invalid })).json();
    assert.equal(validation.canConfirm, false);
    assert.match(JSON.stringify(validation.rows), /Duplicate email/);
    assert.match(JSON.stringify(validation.rows), /expires_on/);
    const preview = await (await request('/preview', { body: file })).json();
    assert.equal(preview.canConfirm, true);
    assert.equal(preview.rows[0].status, 'skipped');
    assert.equal(preview.rows.filter(row => row.status === 'ready').length, 9);
    assert.doesNotMatch(JSON.stringify(preview), /example-secret|generated-password|sub_token/);
    assert.equal(getAllUsers().length, 1);
    assert.equal(backups, 0);
    assert.equal((await request('/commit', { body: invalid })).status, 409);
    assert.equal((await request('/commit', { body: file, session: 'two' })).status, 409);
    db.prepare('INSERT INTO users (username, email) VALUES (?, ?)').run('concurrent', 'USER-1@example.org');
    const accepted = await request('/commit', { body: file });
    assert.equal(accepted.status, 202);
    const { jobId } = await accepted.json();
    const result = await finish(jobId);
    assert.equal(result.status, 'done');
    assert.equal(result.applied, true);
    assert.deepEqual(result.protocols, { caddy: 'applied', mieru: 'applied', hysteria2: 'applied', xray: 'applied' });
    assert.equal(result.rows.filter(row => row.status === 'created').length, 8);
    assert.equal(result.rows[1].status, 'skipped');
    assert.equal(backups, 1);
    assert.equal(applies, 1);
    assert.equal(getUserByUsername('user-0').sub_token, 'preserved-link');
    assert.equal(getUserByUsername('user-0').vless_uuid, 'preserved-id');
    assert.equal(getUserByUsername('user-0').password, 'preexisting');
    assert.equal(getUserByUsername('user-2').quotaMB, 2560);
    assert.equal(getUserByUsername('user-2').expiry, '2028-02-29T00:00:00.000Z');
    assert.equal(getUserByUsername('user-2').privateIP, 1);
    assert.equal(getUserByUsername('user-2').password, 'synthetic-generated-password');
    assert.equal((await request('/jobs/' + jobId + '/report.xlsx', { session: 'two' })).status, 404);
    const report = await request('/jobs/' + jobId + '/report.xlsx');
    assert.equal(report.status, 200);
    assert.equal(report.headers.get('cache-control'), 'no-store');
    const zip = await yauzl.fromBufferPromise(Buffer.from(await report.arrayBuffer()));
    const token = getUserByUsername('user-2').sub_token;
    let links;
    try {
      for await (const entry of zip.eachEntry()) {
        const part = (await buffer(await zip.openReadStreamPromise(entry))).toString();
        assert.doesNotMatch(part, /example-secret|generated-password|preserved-link/);
        if (entry.fileName.endsWith('sheet1.xml.rels')) links = part;
      }
    } finally { zip.close(); }
    assert.match(links, new RegExp('/sub/' + token));

    const rollback = await workbook([['rollback-a', '', syntheticPassword], ['rollback-b']]);
    await request('/preview', { body: rollback });
    insertFailure = true;
    const failed = await (await request('/commit', { body: rollback })).json();
    const failure = await finish(failed.jobId);
    assert.equal(failure.status, 'failed');
    assert.equal(getUserByUsername('rollback-a'), undefined);
    assert.equal(applies, 1);
    insertFailure = false;
    for (const count of [100, 500]) {
      const rows = records(count).map(([username, email, ...rest]) => [count + '-' + username, count + '-' + email, ...rest]);
      const batch = await workbook(rows);
      const before = applies;
      await request('/preview', { body: batch });
      const queued = await (await request('/commit', { body: batch })).json();
      const complete = await finish(queued.jobId);
      assert.equal(complete.rows.filter(row => row.status === 'created').length, count);
      assert.equal(getUserByUsername(count + '-user-0').password, syntheticPassword);
      assert.equal(applies, before + 1);
    }
  } finally {
    listener.closeAllConnections();
    listener.close();
    db.close();
  }
}

run().then(() => console.log('XLSX import tests passed'), error => {
  console.error(error);
  process.exitCode = 1;
});
