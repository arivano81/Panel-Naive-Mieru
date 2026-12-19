'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const panel = path.join(__dirname, '../panel');
const publicDir = path.join(panel, 'public');
const source = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const server = fs.readFileSync(path.join(panel, 'server/index.js'), 'utf8');
assert.match(html, /data-action="show-sub-qr"/);
assert.match(html, /<script src="assets\/qrcode\.js"><\/script>\s*<script src="app\.js"><\/script>/);
assert.doesNotMatch(html, /https:\/\/[^"]+\/qrcode/);
assert.match(server, /app\.get\('\/assets\/qrcode\.js', .*res\.sendFile\(qrBrowserScript\)/);
for (const language of ['ru', 'en']) {
  const { config } = JSON.parse(fs.readFileSync(path.join(publicDir, 'locales', language + '.json')));
  assert(config.subLinkQr && config.subLinkQrHint && config.qrUnavailable);
}

const link = 'https://sub.example.test/sub/0123456789abcdef0123456789abcdef';
const replacement = link.replace('0123456789abcdef0123456789abcdef', 'fedcba9876543210fedcba9876543210');
const node = () => {
  const classes = new Set(['hidden']);
  return { classList: { add: value => classes.add(value), remove: value => classes.delete(value),
    contains: value => classes.has(value) }, removeAttribute(name) { delete this[name]; } };
};

const nodes = Object.fromEntries(['sub-link-box', 'sub-qr-image', 'sub-qr-container',
  'qr-container', 'protocol-qr-image', 'config-modal'].map(name => [name, node()]));
const buttons = [{}, {}, {}];
const requests = [];
const copied = [];
const alerts = [];
const state = { selectedUserId: 'fixture' };
let respond = async method => ({ link: method === 'POST' ? replacement : link });
let confirmation = true;
const context = vm.createContext({ el: name => nodes[name], state, URL,
  t: key => key, toast: (message, type) => alerts.push({ message, type }),
  copyWithFeedback: value => { copied.push(value); return true; },
  confirm: () => confirmation,
  document: { querySelectorAll: () => buttons },
  api: (method, endpoint) => { requests.push([method, endpoint]); return respond(method); },
});
// Load the same unbundled UMD source the browser receives.
vm.runInContext(fs.readFileSync(require.resolve('qrcode-generator', { paths: [panel] }), 'utf8'), context);
function functionBlock(start, end) {
  return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
}
vm.runInContext([
  functionBlock('function qrImageSource(', 'async function downloadMieruConfig('),
  functionBlock('let activeSubscriptionRequest;', '// SERVER SETTINGS'),
  functionBlock('function closeConfigModal()', 'function downloadNaiveLink()'),
].join('\n'), context);

async function run() {
  await context.downloadSubLink('qr');
  assert.deepEqual(requests, [['GET', '/api/users/fixture/sub-link']]);
  assert.equal(copied.length, 0);
  assert.equal(nodes['sub-link-box'].textContent, link);
  const oldQr = nodes['sub-qr-image'].src;
  assert.match(oldQr, /^data:image\/gif;base64,/);
  assert(!nodes['sub-qr-container'].classList.contains('hidden'));
  if (process.argv[2]) fs.writeFileSync(process.argv[2], Buffer.from(oldQr.split(',')[1], 'base64'));

  context.generateQR('naive+https://user:fixture@example.test');
  assert.equal(nodes['sub-qr-image'].src, oldQr, 'a protocol QR uses a separate widget');
  assert.match(nodes['protocol-qr-image'].src, /^data:image\/gif;base64,/);
  await context.downloadSubLink();
  assert.deepEqual(copied, [link]);

  confirmation = false;
  await context.downloadSubLink('rotate');
  assert.equal(requests.length, 2);
  confirmation = true;
  await context.downloadSubLink('rotate');
  assert.deepEqual(requests.at(-1), ['POST', '/api/users/fixture/sub-link/rotate']);
  assert.equal(nodes['sub-link-box'].textContent, replacement);
  assert.notEqual(nodes['sub-qr-image'].src, oldQr);
  assert.equal(copied.at(-1), replacement);

  let finishRequest;
  respond = () => new Promise(resolve => { finishRequest = resolve; });
  const slow = context.downloadSubLink('qr');
  assert(buttons.every(button => button.disabled));
  await context.downloadSubLink('rotate');
  assert.equal(requests.length, 4);
  context.closeConfigModal();
  state.selectedUserId = 'different-user';
  assert(buttons.every(button => !button.disabled));
  finishRequest({ link });
  await slow;
  assert.equal(nodes['sub-link-box'].textContent, '');
  assert.equal(nodes['sub-qr-image'].src, undefined);
  assert(nodes['sub-qr-container'].classList.contains('hidden'));

  respond = async () => ({ link });
  context.qrcode = undefined;
  await context.downloadSubLink('qr');
  assert.equal(nodes['sub-link-box'].textContent, link);
  assert(nodes['sub-qr-container'].classList.contains('hidden'));
  assert.equal(alerts.at(-1).message, 'config.qrUnavailable');
  await context.downloadSubLink('karing');
  const karing = new URL(copied.at(-1));
  assert.equal(karing.pathname, new URL(link).pathname);
  assert.equal(karing.searchParams.get('client'), 'karing');
  assert.equal(karing.searchParams.get('mieruPorts'), 'all');
  console.log('Subscription QR uses the current URL and keeps copy, rotation and modal lifecycles independent');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
