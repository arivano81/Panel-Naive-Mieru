'use strict';

function measuredUsageMB(user) {
  if (!user) return 0;
  const nonVless = Math.max(0, Number(user.usedMB) || 0);
  const vlessBytes = Math.max(0, Number(user.vlessUploadBytes) || 0) +
    Math.max(0, Number(user.vlessDownloadBytes) || 0);
  return nonVless + vlessBytes / 1048576;
}

function userAccessState(user, now = Date.now()) {
  if (!user) return { active: false, reason: 'missing' };
  if (user.expiry) {
    const expiry = Date.parse(user.expiry);
    if (!Number.isFinite(expiry) || expiry <= now) return { active: false, reason: 'expired' };
  }
  const quotaMB = Math.max(0, Number(user.quotaMB) || 0);
  if (quotaMB > 0 && measuredUsageMB(user) >= quotaMB)
    return { active: false, reason: 'quota' };
  return { active: true, reason: null };
}

function userAccessActive(user, now = Date.now()) {
  return userAccessState(user, now).active;
}

module.exports = { measuredUsageMB, userAccessState, userAccessActive };
