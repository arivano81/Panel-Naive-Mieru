'use strict';

const { runConfigMigrations } = require('./configMigrations');
const { readVlessProfiles } = require('./vlessProfiles');
const { isIP } = require('node:net');
const { hasPublicVpnHost, dedicatedSubscriptionHost, subscriptionTlsSettings, vpnTlsSettings, dnsHost } = require('./publicEndpoints');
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
  subscriptionTlsSettings(backup.config.subTlsMode, backup.config.subTlsEmail);
  vpnTlsSettings(backup.config.vpnTlsMode, backup.config.vpnTlsEmail);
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
  // Older backups have no subscription policy. Keep the configured policy when
  // restoring one for the same dedicated host.
  const currentSubHost = dedicatedSubscriptionHost(current);
  if (!Object.hasOwn(incoming, 'subTlsMode') && Object.hasOwn(current, 'subTlsMode') &&
      currentSubHost && currentSubHost === dedicatedSubscriptionHost(incoming)) {
    Object.assign(incoming, subscriptionTlsSettings(current.subTlsMode, current.subTlsEmail));
  }
  const currentVpnHost = dnsHost(current.domain);
  if (!Object.hasOwn(incoming, 'vpnTlsMode') && Object.hasOwn(current, 'vpnTlsMode') &&
      currentVpnHost && currentVpnHost === dnsHost(incoming.domain)) {
    Object.assign(incoming, vpnTlsSettings(current.vpnTlsMode, current.vpnTlsEmail));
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
  validateBackup, mergeBackupConfig, normalizeBackupUser, restoreBackupState,
};
