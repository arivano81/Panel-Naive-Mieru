'use strict';

const { userAccessActive } = require('./userAccess');
const { isDeepStrictEqual } = require('node:util');

function buildMitaUsers(users) {
  return users.filter(user => userAccessActive(user)).filter(user => {
    try { return JSON.parse(user.protocols || '["naive","mieru"]').includes('mieru'); }
    catch { return true; }
  }).map(user => ({
    name: user.username,
    ...(user.mieruHashedPassword ? { password: '', hashedPassword: user.mieruHashedPassword }
      : { password: user.password || '' }),
    allowLoopbackIP: !!user.mieruAllowLoopbackIP,
    allowPrivateIP: !!user.mieruAllowPrivateIP,
  }));
}

function mitaLocalAccessChanged(before, after) {
  const permissions = users => (users || []).filter(user => user.allowLoopbackIP || user.allowPrivateIP)
    .map(user => [user.name, !!user.allowLoopbackIP, !!user.allowPrivateIP]).sort();
  return !isDeepStrictEqual(permissions(before), permissions(after));
}

module.exports = { buildMitaUsers, mitaLocalAccessChanged };
