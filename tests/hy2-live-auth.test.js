'use strict';

const assert = require('node:assert/strict');
const { authenticateHy2, hy2AuthMode, hy2AuthToken, hy2ClientId, hy2Username, hy2StatsAccess, readHy2OnlineClients } = require('../panel/server/hy2Auth');

const token = hy2AuthToken('test-secret-with-more-than-thirty-two-characters');
const user = { id: 'alice-id', username: 'Alice.example', password: 'a:password' };
const lookup = name => name === user.username ? user : null;
const login = (value, allowed = true) => authenticateHy2(value, token, lookup, () => allowed);
const initial = login('Alice.example:a:password');
assert.equal(initial.ok, true);
assert.equal(initial.id, hy2ClientId(user, token));
assert.equal(hy2Username(initial.id), user.username);
assert.equal(hy2Username('old-user'), 'old-user');
assert.deepEqual(login('Alice.example:a:password', false), { ok: false });
assert.deepEqual(login('Alice.example:wrong'), { ok: false });
assert.deepEqual(login('Alice.example'), { ok: false });
user.password = 'replacement';
assert.notEqual(login('Alice.example:replacement').id, initial.id);
assert.deepEqual(login('Alice.example:a:password'), { ok: false });
assert.equal(hy2AuthMode('auth:\n  type: userpass\n').type, 'userpass');
assert.equal(hy2AuthMode('auth:\n  type: http\n  http:\n    url: "http://example.test/auth"\n').url, undefined);
const managed = `http://127.0.0.1:3000/_vertaflux/hy2/${token}`;
assert.equal(hy2AuthMode(`auth:\n  type: http\n  http:\n    url: "${managed}"\ntrafficStats:\n  listen: 127.0.0.1:9999\n`).url, managed);
assert.equal(hy2StatsAccess('trafficStats:\n  listen: 0.0.0.0:9999\n  secret: test\n'), null);
assert.equal(hy2StatsAccess('trafficStats:\n  listen: 127.0.0.1:9999\n  secret: test\n').secret, 'test');
async function checkOnlineClients() {
  const config = ['auth:', '  type: http', '  http:', '    url: "' + managed + '"',
    'trafficStats:', '  listen: 127.0.0.1:9999', '  secret: stats-fixture'].join('\n');
  const active = hy2ClientId(user, token);
  const reply = (data, ok = true) => async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:9999/online');
    assert.equal(options.headers.Authorization, 'stats-fixture');
    assert.equal(options.redirect, 'error');
    assert(options.signal instanceof AbortSignal);
    return { ok, json: async () => data };
  };
  assert.equal(await readHy2OnlineClients(config, user, token, reply({ [active]: 2, [initial.id]: 1 })), 2);
  assert.equal(await readHy2OnlineClients(config, user, token, reply({ [initial.id]: 3 })), 0);
  assert.equal(await readHy2OnlineClients(config, user, token, reply({ [active]: -1 })), null);
  assert.equal(await readHy2OnlineClients(config, user, token, reply([])), null);
  assert.equal(await readHy2OnlineClients(config, user, token, reply({}, false)), null);
  assert.equal(await readHy2OnlineClients(config, user, token, async () => { throw new Error('offline'); }), null);
  let requests = 0;
  const neverFetch = async () => { requests++; return { ok: false }; };
  assert.equal(await readHy2OnlineClients(config.replace('127.0.0.1:9999', '0.0.0.0:9999'), user, token, neverFetch), null);
  assert.equal(await readHy2OnlineClients(config.replace('secret: stats-fixture', 'secret: '), user, token, neverFetch), null);
  assert.equal(await readHy2OnlineClients(config, user, 'wrong-token', neverFetch), null);
  assert.equal(requests, 0);
}

checkOnlineClients().then(() => console.log('Hysteria2 auth and client count checks passed')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
