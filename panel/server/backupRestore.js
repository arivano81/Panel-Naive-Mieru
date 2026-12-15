'use strict';

const { runConfigMigrations } = require('./configMigrations');
const { readVlessProfiles } = require('./vlessProfiles');
const { isIP } = require('node:net');
const { hasPublicVpnHost } = require('./publicEndpoints');
const { normalizeMieruBindings } = require('./mieruBindings');

const BACKUP_FORMAT = 'vertaflux-backup';
const LEGACY_BACKUP_FORMAT = 'rixxx-panel-backup';
const BACKUP_SCHEMA = 8;
const NETWORK_KEYS = ['domain', 'serverIp', 'naivePort', 'mieruPortStart', 'mieruPortEnd', 'hy2Port'];
const PATH_KEYS = ['dbPath', 'caddyBin', 'caddyFile', 'caddyConfigDir', 'fakeSiteDir', 'mitaStateFile'];
const BACKUP_DOMAIN_MODES = ['backup', 'current', 'move'];

function validateBackup(backup) {
  if (!backup || typeof backup !== 'object') throw new Error('No backup payload provided');
  if (![BACKUP_FORMAT, LEGACY_BACKUP_FORMAT].includes(backup.format))
    throw new Error('Not a panel backup file (bad format tag)');
  if (!Number.isInteger(backup.schema) || backup.schema < 1 || backup.schema > BACKUP_SCHEMA)
    throw new Error(`Unsupported backup schema (${backup.schema}); supported up to ${BACKUP_SCHEMA}`);
  if (!backup.config || typeof backup.config !== 'object' || Array.isArray(backup.config))
    throw new Error('Backup is missing its config section');
  if (Object.hasOwn(backup.config, 'mieruPortBindings')) {
    if (backup.schema < 8) throw new Error('Unsupported backup schema for explicit Mieru bindings');
    normalizeMieruBindings(backup.config.mieruPortBindings);
  }
  if (!Array.isArray(backup.users)) throw new Error('Backup is missing its users list');
  for (const user of backup.users) {
    if (!user || typeof user !== 'object' || !user.id || !user.username || !user.passHash)
      throw new Error('Backup contains a malformed user record (need id, username, passHash)');
    if (user.mieruHashedPassword != null &&
        (typeof user.mieruHashedPassword !== 'string' || !/^[0-9a-f]{64}$/i.test(user.mieruHashedPassword)))
      throw new Error('Backup contains an invalid Mieru credential');
    if (user.vlessProfiles != null) {
      const selection = readVlessProfiles(user.vlessProfiles);
      if (!selection?.length && !(backup.schema >= 7 && selection?.profiles?.length))
        throw new Error('Backup contains an invalid VLESS profile selection');
    }
  }
}

function mergeBackupConfig(current, backupConfig, domainMode) {
  const incoming = JSON.parse(JSON.stringify(backupConfig));
  if (domainMode === 'current') {
    for (const key of NETWORK_KEYS) if (current[key] !== undefined) incoming[key] = current[key];
    if (Object.hasOwn(current, 'mieruPortBindings')) incoming.mieruPortBindings = normalizeMieruBindings(current.mieruPortBindings);
    else delete incoming.mieruPortBindings;
    incoming.udpEnabled = !!current.udpEnabled;
  }
  if (domainMode === 'move') {
    const ip = String(current.serverIp || '').trim();
    if (!isIP(ip) || !hasPublicVpnHost(ip))
      throw Object.assign(new Error('The destination server needs a configured IP address'), { code: 'MOVE_NOT_READY' });
    incoming.serverIp = ip;
    incoming.panelHost = '127.0.0.1';
    incoming.panelPort = current.panelPort || 3000;
    incoming.exposePanel = false;
  }
  incoming.version = current.version || incoming.version;
  for (const key of PATH_KEYS) if (current[key] !== undefined) incoming[key] = current[key];
  return runConfigMigrations(incoming, { logger: { log() {} } }).config;
}

