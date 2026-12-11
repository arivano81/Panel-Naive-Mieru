#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { redactLogText, redactLogArgument, installConsoleRedaction } =
  require('../panel/server/logRedaction');
const { commandLogError, readUnitLog, formatCaddyAccessLog } = require('../panel/server/serviceLogs');

const root = path.resolve(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'panel/server/index.js'), 'utf8');
const install = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
const e2e = fs.readFileSync(path.join(root, 'tests/e2e.sh'), 'utf8');
let passed = 0;
let failed = 0;
function ok(value, message) {
  if (value) { passed++; console.log('  ✓', message); }
  else { failed++; console.error('  ✗', message); }
}

console.log('Sensitive log redaction regression test');
const uuid = '550e8400-e29b-41d4-a716-446655440000';
const token = '0123456789abcdef0123456789abcdef';
const sample = redactLogText(
  `GET /sub/${token}?password=hunter2&privateKey=base64secret ` +
  `Bearer eyJ.secret.signature vless://${uuid}@vpn.example naive+https://alice:p%40ss@vpn.example`);
for (const secret of [uuid, token, 'hunter2', 'base64secret', 'eyJ.secret.signature', 'p%40ss']) {
  ok(!sample.includes(secret), `redacts ${secret === uuid ? 'UUID' : 'secret material'} from text`);
}
ok(sample.includes('[REDACTED_UUID]') && sample.includes('[REDACTED_TOKEN]'),
  'retains useful typed placeholders');
const encodedToken = '%30' + token.slice(1);
for (const source of [`/sub/${encodedToken}`, `https://vpn.test/%53ub/${token}`,
  JSON.stringify({ sub_token: token }), '/sub/legacy-short']) {
  const redacted = redactLogText(source);
  ok(!redacted.includes(token) && !redacted.includes(encodedToken) && !redacted.includes('legacy-short'),
    'redacts encoded paths, structured tokens and short legacy tokens');
}

const structured = redactLogArgument({ password: 'one', nested: { vlessUuid: uuid }, safe: 'kept' });
ok(structured.password === '[REDACTED]' && structured.nested.vlessUuid === '[REDACTED]' && structured.safe === 'kept',
  'structured console arguments redact sensitive keys while retaining context');
const captured = [];
const fakeConsole = { log: (...args) => captured.push(args), warn() {}, error() {}, info() {}, debug() {} };
installConsoleRedaction(fakeConsole);
fakeConsole.log(`token=${token}`, { privateKey: 'do-not-print' });
ok(!JSON.stringify(captured).includes(token) && !JSON.stringify(captured).includes('do-not-print'),
  'console wrapper redacts every argument before writing');
ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[INFO\]/.test(captured[0][0]),
  'panel runtime messages include an explicit UTC timestamp and severity');
const configError = redactLogText('unknown directive\n  basic_auth alice fixture-naive\n' +
  '  "privateKey": "fixture-xray", "password": "quote\\"fixture-password"\n' +
  '  auth: fixture-hy2\n  https://fixture-user:fixture-http@vpn.example/\n' +
  '  -----BEGIN PRIVATE KEY-----\nfixture-pem\n-----END PRIVATE KEY-----');
ok(configError.includes('unknown directive') && !configError.includes('fixture-'),
  'validation diagnostics keep the cause and redact sensitive config fragments');
const reason = commandLogError({ stdout: Buffer.from('invalid config'), stderr: 'unknown field password=fixture' });
ok(reason === 'invalid config\nunknown field password=[REDACTED]', 'stdout and stderr both survive redaction');
const journal = readUnitLog('xray', 4, (command, args, options) => {
  ok(command === 'journalctl' && args.includes('--utc') && args.includes('--output=short-iso-precise') &&
    options.stdio[2] === 'pipe', 'journal reader captures diagnostics and explicitly requests UTC');
  return '2026-07-01T08:00:00.123456+0000 host xray[1]: 2026-07-01T10:00:00+02:00 [WARN] auth=fixture\n';
});
ok(journal === '2026-07-01T08:00:00.123456Z host xray[1]: 2026-07-01T10:00:00+02:00 [WARN] auth=[REDACTED]',
  'journal display retains the original service timestamp and severity');
ok(formatCaddyAccessLog('{"ts":1782892800.125,"request":{"method":"GET","uri":"/sub/fixture"},"status":200,"duration":0.1}') ===
  '2026-07-01T08:00:00.125Z [HTTP] GET 200 0.1s', 'Caddy fallback formats the timestamp and omits the request URI');

ok(server.includes('installConsoleRedaction(console, writePanelLog);') &&
   server.includes('fs.appendFileSync(LOG_PANEL, redactLogText(line)') &&
   server.includes('stream: { write: writePanelLog }'),
  'runtime console and Morgan access log both use centralized redaction');
ok(install.includes('exec 3>&1') && install.includes('print_banner >&3') &&
   install.includes('secret_info()'),
  'installer secrets bypass the persistent tee log');
ok(!e2e.includes('(?<=Generated password: )') &&
   e2e.includes('/root/vertaflux-install-report.txt'),
  'E2E recovery no longer depends on leaked log credentials');

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
