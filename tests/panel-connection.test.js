'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../panel/public/app.js'), 'utf8');
const source = app.slice(app.indexOf('let panelAvailability'), app.indexOf('// HTTP HELPER'));
const labels = { 'ws-dot': { parentElement: {} }, 'panel-connection-label': {} };
const sockets = [];
const timeouts = new Map(), intervals = new Map();
let id = 0;
let now = 100000;
let reply = async () => Response.json({ authenticated: true });
const state = { authenticated: true, currentPage: 'users', ws: null };
const ctx = vm.createContext({ state, AbortSignal, Date: { now: () => now }, BASE_PATH: '/admin',
  document: { hidden: false, addEventListener() {}, removeEventListener() {} },
  location: { protocol: 'https:', host: 'panel.example.test' }, apiUrl: p => p,
  fetch: async endpoint => { assert.equal(endpoint, '/api/me'); return reply(); },
  el: name => labels[name], t: key => key.split('.').at(-1),
  setTimeout: fn => { timeouts.set(++id, fn); return id; }, clearTimeout: i => timeouts.delete(i),
  setInterval: fn => { intervals.set(++id, fn); return id; }, clearInterval: i => intervals.delete(i),
  redirectToLogin() { state.authenticated = false; ctx.stopPanelConnection(); },
  WebSocket: class {
    constructor(url) { assert.equal(url, 'wss://panel.example.test/admin/ws'); sockets.push(this); }
    close() { this.onclose?.(); }
    metrics() { this.onmessage({ data: JSON.stringify({ type: 'metrics', naive: false, mieru: true }) }); }
  },
});
vm.runInContext(source, ctx);
const label = () => labels['panel-connection-label'].textContent;
const flush = () => new Promise(resolve => setImmediate(resolve));

(async () => {
  ctx.startPanelConnection();
  await flush();
  assert.equal(label(), 'metricsReconnecting');
  sockets[0].metrics();
  assert.equal(label(), 'online', 'a stopped VPN does not mark the panel offline');
  sockets[0].close();
  await flush();
  assert.equal(label(), 'metricsReconnecting', 'healthy HTTP survives loss of WebSocket');
  assert.match(labels['ws-dot'].className, /pending/);
  assert.equal(timeouts.size, 1);
  [...timeouts.values()][0]();
  sockets[0].metrics();
  assert.equal(label(), 'metricsReconnecting', 'discard packets from an old socket');
  sockets[1].metrics();
  assert.equal(label(), 'online');
  reply = async () => { throw new Error('backend stopped'); };
  await ctx.probePanelConnection();
  assert.equal(label(), 'checking');
  await ctx.probePanelConnection();
  assert.equal(label(), 'unreachable');
  reply = async () => new Response('', { status: 503 });
  await ctx.probePanelConnection();
  assert.equal(label(), 'serverError');
  reply = async () => new Response('', { status: 403 });
  await ctx.probePanelConnection();
  assert.equal(label(), 'accessDenied');
  reply = async () => Response.json({ authenticated: true });
  await ctx.probePanelConnection();
  assert.equal(label(), 'online');
  now += 21000;
  [...intervals.values()][0]();
  await flush();
  assert.equal(label(), 'metricsReconnecting', 'silent metrics socket is reset after its deadline');
  reply = async () => new Response('', { status: 401 });
  await ctx.probePanelConnection();
  assert.equal(state.authenticated, false);
  assert.equal(intervals.size, 0);
  assert.equal(timeouts.size, 0);
  console.log('Panel indicator distinguishes metrics, HTTP failures, recovery, and expired sessions');
})().catch(error => { console.error(error); process.exitCode = 1; });
