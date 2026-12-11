'use strict';

const assert = require('node:assert/strict');
const { authenticateHy2, hy2AuthMode, hy2AuthToken, hy2ClientId, hy2Username, hy2StatsAccess } = require('../panel/server/hy2Auth');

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
console.log('Hysteria2 auth preserves issued credentials and invalidates obsolete client IDs');
