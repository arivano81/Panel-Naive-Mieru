'use strict';

const VLESS_PROFILES = ['reality', 'xhttp'];

function validateVlessProfiles(value) {
  if (value === null) return null;
  if (!Array.isArray(value) || !value.length ||
      value.some(profile => !VLESS_PROFILES.includes(profile)) || new Set(value).size !== value.length)
    throw new Error('Choose at least one VLESS profile: REALITY or XHTTP');
  return VLESS_PROFILES.filter(profile => value.includes(profile));
}

function readVlessProfiles(value) {
  if (value == null) return null;
  try { return validateVlessProfiles(typeof value === 'string' ? JSON.parse(value) : value) || []; }
  catch { return []; }
}

function allowsVlessProfile(user, profile) {
  return (readVlessProfiles(user.vlessProfiles) ?? VLESS_PROFILES).includes(profile);
}

module.exports = { validateVlessProfiles, readVlessProfiles, allowsVlessProfile };
