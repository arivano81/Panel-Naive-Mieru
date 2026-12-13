'use strict';

const VLESS_PROFILES = ['reality', 'xhttp'];
const PROFILE_ID_RE = /^vf-[0-9a-f]{12}$/;
const MAX_NAMED_VLESS_PROFILES = 16;

function validateVlessProfiles(value) {
  if (value === null) return null;
  if (value && !Array.isArray(value) && typeof value === 'object') {
    const { profiles } = value;
    if (Object.keys(value).length !== 1 || !Array.isArray(profiles) || !profiles.length ||
        profiles.length > MAX_NAMED_VLESS_PROFILES + VLESS_PROFILES.length ||
        new Set(profiles).size !== profiles.length ||
        profiles.some(id => typeof id !== 'string' || (!VLESS_PROFILES.includes(id) && !PROFILE_ID_RE.test(id))))
      throw new Error('Choose at least one valid VLESS profile');
    return { profiles: [...profiles].sort() };
  }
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

function allowsVlessProfile(user, transport, id = transport) {
  const selection = readVlessProfiles(user.vlessProfiles);
  if (selection?.profiles) return selection.profiles.includes(id);
  return (selection ?? VLESS_PROFILES).includes(transport);
}

module.exports = { VLESS_PROFILES, PROFILE_ID_RE, MAX_NAMED_VLESS_PROFILES,
  validateVlessProfiles, readVlessProfiles, allowsVlessProfile };