function normalizeBackupUser(user, now = new Date().toISOString()) {
  return {
    id: user.id, email: user.email || null, username: user.username,
    passHash: user.passHash, password: user.password || '',
    expiry: user.expiry || null, protocols: user.protocols || '["naive","mieru"]',
    quotaMB: user.quotaMB || 0, usedMB: user.usedMB || 0,
    createdAt: user.createdAt || now, updatedAt: now, lastSeen: user.lastSeen || null,
    sub_token: user.sub_token || null, bonus_links: user.bonus_links || null,
    vless_uuid: user.vless_uuid || null,
    ...(Object.hasOwn(user, 'vlessProfiles') ? { vlessProfiles: user.vlessProfiles === null ? null : JSON.stringify(readVlessProfiles(user.vlessProfiles)) } : {}),
    vlessUploadBytes: user.vlessUploadBytes || 0,
    vlessDownloadBytes: user.vlessDownloadBytes || 0,
    vlessLastUploadBytes: user.vlessLastUploadBytes || 0,
    vlessLastDownloadBytes: user.vlessLastDownloadBytes || 0,
    hy2Traffic: typeof user.hy2Traffic === 'string' ? user.hy2Traffic : null,
    mieruAllowLoopbackIP: user.mieruAllowLoopbackIP ? 1 : 0,
    mieruAllowPrivateIP: user.mieruAllowPrivateIP ? 1 : 0,
    mieruHashedPassword: user.mieruHashedPassword ?? null,
  };
}

function reviewMoveAccounts(incoming, current) {
  const identityFields = ['id', 'username', 'email', 'sub_token', 'vless_uuid'];
  const existingById = new Map(current.map(user => [user.id, user]));
  const fieldOwners = new Map(identityFields.map(field => [field, new Map()]));
  for (const user of current) {
    for (const [field, owners] of fieldOwners) {
      const value = user[field];
      if (value) owners.set(value, owners.has(value) ? null : user.id);
    }
  }
  const importedIds = new Set();
  const conflicts = new Set();
  for (const user of incoming) {
    if (importedIds.has(user.id)) conflicts.add('id');
    importedIds.add(user.id);
    const existing = existingById.get(user.id);
    if (existing) {
      for (const field of identityFields.slice(1)) {
        if ((existing[field] || null) !== (user[field] || null)) conflicts.add(field);
      }
      const passwordField = existing.password && user.password ? 'password' : 'passHash';
      if (existing[passwordField] !== user[passwordField]) conflicts.add('password');
      if ((existing.mieruHashedPassword || null) !== (user.mieruHashedPassword || null))
        conflicts.add('mieruCredential');
    }
    for (const [field, owners] of fieldOwners) {
      const value = user[field];
      if (!value) continue;
      if (owners.has(value) && owners.get(value) !== user.id) conflicts.add(field);
      else owners.set(value, user.id);
    }
  }
  if (current.some(user => !importedIds.has(user.id))) conflicts.add('destinationOnly');
  if (conflicts.size) {
    throw Object.assign(new Error('Destination accounts conflict with the backup. Resolve the conflicts before moving.'), {
      code: 'MOVE_ACCOUNT_CONFLICT', fields: [...conflicts].sort(),
    });
  }
  const existing = incoming.filter(user => existingById.has(user.id)).length;
  return { existing, new: incoming.length - existing };
}

function restoreBackupState({
  backup, domainMode, currentConfig, setConfig, saveConfig, upsertUser,
  applyAllConfigs, validateIncoming = () => {}, transaction = fn => fn(), now,
}) {
  validateBackup(backup);
  const previous = currentConfig;
  const incoming = mergeBackupConfig(currentConfig, backup.config, domainMode);
  validateIncoming(incoming);
  let apply;
  try {
    transaction(() => {
      setConfig(incoming);
      saveConfig();
      for (const user of backup.users) upsertUser(normalizeBackupUser(user, now));
      apply = applyAllConfigs();
      if (!apply || !apply.servicesReloaded) {
        const details = [apply && apply.caddyError, apply && apply.mitaError, apply && apply.hy2Error, apply && apply.xrayError]
          .filter(Boolean).join('; ');
        throw new Error('restored services failed health checks' + (details ? `: ${details}` : ''));
      }
    });
  } catch (error) {
    setConfig(previous);
    let configRestored = false;
    try { saveConfig(); configRestored = true; }
    catch (configError) { error.configRecoveryError = configError.message; }
    let recovery;
    try { recovery = configRestored ? applyAllConfigs() : { servicesReloaded: false }; }
    catch (recoveryError) {
      recovery = { servicesReloaded: false, error: recoveryError.message };
    }
    error.recoverySucceeded = !!(recovery && recovery.servicesReloaded);
    throw error;
  }
  return { config: incoming, restoredUsers: backup.users.length, apply };
}

module.exports = {
  BACKUP_FORMAT, LEGACY_BACKUP_FORMAT, BACKUP_SCHEMA, BACKUP_DOMAIN_MODES, NETWORK_KEYS, PATH_KEYS,
  validateBackup, mergeBackupConfig, normalizeBackupUser, reviewMoveAccounts, restoreBackupState,
};
