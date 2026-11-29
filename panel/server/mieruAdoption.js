'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

function normalize(snapshot) {
  const users = snapshot.users.map(user => {
    const { password, ...fields } = user;
    const hashedPassword = password
      ? crypto.createHash('sha256').update(password).update('\0').update(user.name).digest('hex')
      : fields.hashedPassword;
    return { ...fields, hashedPassword, allowPrivateIP: user.allowPrivateIP === true,
      allowLoopbackIP: user.allowLoopbackIP === true };
  });
  users.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { ...snapshot, users };
}

function equivalentMitaConfig(left, right) {
  return isDeepStrictEqual(normalize(left), normalize(right));
}

function adoptedMitaState(db) {
  if (!db) return null;
  const read = db.prepare('SELECT value FROM panel_settings WHERE key = ?');
  const row = read.get('mita_adopted_base');
  if (!row) return null;
  return { base: JSON.parse(row.value), active: read.get('mita_adopted_active')?.value === '1' };
}

function mitaWriteVerb(output) {
  const version = output.trim().match(/^v?(3)\.(\d+)\.(\d+)$/);
  if (!version || Number(version[2]) < 34) throw new Error('Unsupported Mita version for migration');
  return Number(version[2]) >= 38 ? 'replace' : 'apply';
}

module.exports = { adoptedMitaState, equivalentMitaConfig, mitaWriteVerb };
