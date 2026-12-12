'use strict';

const { userAccessActive } = require('./userAccess');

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

module.exports = { buildMitaUsers };
