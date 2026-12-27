/**
 * VertaFlux — Universal Proxy Control backend
 * Node.js 20 LTS + Express + better-sqlite3 + WebSocket + node-cron
 *
 * v1.2.3: Migrated from standalone naive binary to caddy-forwardproxy-naive.
 *   buildCaddyfile(cfg, users) — rebuilds /etc/caddy-naive/Caddyfile atomically
 *   reloadCaddy()              — systemctl reload caddy-naive (graceful, zero downtime)
 *   applyAllConfigs()          — rebuilds Caddyfile + applies Mita config in one call
 *   /api/services/rebuild-all  — endpoint used by update.sh --repair
 *
 * v1.2.5 hotfixes:
 *   Bug 44: buildCaddyfile() skips users without plaintext password (logs warning)
 *   Bug 50: reloadCaddy() uses only systemctl reload — pgrep fallback removed
 *   Bug 51: buildMitaStateFile() uses safe defaults for mieruPortStart/End
 *   Bug 52: /api/settings/naive-port verifies caddy-naive is active after restart
 *   Bug 53: saveConfig() performs atomic write via .new tmp file then rename
 *
 * Bug 5:  Sing-Box outbound uses `transport` field (not `protocol`)
 * Bug 7:  UFW single-port vs range helper (ufwMieruRule)
 * Bug 12: server_ports array in Mieru Sing-Box config
 * Bug 13: version synced via scripts/sync-version.sh
 */
'use strict';

const express        = require('express');
const session        = require('express-session');
const helmet         = require('helmet');
const morgan         = require('morgan');
const rateLimit      = require('express-rate-limit');
const { newCsrfToken, csrfProtection } = require('./csrf');
const { configurePanelProxy, loadSessionSecret } = require('./panelProxy');
const { readVpnUnitStates, buildVpnServiceStatus } = require('./vpnServiceStatus');
const { generateSecret, verifyTotp, otpauthUrl } = require('./totp');
const bcrypt         = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const cron           = require('node-cron');
const http           = require('http');
const { WebSocketServer } = require('ws');
const fs             = require('fs');
const path           = require('path');
const { execSync, execFileSync, execFile } = require('child_process');
const execFileAsync = require('node:util').promisify(execFile);
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const si             = require('systeminformation');
const crypto         = require('crypto');   // Bug 100: module-level require so generateSafePassword() has a real Node crypto (not Web-Crypto globalThis.crypto, which lacks randomInt)
const os             = require('os');
const { readPanelVersion: resolvePanelVersion } = require('./version');
const { createUpdateChecker } = require('./updateCheck');
const { createUpdateInventory, readInstalledXray, readInstalledCaddy, additionalUpdateKinds,
  readAdditionalInstalled } = require('./updateInventory');
const { createPanelUpdater } = require('./panelUpdate');
const { maintenanceProtection } = require('./maintenance');
const { writeUserExport, XLSX_TYPE } = require('./userExport');
const { UPLOAD_LIMIT, ImportError, readImport, inspectImport, commitImportRows, publicRow,
  writeImportTemplate, writeImportReport } = require('./userImport');
const { createOperationBackup, operationBackupMiddleware } = require('./operationBackup');
const { createCascadeMonitor, monitorSettings } = require('./cascadeMonitor');
const { checkDnsTls, diagnosticTargets } = require('./networkDiagnostics');
const { readAcmeDiagnostics } = require('./acmeDiagnostics');
const { renewManagedTls } = require('./tlsRenewal');
const { inspectCaddyDisks, issueManagedTls } = require('./caddyCertificates');
const { inspectHy2Tls, planHy2DomainChange } = require('./hy2Tls');
const { buildUserConnectionDiagnostics, selectedProtocols } = require('./connectionDiagnostics');
const { applyFileTransaction } = require('./fileTransaction');
const { applyMultiFileTransaction } = require('./multiFileTransaction');
const { runDatabaseMigrations } = require('./databaseMigrations');
const { runConfigMigrations } = require('./configMigrations');
const { BACKUP_FORMAT, BACKUP_SCHEMA, BACKUP_DOMAIN_MODES, validateBackup, restoreBackupState } = require('./backupRestore');
const { measuredUsageMB, userAccessState, userAccessActive } = require('./userAccess');
const { adoptedMitaState, equivalentMitaConfig, mitaWriteVerb } = require('./mieruAdoption');
const { normalizeMieruBindings, mieruBindings, compactMieruBindings, bindingPorts,
  bindingIncludes, clientMieruBinding, buildNativeMieruConfig, summarizeMieruPorts, mitaSocketInventory,
  karingMieruEndpoints, configuredMieruBindings } = require('./mieruBindings');
const { buildMitaUsers, mitaLocalAccessChanged } = require('./mieruUsers');
const { ENCRYPTED_BACKUP_FORMAT, LEGACY_ENCRYPTED_BACKUP_FORMAT, encryptBackup, decryptBackup } = require('./backupCrypto');
const { buildXrayRealityConfig, buildVlessRealityLink, buildVlessXhttpLink,
  buildManagedXhttpRoutes, readNamedVlessProfiles, normalizeXhttpSettings,
  validateXrayConfigFile, normalizeXrayLogLevel, realityKeyMatches } = require('./xrayConfig');
const { normalizeXrayTuning, recommendXrayTuning } = require('./xrayTuning');
const { VLESS_PROFILES, validateVlessProfiles, readVlessProfiles, allowsVlessProfile } = require('./vlessProfiles');
const { endpointChanges, hasPublicVpnHost } = require('./publicEndpoints');
const { adoptSubscriptionTls, adoptVpnTls, renderSubscriptionTls, renderVpnTls } = require('./subscriptionTls');
const { normalizeHy2Tuning, recommendHy2Tuning, spliceHy2Tuning } = require('./hy2Tuning');
const { HY2_AUTH_PATH, equalHy2Secret, hy2AuthToken, hy2AuthMode, hy2StatsAccess,
  hy2ClientId, authenticateHy2, readHy2OnlineClients } = require('./hy2Auth');
const { accumulateHy2Traffic, collectHy2Sample } = require('./hy2Traffic');
const { normalizeMieruTuning, recommendMieruTuning } = require('./mieruTuning');
const { normalizeCaddyTuning, recommendCaddyTuning, renderCaddyTuning } = require('./caddyTuning');
const { settingsDiff } = require('./tuningHistory');
const { parseXrayStats, accumulateXrayStats } = require('./xrayStats');
const { createOpenFluxService } = require('./openfluxService');
const { registerOpenFluxRoutes } = require('./openfluxRoutes');
const { redactLogText, installConsoleRedaction } = require('./logRedaction');
const { commandLogError, unitLogError, readUnitLog, formatCaddyAccessLog } = require('./serviceLogs');

// Treat every runtime message as potentially tainted by a client URL or an
// external command. This is installed before configuration/database startup so
// even early failures cannot print credentials, subscription tokens or UUIDs.
const LOG_PANEL = '/var/log/panel-naive-mieru.log';
function writePanelLog(line) {
  try { fs.appendFileSync(LOG_PANEL, redactLogText(line), { mode: 0o640 }); } catch {}
}
installConsoleRedaction(console, writePanelLog);

// ── Paths ─────────────────────────────────────────────────────────────────────
const PANEL_CONFIG    = '/etc/vertaflux/config.json';
const DB_PATH         = '/var/lib/vertaflux/db.sqlite';
const MITA_STATE_FILE = '/var/lib/vertaflux/mita-state.json';
// Bug 143: canonical version source written by install.sh / update.sh from the
// repo's VERSION file. Read LIVE on each /api/status so the panel UI reflects
// the installed version immediately after `update.sh` — no manual edits, no
// process restart needed. Format: `panel_version=X.Y.Z`.
const VERSION_FILE    = '/etc/vertaflux/version';

// v1.2.3: Caddy-forwardproxy-naive paths (replaces standalone naive binary)
const CADDY_BIN         = '/usr/local/bin/caddy-naive';
const CADDY_CONFIG_DIR  = '/etc/caddy-naive';
const CADDY_FILE        = '/etc/caddy-naive/Caddyfile';
const FAKE_SITE_DIR     = '/var/www/fake-site';
const LOG_CADDY         = '/var/log/caddy-naive/access.log';
const caddyHandoverPending = () => fs.existsSync('/run/vertaflux-caddy-handover/switching');
const CADDY_HANDOVER_ACTIVE = 'A seamless Caddy update is in progress';
const XRAY_BIN          = '/usr/local/bin/xray';
const XRAY_CONFIG       = '/etc/xray/config.json';
const XRAY_INSTALL_SCRIPT = path.join(__dirname, '../scripts/install_xray.sh');
const XRAY_TARGET_SCRIPT = path.join(__dirname, '../scripts/reconfigure_xray_reality.sh');

// Legacy path kept for migration detection only
const LEGACY_NAIVE_BIN = '/usr/local/bin/naive';
const applySnapshot = !isMainThread && workerData?.type === 'apply-configs' ? workerData : null;

// ── Load system config ────────────────────────────────────────────────────────
let cfg = applySnapshot?.config || {};
let configLoadedFromDisk = false;
if (!applySnapshot) try {
  cfg = JSON.parse(fs.readFileSync(PANEL_CONFIG, 'utf8'));
  configLoadedFromDisk = true;
} catch {
  cfg = {
    domain: 'localhost', serverIp: '127.0.0.1',
    adminUser: 'admin',
    adminPassHash: bcrypt.hashSync('admin', 12),
    totpEnabled: false, totpSecret: '', totpLastCounter: -1,
    naivePort: 443, mieruPortStart: 2012, mieruPortEnd: 2022,
    // Hy2 (Hysteria2) — QUIC/UDP proxy. Default UDP/443 coexists with Naive on
    // TCP/443 (our Caddy runs `protocols h1 h2` → HTTP/3 off → UDP/443 free).
    // `stack.hy2` marks whether the operator has installed the Hy2 server.
    hy2Port: 443,
    stack: { naive: true, mieru: true, hy2: false },
    dbPath:        DB_PATH,
    caddyBin:      CADDY_BIN,
    caddyFile:     CADDY_FILE,
    caddyConfigDir: CADDY_CONFIG_DIR,
    fakeSiteDir:   FAKE_SITE_DIR,
    fakeSiteUrl:   'https://www.example.com',
    probeSecret:   '',
    probeMode:     'bare',   // Bug 81: 'off' | 'bare' | 'secret' (matches known-good ref)
    mitaStateFile: MITA_STATE_FILE,
    trafficPattern: 'NOOP', mtu: 1400, udpEnabled: false,
    // v1.8.7: optional dedicated subscription domain (e.g.
    // https://sub.example.com). Empty ⇒ subscription links use the panel domain.
    subBaseUrl: '',
    // v1.9.4: optional per-SERVER display flag/prefix (e.g. "🇷🇺" or "🇳🇱 RP").
    // Prepended to the DISPLAY NAME of every standard config (naive/mieru/hy2)
    // this server hands out, in both the base64 URI list and the sing-box JSON.
    // Empty ⇒ names are exactly as before. Bonus links are NOT touched — the
    // admin puts a flag straight into the bonus URI's #fragment if they want one.
    serverFlag: '',
    // v1.9.5: Federation (multi-panel link). Two independent roles, both optional:
    //
    //  • federationToken — THIS server's NODE token. When set, this server will
    //    answer POST /api/federation/fetch for a caller that presents this exact
    //    bearer token, returning the base64/URI configs of the user matching the
    //    requested email. Empty ⇒ the fetch endpoint stays 404 (feature off).
    //
    //  • federationNodes — the HUB list: OTHER servers this panel pulls from when
    //    building a user's /sub. Each entry: { id, name, url, token, enabled }.
    //    `url` is the other panel's base (e.g. https://panel2.example.com), `token`
    //    is THAT node's federationToken. Empty list ⇒ /sub behaves exactly as
    //    before (only local configs). Dead/unreachable nodes are silently skipped
    //    so a down peer never breaks a subscription.
    federationToken: '',
    federationNodes: [],
    // Cascade (relay): Naive uses Caddyfile upstream; Mieru uses Variant B
    // (redsocks+iptables+mieru-client) orchestrated by scripts/cascade_mieru.sh.
    cascadeEnabled: false, cascadeNaiveUpstream: '',
    cascadeMieru: { host: '', portStart: 2012, portEnd: 2022, user: '', pass: '', mtu: 1400 },
    cascadeMieruEgress: {},   // legacy (Variant A native egress) — kept for back-compat
    // FEATURE (egress): Cloudflare WARP as a server-wide egress mode. Exactly one
    // of three egress modes is active at any time: native IP / Mieru cascade /
    // WARP. WARP and cascade are MUTUALLY EXCLUSIVE (enabling one disables the
    // other). Orchestrated by scripts/warp_egress.sh (wgcf + wg-quick).
    warpEnabled: false,
    // BUG-162: boot-persistence is OFF by default. Only set true when the
    //   operator explicitly confirms autostart (protects against reboot lock-out).
    warpPersist: false,
    language: 'ru', version: '1.6.0', maintenanceMode: false
  };
}

// Ordered config migrations replace scattered runtime backfills. Persist only
// when a real config was loaded; never write the insecure emergency defaults.
const configMigration = !applySnapshot && runConfigMigrations(cfg);
const subscriptionTlsAdopted = configLoadedFromDisk &&
  adoptSubscriptionTls(cfg, cfg.caddyBin || CADDY_BIN, cfg.caddyFile || CADDY_FILE);
const vpnTlsAdopted = configLoadedFromDisk &&
  adoptVpnTls(cfg, cfg.caddyBin || CADDY_BIN, cfg.caddyFile || CADDY_FILE);
if (configLoadedFromDisk && (configMigration.changed || subscriptionTlsAdopted || vpnTlsAdopted)) {
  const tmp = PANEL_CONFIG + '.migration-new';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, PANEL_CONFIG);
  fs.chmodSync(PANEL_CONFIG, 0o600);
}

// Bug 143 (recurring): single source of truth for the displayed version.
// Precedence, read LIVE so the UI updates the moment update.sh runs:
//   1. /etc/vertaflux/version   (written by install.sh/update.sh from VERSION)
//   2. the VERSION file bundled next to the panel code (repo source of truth)
//   3. config.json's `version` field (synced by update.sh as a belt-and-braces)
//   4. hard fallback constant
// Returns a clean semver-ish string. Cheap (tiny file reads); fine per-request.
const VERSION_FALLBACK = '1.6.0';
function readPanelVersion() {
  return resolvePanelVersion({
    versionFile: VERSION_FILE,
    bundledVersionPaths: [path.join(__dirname, '..', '..', 'VERSION'),
                          path.join(__dirname, '..', 'VERSION')],
    cfg,
    fallback: VERSION_FALLBACK,
  });
}

// Resolved paths (prefer config values, fall back to constants)
const resolvedDb        = cfg.dbPath        || DB_PATH;
const resolvedMitaFile  = cfg.mitaStateFile || MITA_STATE_FILE;
const resolvedCaddyFile = cfg.caddyFile     || CADDY_FILE;
const resolvedCaddyBin  = cfg.caddyBin      || CADDY_BIN;
const resolvedCaddyCfgDir = cfg.caddyConfigDir || CADDY_CONFIG_DIR;
const resolvedFakeSiteDir = cfg.fakeSiteDir  || FAKE_SITE_DIR;
const openFluxService = createOpenFluxService();
const checkForPanelUpdate = createUpdateChecker();
const readUpdateInventory = createUpdateInventory();
const panelUpdater = createPanelUpdater();
const adminUpdatePaths = ['panel', 'xray', 'caddy', ...additionalUpdateKinds].map(kind => `/updates/${kind.toLowerCase()}`);
let activeAdminWrites = 0;
const ADMIN_AUDIT_LIMIT = 10000;

// ── SQLite (better-sqlite3) ───────────────────────────────────────────────────
let db = null;
if (applySnapshot?.operation && applySnapshot.persisted) {
  const Database = require('better-sqlite3');
  db = new Database(resolvedDb, { fileMustExist: true });
} else if (!applySnapshot) try {
  const Database = require('better-sqlite3');
  fs.mkdirSync(path.dirname(resolvedDb), { recursive: true });
  db = new Database(resolvedDb);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id        TEXT PRIMARY KEY,
      email     TEXT UNIQUE,
      username  TEXT NOT NULL UNIQUE,
      passHash  TEXT NOT NULL,
      password  TEXT NOT NULL DEFAULT '',
      expiry    TEXT,
      protocols TEXT DEFAULT '["naive","mieru"]',
      quotaMB   INTEGER DEFAULT 0,
      usedMB    REAL    DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      lastSeen  TEXT,
      sub_token TEXT,
      bonus_links TEXT,
      vless_uuid TEXT,
      vlessProfiles TEXT,
      vlessUploadBytes INTEGER DEFAULT 0,
      vlessDownloadBytes INTEGER DEFAULT 0,
      vlessLastUploadBytes INTEGER DEFAULT 0,
      vlessLastDownloadBytes INTEGER DEFAULT 0,
      mieruAllowLoopbackIP INTEGER NOT NULL DEFAULT 0,
      mieruAllowPrivateIP INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS traffic_snapshots (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      username   TEXT NOT NULL,
      uploadMB   REAL DEFAULT 0,
      downloadMB REAL DEFAULT 0,
      ts         TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS panel_settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  const migration = runDatabaseMigrations(db);
  if (migration.tokensBackfilled > 0)
    console.log(`[DB] back-filled sub_token for ${migration.tokensBackfilled} existing user(s)`);
} catch (err) {
  try { if (db) db.close(); } catch {}
  db = null;
  if (/newer than supported schema/.test(String(err && err.message))) throw err;
  console.error('[DB] SQLite unavailable:', err.message, '— using in-memory store');
}

// In-memory fallback
const memUsers = new Map((applySnapshot?.operation && !db ? applySnapshot.users : []).map(user => [user.id, user]));
const TUNING_HISTORY_LIMIT = 200;

function currentTuning(component) {
  if (component === 'xray') return normalizeXrayTuning(cfg.xrayTuning || {});
  if (component === 'hy2') return normalizeHy2Tuning(cfg.hy2Tuning || {});
  if (component === 'naive') return normalizeCaddyTuning(cfg.caddyTuning || {});
  if (component === 'mieru') return normalizeMieruTuning({ ...(cfg.mieruTuning || {}),
    mtu: cfg.mtu || 1400, transport: cfg.udpEnabled ? 'TCP_UDP' : 'TCP',
    trafficPattern: cfg.trafficPattern || 'NOOP' });
  throw new Error('unknown tuning component');
}

function normalizeTuning(component, input) {
  const value = { ...(input || {}), enabled: true };
  if (component === 'xray') return normalizeXrayTuning(value);
  if (component === 'hy2') return normalizeHy2Tuning(value);
  if (component === 'naive') return normalizeCaddyTuning(value);
  if (component === 'mieru') return normalizeMieruTuning(value);
  throw new Error('unknown tuning component');
}

function recordTuning(component, event, settings, diff, facts = {}) {
  if (!db) return;
  try {
    db.prepare(`INSERT INTO tuning_history (ts,component,event,settingsJson,diffJson,factsJson)
      VALUES (?,?,?,?,?,?)`).run(new Date().toISOString(), component, event,
        JSON.stringify(settings || {}), JSON.stringify(diff || []), JSON.stringify(facts || {}));
    db.prepare(`DELETE FROM tuning_history WHERE id NOT IN
      (SELECT id FROM tuning_history ORDER BY id DESC LIMIT ?)`).run(TUNING_HISTORY_LIMIT);
  } catch (error) { console.error('[TUNING] history write failed:', error.message); }
}

// ── User DB helpers ───────────────────────────────────────────────────────────
function getAllUsers() {
  if (applySnapshot && !applySnapshot.operation) return applySnapshot.users;
  if (db) return db.prepare('SELECT * FROM users ORDER BY createdAt DESC').all();
  return [...memUsers.values()];
}
function getUserByUsername(username) {
  if (db) return db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  return [...memUsers.values()].find(u => u.username === username);
}
function getUserById(id) {
  if (db) return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  return memUsers.get(id);
}
// v1.8.7: resolve the base URL for subscription links. Uses the optional
// `subBaseUrl` setting when the admin has configured a dedicated sub domain
// (e.g. https://sub.example.com); otherwise falls back to https://<panel domain>.
// Always returns a value WITHOUT a trailing slash.
function subBaseUrl() {
  let base = String(cfg.subBaseUrl || '').trim();
  if (!base) base = hasPublicVpnHost(cfg.domain) ? `https://${cfg.domain}` : '';
  if (!base) return '';
  // Normalize: ensure a scheme, strip trailing slashes.
  if (!/^https?:\/\//i.test(base)) base = 'https://' + base;
  return base.replace(/\/+$/, '');
}

function userSubscriptionLink(user, base = subBaseUrl()) {
  return base && user.sub_token ? `${base}/sub/${user.sub_token}` : null;
}

// Extract the bare host[:port] from subBaseUrl for the Caddy sub-domain block.
function subDomainHost() {
  const raw = String(cfg.subBaseUrl || '').trim();
  if (!raw) return '';
  const m = raw.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
  return m;
}

// v1.8.7: look up a user by their subscription token (public /sub/:token route).
function getUserBySubToken(token) {
  if (!token) return undefined;
  if (db) return db.prepare('SELECT * FROM users WHERE sub_token = ?').get(token);
  return [...memUsers.values()].find(u => u.sub_token === token);
}
// Bug 149: map a raw better-sqlite3 error to a safe, user-facing message +
// HTTP status. UNIQUE-constraint violations become friendly 409s; everything
// else stays a generic 500 with NO internal path/stacktrace leaked to the UI.
function describeDbError(e) {
  const msg = String(e && e.message || '');
  if (/UNIQUE constraint failed:\s*users\.email/i.test(msg))
    return { status: 409, error: 'Email already in use' };
  if (/UNIQUE constraint failed:\s*users\.username/i.test(msg))
    return { status: 409, error: 'Username already exists' };
  if (/UNIQUE constraint failed/i.test(msg))
    return { status: 409, error: 'A user with these details already exists' };
  return { status: 500, error: 'Could not save user (database error)' };
}

function upsertUser(u, restoreTraffic = false) {
  if (db) {
    // Bug 149: never persist an empty-string email — UNIQUE treats '' as a real
    // value and collides across email-less users. Always store NULL instead.
    const email = (u.email && String(u.email).trim()) ? String(u.email).trim() : null;
    db.prepare(`
      INSERT INTO users
        (id,email,username,passHash,password,expiry,protocols,quotaMB,usedMB,createdAt,updatedAt,lastSeen,sub_token,bonus_links,vless_uuid,vlessProfiles,vlessUploadBytes,vlessDownloadBytes,vlessLastUploadBytes,vlessLastDownloadBytes,mieruAllowLoopbackIP,mieruAllowPrivateIP,mieruHashedPassword,hy2Traffic)
      VALUES
        (@id,@email,@username,@passHash,@password,@expiry,@protocols,@quotaMB,@usedMB,@createdAt,@updatedAt,@lastSeen,@sub_token,@bonus_links,@vless_uuid,@vlessProfiles,@vlessUploadBytes,@vlessDownloadBytes,@vlessLastUploadBytes,@vlessLastDownloadBytes,@mieruAllowLoopbackIP,@mieruAllowPrivateIP,@mieruHashedPassword,@hy2Traffic)
      ON CONFLICT(id) DO UPDATE SET
        email=excluded.email, username=excluded.username,
        passHash=excluded.passHash, password=excluded.password,
        expiry=excluded.expiry, protocols=excluded.protocols,
        quotaMB=excluded.quotaMB,
        usedMB=CASE WHEN @restoreTraffic THEN excluded.usedMB ELSE MAX(COALESCE(users.usedMB,0), excluded.usedMB) END,
        updatedAt=excluded.updatedAt, lastSeen=excluded.lastSeen,
        sub_token=COALESCE(excluded.sub_token, users.sub_token),
        bonus_links=excluded.bonus_links,
        vless_uuid=COALESCE(excluded.vless_uuid, users.vless_uuid),
        vlessProfiles=CASE WHEN @hasVlessProfiles THEN excluded.vlessProfiles ELSE users.vlessProfiles END,
        vlessUploadBytes=excluded.vlessUploadBytes,
        vlessDownloadBytes=excluded.vlessDownloadBytes,
        vlessLastUploadBytes=excluded.vlessLastUploadBytes,
        vlessLastDownloadBytes=excluded.vlessLastDownloadBytes,
        mieruAllowLoopbackIP=excluded.mieruAllowLoopbackIP,
        mieruAllowPrivateIP=excluded.mieruAllowPrivateIP,
        mieruHashedPassword=excluded.mieruHashedPassword,
        hy2Traffic=COALESCE(excluded.hy2Traffic, users.hy2Traffic)
    `).run({ vlessUploadBytes: 0, vlessDownloadBytes: 0, vlessLastUploadBytes: 0,
             vlessLastDownloadBytes: 0, mieruAllowLoopbackIP: 0, mieruAllowPrivateIP: 0,
             ...u, email, password: u.password || '', bonus_links: u.bonus_links || null,
             mieruHashedPassword: u.mieruHashedPassword ?? null,
             hy2Traffic: restoreTraffic ? u.hy2Traffic ?? null : null,
             hasVlessProfiles: Number(u.vlessProfiles !== undefined),
             vlessProfiles: u.vlessProfiles ?? null,
             restoreTraffic: Number(restoreTraffic),
             sub_token: u.sub_token || crypto.randomBytes(16).toString('hex'),
             vless_uuid: u.vless_uuid || uuidv4() });
  } else {
    const previous = memUsers.get(u.id);
    memUsers.set(u.id, { ...u, vlessProfiles: u.vlessProfiles === undefined ? previous?.vlessProfiles : u.vlessProfiles });
  }
}

// Bug 149 (race): create a user atomically. The old flow did
// `getUserByUsername()` then a separate INSERT, each request minting a fresh
// UUID. On a double-submit the first request created the user (201) while the
// second slipped past the pre-check, hit the UNIQUE(username) constraint, and
// returned a false "Username already exists" — even though the user already
// existed and the key worked (visible only after F5).
//
// Strategy: a single `INSERT ... ON CONFLICT(username) DO NOTHING`.
//   - changes===1 → we inserted the row  → { created:true }.
//   - changes===0 → the username already exists. The CALLER guarantees (via a
//     synchronous "did it exist before this request?" check + the in-flight
//     coalescing map) that this can only be a concurrent twin of THIS create,
//     so it's an idempotent success → { created:false, idempotent:true } with
//     the existing row. (We don't compare passHash because bcrypt salts differ
//     per call; a genuine pre-existing clash is rejected by the route before we
//     ever get here.)
function createUserAtomic(u) {
  const email = (u.email && String(u.email).trim()) ? String(u.email).trim() : null;
  if (db) {
    const info = db.prepare(`
      INSERT INTO users
        (id,email,username,passHash,password,expiry,protocols,quotaMB,usedMB,createdAt,updatedAt,lastSeen,sub_token,bonus_links,vless_uuid,vlessProfiles,vlessUploadBytes,vlessDownloadBytes,vlessLastUploadBytes,vlessLastDownloadBytes,mieruAllowLoopbackIP,mieruAllowPrivateIP)
      VALUES
        (@id,@email,@username,@passHash,@password,@expiry,@protocols,@quotaMB,@usedMB,@createdAt,@updatedAt,@lastSeen,@sub_token,@bonus_links,@vless_uuid,@vlessProfiles,@vlessUploadBytes,@vlessDownloadBytes,@vlessLastUploadBytes,@vlessLastDownloadBytes,@mieruAllowLoopbackIP,@mieruAllowPrivateIP)
      ON CONFLICT(username) DO NOTHING
    `).run({ vlessUploadBytes: 0, vlessDownloadBytes: 0, vlessLastUploadBytes: 0,
             vlessLastDownloadBytes: 0, mieruAllowLoopbackIP: 0, mieruAllowPrivateIP: 0,
             ...u, email, password: u.password || '', bonus_links: u.bonus_links || null,
             vlessProfiles: u.vlessProfiles ?? null,
             sub_token: u.sub_token || crypto.randomBytes(16).toString('hex'),
             vless_uuid: u.vless_uuid || uuidv4() });

    if (info.changes === 1)
      return { created: true, user: getUserByUsername(u.username) };
    // No insert → a concurrent twin already created it → idempotent success.
    return { created: false, idempotent: true, user: getUserByUsername(u.username) };
  }
  // in-memory fallback
  const existing = [...memUsers.values()].find(x => x.username === u.username);
  if (existing) return { created: false, idempotent: true, user: existing };
  memUsers.set(u.id, { ...u, email });
  return { created: true, user: memUsers.get(u.id) };
}

// Bug 149 (race): coalesce concurrent create requests for the same username so a
// rapid double-submit can't even start two INSERTs. Maps username -> Promise of
// the in-flight create result.
const inflightCreates = new Map();

// Bug 149: cheap duplicate-email pre-check so we can return a clean 409 BEFORE
// hitting the UNIQUE constraint (and as a guard for email-less users → no row).
function getUserByEmail(email) {
  const e = (email && String(email).trim()) ? String(email).trim() : null;
  if (!e) return undefined;
  if (db) return db.prepare('SELECT * FROM users WHERE email = ?').get(e);
  return [...memUsers.values()].find(u => u.email === e);
}
function deleteUser(id) {
  if (db) db.prepare('DELETE FROM users WHERE id = ?').run(id);
  else memUsers.delete(id);
}

// ── Persist config ────────────────────────────────────────────────────────────
// Bug 53: atomic write via .new temp file then rename — prevents partial reads
//         if the process is interrupted during the write.
function saveConfig() {
  try {
    const dir = path.dirname(PANEL_CONFIG);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = PANEL_CONFIG + '.new';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, PANEL_CONFIG);   // atomic replace
    return true;
  } catch (e) { console.error('[CFG]', e.message); return false; }
}

// ── buildCaddyfile() ─────────────────────────────────────────────────────────
// Rebuilds the Caddyfile from current cfg and user list.
//
// Bug 23 (P0): the old code emitted a bare "basic_auth" keyword with no
//   arguments (invalid in caddy-forwardproxy-naive → parse error) and used
//   the wrong spelling "basicauth" for per-user lines.  Both are now fixed
//   by delegating to caddyTemplate.js which is the single source of truth.
//
// Bug 26 (P1): delegate to caddyTemplate.js so install.sh, update.sh, and
//   this file all produce byte-for-byte identical Caddyfiles.
//
// Bug 28 (P1): removed redundant "tls <email>" inside the site block —
//   Caddy's automatic HTTPS handles TLS; the global email directive is enough.
//
// Bug 29 (P1): directive order inside forward_proxy is now enforced by the
//   template: basic_auth lines → hide_ip → hide_via → probe_resistance.
//
// Bug 30 (P1): "order forward_proxy first" now appears in the
//   global block via the template.
//
// Bug 34: placeholder emitted when naiveUsers is empty so the forward_proxy
//   block always has at least one credential (prevents unauthenticated access
//   and Caddy validation failure).
//
// Bug 38 (P2): log rotation uses roll_keep_for 720h (30 days) not roll_keep 5.
//
// Bug 21: no site-level log block — global block covers all traffic.
// ── normalizeUpstream() — Bug 92 ─────────────────────────────────────────────
// Caddy's forward_proxy `upstream` directive only accepts a clean https:// URL.
// Users paste the subscription-format key as-is (e.g. "naive+https://u:p@h:443"),
// which makes caddy validate fail with:
//   "forward_proxy: insecure schemes are only allowed to localhost upstreams".
// Strip a leading "naive+" (and any other "<scheme>+" wrapper) so we end up with
// a bare https:// URL. If the input has no scheme at all, assume https://.
function normalizeUpstream(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  // Drop a leading "xxx+" wrapper such as "naive+https://..." → "https://..."
  s = s.replace(/^[a-z][a-z0-9.+-]*\+(?=https?:\/\/)/i, '');
  // If a non-https scheme slipped through (e.g. "http://"), upgrade to https.
  s = s.replace(/^http:\/\//i, 'https://');
  // No scheme at all → assume https.
  if (!/^https:\/\//i.test(s)) s = 'https://' + s;
  return s;
}

function buildCaddyfile(config, users) {
  if (!hasPublicVpnHost(config.domain))
    throw new Error('Public VPN address is missing; existing Caddy configuration was kept');
  if (!Object.hasOwn(config, 'vpnTlsMode') && config.adminEmail === 'internal') {
    config = { ...config };
    adoptVpnTls(config, resolvedCaddyBin, resolvedCaddyFile, undefined, true);
  }
  // Filter to naive-protocol users only
  // Bug 44: skip users without a plaintext password — caddy-forwardproxy-naive
  //         hashes the password internally; we cannot feed it a bcrypt hash.
  //         Log a warning so operators know which users are missing.
  const naiveUsers = users.filter(user => userAccessActive(user)).filter(u => {
    try { return JSON.parse(u.protocols || '["naive","mieru"]').includes('naive'); }
    catch { return true; }
  }).map(u => {
    const pass = (u.password || '').trim();
    if (!pass) {
      console.warn(`[CADDY] Bug 44: user '${u.username}' has no plaintext password — skipped from Caddyfile`);
      return null;
    }
    return { username: u.username, password: pass };
  }).filter(Boolean);

  // Read probe secret from config or from the file written by install.sh
  const probeSecret = (config.probeSecret || '').trim() ||
    (fs.existsSync(path.join(resolvedCaddyCfgDir, 'probe_secret'))
      ? fs.readFileSync(path.join(resolvedCaddyCfgDir, 'probe_secret'), 'utf8').trim()
      : '');

  // Bug 81: probe_resistance mode ('off' | 'bare' | 'secret').
  // Back-compat: derive from probeSecret when unset.
  let probeMode = (config.probeMode || '').trim().toLowerCase();
  if (!probeMode) probeMode = probeSecret ? 'secret' : 'bare';

  // Bug 26: delegate to the shared template module (single source of truth).
  // Falls back to an inline render if the template file is not yet deployed.
  const tplPath = path.join(__dirname, 'caddyTemplate.js');
  if (fs.existsSync(tplPath)) {
    const tpl = require(tplPath);
    return tpl.render({
      adminEmail:  config.adminEmail  || '',
      domain:      config.domain      || 'localhost',
      naivePort:   config.naivePort   || 443,
      dbPath:      resolvedDb,
      fakeSiteDir: resolvedFakeSiteDir,
      // Bug 98: pass fakeSiteUrl so the template can reverse_proxy a real site.
      fakeSiteUrl: config.fakeSiteUrl || '',
      probeSecret,
      probeMode,
      logFile:     LOG_CADDY,
      // Bug 92: normalize (strip "naive+" etc.) before it reaches the template.
      upstream:    (config.cascadeEnabled && config.cascadeNaiveUpstream) ? normalizeUpstream(config.cascadeNaiveUpstream) : '',
      // v1.4.0: panel external-access subdomain block (TLS + basic_auth + webBasePath).
      exposePanel:        !!config.exposePanel,
      panelDomain:        config.panelDomain        || '',
      panelBasicAuthUser: config.panelBasicAuthUser || '',
      panelBasicAuthHash: config.panelBasicAuthHash || '',
      panelBasicAuthDisabled: config.panelBasicAuthDisabled === true,
      webBasePath:        config.webBasePath        || '',
      panelStubPage:      config.panelStubPage      || '/var/www/panel-stub/index.html',
      panelPort:          config.panelPort          || 3000,
      // v1.8.7: subscription sub-domain (public /sub/* → panel; TLS auto).
      subBaseUrl:         config.subBaseUrl          || '',
      vpnTlsMode:         config.vpnTlsMode,
      vpnTlsEmail:        config.vpnTlsEmail,
      subTlsMode:         config.subTlsMode,
      subTlsEmail:        config.subTlsEmail,
      xhttpRoute: buildManagedXhttpRoutes(config),
      caddyTuning: config.caddyTuning || {},
    }, naiveUsers);
  }

  // ── Inline fallback (identical rules to caddyTemplate.js) ─────────────────
  // Used only when caddyTemplate.js is not yet on disk (e.g. very first boot
  // before install_panel() has run).  Kept in sync with the template manually.
  // (crypto is required at module level — Bug 100)
  let authLines;
  if (naiveUsers.length > 0) {
    // Bug 23: each credential line is "basic_auth <user> <pass>" — no bare keyword
    authLines = naiveUsers
      .map(u => `    basic_auth ${u.username} ${u.password}`)
      .join('\n');
  } else {
    // Bug 34: unreachable placeholder keeps the block non-empty
    const rnd = crypto.randomBytes(20).toString('hex');
    authLines = `    basic_auth _placeholder_${rnd.slice(0, 16)} _disabled_${rnd.slice(16)}`;
  }

  // Bug 29 + Bug 81: probe_resistance comes after hide_ip + hide_via.
  // 'off' → none; 'secret' → with token; 'bare' → keyword only.
  let probeLine;
  if (probeMode === 'off') {
    probeLine = '';
  } else if (probeMode === 'secret' && probeSecret) {
    probeLine = `\n    probe_resistance ${probeSecret}`;
  } else {
    probeLine = `\n    probe_resistance`;
  }

  // v1.2.6: cascade — upstream proxy support (inline fallback)
  // Bug 92: normalize the upstream so forward_proxy gets a clean https:// URL.
  const upstreamUrl = (config.cascadeEnabled && config.cascadeNaiveUpstream) ? normalizeUpstream(config.cascadeNaiveUpstream) : '';
  const upstreamLine = upstreamUrl ? `\n    upstream ${upstreamUrl}` : '';
  const tuningLines = renderCaddyTuning(config.caddyTuning || {});

  // Bug 98: masquerade — file_server (default) or reverse_proxy (real site).
  let masqueradeBlock;
  {
    const fu = String(config.fakeSiteUrl || '').trim();
    const isPlaceholder = /^https?:\/\/(www\.)?example\.com\/?$/i.test(fu);
    const m = (!isPlaceholder && fu) ? fu.match(/^(https?):\/\/([^\/\s]+)/i) : null;
    if (m) {
      const scheme = m[1].toLowerCase(), host = m[2];
      masqueradeBlock = scheme === 'https'
        ? `  reverse_proxy https://${host} {\n    header_up Host ${host}\n    header_up -Referer\n    transport http {\n      tls\n      tls_server_name ${host}\n    }\n  }`
        : `  reverse_proxy http://${host} {\n    header_up Host ${host}\n    header_up -Referer\n  }`;
    } else {
      masqueradeBlock = `  file_server {\n    root ${resolvedFakeSiteDir}\n  }`;
    }
  }

  // v1.4.0: panel external-access subdomain block (inline fallback — mirrors
  // caddyTemplate.renderPanelBlock). Emitted only when external access is on.
  let panelBlock = '';
  {
    const expose      = !!config.exposePanel;
    const panelDomain = String(config.panelDomain || '').trim();
    const baUser      = String(config.panelBasicAuthUser || '').trim();
    // BUG-155: NEVER emit a polluted/multi-line hash. Sieve config.panelBasicAuthHash
    // down to a single valid bcrypt token; if it isn't one, drop it (no basic_auth
    // line) rather than write a broken Caddyfile that fails-loops caddy-naive.
    const rawHash     = String(config.panelBasicAuthHash || '');
    const baHash      = BCRYPT_RE.test(rawHash) ? extractBcrypt(rawHash) : '';
    const stubFile    = String(config.panelStubPage || '/var/www/panel-stub/index.html').trim();
    let   webBasePath = String(config.webBasePath || '').trim().replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9._~-]/g, '');
    const panelPort   = parseInt(config.panelPort, 10) || 3000;
    if (expose && panelDomain && webBasePath) {
      const stubDir = stubFile.replace(/\/[^/]*$/, '') || '/var/www/panel-stub';
      let ba = '';
      // Keep the emergency inline renderer aligned with caddyTemplate.js.
      // A VertaFlux-specific realm prevents browser credential-cache collisions.
      if (config.panelBasicAuthDisabled !== true && baUser && baHash) ba = `    basic_auth bcrypt "VertaFlux Panel" {\n      ${baUser} ${baHash}\n    }\n`;
      panelBlock =
`\n\n# ── v1.4.0: panel external access (TLS + basic_auth + webBasePath) ────────────\n${panelDomain} {\n  tls ${config.adminEmail || ''}\n\n  # BUG-140: normalize bare base path to trailing slash (relative-asset resolve)\n  redir /${webBasePath} /${webBasePath}/ 301\n\n  handle_path /${webBasePath}/* {\n${ba}    reverse_proxy 127.0.0.1:${panelPort}\n  }\n\n  # Root and any path outside the secret base path → static stub (not a redirect)\n  handle {\n    root * ${stubDir}\n    file_server\n  }\n}\n`;
    }
  }

  // v1.8.7: subscription sub-domain block (inline fallback — mirrors
  // caddyTemplate.renderSubBlock). Emitted only when subBaseUrl is configured.
  let subBlock = '';
  {
    const subRaw  = String(config.subBaseUrl || '').trim();
    const subHost = subRaw ? subRaw.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim() : '';
    if (subHost) {
      const panelPort = parseInt(config.panelPort, 10) || 3000;
      // v1.9.6: expose the hardened federation NODE endpoint on the sub domain
      // too (mirrors caddyTemplate.renderSubBlock) so a HUB panel can pull this
      // node via https://<sub-domain>/api/federation/fetch. Bearer-token +
      // POST-only + 404-on-suspicious makes it safe to sit beside /sub.
      subBlock =
`\n\n# ── v1.8.7 + v1.9.6 + v1.10.1: subscription domain (public /sub/* + federation → panel) ─\n${subHost} {\n${renderSubscriptionTls(config)}\n  handle /sub/* {\n    reverse_proxy 127.0.0.1:${panelPort}\n  }\n  handle /api/federation/* {\n    reverse_proxy 127.0.0.1:${panelPort}\n  }\n  handle {\n    respond "Not found" 404\n  }\n}\n`;
    }
  }

  // Bug 28: no "tls <email>" inside site block
  // Bug 30: order directive in global block
  // Bug 38: roll_keep_for 720h
  return `{
  # Bug 30 / Bug 102 (CRITICAL): forward_proxy before ANY handler (file_server
  # OR reverse_proxy). "before file_server" let mirror-mode reverse_proxy hijack
  # authenticated CONNECT → all naive keys broke. "first" fixes both modes.
  order forward_proxy first
  # Bug 80: HTTP/1.1 + HTTP/2 only (disable HTTP/3 / QUIC)
  servers {
    protocols h1 h2
  }
  email ${config.adminEmail || ''}
  admin off
  log {
    # Bug 38: 30-day retention by age
    output file ${LOG_CADDY} {
      roll_size     50mb
      roll_keep_for 720h
    }
    format filter {
      wrap json
      fields {
        request>uri delete
        request>headers>Referer delete
      }
    }
  }
}

# HTTP → HTTPS redirect (also needed for ACME HTTP-01 fallback)
:80 {
  redir https://{host}{uri} permanent
}

:${config.naivePort || 443}, ${config.domain || 'localhost'} {
  # Bug 83: match the known-good reference server exactly (":<port>, <domain>"
  # listener + explicit tls + no route{} wrapper).
${renderVpnTls(config)}

  forward_proxy {
    # Bug 23: no bare "basic_auth" token; each line IS the credential directive
    # Bug 29: order — credentials → hide_ip → hide_via → probe_resistance
${authLines}
    hide_ip
    hide_via${tuningLines}${probeLine}${upstreamLine}
  }

  @subscriptionHost host ${config.domain || 'localhost'}
  route /sub/* {
    reverse_proxy @subscriptionHost 127.0.0.1:${parseInt(config.panelPort, 10) || 3000}
    respond "Not found" 404
  }

${masqueradeBlock}
}
${panelBlock}${subBlock}`;
}

// ── writeCaddyfileAtomic() ────────────────────────────────────────────────────
// Bug 90: caddy-naive.service runs as User=caddy/Group=caddy. If the Caddyfile
// (and its parent dir) are root:root 640, the caddy user cannot read it and the
// service crash-loops with "permission denied" → "Start request repeated too
// quickly". Every write MUST leave the file as root:caddy 640 and the config dir
// as root:caddy 750 (the group needs the dir's execute/traverse bit to open the
// file inside it). chown is best-effort: it only works when the panel runs as
// root, which it does in production.
function fixCaddyPerms() {
  try {
    // Dir: root:caddy 750 so the caddy group can traverse + list.
    execSync(`chown root:caddy '${resolvedCaddyCfgDir}' 2>/dev/null || true`, { timeout: 5000 });
    execSync(`chmod 750 '${resolvedCaddyCfgDir}' 2>/dev/null || true`, { timeout: 5000 });
    // Caddyfile: root:caddy 640 so the caddy group can read it.
    if (fs.existsSync(resolvedCaddyFile)) {
      execSync(`chown root:caddy '${resolvedCaddyFile}' 2>/dev/null || true`, { timeout: 5000 });
      execSync(`chmod 640 '${resolvedCaddyFile}' 2>/dev/null || true`, { timeout: 5000 });
    }
    // probe_secret: root:caddy 640 so caddy can read it for probe_resistance.
    const probeFile = path.join(resolvedCaddyCfgDir, 'probe_secret');
    if (fs.existsSync(probeFile)) {
      execSync(`chown root:caddy '${probeFile}' 2>/dev/null || true`, { timeout: 5000 });
      execSync(`chmod 640 '${probeFile}' 2>/dev/null || true`, { timeout: 5000 });
    }
  } catch (e) {
    console.warn('[CADDY] fixCaddyPerms (non-fatal):', e.message);
  }
}

function writeCaddyfileAtomic(content) {
  if (caddyHandoverPending()) throw new Error(CADDY_HANDOVER_ACTIVE);
  fs.mkdirSync(resolvedCaddyCfgDir, { recursive: true });
  const tmp = resolvedCaddyFile + '.new';
  fs.writeFileSync(tmp, content, { mode: 0o640 });
  fs.renameSync(tmp, resolvedCaddyFile);   // atomic replace
  // Bug 90: hand ownership to root:caddy so the service can read it.
  fixCaddyPerms();
}

// Bug 91: last caddy apply error, surfaced to the UI when an apply fails.
let lastCaddyError = '';
function getLastCaddyError() { return lastCaddyError; }

// BUG-156: last mita apply/validate error, surfaced to the UI so a rejected
// config (e.g. a bad trafficPattern) is visible instead of a silent IDLE mita.
let lastMitaError = '';
function getLastMitaError() { return lastMitaError; }

// ── applyCaddyConfig() — Bug 91 ──────────────────────────────────────────────
// Previously the panel applied config via `systemctl reload` (kill -USR1). A
// graceful reload SILENTLY KEEPS the old in-memory config when the new config
// cannot be read (e.g. Bug 90 permission error): `validate` says Valid, status
// is active, logs say "Reloaded", a direct curl works — yet the running process
// never loaded the new upstream, so the client exits from the Entry node and the
// cascade is effectively NOT applied. The failure only surfaced on a full
// restart. Therefore we now ALWAYS do a full `systemctl restart` and then verify
// `systemctl is-active`; on failure we capture the real journal error so the UI
// can show it instead of a misleading "success".
// BUG-155: validate the Caddyfile on disk BEFORE we ever (re)start caddy-naive.
// A previous build could restart with a broken config (e.g. a polluted
// panelBasicAuthHash) and drop caddy-naive into a "repeated too quickly" loop.
// Validation up-front means a bad config is rejected without a restart, so the
// caller can roll back while the running service stays up.
function validateCaddyfile(file = resolvedCaddyFile) {
  try {
    execSync(`${resolvedCaddyBin} validate --config '${file}' --adapter caddyfile 2>&1`,
      { timeout: 15000 });
    return { ok: true, error: '' };
  } catch (e) {
    const out = commandLogError(e).trim();
    return { ok: false, error: out.split('\n').slice(-4).join('\n').trim() };
  }
}

function applyCaddyConfig({ reloadOnly = false } = {}) {
  if (caddyHandoverPending()) {
    lastCaddyError = CADDY_HANDOVER_ACTIVE;
    return { ok: false, error: lastCaddyError };
  }
  lastCaddyError = '';
  // BUG-155: never restart on an invalid config — validate first.
  const v = validateCaddyfile();
  if (!v.ok) {
    lastCaddyError = 'Caddyfile validation failed (not restarting): ' + v.error;
    return { ok: false, error: lastCaddyError };
  }

  // v1.9.9 (CRITICAL — TLS handshake / cert-churn fix): every user CRUD used to
  // FULL-RESTART caddy-naive. On a box with a dedicated subscription sub-domain
  // (cfg.subBaseUrl) that means Caddy tears down and re-provisions its TLS certs
  // on every single edit. Reload an active service and let the transaction
  // restore the last Caddyfile if systemd rejects the reload request.
  const isActive = () => {
    const readState = () => {
      try { return execSync('systemctl is-active caddy-naive 2>/dev/null', { timeout: 5000 }).toString().trim(); }
      catch (error) { return error.stdout?.toString().trim() || 'unknown'; }
    };
    let active = readState();
    // ExecReload sends SIGUSR1 and can return before Caddy sends READY=1.
    for (let attempt = 0; active === 'reloading' && attempt < 30; attempt++) {
      execFileSync('sleep', ['0.1'], { timeout: 1000 });
      active = readState();
    }
    return active;
  };

  let reloaded = false;
  const initialState = isActive();
  if (!['active', 'inactive', 'failed'].includes(initialState)) {
    lastCaddyError = `Caddy did not settle before applying the configuration (${initialState})`;
    return { ok: false, error: lastCaddyError };
  }
  if (initialState === 'active') {
    try {
      // Graceful in-place reload — no listener teardown, no cert re-provision.
      execSync('systemctl reload caddy-naive', { timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
      reloaded = true;
    } catch (e) {
      lastCaddyError = 'Caddy reload failed: ' + collectCaddyError(e);
      return { ok: false, error: lastCaddyError };
    }
  }

  if (!reloaded && reloadOnly) {
    lastCaddyError = 'Caddy could not reload without a service restart';
    return { ok: false, error: lastCaddyError };
  }
  if (!reloaded) {
    try {
      // Clear any prior failure storm so the restart isn't blocked by
      // "Start request repeated too quickly".
      try { execSync('systemctl reset-failed caddy-naive 2>/dev/null || true', { timeout: 5000 }); } catch {}
      execSync('systemctl restart caddy-naive', { timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      lastCaddyError = collectCaddyError(e);
      return { ok: false, error: lastCaddyError };
    }
  }

  // Verify the service actually came up and stayed up (covers both paths).
  const active = isActive();
  if (active !== 'active') {
    lastCaddyError = collectCaddyError(null) || `caddy-naive is ${active || 'inactive'}`;
    return { ok: false, error: lastCaddyError };
  }
  return { ok: true, error: '' };
}

// Stage A: validate a candidate before it replaces the live Caddyfile. If the
// reload/restart or its service check fails, restore and reapply the previous
// known-good file before reporting the error to the panel.
function applyCaddyTransaction(content, { reloadOnly = false } = {}) {
  if (configMatches(resolvedCaddyFile, content) && unitIsActive('caddy-naive')) {
    lastCaddyError = '';
    return { ok: true, skipped: 'unchanged' };
  }
  if (caddyHandoverPending()) return { ok: false, error: CADDY_HANDOVER_ACTIVE };
  const apply = () => applyCaddyConfig({ reloadOnly });
  const result = applyFileTransaction({
    targetPath: resolvedCaddyFile,
    content,
    mode: 0o640,
    validate: validateCaddyfile,
    afterWrite: fixCaddyPerms,
    apply,
  });
  if (!result.ok) {
    const rollback = result.rollbackError ? `; rollback failed: ${result.rollbackError}` : '';
    lastCaddyError = `Caddy config ${result.phase}: ${result.error}${rollback}`;
    return { ok: false, error: lastCaddyError, rolledBack: result.rolledBack,
             backup: result.backup, previous: result.previous };
  }
  lastCaddyError = '';
  return { ok: true, error: '', rolledBack: false,
           backup: result.backup, previous: result.previous };
}

function saveAndApplyCaddySettings(previous, content, options) {
  if (!saveConfig()) {
    cfg = previous;
    return { ok: false, error: 'Could not persist panel settings', rolledBack: true };
  }
  let result;
  try { result = applyCaddyTransaction(content || buildCaddyfile(cfg, getAllUsers()), options); }
  catch (error) { result = { ok: false, error: error.message, rolledBack: false }; }
  if (result.ok) return result;
  cfg = previous;
  if (!saveConfig()) return { ...result, rolledBack: false, error: `${result.error}; panel config rollback failed` };
  return result;
}

// Pull the real reason a (re)start failed: prefer the most recent journal lines,
// fall back to the exception's stderr/stdout.
function collectCaddyError(err) {
  let msg = '';
  try {
    const j = readUnitLog('caddy-naive', 20);
    // Surface the lines that actually explain the failure.
    const hot = j.split('\n').filter(l =>
      /permission denied|error|insecure schemes|repeated too quickly|invalid|adapt|loading/i.test(l));
    msg = (hot.length ? hot.slice(-6) : j.trim().split('\n').slice(-6)).join('\n').trim();
  } catch {}
  if (!msg && err) {
    msg = commandLogError(err).trim();
  } else if (msg && (err?.stderr?.length || err?.stdout?.length)) {
    msg = `${commandLogError(err).trim()}\n${msg}`;
  }
  return msg;
}

// Boolean wrapper for callers that only need acceptance of the apply request.
function reloadCaddy() {
  const r = applyCaddyConfig();
  return r.ok;
}

function restartCaddy() {
  return applyCaddyConfig().ok;
}

// ── Bug 7: UFW single-port helper ────────────────────────────────────────────
function ufwMieruRule(action, start, end, proto, comment) {
  const commentPart = comment ? ` comment "${comment}"` : '';
  const cmd = (start === end)
    ? `ufw ${action} allow ${start}/${proto}${commentPart} 2>/dev/null || true`
    : `ufw ${action} allow ${start}:${end}/${proto}${commentPart} 2>/dev/null || true`;
  try { execSync(cmd, { timeout: 5000 }); } catch {}
}

// ── Mieru state JSON builder ──────────────────────────────────────────────────
// Bug 51: use safe defaults for mieruPortStart/End in case config values absent
// BUG-156: build a proto-correct mita `trafficPattern` object for a UI preset.
// `seed` MUST be an int32 (not a boolean). We keep a STABLE per-install seed in
// cfg.trafficPatternSeed so regenerating the config (key add/delete, toggling
// obfuscation off and on) does not churn the implicit pattern. Returns null for
// NOOP / unknown presets (caller then omits trafficPattern entirely).
function getStableTrafficSeed() {
  let s = parseInt(cfg.trafficPatternSeed, 10);
  if (!Number.isInteger(s) || s <= 0 || s > 0x7fffffff) {
    // 31-bit positive int → always a valid proto int32.
    s = (crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff) || 1;
    cfg.trafficPatternSeed = s;
    try { saveConfig(); } catch {}
  }
  return s;
}

function buildTrafficPattern(pat, _cfg) {
  const seed = getStableTrafficSeed();
  switch (pat) {
    case 'RANDOM_PADDING':
      // Conservative: stable seed + limited implicit options, no TCP fragmenting.
      return {
        seed,
        unlockAll: false,
        tcpFragment: { enable: false, maxSleepMs: 0 },
        nonce: { type: 'NONCE_TYPE_PRINTABLE', applyToAllUDPPacket: false, minLen: 4, maxLen: 8 }
      };
    case 'RANDOM_PADDING_AGGRESSIVE':
      // Aggressive: unlock all implicit options + TCP fragmentation + nonce on all UDP.
      return {
        seed,
        unlockAll: true,
        tcpFragment: { enable: true, maxSleepMs: 10 },
        nonce: { type: 'NONCE_TYPE_PRINTABLE', applyToAllUDPPacket: true, minLen: 6, maxLen: 12 }
      };
    case 'CUSTOM':
      // Honour an operator-supplied object verbatim, but coerce seed to int32.
      if (_cfg && _cfg.trafficPatternCustom && typeof _cfg.trafficPatternCustom === 'object') {
        const c = { ..._cfg.trafficPatternCustom };
        c.seed = Number.isInteger(parseInt(c.seed, 10)) ? parseInt(c.seed, 10) : seed;
        return c;
      }
      return { seed, unlockAll: true };
    default:
      return null;
  }
}

function buildMitaStateContent() {
  const mieruCfg = {
    portBindings: mieruBindings(cfg),
    users: buildMitaUsers(getAllUsers()),
    loggingLevel: 'INFO',
    dns: { dualStack: 'PREFER_IPv4' }, // Mita dials one selected address for each hostname.
    mtu: cfg.mtu || 1400
  };

  if (cfg.mieruAdoptionPending) {
    const adopted = applySnapshot ? applySnapshot.adoptedMita : adoptedMitaState(db);
    if (adopted) return JSON.stringify({ ...adopted.base, users: mieruCfg.users }, null, 2);
  }
  try {
    const stored = JSON.parse(execFileSync('mita', ['describe', 'config'], { encoding: 'utf8', timeout: 5000 }));
    mieruCfg.dns = { ...mieruCfg.dns, ...stored.dns };
  } catch { /* A fresh installation uses the generated DNS defaults. */ }

  // BUG-156 (HIGH): the previous patMap wrote `seed: true` (a boolean) into the
  // mita trafficPattern. In the mita proto `seed` is an INT32 (it seeds stable
  // implicit pattern generation), and `tcpFragment` / `nonce` are OBJECTS, not
  // booleans. `mita apply config` rejected the boolean with
  //   proto: invalid value for int32 type: true  → server config empty → IDLE,
  // so the Mieru port never opened. We now emit the proto-correct schema
  // (see https://github.com/enfein/mieru/blob/main/docs/traffic-pattern.md):
  //   • seed        → int32  (the on/off toggle is `unlockAll`, a bool)
  //   • unlockAll   → bool   (false = conservative, true = aggressive)
  //   • tcpFragment → { enable: bool, maxSleepMs: int }
  //   • nonce       → { type: enum-string, applyToAllUDPPacket: bool, minLen, maxLen }
  const pat = cfg.trafficPattern || 'NOOP';
  if (pat !== 'NOOP') {
    const tp = buildTrafficPattern(pat, cfg);
    if (tp) mieruCfg.trafficPattern = tp;
  }

  // v1.2.6 cascade (Mieru): Variant B is used instead of mita native egress.
  // The entry mita stays a plain server; the RU->EU relay is handled externally
  // by scripts/cascade_mieru.sh (mieru-client + redsocks + iptables). We
  // therefore intentionally do NOT inject `mieruCfg.egress` here.
  // Legacy Variant A native egress is only applied if an operator explicitly
  // sets cascadeMieruEgress.proxies AND no Variant B host is configured.
  if (cfg.cascadeEnabled
      && (!cfg.cascadeMieru || !cfg.cascadeMieru.host)
      && cfg.cascadeMieruEgress && Array.isArray(cfg.cascadeMieruEgress.proxies)
      && cfg.cascadeMieruEgress.proxies.length > 0) {
    mieruCfg.egress = {
      proxies: cfg.cascadeMieruEgress.proxies,
      rules: cfg.cascadeMieruEgress.rules || [{ ipRanges: ['*'], domainNames: ['*'], action: 'DIRECT' }]
    };
  }

  return JSON.stringify(mieruCfg, null, 2);
}

// Kept for explicit restart/repair callers. Normal panel changes use the
// transactional applyMitaConfig() path below.
function buildMitaStateFile() {
  fs.mkdirSync(path.dirname(resolvedMitaFile), { recursive: true });
  const tmp = resolvedMitaFile + '.new';
  fs.writeFileSync(tmp, buildMitaStateContent(), { mode: 0o600 });
  fs.renameSync(tmp, resolvedMitaFile);
  return resolvedMitaFile;
}

// Bug 96: clear systemd "failed" state for mita before any (re)start.
//   After the FIRST user is added, or after a manual `systemctl restart mita`
//   that hit Restart=on-failure exhaustion, the unit can be stuck in
//   `failed` / `auto-restart`. In that state `systemctl start/restart` is a
//   no-op or refuses to act, leaving the proxy down with "no user found" /
//   mita=failed. `reset-failed` clears the failure counter so the next
//   start actually takes effect.
function resetMitaFailed() {
  try { execSync('systemctl reset-failed mita 2>/dev/null || true', { timeout: 5000 }); } catch {}
}

// BUG-156: validate mita-state.json BEFORE we apply it, so a malformed config
// (e.g. the old `seed: true` int32 violation) never reaches mita and drops it
// into IDLE with an empty server config. Two layers:
//   1) structural JSON-vs-proto-type check (fast, no mita needed);
//   2) `mita apply config` is the real validator at apply time — but we capture
//      its stderr so the caller can surface "invalid value for int32" etc.
// Returns { ok, error }.
function validateMitaState(file) {
  // Layer 1: structural type check of the fields mita is strict about.
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    const tp = obj.trafficPattern;
    if (tp && typeof tp === 'object') {
      if ('seed' in tp && !Number.isInteger(tp.seed))
        return { ok: false, error: `trafficPattern.seed must be an int32, got ${JSON.stringify(tp.seed)}` };
      if ('unlockAll' in tp && typeof tp.unlockAll !== 'boolean')
        return { ok: false, error: 'trafficPattern.unlockAll must be a boolean' };
      if ('tcpFragment' in tp) {
        const f = tp.tcpFragment;
        if (typeof f !== 'object' || f === null)
          return { ok: false, error: 'trafficPattern.tcpFragment must be an object { enable, maxSleepMs }' };
        if ('enable' in f && typeof f.enable !== 'boolean')
          return { ok: false, error: 'trafficPattern.tcpFragment.enable must be a boolean' };
        if ('maxSleepMs' in f && !Number.isInteger(f.maxSleepMs))
          return { ok: false, error: 'trafficPattern.tcpFragment.maxSleepMs must be an int' };
      }
      if ('nonce' in tp && (typeof tp.nonce !== 'object' || tp.nonce === null))
        return { ok: false, error: 'trafficPattern.nonce must be an object' };
    }
    if (Object.hasOwn(obj, 'portBindings')) normalizeMieruBindings(obj.portBindings);
  } catch (e) {
    return { ok: false, error: 'mita-state.json is not valid JSON: ' + e.message };
  }
  return { ok: true, error: '' };
}

function activateMitaConfig(file, restartForLocalAccess = false, changeBindings = false) {
  try {
    let verb = 'apply';
    try { verb = mitaWriteVerb(execFileSync('mita', ['version'], { encoding: 'utf8', timeout: 5000 })); }
    catch (error) { if (cfg.mieruAdoptionPending) throw error; }
    const runMita = (...args) => execFileSync('mita', args, {
      timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const write = () => runMita(verb, 'config', file);
    const verifyStored = desired => {
      if (!cfg.mieruAdoptionPending) return;
      const actual = JSON.parse(execFileSync('mita', ['describe', 'config'], {
        encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'],
      }));
      if (!equivalentMitaConfig(actual, desired)) throw new Error('Stored Mita configuration differs');
    };
    // Bug 96: always clear a lingering failed state first so subsequent
    //   start/restart commands are honoured by systemd.
    resetMitaFailed();

    // Bug 151 / Доработка 2 (foolproofing): if there are NO mieru users yet,
    // do NOT start mita. Starting it with an empty users[] makes it FATAL with
    // "no user found" and spin in a restart loop. Apply the (userless) config so
    // the file is in sync, then keep the service stopped+reset until the first
    // key is created (creating a user calls applyAllConfigs() → here again).
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(state.users) || state.users.length === 0) {
      if (cfg.mieruAdoptionPending) { write(); verifyStored(state); }
      else { try { write(); } catch {} }
      try { execSync('mita stop 2>/dev/null || true', { timeout: 10000 }); } catch {}
      if (!cfg.mieruAdoptionPending) {
        try { execSync('systemctl stop mita 2>/dev/null || true', { timeout: 10000 }); } catch {}
      }
      resetMitaFailed();
      return true;   // idle is the correct, healthy state on an empty base
    }

    // Both Mita configuration verbs use the daemon's RPC socket. Adding the
    // first user must start the daemon before writing the configuration.
    const serviceOptions = { timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] };
    if (!cfg.mieruAdoptionPending) {
      try { execFileSync('systemctl', ['is-active', '--quiet', 'mita'], serviceOptions); }
      catch { execFileSync('systemctl', ['start', 'mita'], serviceOptions); }
    }
    const waitForMita = running => {
      const deadline = Date.now() + 5000;
      const pause = new Int32Array(new SharedArrayBuffer(4));
      do {
        try {
          const output = execFileSync('mita', ['status'], { ...serviceOptions, encoding: 'utf8', timeout: 1000 });
          const proxyRunning = output.includes('"RUNNING"');
          if (!running || proxyRunning) return proxyRunning;
        } catch { /* The socket can take a moment to come up after systemctl returns. */ }
        Atomics.wait(pause, 0, 0, 100);
      } while (Date.now() < deadline);
      throw new Error(running ? 'Mita did not enter RUNNING state' : 'Mita management socket did not become ready');
    };
    const proxyRunning = waitForMita(false);

    try {
      write();
      verifyStored(state);
    } catch (e) {
      lastMitaError = 'mita apply config failed: ' + commandLogError(e).trim().split('\n').slice(-3).join(' ');
      return false;
    }

    if (proxyRunning && restartForLocalAccess) {
      execFileSync('systemctl', ['restart', 'mita'], serviceOptions);
    } else if (proxyRunning && changeBindings) {
      runMita('stop');
      runMita('start');
    } else if (proxyRunning) {
      runMita('reload');
    } else {
      runMita('start');
    }
    waitForMita(true);
    if (Object.hasOwn(cfg, 'mieruPortBindings')) {
      const expected = bindingPorts(state.portBindings);
      const bound = mitaSocketInventory().mita;
      const missing = expected.find(({ protocol, port }) => !bound.has(`${protocol}:${port}`));
      if (missing) throw new Error(`Mita did not bind ${missing.protocol} port ${missing.port}`);
    }
    lastMitaError = '';
    return true;
  } catch (e) {
    lastMitaError = cfg.mieruAdoptionPending ? 'Could not activate the managed Mita configuration'
      : 'applyMitaConfig error: ' + (e.message || String(e));
    return false;
  }
}

let lastMitaTransaction = null;
function applyMitaConfig() {
  lastMitaError = '';
  lastMitaTransaction = null;
  const content = buildMitaStateContent();
  const desired = JSON.parse(content);
  if (cfg.mieruAdoptionPending) {
    const adopted = applySnapshot ? applySnapshot.adoptedMita : adoptedMitaState(db);
    if (!adopted?.active) return true;
    // Never overwrite the adopted daemon if the comparison itself fails.
    try {
      const run = args => execFileSync('mita', args, {
        encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'],
      });
      const actual = JSON.parse(run(['describe', 'config']));
      if (equivalentMitaConfig(actual, desired) &&
          (!desired.users.length || run(['status']).includes('"RUNNING"'))) {
        lastMitaTransaction = { skipped: 'unchanged' };
        return true;
      }
    } catch {
      lastMitaError = 'Could not compare the active Mita configuration';
      return false;
    }
  }
  if (!cfg.mieruAdoptionPending && configMatches(resolvedMitaFile, content, true)) {
    try {
      const state = execFileSync('mita', ['status'], { encoding: 'utf8', timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'] });
      if (state.includes(desired.users.length ? '"RUNNING"' : '"IDLE"')) {
        lastMitaTransaction = { skipped: 'unchanged' };
        return true;
      }
    } catch { /* Reapply if runtime status cannot be verified. */ }
  }
  // Mita 3.38 reloads the transport users, while the SOCKS server keeps its
  // original local-address permission map until it is restarted.
  let localAccessBefore = [];
  let changeBindings = false;
  try {
    const stored = JSON.parse(fs.readFileSync(resolvedMitaFile, 'utf8'));
    localAccessBefore = stored.users;
    changeBindings = JSON.stringify(compactMieruBindings(stored.portBindings)) !==
      JSON.stringify(compactMieruBindings(desired.portBindings));
  } catch { /* No previous generated state. */ }
  const restartForLocalAccess = mitaLocalAccessChanged(localAccessBefore, desired.users);
  const result = applyFileTransaction({
    targetPath: resolvedMitaFile,
    content,
    mode: 0o600,
    validate: validateMitaState,
    apply: file => {
      const ok = activateMitaConfig(file, restartForLocalAccess, changeBindings);
      return { ok, error: lastMitaError || 'mita apply failed' };
    },
    rollbackApply: file => {
      const ok = activateMitaConfig(file, restartForLocalAccess, changeBindings);
      return { ok, error: lastMitaError || 'mita rollback apply failed' };
    },
  });
  lastMitaTransaction = result;
  if (!result.ok) {
    const rollback = result.rollbackError ? `; rollback failed: ${result.rollbackError}` : '';
    lastMitaError = `Mieru config ${result.phase}: ${result.error}${rollback}`;
    return false;
  }
  lastMitaError = '';
  return true;
}

function restartMieru() {
  if (cfg.mieruAdoptionPending) return false;
  try {
    execSync('mita stop 2>/dev/null || true', { timeout: 10000 });
    // Bug 96: clear failed state + stale persisted config so the cold restart
    //   below comes up clean instead of getting stuck in "no user found".
    resetMitaFailed();
    clearMitaPersistedState();
    const file = buildMitaStateFile();
    if (!JSON.parse(fs.readFileSync(file, 'utf8')).users.length) return true;
    execSync(`mita apply config ${file} 2>/dev/null`, { timeout: 10000 });
    try { execSync('mita start 2>/dev/null', { timeout: 15000 }); }
    catch {
      resetMitaFailed();
      execSync('systemctl restart mita 2>/dev/null || systemctl start mita 2>/dev/null || true', { timeout: 15000 });
    }
    const active = execFileSync('mita', ['status'], { timeout: 5000, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'] }).includes('"RUNNING"');
    if (active) shredFile(file + '.last');
    return active;
  } catch { return false; }
}

// ── Mieru cascade (Variant B) — scripts/cascade_mieru.sh orchestrator ─────────
const CASCADE_SCRIPT = path.join(__dirname, '../scripts/cascade_mieru.sh');

// Run cascade_mieru.sh {setup|teardown|status}. Returns { ok, output }.
// Uses execFileSync (no shell) and sends the exit password over stdin, keeping
// it out of both shell interpolation and the process list.
function runCascadeMieru(action, opts = {}) {
  try {
    const args = [CASCADE_SCRIPT, action];
    if (action === 'setup') {
      args.push(
        '--exit-host',       String(opts.host || ''),
        '--exit-port-start', String(opts.portStart || ''),
        '--exit-port-end',   String(opts.portEnd || ''),
        '--exit-user',       String(opts.user || ''),
        '--exit-pass-stdin',
        // Bug 95: mtu MUST match the exit (mita) mtu. Operators normally keep the
        // panel default (1400) on both nodes; allow an override via cascadeMieru.mtu.
        '--exit-mtu',        String(opts.mtu || cfg.mtu || 1400),
        '--exit-mux',        String(opts.mux || 'MULTIPLEXING_LOW')
      );
    }
    const execOptions = { timeout: 120000 };
    if (action === 'setup') execOptions.input = `${String(opts.pass || '')}\n`;
    const out = execFileSync('bash', args, execOptions).toString();
    return { ok: true, output: out };
  } catch (e) {
    return { ok: false, output: (e.stdout ? e.stdout.toString() : '') + (e.stderr ? e.stderr.toString() : e.message) };
  }
}

// ── Cloudflare WARP egress — scripts/warp_egress.sh orchestrator ─────────────
// WARP routes ALL of the server's OUTBOUND traffic through Cloudflare so the
// real server IP is hidden. It is a server-wide mode and MUTUALLY EXCLUSIVE with
// the Mieru cascade (the API guarantees only one egress mode is ever active).
const WARP_SCRIPT = path.join(__dirname, '../scripts/warp_egress.sh');

// Detect the active SSH port (sshd_config Port, then listening sockets, then 22).
// BUG-162: passed to warp_egress.sh so the SSH control channel is NEVER tunnelled.
function detectSshPort() {
  try {
    const cfgTxt = fs.readFileSync('/etc/ssh/sshd_config', 'utf8');
    const m = cfgTxt.match(/^\s*Port\s+(\d+)/m);
    if (m) return m[1];
  } catch {}
  try {
    const ss = execSync("ss -tlnp 2>/dev/null | awk '/sshd/{n=split($4,a,\":\"); print a[n]}' | head -1", { timeout: 4000 })
      .toString().trim();
    if (ss) return ss;
  } catch {}
  return '22';
}

// Run warp_egress.sh {setup|teardown|status|egress-ip}. Returns { ok, output }.
// BUG-162: inject management-plane env so the script can keep SSH + panel on the
//   native route, and only enable boot-persistence when explicitly confirmed.
function runWarpEgress(action, opts = {}) {
  try {
    const env = Object.assign({}, process.env, {
      WARP_SSH_PORT:   String(opts.sshPort   || detectSshPort()),
      WARP_PANEL_PORT: String(opts.panelPort || cfg.panelPort || 3000),
      // BUG-173: the Hysteria2 (QUIC/UDP) service port. The WARP return-path UDP
      //   rules are scoped to THIS port so they never collide with WireGuard's
      //   own UDP envelope. Falls back to the Hy2 default (443) when Hy2 is off.
      WARP_HY2_PORT:   String(opts.hy2Port   || cfg.hy2Port || 443),
      WARP_PERSIST:    opts.persist ? '1' : '0',
    });
    const out = execFileSync('bash', [WARP_SCRIPT, action], { timeout: 180000, env }).toString();
    return { ok: true, output: out };
  } catch (e) {
    return { ok: false, output: (e.stdout ? e.stdout.toString() : '') + (e.stderr ? e.stderr.toString() : e.message) };
  }
}

// BUG-168: classify the WARP setup outcome from the script's structured
//   `WARP_RESULT=…` line, so the panel can show a FRIENDLY explanation instead
//   of a raw technical error. The auto-rollback already kept the server safe;
//   the operator just needs to know WHY and what to do.
//   Codes:
//     ok             → tunnel verified, egress is the Cloudflare IP (green)
//     blocked_return → handshake OK but no return data on any port → the HOSTING
//                      PROVIDER blocks Cloudflare WARP return traffic (yellow,
//                      NOT a panel error). Suggest: change host or use cascade.
//     no_handshake   → no handshake on any port → provider likely blocks UDP.
//     unknown        → couldn't classify (fall back to the raw output).
function parseWarpResult(output) {
  const text = String(output || '');
  const line = (text.split('\n').reverse().find(l => /^WARP_RESULT=/.test(l.trim())) || '').trim();
  const out = { code: 'unknown', egressIP: null, rx: null, tx: null, raw: text };
  if (!line) return out;
  const get = (k) => { const m = line.match(new RegExp(k + '=([^\\s]+)')); return m ? m[1] : null; };
  out.code = get('WARP_RESULT') || 'unknown';
  out.egressIP = get('egressIP');
  const rx = get('rx'), tx = get('tx');
  if (rx != null) out.rx = parseInt(rx, 10);
  if (tx != null) out.tx = parseInt(tx, 10);
  return out;
}

// Total RAM in MiB (for the low-RAM warning around the extra WARP network layer).
// Read /proc/meminfo to avoid pulling in the `os` module.
function totalRamMB() {
  try {
    const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/MemTotal:\s*(\d+)\s*kB/);
    return m ? Math.round(parseInt(m[1], 10) / 1024) : 0;
  } catch { return 0; }
}

function shredFile(fp) {
  if (!fp || !fs.existsSync(fp)) return;
  try { execSync(`shred -u "${fp}" 2>/dev/null`, { timeout: 5000 }); }
  catch { try { fs.unlinkSync(fp); } catch {} }
}

// ── Hysteria2 (Hy2) config management ─────────────────────────────────────────
// Hy2 users live in the SHARED SQLite `users` pool: a user has Hy2 access iff
// its `protocols` array contains "hy2". The Hy2 server auths against an
// `auth.userpass` map in /etc/hysteria/config.yaml. This module is the single
// owner of that map — it rewrites ONLY the `auth:` block from the DB, preserving
// every other section (listen / tls / masquerade / quic) byte-for-byte.
//
// We deliberately do NOT pull in a YAML library: our usernames match
// /^[a-zA-Z0-9_.-]{1,64}$/ and passwords are the safe alphabet [a-zA-Z0-9]
// (generateSafePassword) or admin-supplied (min 8 chars). We still quote every
// value so an admin-supplied password with YAML-special chars can't break the
// document. Rewriting is a targeted string splice, not a full parse/serialize,
// so unrelated formatting/comments are untouched.
const HY2_CONFIG = '/etc/hysteria/config.yaml';

function configuredHy2Tls(host) {
  try { return inspectHy2Tls(fs.readFileSync(HY2_CONFIG, 'utf8'), host); }
  catch { return { state: 'unverified_config' }; }
}

function applyHy2DomainSwitch(previous, candidate, caddyfile) {
  let hy2RestartAttempted = false;
  let caddyReloadAttempted = false;
  const caddyReload = () => applyCaddyConfig({ reloadOnly: true });
  const prepareAccess = () => execFileSync('bash', [
    path.join(__dirname, '../scripts/hy2-cert-access.sh'), '--install',
  ], { timeout: 10000, stdio: 'ignore' });
  const restart = () => {
    try { prepareAccess(); }
    catch { return { ok: false, error: 'Could not set Hysteria2 certificate access' }; }
    hy2RestartAttempted = true;
    const result = reloadHysteria();
    return result.ok ? checkHy2DomainListener() : { ok: false, error: 'Hysteria2 rejected the certificate configuration; see its service log' };
  };
  let result;
  try {
    result = applyMultiFileTransaction({ items: [
      {
        targetPath: HY2_CONFIG, content: candidate, mode: 0o640,
        validate: file => {
          const text = fs.readFileSync(file, 'utf8');
          return { ok: hy2ConfigLooksValid(text) && inspectHy2Tls(text, cfg.domain).state === 'matches',
            error: 'The prepared Hysteria2 TLS pair is no longer valid' };
        },
        afterWrite: () => hy2ChownConfig(HY2_CONFIG),
        apply: restart,
        rollbackApply: () => {
          try { prepareAccess(); }
          catch { return { ok: false, error: 'Could not restore Hysteria2 certificate access' }; }
          if (!hy2RestartAttempted) return true;
          return reloadHysteria().ok ? checkHy2DomainListener() :
            { ok: false, error: 'Could not restart Hysteria2 with its previous certificate' };
        },
      },
      {
        targetPath: resolvedCaddyFile, content: caddyfile, mode: 0o640,
        validate: validateCaddyfile, afterWrite: fixCaddyPerms,
        apply: () => { caddyReloadAttempted = true; return caddyReload(); },
        rollbackApply: () => !caddyReloadAttempted || caddyReload(),
      },
      { targetPath: PANEL_CONFIG, content: JSON.stringify(cfg, null, 2), mode: 0o600 },
    ] });
  } catch { result = { ok: false, error: 'Could not prepare the domain change', rolledBack: false }; }
  if (!result.ok) cfg = previous;
  return result;
}

function checkHy2DomainListener() {
  const port = Number(cfg.hy2Port) || 443;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      execFileSync('sleep', ['0.25'], { timeout: 2000 });
      if (!unitIsActive('hysteria-server')) break;
      const pid = execFileSync('systemctl', ['show', 'hysteria-server', '-p', 'MainPID', '--value'],
        { encoding: 'utf8', timeout: 2000 }).trim();
      const sockets = execFileSync('ss', ['-H', '-lunp', 'sport', '=', `:${port}`],
        { encoding: 'utf8', timeout: 2000 });
      if (Number(pid) > 0 && sockets.includes(`pid=${pid},`)) return { ok: true };
    } catch { break; }
  }
  return { ok: false, error: 'Hysteria2 did not open its configured UDP port after restart' };
}

// The panel runs as root; hysteria-server runs as the dedicated `hysteria`
// system user (cascade owner-match, since v1.8.4). fs.writeFileSync therefore
// creates config files owned root:root, which the service user then cannot
// read → "open /etc/hysteria/config.yaml: permission denied" FATAL. After ANY
// write to a Hy2 config file we MUST hand ownership back to the service user
// (and its dir) so hysteria can read it. Best-effort + idempotent: on a legacy
// box still running Hy2 as root, `hysteria` simply doesn't exist and we no-op,
// so nothing breaks for old installs.
function hy2ChownConfig(file) {
  try {
    // Resolve the uid/gid the unit actually runs as. Prefer the `hysteria`
    // user; fall back to whatever owns the existing config (covers custom
    // setups) so we never *lower* access.
    let uid = null, gid = null;
    try {
      const pw = execSync('id -u hysteria 2>/dev/null', { timeout: 4000 }).toString().trim();
      const gr = execSync('id -g hysteria 2>/dev/null', { timeout: 4000 }).toString().trim();
      if (pw !== '') uid = parseInt(pw, 10);
      if (gr !== '') gid = parseInt(gr, 10);
    } catch {}
    // No dedicated user (legacy root install) → leave as-is, don't break it.
    if (uid === null || Number.isNaN(uid)) return;
    const targets = [];
    if (file) targets.push(file);
    // Also fix the dir + transaction backup so a later rollback stays readable.
    try {
      const dir = path.dirname(file || HY2_CONFIG);
      targets.push(dir);
      if (file) targets.push(file + '.last-good');
      if (file) targets.push(file + '.previous-good');
    } catch {}
    for (const t of targets) {
      try {
        if (!fs.existsSync(t)) continue;
        fs.chownSync(t, uid, (gid === null || Number.isNaN(gid)) ? -1 : gid);
        const st = fs.statSync(t);
        // dir needs traverse (750); files stay group-readable (640).
        fs.chmodSync(t, st.isDirectory() ? 0o750 : 0o640);
      } catch {}
    }
  } catch {}
}

// Return the list of users (from the shared pool) that have Hy2 enabled.
function getHy2Users(rows = getAllUsers()) {
  return rows
    .map(parseUserRow)
    .filter(user => userAccessActive(user))
    .filter(u => Array.isArray(u.protocols) && u.protocols.includes('hy2'));
}

// Add the "hy2" protocol to every existing user that doesn't already have it,
// so that enabling/installing Hy2 lights up the Hy2 checkbox on all issued keys
// (operator request). Idempotent — users already carrying hy2 are untouched.
// Returns the number of users updated.
function enrollAllHy2() {
  let changed = 0;
  for (const raw of getAllUsers()) {
    let protocols;
    try { protocols = JSON.parse(raw.protocols || '[]'); } catch { protocols = []; }
    if (!Array.isArray(protocols)) protocols = [];
    if (protocols.includes('hy2')) continue;
    protocols.push('hy2');
    try {
      upsertUser({ ...raw,
        protocols: JSON.stringify(protocols),
        password:  raw.password || '',
        updatedAt: new Date().toISOString() });
      changed++;
    } catch (e) { try { console.error('[HY2 enroll]', raw.username, e.message); } catch {} }
  }
  return changed;
}

// YAML double-quoted scalar: escape backslash and double-quote (sufficient for
// double-quoted flow scalars per the YAML spec for our value set).
function yamlQuote(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

// Build the replacement `auth:` block (userpass map) from the given users.
// A username maps to its plaintext password (Hy2 needs the plaintext to auth
// the client; we store `password` alongside the bcrypt hash for exactly the
// same reason Naive/Mieru links need it).
function buildHy2AuthBlock(users, previous = '') {
  const lines = ['auth:', '  type: userpass', '  userpass:'];
  const seen = new Set();
  for (const u of users) {
    if (!u.username || seen.has(u.username)) continue;
    seen.add(u.username);
    const pw = u.password || '';
    if (!pw) continue;   // no stored plaintext → cannot auth; skip safely
    // v1.9.1 (subscriber bug): the username is a YAML MAP KEY. Emitting it bare
    // (`ivan.petrov: "pw"`) lets the YAML parser mis-read anything the key set
    // allows but plain-scalar semantics reinterpret — notably a DOT (some
    // parsers/tools treat `a.b` as a nested path), a leading digit, a leading
    // `-`, etc. A single such user corrupts the WHOLE `auth:` map, so Hy2
    // refuses the config and the service falls over for EVERYONE. The panel
    // also advertises `.` as allowed (USERNAME_RE), so we must honour that.
    // Fix: quote the KEY too (same double-quoted scalar as the value). The
    // userpass map is unchanged for plain usernames (a quoted key `"ivan"` and
    // a bare key `ivan` denote the identical string in YAML), so existing
    // installs auth byte-identically — only dotted/edge-case names get repaired.
    lines.push(`    ${yamlQuote(u.username)}: ${yamlQuote(pw)}`);
  }
  // Hysteria REJECTS an empty userpass map ("invalid config: auth.userpass:
  // empty auth userpass") — neither `userpass: {}` nor a bare `{}` on the next
  // line satisfy it. So when no user in the shared pool has Hy2 enabled we emit
  // a single DISABLED sentinel entry with a long random password nobody can
  // guess. This keeps the service UP (instead of crash-looping) while still
  // admitting zero real clients; it's silently replaced the moment a real Hy2
  // user is added.
  if (lines.length === 3) {
    const sentinel = previous.match(/^ {4}"__disabled_no_hy2_users__": "(disabled-[a-f0-9]{48})"[ \t]*$/m)?.[1]
      || 'disabled-' + crypto.randomBytes(24).toString('hex');
    lines.push(`    ${yamlQuote('__disabled_no_hy2_users__')}: ${yamlQuote(sentinel)}`);
  }
  return lines.join('\n') + '\n';
}

// Splice the freshly-built `auth:` block into the existing config text,
// replacing the old `auth:` … (up to the next top-level key or EOF).
function spliceHy2Auth(configText, authBlock) {
  const text = String(configText);
  // Match a top-level `auth:` line and everything indented under it, stopping
  // at the next top-level (column-0, non-comment, non-blank) key or EOF.
  const re = /^auth:[ \t]*\r?\n(?:[ \t].*\r?\n?|\r?\n)*/m;
  if (re.test(text)) {
    return text.replace(re, () => authBlock);
  }
  // No existing auth: block (unexpected) — insert after the `listen:` line, or
  // prepend if listen is also missing.
  const listenRe = /^listen:.*\r?\n/m;
  if (listenRe.test(text)) {
    return text.replace(listenRe, (m) => m + '\n' + authBlock);
  }
  return authBlock + '\n' + text;
}

// Basic structural sanity check for a Hy2 config before we commit it: must
// contain a listen directive and either tls or acme (so the server can bind
// and terminate QUIC/TLS). Prevents writing a config that would crash-loop.
function hy2ConfigLooksValid(text) {
  const t = String(text);
  if (!/^listen:/m.test(t)) return false;
  if (!/^tls:/m.test(t) && !/^acme:/m.test(t)) return false;
  if (!/^auth:/m.test(t)) return false;
  return true;
}

function localHy2Token() {
  return hy2AuthToken(fs.readFileSync(path.join(path.dirname(resolvedDb), '.session_secret'), 'utf8').trim());
}

function installedHy2AuthMode() {
  try { return hy2AuthMode(fs.readFileSync(HY2_CONFIG, 'utf8')); }
  catch { return {}; }
}

function requestHy2Stats(access, pathname, options = []) {
  return execFileSync('curl', ['-fsS', '--max-time', '4', '--noproxy', '*', '--header', '@-',
    ...options, `http://${access.listen}/${pathname}`], {
    input: `Authorization: ${access.secret}\n`, encoding: 'utf8', timeout: 5000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function getCommittedHy2Users() {
  if (!applySnapshot?.persisted || applySnapshot.operation) return getHy2Users();
  const Database = require('better-sqlite3');
  const liveDb = new Database(resolvedDb, { readonly: true, fileMustExist: true });
  try { return getHy2Users(liveDb.prepare('SELECT * FROM users').all()); }
  finally { liveDb.close(); }
}

function syncHy2LiveSessions(config) {
  if (!unitIsActive('hysteria-server')) return { ok: true, active: false, changed: false, skipped: 'service-inactive' };
  // The main HTTP process sees the old SQLite transaction until restore commits.
  // Reconcile sessions only after a successful restore, leaving them intact on rollback.
  if (applySnapshot?.operation === 'restorePanelBackup') return { ok: true, changed: false, active: true, skipped: 'live-auth' };
  const access = hy2StatsAccess(config);
  if (!access?.secret) return { ok: false, changed: false, active: true, error: 'Authenticated loopback Hysteria2 stats API is required' };
  try {
    const token = localHy2Token();
    const online = JSON.parse(requestHy2Stats(access, 'online'));
    if (!online || typeof online !== 'object' || Array.isArray(online)) throw new Error('Invalid Hysteria2 online sessions');
    // Read committed users after /online so a client admitted during apply
    // is not revoked based on the older configuration worker snapshot.
    const allowed = new Set((cfg.stack?.hy2 ? getCommittedHy2Users() : [])
      .filter(user => user.password).map(user => hy2ClientId(user, token)));
    const revoked = Object.keys(online).filter(id => !allowed.has(id));
    if (revoked.length) requestHy2Stats(access, 'kick', ['--header', 'Content-Type: application/json', '--data-binary', JSON.stringify(revoked)]);
    return { ok: true, changed: false, active: true, skipped: 'live-auth', revoked: revoked.length };
  } catch { return { ok: false, changed: false, active: true, error: 'Could not reconcile Hysteria2 sessions via its local stats API' }; }
}

function activateHy2LiveAuth() {
  let current;
  try { current = fs.readFileSync(HY2_CONFIG, 'utf8'); }
  catch { return { ok: false, error: 'Hysteria2 configuration is unavailable' }; }
  const mode = hy2AuthMode(current);
  if (mode.type !== 'userpass' && !mode.url) return { ok: false, error: 'Only panel-managed userpass can be migrated' };
  if (!cfg.stack?.hy2) return { ok: false, error: 'Hysteria2 must be enabled in the panel' };
  const access = hy2StatsAccess(current);
  if (!access?.secret) return { ok: false, error: 'Authenticated loopback Hysteria2 stats API is required' };
  let url;
  try {
    const port = Number(process.env.PANEL_PORT || cfg.panelPort || 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid panel port');
    url = `http://127.0.0.1:${port}${HY2_AUTH_PATH}/${localHy2Token()}`;
    const response = execFileSync('curl', ['-fsS', '--max-time', '3', '--noproxy', '*', '--config', '-',
      '--header', 'Content-Type: application/json', '--data', '{}'], {
      input: `url = "${url}"\n`, encoding: 'utf8', timeout: 4000, stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (JSON.parse(response).ok !== false) throw new Error('Unexpected local auth response');
  } catch { return { ok: false, error: 'Could not verify the local Hysteria2 auth endpoint' }; }
  if (url === mode.url && unitIsActive('hysteria-server')) return { ok: true, changed: false };
  const authBlock = `auth:\n  type: http\n  http:\n    url: "${url}"\n`;
  const result = applyHysteriaCandidate(spliceHy2Auth(current, authBlock), () => {
    try {
      JSON.parse(requestHy2Stats(access, 'online', ['--retry', '3', '--retry-delay', '1', '--retry-connrefused']));
      return { ok: true };
    }
    catch { return { ok: false, error: 'Could not verify the Hysteria2 stats API after enabling live auth' }; }
  });
  return { ...result, changed: result.ok, error: redactLogText(result.error), rollbackError: redactLogText(result.rollbackError) };
}

// Rewrite /etc/hysteria/config.yaml's auth block from the DB and restart Hy2.
// Atomic: validate candidate → backup known-good → rename → restart → verify;
// on failure restore and restart the known-good file. Returns
// { ok, changed, error, active }.
function writeHysteriaConfig({ restart = true } = {}) {
  // If Hy2 was never installed there's no config to manage — no-op success so
  // user add/delete never fails just because Hy2 isn't present.
  if (!fs.existsSync(HY2_CONFIG)) {
    return { ok: true, changed: false, active: false, error: null, skipped: 'not-installed' };
  }
  let current = '';
  try { current = fs.readFileSync(HY2_CONFIG, 'utf8'); }
  catch (e) { return { ok: false, changed: false, active: false, error: 'read failed: ' + e.message }; }
  const auth = hy2AuthMode(current);
  if (auth.url) return syncHy2LiveSessions(current);
  if (auth.type && auth.type !== 'userpass') return { ok: true, changed: false, skipped: 'external-auth' };

  const users = getHy2Users();
  const authBlock = buildHy2AuthBlock(users, current);
  const next = spliceHy2Auth(current, authBlock);

  if (next === current) {
    // Nothing to change (idempotent). Optionally ensure it's running.
    let active = false;
    try { active = execSync('systemctl is-active hysteria-server 2>/dev/null', { timeout: 5000 }).toString().trim() === 'active'; } catch {}
    return { ok: true, changed: false, active, error: null };
  }

  let serviceResult = { ok: true, active: false, error: null };
  const transaction = applyFileTransaction({
    targetPath: HY2_CONFIG,
    content: next,
    mode: 0o640,
    validate: file => {
      const valid = hy2ConfigLooksValid(fs.readFileSync(file, 'utf8'));
      return { ok: valid, error: valid ? '' :
        'failed structural validation (missing listen/tls/auth)' };
    },
    afterWrite: () => hy2ChownConfig(HY2_CONFIG),
    apply: () => {
      serviceResult = restart ? reloadHysteria() : { ok: true, active: false, error: null };
      return serviceResult;
    },
    rollbackApply: () => reloadHysteria(),
  });
  if (!transaction.ok) {
    const rollback = transaction.rollbackError ? `; rollback failed: ${transaction.rollbackError}` : '';
    return { ok: false, changed: transaction.phase !== 'validate', active: false,
      error: `Hy2 config ${transaction.phase}: ${transaction.error}${rollback}`,
      rolledBack: transaction.rolledBack, backup: transaction.backup, previous: transaction.previous };
  }
  return { ok: true, changed: true, active: serviceResult.active, error: null,
    rolledBack: false, backup: transaction.backup, previous: transaction.previous };
}

function probeXrayEgress() {
  if (!xrayInstalled()) return { available: false, ip: null, error: 'Xray is not installed' };
  try {
    const ip = execFileSync('runuser', [
      '-u', 'xray', '--', 'curl', '-fsS', '--max-time', '8', 'https://api.ipify.org',
    ], { timeout: 10000 }).toString().trim();
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip))
      return { available: true, ip: null, error: 'probe returned no IPv4 address' };
    return { available: true, ip, error: null };
  } catch (error) {
    return { available: true, ip: null, error: 'Xray egress probe failed' };
  }
}

// Restart hysteria-server and verify it came up. Clears any lingering
// systemd "failed" state first (mirrors restartMieru's Bug-96 handling).
function reloadHysteria() {
  try { execSync('systemctl reset-failed hysteria-server 2>/dev/null || true', { timeout: 5000 }); } catch {}
  try {
    execSync('systemctl restart hysteria-server', { timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return { ok: false, active: false, error: unitLogError(e, 'hysteria-server') };
  }
  let active = false;
  try { active = execSync('systemctl is-active hysteria-server 2>/dev/null', { timeout: 8000 }).toString().trim() === 'active'; } catch {}
  if (!active) {
    let j = '';
    try { j = readUnitLog('hysteria-server', 15); } catch {}
    return { ok: false, active: false, error: 'hysteria-server not active after restart. ' + j.slice(-500) };
  }
  return { ok: true, active: true, error: null };
}

// Is Hy2 installed on this box? (binary + config present, or stack flag set.)
function hy2Installed() {
  try {
    return fs.existsSync(HY2_CONFIG) && fs.existsSync('/usr/local/bin/hysteria');
  } catch { return false; }
}

// ── Hy2 installer orchestrator — scripts/install_hysteria.sh ─────────────────
const HY2_INSTALL_SCRIPT = path.join(__dirname, '../scripts/install_hysteria.sh');

// Run install_hysteria.sh with env from cfg. USE_CADDY_CERT defaults to 1
// (reuse Caddy's cert — no second email). Returns { ok, output }.
function runInstallHysteria(opts = {}) {
  try {
    const env = Object.assign({}, process.env, {
      HY_DOMAIN:      String(cfg.domain || ''),
      HY_PORT:        String(opts.port || cfg.hy2Port || 443),
      HY_EMAIL:       String(cfg.adminEmail || 'admin@example.com'),
      // Bootstrap password is optional — the panel rewrites userpass from the
      // DB immediately after install. Pass empty so the map starts empty.
      HY_PASSWORD:    '',
      USE_CADDY_CERT: opts.useCaddyCert === false ? '0' : '1',
    });
    const out = execFileSync('bash', [HY2_INSTALL_SCRIPT], { timeout: 300000, env }).toString();
    return { ok: true, output: out };
  } catch (e) {
    return { ok: false, output: (e.stdout ? e.stdout.toString() : '') + (e.stderr ? e.stderr.toString() : e.message) };
  }
}

// ── naiveCascadeStatusText() — Bug 93 ────────────────────────────────────────
// The "Проверить статус" button used to only diagnose the Mieru cascade (Variant
// B), so a Naive-only cascade always showed "configured: 0 / inactive" — wildly
// misleading. This block diagnoses the Naive leg:
//   • whether an `upstream` line is present in the live Caddyfile
//   • `caddy-naive validate` result
//   • `systemctl is-active caddy-naive`
//   • egress IP measured THROUGH the naive upstream (curl -x https://u:p@exit:443)
// Credentials are redacted in the printed output.
function naiveCascadeStatusText() {
  const lines = [];
  lines.push('=== NAIVE CASCADE ===');

  const enabled = !!cfg.cascadeEnabled;
  const upstreamRaw = (cfg.cascadeNaiveUpstream || '').trim();
  const upstream = upstreamRaw ? normalizeUpstream(upstreamRaw) : '';
  const redact = (u) => u.replace(/\/\/([^:@/]+):([^@/]+)@/, '//$1:***@');

  lines.push(`cascadeEnabled : ${enabled}`);
  lines.push(`upstream (cfg) : ${upstream ? redact(upstream) : '(none)'}`);

  // 1) upstream present in the live Caddyfile?
  let inFile = false;
  try {
    if (fs.existsSync(resolvedCaddyFile)) {
      const c = fs.readFileSync(resolvedCaddyFile, 'utf8');
      inFile = /^\s*upstream\s+https:\/\//mi.test(c);
    }
  } catch {}
  lines.push(`upstream in Caddyfile : ${inFile ? 'yes' : 'no'}`);

  // 2) caddy-naive validate
  let validate = 'unknown';
  try {
    execSync(`${CADDY_BIN} validate --config '${resolvedCaddyFile}' --adapter caddyfile 2>&1`, { timeout: 15000 });
    validate = 'Valid';
  } catch (e) {
    const out = ((e.stdout && e.stdout.toString()) || (e.stderr && e.stderr.toString()) || e.message || '').trim();
    validate = 'INVALID: ' + out.split('\n').slice(-3).join(' ');
  }
  lines.push(`caddy validate : ${validate}`);

  // 3) systemctl is-active caddy-naive
  let active = 'unknown';
  try { active = execSync('systemctl is-active caddy-naive 2>/dev/null', { timeout: 5000 }).toString().trim(); }
  catch (e) { active = (e.stdout ? e.stdout.toString().trim() : '') || 'inactive'; }
  lines.push(`caddy-naive    : ${active}`);
  if (active !== 'active') {
    const err = collectCaddyError(null);
    if (err) lines.push('  ↳ ' + err.split('\n').join('\n  ↳ '));
  }

  // 4) egress IP through the naive upstream itself.
  if (enabled && upstream) {
    let egress = '';
    try {
      // -x routes through the exit's forward proxy; api.ipify.org returns the
      // public IP the request egressed from (= exit node IP when cascade works).
      egress = execSync(
        `curl -fsS --max-time 12 -x '${upstream}' https://api.ipify.org 2>/dev/null`,
        { timeout: 15000 }
      ).toString().trim();
    } catch (e) {
      egress = 'FAILED (' + ((e.stderr && e.stderr.toString().trim()) || e.message || 'no response') + ')';
    }
    lines.push(`egress via upstream : ${egress || '(empty)'}`);
  } else {
    lines.push('egress via upstream : (cascade not enabled / no upstream)');
  }

  return lines.join('\n');
}

// BUG-176 ("Failed to fetch" when toggling Hy2 / saving a user): a user CRUD
// call ran applyAllConfigs() SYNCHRONOUSLY before responding. That serially
// restarts caddy-naive (~20s budget), mita, AND hysteria-server (~20s) — the
// combined wall-time could exceed the browser/reverse-proxy idle window, so the
// fetch connection was dropped and the UI showed "Failed to fetch", even though
// the DB write had already succeeded (hence "reopen and it's there"). Fix: run
// the heavy service apply in the BACKGROUND and let the request return as soon
// as the DB write is durable. The last result is cached so the UI can poll it.
function xrayInstalled() {
  return fs.existsSync(XRAY_BIN) && fs.existsSync(XRAY_CONFIG);
}

function getVlessUsers() {
  return getAllUsers().map(parseUserRow)
    .filter(user => userAccessActive(user))
    .filter(user => user.protocols.includes('vless'))
    .map(user => ({ id: user.vless_uuid, email: user.username, vlessProfiles: user.vlessProfiles }));
}

function getVlessRealitySettings() {
  const current = JSON.parse(fs.readFileSync(XRAY_CONFIG, 'utf8'));
  const privateKey = current?.inbounds?.[0]?.streamSettings?.realitySettings?.privateKey;
  const reality = cfg.vlessReality || {};
  return {
    port: cfg.vlessPort, host: cfg.domain || cfg.serverIp,
    serverName: reality.serverName, target: reality.target,
    privateKey, publicKey: reality.publicKey, shortId: reality.shortId,
    tuning: cfg.xrayTuning, logLevel: cfg.xrayLogLevel,
    realityEnabled: cfg.stack?.vlessReality !== false,
  };
}

function buildManagedXrayConfig() {
  const xhttp = cfg.stack && cfg.stack.vlessXhttp ? {
    enabled: true, port: cfg.vlessXhttpPort,
    host: cfg.vlessXhttp && cfg.vlessXhttp.host,
    path: cfg.vlessXhttp && cfg.vlessXhttp.path,
  } : undefined;
  return JSON.stringify(buildXrayRealityConfig(getVlessRealitySettings(), getVlessUsers(), xhttp,
    cfg.vlessNamedProfiles ? readNamedVlessProfiles(cfg) : []), null, 2) + '\n';
}

function hasActiveXhttp() {
  return cfg.stack?.vless && (cfg.stack.vlessXhttp ||
    cfg.vlessNamedProfiles?.some(profile => profile.enabled && profile.type === 'xhttp'));
}

function validateXrayConfig(file) {
  return validateXrayConfigFile(XRAY_BIN, file);
}

function configMatches(file, content, json = false) {
  try {
    const current = fs.readFileSync(file, 'utf8');
    return current === content || (json && require('node:util').isDeepStrictEqual(JSON.parse(current), JSON.parse(content)));
  } catch { return false; }
}

function unitIsActive(unit) {
  try {
    return execFileSync('systemctl', ['is-active', unit], { timeout: 5000,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'active';
  } catch { return false; }
}

function applyXrayService() {
  try {
    execFileSync('systemctl', ['restart', 'xray'], { timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
    // A process that crashes immediately can briefly be reported as active
    // before systemd enters its restart loop. Require an exact, stable state.
    execFileSync('sleep', ['1'], { timeout: 2000 });
    const state = execFileSync('systemctl', ['is-active', 'xray'], { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
      .toString().trim();
    if (state !== 'active') throw new Error(`xray.service is ${state || 'not active'}`);
    return { ok: true };
  } catch (error) { return { ok: false, error: unitLogError(error, 'xray') }; }
}

function restoreXrayService() {
  // A failed candidate can consume the systemd start budget. The known-good
  // configuration is back on disk before we grant it a fresh start attempt.
  try {
    execFileSync('systemctl', ['reset-failed', 'xray'], { timeout: 5000, stdio: 'ignore' });
  } catch {}
  return applyXrayService();
}

function applyXrayConfig() {
  if (!xrayInstalled() || !(cfg.stack && cfg.stack.vless))
    return { ok: true, changed: false, active: false, skipped: 'not-installed-or-disabled' };
  let result;
  try {
    const content = buildManagedXrayConfig();
    if (configMatches(XRAY_CONFIG, content, true) && unitIsActive('xray')) {
      return { ok: true, changed: false, active: true, skipped: 'unchanged' };
    }
    result = applyFileTransaction({
      targetPath: XRAY_CONFIG,
      content,
      mode: 0o640,
      validate: validateXrayConfig,
      afterWrite: file => {
        execFileSync('chown', ['root:xray', file], { timeout: 5000 });
      },
      apply: applyXrayService,
      rollbackApply: restoreXrayService,
    });
  } catch (error) {
    return { ok: false, changed: false, active: false, error: error.message };
  }
  return { ...result, changed: result.ok, active: result.ok };
}

function applyXhttpStackTransaction({ allowDisabled = false } = {}) {
  if (!xrayInstalled() || !(cfg.stack && cfg.stack.vless) ||
      (!allowDisabled && !hasActiveXhttp()))
    return { ok: true, changed: false, skipped: 'not-installed-or-disabled' };
  const items = [
    {
      targetPath: XRAY_CONFIG, content: buildManagedXrayConfig(), mode: 0o640,
      validate: validateXrayConfig,
      afterWrite: file => execFileSync('chown', ['root:xray', file], { timeout: 5000 }),
      apply: applyXrayService, rollbackApply: restoreXrayService,
    },
    {
      targetPath: resolvedCaddyFile, content: buildCaddyfile(cfg, getAllUsers()), mode: 0o640,
      validate: validateCaddyfile, afterWrite: fixCaddyPerms,
      apply: applyCaddyConfig, rollbackApply: applyCaddyConfig,
    },
  ];
  const changed = items.filter((item, index) => !configMatches(item.targetPath, item.content, index === 0) ||
    !unitIsActive(index === 0 ? 'xray' : 'caddy-naive'));
  if (!changed.length) return { ok: true, changed: false, active: true, skipped: 'unchanged' };
  const result = changed.length === 2 ? applyMultiFileTransaction({ items }) : applyFileTransaction(changed[0]);
  const backups = result.backups || items.map(item => item === changed[0] ? result.backup : null);
  return { ...result, changed: result.ok, active: result.ok, backups,
    touched: { xray: changed.includes(items[0]), caddy: changed.includes(items[1]) },
    xrayBackup: backups[0] || null, caddyBackup: backups[1] || null };
}

let _lastApplyResult = { caddyOk: true, mitaOk: true, hy2Ok: true, xrayOk: true,
                         caddyError: '', mitaError: '', hy2Error: '', xrayError: '', servicesReloaded: true,
                         at: null, running: false };
let _applyQueued = false;
let _applyDrain;
let configOperationTail = Promise.resolve();
let exclusiveConfigOperation;

function enqueueConfigOperation(run) {
  const result = configOperationTail.then(run);
  configOperationTail = result.catch(() => {});
  return result;
}

function runApplyWorker(operation, request) {
  if (!operation && cfg.trafficPattern && cfg.trafficPattern !== 'NOOP') getStableTrafficSeed();
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: {
      type: 'apply-configs', config: cfg, operation, request, persisted: !!db,
      users: operation && db ? [] : getAllUsers(),
      adoptedMita: !operation && cfg.mieruAdoptionPending ? adoptedMitaState(db) : null,
    } });
    let result;
    let failure;
    worker.once('message', value => { result = value; });
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => {
      if (code === 0 && result && !failure) resolve(result);
      else reject(failure || new Error(`Configuration worker exited without a result (code ${code})`));
    });
  });
}

function offloadConfigOperation(handler) {
  return async (req, res, next) => {
    const operation = enqueueConfigOperation(async () => {
      const { response, config, users } = await runApplyWorker(handler.name, { body: req.body, params: req.params });
      cfg = config;
      if (!db) {
        memUsers.clear();
        for (const user of users) memUsers.set(user.id, user);
      }
      if (handler === restorePanelBackup && response.status === 200 && installedHy2AuthMode().url) applyAllConfigsAsync();
      return response;
    });
    const settled = operation.catch(() => {});
    exclusiveConfigOperation = settled;
    settled.then(() => {
      if (exclusiveConfigOperation === settled) exclusiveConfigOperation = undefined;
    });
    try {
      const { status, body } = await operation;
      res.status(status).json(body);
    } catch (error) { next(error); }
  };
}

// Kick a background apply. Coalesces bursts (multiple CRUD ops in quick
// succession) into a single trailing run so we never pile up restarts.
function applyAllConfigsAsync() {
  _lastApplyResult.running = true;
  _applyQueued = true;
  if (!_applyDrain) {
    _applyDrain = new Promise(resolve => setImmediate(resolve)).then(async () => {
      while (_applyQueued) {
        _applyQueued = false;
        let r;
        try { r = await enqueueConfigOperation(() => runApplyWorker()); }
        catch (error) {
          const message = redactLogText(error.message);
          r = { caddyOk: false, mitaOk: false, hy2Ok: false, xrayOk: false,
            caddyError: message, mitaError: message, hy2Error: message, xrayError: message,
            rolledBack: {}, backups: {}, servicesReloaded: false };
        }
        _lastApplyResult = { ...r, at: new Date().toISOString(), running: _applyQueued };
      }
      return _lastApplyResult;
    }).finally(() => { _applyDrain = null; });
  }
  return _applyDrain;
}

// ── applyAllConfigs() — unified pipeline ─────────────────────────────────────
// Rebuilds Caddyfile, (re)starts Caddy, rebuilds mita state, applies mita config.
// Called after every user CRUD operation.
// Bug 89: creating a naive key used to "not work" until `update.sh --force`,
// because writeCaddyfileAtomic left the file root:root (Bug 90) and reloadCaddy
// silently failed/kept the old config (Bug 91). With the chown in
// writeCaddyfileAtomic and the full restart+verify in applyCaddyConfig, a new
// key now activates immediately. We also surface the real caddy error.
function applyAllConfigs() {
  let caddyOk = false, mitaOk = false, hy2Ok = true, xrayOk = true;
  let caddyError = '', mitaError = '', hy2Error = '', xrayError = '';
  let caddyResult = null, hy2Result = null, xrayResult = null;
  const coupledXhttp = hasActiveXhttp();
  if (coupledXhttp) {
    try {
      const r = applyXhttpStackTransaction();
      caddyResult = { ...r, skipped: r.skipped || (r.touched?.caddy === false ? 'unchanged' : null) };
      xrayResult = { ...r, skipped: r.skipped || (r.touched?.xray === false ? 'unchanged' : null) };
      caddyOk = r.ok || r.touched?.caddy === false;
      xrayOk = r.ok || r.touched?.xray === false;
      if (!r.ok) {
        const rollback = r.rollbackError ? `; rollback failed: ${r.rollbackError}` : '';
        if (!caddyOk) caddyError = `${r.error}${rollback}`;
        if (!xrayOk) xrayError = `${r.error}${rollback}`;
      }
    } catch (e) { caddyError = xrayError = e.message; caddyOk = xrayOk = false; }
  } else {
    try {
      const content = buildCaddyfile(cfg, getAllUsers());
      const r = applyCaddyTransaction(content); caddyResult = r;
      caddyOk = r.ok;
      if (!r.ok) {
        caddyError = r.error;
        console.error('[CADDY] apply failed:', r.error);
      }
    } catch (e) { caddyError = e.message; console.error('[CADDY]', e.message); }
  }
  try { mitaOk = applyMitaConfig(); mitaError = mitaOk ? '' : getLastMitaError(); }
  catch (e) { mitaError = commandLogError(e); }
  if (!mitaOk) console.error('[MITA] apply failed:', mitaError);
  // Hy2: only acts when installed (config file present); otherwise it's a
  // no-op success so user CRUD never fails just because Hy2 isn't deployed.
  try {
    const h = writeHysteriaConfig(); hy2Result = h;
    hy2Ok = h.ok;
    if (!h.ok) { hy2Error = h.error || ''; console.error('[HY2] apply failed:', h.error); }
  } catch (e) { hy2Ok = false; hy2Error = e.message; console.error('[HY2]', e.message); }
  if (!coupledXhttp) {
    try {
      const x = applyXrayConfig(); xrayResult = x;
      xrayOk = x.ok;
      if (!x.ok) { xrayError = x.error || ''; console.error('[XRAY] config phase=%s:', x.phase || 'apply', xrayError); }
    } catch (e) { xrayOk = false; xrayError = e.message; console.error('[XRAY]', e.message); }
  }
  return { caddyOk, mitaOk, hy2Ok, xrayOk, caddyError, mitaError, hy2Error, xrayError,
           skipped: {
             caddy: caddyResult?.skipped || null,
             mieru: lastMitaTransaction?.skipped || null,
             hysteria2: hy2Result?.skipped || (hy2Result?.ok && !hy2Result.changed ? 'unchanged' : null),
             xray: xrayResult?.skipped || null,
           },
           rolledBack: {
             caddy: !!(caddyResult && caddyResult.rolledBack),
             mieru: !!(lastMitaTransaction && lastMitaTransaction.rolledBack),
             hysteria2: !!(hy2Result && hy2Result.rolledBack),
             xray: !!(xrayResult && xrayResult.rolledBack),
           },
           backups: {
             caddy: caddyResult && (caddyResult.caddyBackup || caddyResult.backup),
             mieru: lastMitaTransaction && lastMitaTransaction.backup,
             hysteria2: hy2Result && hy2Result.backup,
             xray: xrayResult && (xrayResult.xrayBackup || xrayResult.backup),
           },
           servicesReloaded: caddyOk && mitaOk && hy2Ok && xrayOk };
}

// ── Express app ───────────────────────────────────────────────────────────────
if (applySnapshot) {
  if (applySnapshot.operation) {
    const operations = { restorePanelBackup, changePanelConfig, changeNaivePort, changeMieruPorts,
      changeXhttp, changeRealityProfile, changeNamedVlessProfile, rebuildXray, changeXrayLogLevel, tuneXray, tuneNaive, changeRealityTarget, installXray,
      tuneHysteria, installHysteria, enrollHysteriaUsers, changeHysteriaPort, enableHy2LiveAuth, tuneMieru,
      changeMieruTrafficPattern, toggleMieruUdp, changeProbeSecret, changeProbeMode, controlVpnService,
      reloadCaddyForTls };
    if (!Object.hasOwn(operations, applySnapshot.operation)) throw new Error('Unsupported configuration operation');
    const response = { status: 200 };
    const reply = {
      status(code) { response.status = code; return this; },
      json(body) { response.body = body; return this; },
    };
    operations[applySnapshot.operation](applySnapshot.request, reply);
    if (!Object.hasOwn(response, 'body')) throw new Error('Configuration operation returned no response');
    const users = db ? [] : getAllUsers();
    if (db) db.close();
    parentPort.postMessage({ response, config: cfg, users });
  } else parentPort.postMessage(applyAllConfigs());
  return;
}

const app    = express();
const server = http.createServer(app);

// The daemon connects directly to the panel listener. Do not send this URL or
// its request body through the normal access logger, proxy or session middleware.
app.post(`${HY2_AUTH_PATH}/:token`, (req, res, next) => {
  try {
    const local = ['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (!local || req.headers.forwarded || req.headers['x-forwarded-for'] ||
        !equalHy2Secret(req.params.token, localHy2Token())) return res.sendStatus(404);
    next();
  } catch { res.sendStatus(404); }
}, express.json({ limit: '16kb' }), (req, res) => {
  if (!cfg.stack?.hy2) return res.json({ ok: false });
  res.json(authenticateHy2(req.body?.auth, req.params.token, getUserByUsername,
    user => parseUserRow(user).protocols.includes('hy2') && userAccessActive(user)));
});

let sessionSecret;
try { sessionSecret = loadSessionSecret(resolvedDb); }
catch {
  console.warn('[CONFIG] Could not load the persistent session secret');
  sessionSecret = crypto.randomBytes(64).toString('hex');
}
configurePanelProxy(app, sessionSecret);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc:      ["'self'"],
      scriptSrc:       ["'self'"],
      // Bug CSP: script-src-attr 'none' prevents inline event handlers
      scriptSrcAttr:   ["'none'"],
      styleSrc:        ["'self'", "'unsafe-inline'",
                        'https://fonts.googleapis.com',
                        'https://fonts.gstatic.com'],
      fontSrc:         ["'self'", 'https://fonts.gstatic.com'],
      connectSrc:      ["'self'", 'ws:', 'wss:', 'https://fonts.googleapis.com'],
      imgSrc:          ["'self'", 'data:', 'blob:'],
      mediaSrc:        ["'none'"],
      objectSrc:       ["'none'"],
      frameAncestors:  ["'none'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));

app.use(morgan(':date[iso] [HTTP] :method :url :status :response-time ms', {
  stream: { write: writePanelLog }
}));
// v1.6.0: backup import can be a large JSON (many users + full config), so lift
// the default 100kb body cap to 25mb. All other endpoints send tiny bodies, so
// this only matters for POST /api/backup/import.
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: false }));

app.use(session({
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  // v1.4.0: cookie Path is explicitly '/'. Externally the panel is served behind
  // Caddy's `handle_path /<webBasePath>/*`, which STRIPS the prefix before the
  // request reaches the panel — so the app always sees paths at the root and the
  // cookie scoped to '/' survives a webBasePath change (no forced re-login).
  cookie: { path: '/', secure: false, httpOnly: true, maxAge: 86400000, sameSite: 'lax' }
}));

// Rate limits
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20,  message: { error: 'Too many attempts' } });
const apiLimiter   = rateLimit({ windowMs:      60 * 1000, max: 300, message: { error: 'Rate limit exceeded' } });
const openFluxSecretLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10,
  message: { error: 'Too many secret export attempts' } });
const backupSecretLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10,
  message: { error: 'Too many backup password attempts' } });
const totpLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10,
  message: { error: 'Too many two-factor attempts' } });
app.use('/api/', apiLimiter);
app.use('/api/', (req, res, next) => {
  const method = String(req.method || '').toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method) || !req.session?.authenticated) return next();
  const event = {
    ts: new Date().toISOString(),
    username: String(req.session.username || 'admin').slice(0, 128),
    method: method.slice(0, 16),
    path: String(req.path || '/').slice(0, 512),
    remoteAddress: String(req.ip || req.socket?.remoteAddress || '').slice(0, 128),
    started: Date.now(),
  };
  res.once('finish', async () => {
    if (!db) return;
    const durationMs = Math.max(0, Date.now() - event.started);
    try {
      while (exclusiveConfigOperation) await exclusiveConfigOperation;
      db.prepare(`INSERT INTO admin_audit
        (ts,username,method,path,status,remoteAddress,durationMs) VALUES (?,?,?,?,?,?,?)`)
        .run(event.ts, event.username, event.method, event.path, res.statusCode,
          event.remoteAddress, durationMs);
      db.prepare(`DELETE FROM admin_audit WHERE id NOT IN
        (SELECT id FROM admin_audit ORDER BY id DESC LIMIT ?)`)
        .run(ADMIN_AUDIT_LIMIT);
    } catch (error) {
      console.error('[AUDIT] failed to persist administrator action:', error.message);
    }
  });
  next();
});
app.use('/api/', csrfProtection);
app.use('/api/', maintenanceProtection(() => cfg.maintenanceMode === true));
app.use('/api/', (req, res, next) => {
  const writes = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  const route = req.path.replace(/\/+$/, '').toLowerCase();
  if (!writes || (route !== '/login' && !req.session?.authenticated) ||
      route === '/logout' || adminUpdatePaths.includes(route)) return next();
  if (panelUpdater.busy()) return res.status(423).json({ error: 'An update is running', code: 'updateBusy' });
  activeAdminWrites++;
  res.once('close', () => { activeAdminWrites--; });
  next();
});
app.use('/api/', async (req, res, next) => {
  // Direct operator changes use the same live files as the background worker.
  // Wait before mutation; ordinary user CRUD and all HTTP reads can keep running.
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const changesFiles = req.session?.authenticated &&
      /^\/(?:config(?:\/|$)|settings\/|service\/|backup\/import\/?$|panel\/external-access\/?$)/i.test(req.path);
    try {
      while (exclusiveConfigOperation || (changesFiles && _applyDrain)) {
        await (exclusiveConfigOperation || _applyDrain);
      }
    } catch (error) { return next(error); }
  }
  if (!res.destroyed) next();
});
app.use('/api/', operationBackupMiddleware(writeSafetyBackup));

// Static files
const publicDirectory = path.join(__dirname, '../public');
const panelIndex = fs.readFileSync(path.join(publicDirectory, 'index.html'), 'utf8')
  .replace(/(src|href)="(app\.js|style\.css)"/g, (_attribute, attribute, file) => {
    const revision = crypto.createHash('sha256').update(fs.readFileSync(path.join(publicDirectory, file))).digest('hex').slice(0, 16);
    return `${attribute}="${file}?v=${revision}"`;
  });
function sendPanelIndex(_req, res) {
  res.set('Cache-Control', 'no-store').type('html').send(panelIndex);
}
const qrBrowserScript = require.resolve('qrcode-generator');
app.get('/assets/qrcode.js', (_req, res) => res.sendFile(qrBrowserScript));
app.get(['/', '/index.html'], sendPanelIndex);
app.use(express.static(publicDirectory, { index: false }));

// ── Auth middleware ───────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  if (req.session?.authenticated) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
  res.redirect('/');
}

app.get('/api/maintenance', requireAuth, (_req, res) => {
  res.json({ enabled: cfg.maintenanceMode === true });
});

app.post('/api/maintenance', requireAuth, (req, res) => {
  const password = String(req.body?.password || '');
  if (!cfg.adminPassHash || !bcrypt.compareSync(password, cfg.adminPassHash))
    return res.status(403).json({ error: 'Administrator password confirmation failed' });
  const previous = cfg.maintenanceMode === true;
  cfg.maintenanceMode = req.body?.enabled === true;
  if (!saveConfig()) {
    cfg.maintenanceMode = previous;
    return res.status(500).json({ error: 'Could not persist maintenance mode' });
  }
  res.json({ enabled: cfg.maintenanceMode });
});

// OpenFlux remains a separately namespaced, opt-in subsystem. Its routes invoke
// only the isolated lifecycle CLI and never rebuild or restart the main stack.
registerOpenFluxRoutes(app, requireAuth, openFluxService,
  password => !!(cfg.adminPassHash && bcrypt.compareSync(password, cfg.adminPassHash)),
  openFluxSecretLimiter);

app.get('/api/update-check', requireAuth, async (_req, res) => {
  res.json(await checkForPanelUpdate(readPanelVersion()));
});

app.get('/api/updates', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(await readUpdateInventory(readPanelVersion(), { refresh: req.query.refresh === '1' })); }
  catch { res.status(503).json({ error: 'Update inventory unavailable' }); }
});

app.get('/api/updates/panel', requireAuth, async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json({ job: await panelUpdater.status() }); }
  catch { res.status(503).json({ error: 'Panel update status unavailable' }); }
});

function startManagedUpdate(kind, currentVersion) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const password = req.body?.password;
    if (typeof password !== 'string' || password.length > 1024 ||
        !cfg.adminPassHash || !bcrypt.compareSync(password, cfg.adminPassHash))
      return res.status(403).json({ error: 'Administrator password confirmation failed', code: 'updatePassword' });
    try {
      const job = await panelUpdater.start({ kind, commit: req.body?.commit, currentVersion,
        seamless: kind === 'caddy' && req.body?.seamless === true,
        canStart: () => !activeAdminWrites && !_applyDrain && !exclusiveConfigOperation && !inflightCreates.size });
      res.status(202).json({ job });
    } catch (error) {
      res.status(error.status || 503).json({ error: error.status ? error.message : 'Update could not be started',
        code: error.code && error.status ? error.code : 'updateFailed' });
    }
  };
}
app.post('/api/updates/panel', requireAuth, backupSecretLimiter, startManagedUpdate('panel', readPanelVersion));
app.post('/api/updates/xray', requireAuth, backupSecretLimiter, startManagedUpdate('xray', readInstalledXray));
app.post('/api/updates/caddy', requireAuth, backupSecretLimiter, startManagedUpdate('caddy', readInstalledCaddy));
for (const kind of additionalUpdateKinds) {
  app.post(`/api/updates/${kind}`, requireAuth, backupSecretLimiter, startManagedUpdate(kind,
    catalog => readAdditionalInstalled(kind, catalog)));
}

app.post('/api/settings/tuning/preview', requireAuth, (req, res) => {
  try {
    const component = String(req.body?.component || '');
    const settings = normalizeTuning(component, req.body?.settings);
    const diff = settingsDiff(currentTuning(component), settings);
    recordTuning(component, 'recommendation', settings, diff);
    res.json({ component, settings, diff });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.get('/api/settings/tuning/history', requireAuth, (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  if (!db) return res.json({ history: [] });
  const rows = db.prepare(`SELECT id,ts,component,event,settingsJson,diffJson
    FROM tuning_history ORDER BY id DESC LIMIT ?`).all(limit).map(row => ({
      id: row.id, ts: row.ts, component: row.component, event: row.event,
      settings: JSON.parse(row.settingsJson), diff: JSON.parse(row.diffJson),
    }));
  res.json({ history: rows });
});

// ── Auth routes ───────────────────────────────────────────────────────────────
app.post('/api/login', loginLimiter, (req, res) => {
  const { username, password, totp } = req.body;
  if (!username || !password)
    return res.status(400).json({ error: 'Missing credentials' });

  const isAdmin =
    username === cfg.adminUser &&
    cfg.adminPassHash &&
    bcrypt.compareSync(password, cfg.adminPassHash);

  if (!isAdmin) return res.status(401).json({ error: 'Invalid credentials' });
  if (cfg.totpEnabled) {
    if (!totp) return res.status(401).json({ error: 'Two-factor code required', code: 'TOTP_REQUIRED' });
    const counter = verifyTotp(cfg.totpSecret, totp, { lastCounter: cfg.totpLastCounter });
    if (counter === null) return res.status(401).json({ error: 'Invalid credentials' });
    cfg.totpLastCounter = counter;
    if (!saveConfig()) return res.status(500).json({ error: 'Could not persist two-factor state' });
  }
  req.session.regenerate(error => {
    if (error) return res.status(500).json({ error: 'Could not establish session' });
    req.session.authenticated = true;
    req.session.username = username;
    req.session.csrfToken = newCsrfToken();
    req.session.save(saveError => {
      if (saveError) return res.status(500).json({ error: 'Could not persist session' });
      res.json({ ok: true, username, csrfToken: req.session.csrfToken });
    });
  });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', requireAuth, (req, res) => {
  if (!req.session.csrfToken) req.session.csrfToken = newCsrfToken();
  res.json({ username: req.session.username, authenticated: true, csrfToken: req.session.csrfToken });
});

app.get('/api/totp/status', requireAuth, (_req, res) => {
  res.json({ enabled: cfg.totpEnabled === true });
});

app.post('/api/totp/setup', requireAuth, totpLimiter, (req, res) => {
  const password = String(req.body?.password || '');
  if (!cfg.adminPassHash || !bcrypt.compareSync(password, cfg.adminPassHash))
    return res.status(401).json({ error: 'Current password incorrect' });
  if (cfg.totpEnabled) return res.status(409).json({ error: 'Two-factor authentication is already enabled' });
  const secret = generateSecret();
  req.session.pendingTotpSecret = secret;
  req.session.save(error => {
    if (error) return res.status(500).json({ error: 'Could not persist TOTP setup session' });
    res.set('Cache-Control', 'no-store');
    res.json({ secret, otpauthUrl: otpauthUrl({ secret, account: cfg.adminUser || 'admin' }) });
  });
});

app.post('/api/totp/enable', requireAuth, totpLimiter, (req, res) => {
  const secret = req.session.pendingTotpSecret;
  if (!secret) return res.status(409).json({ error: 'Start TOTP setup first' });
  const counter = verifyTotp(secret, req.body?.code, { lastCounter: -1 });
  if (counter === null) return res.status(400).json({ error: 'Invalid two-factor code' });
  cfg.totpSecret = secret;
  cfg.totpEnabled = true;
  cfg.totpLastCounter = counter;
  if (!saveConfig()) return res.status(500).json({ error: 'Could not persist TOTP configuration' });
  delete req.session.pendingTotpSecret;
  req.session.save(error => {
    if (error) return res.status(500).json({ error: 'TOTP enabled but session cleanup failed' });
    res.json({ ok: true, enabled: true });
  });
});

app.post('/api/totp/disable', requireAuth, totpLimiter, (req, res) => {
  if (!cfg.totpEnabled) return res.json({ ok: true, enabled: false });
  const password = String(req.body?.password || '');
  if (!cfg.adminPassHash || !bcrypt.compareSync(password, cfg.adminPassHash))
    return res.status(401).json({ error: 'Current password incorrect' });
  if (verifyTotp(cfg.totpSecret, req.body?.code, { lastCounter: -1 }) === null)
    return res.status(400).json({ error: 'Invalid two-factor code' });
  cfg.totpEnabled = false;
  cfg.totpSecret = '';
  cfg.totpLastCounter = -1;
  if (!saveConfig()) return res.status(500).json({ error: 'Could not persist TOTP configuration' });
  res.json({ ok: true, enabled: false });
});

// ── Config API ────────────────────────────────────────────────────────────────
app.get('/api/config', requireAuth, (req, res) => {
  // v1.4.0: never leak the panel basic-auth bcrypt hash to the browser — expose
  // a boolean "set" flag instead so the UI can show whether a password exists.
  const { adminPassHash, panelBasicAuthHash, totpSecret, totpLastCounter, ...safe } = cfg;
  safe.totpEnabled = cfg.totpEnabled === true;
  safe.panelBasicAuthSet = !!panelBasicAuthHash;
  // Bug 143 (recurring): the UI also reads `version` from here (loadConfig +
  // settings render). The in-memory cfg.version can lag behind after an update
  // until the process restarts, so always serve the LIVE version (same single
  // source as /api/status) — this is what makes the header reflect the new
  // VERSION immediately after update.sh, with no manual edits.
  safe.version = readPanelVersion();
  // Never expose secrets to the browser. Mask the cascade exit password and the
  // legacy native-egress proxy passwords; expose a boolean "set" flag instead.
  if (safe.cascadeMieru && typeof safe.cascadeMieru === 'object') {
    const { pass, ...cm } = safe.cascadeMieru;
    safe.cascadeMieru = { ...cm, pass: !!pass };   // pass becomes true/false
  }
  if (safe.cascadeMieruEgress && Array.isArray(safe.cascadeMieruEgress.proxies)) {
    safe.cascadeMieruEgress = {
      ...safe.cascadeMieruEgress,
      proxies: safe.cascadeMieruEgress.proxies.map(p => {
        if (p && p.socks5Authentication) {
          const { password, ...auth } = p.socks5Authentication;
          return { ...p, socks5Authentication: { ...auth, password: !!password } };
        }
        return p;
      })
    };
  }
  // v1.9.5: never leak federation secrets to the browser.
  //  • federationToken (THIS node's bearer) → boolean federationTokenSet.
  //  • each hub node's `token` → boolean `tokenSet` (the UI edits the list
  //    without ever seeing the raw peer tokens; POST preserves them by id).
  {
    const { federationToken, ...rest } = safe;
    Object.assign(safe, rest);
    delete safe.federationToken;
    safe.federationTokenSet = !!federationToken;
  }
  if (Array.isArray(safe.federationNodes)) {
    safe.federationNodes = safe.federationNodes.map(n => {
      const { token, ...meta } = n || {};
      return { ...meta, tokenSet: !!token };
    });
  }
  res.json(safe);
});

app.post('/api/config', requireAuth, offloadConfigOperation(changePanelConfig));
function changePanelConfig(req, res) {
  const previous = { ...cfg };
  const prevSubBase = cfg.subBaseUrl  || '';
  const prevFake    = cfg.fakeSiteUrl || '';   // v1.9.3: watch the masquerade URL too
  const prevFedNodes = Array.isArray(cfg.federationNodes) ? cfg.federationNodes : []; // v1.9.5
  let endpoints;
  let hy2Candidate;
  try { endpoints = endpointChanges(req.body, cfg); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  if (endpoints.domain && endpoints.domain !== cfg.domain && cfg.stack?.hy2 && hy2Installed()) {
    let tls;
    try { tls = planHy2DomainChange(fs.readFileSync(HY2_CONFIG, 'utf8'), endpoints.domain, cfg.domain); }
    catch { tls = { state: 'unverified_config' }; }
    if (tls.state !== 'matches') return res.status(409).json({
      error: 'Hysteria2 TLS is not ready for the requested VPN domain',
      code: 'HY2_TLS_DOMAIN_UNVERIFIED', tlsState: tls.state,
    });
    hy2Candidate = tls.candidate;
    if (hy2Candidate && (!unitIsActive('hysteria-server') || !unitIsActive('caddy-naive')))
      return res.status(409).json({ error: 'Hysteria2 and Caddy must be active before switching certificate paths' });
  }

  // The first-run flag is deliberately one-way through the public API. A
  // malformed value cannot suppress onboarding, and an authenticated client
  // cannot make the wizard reappear for every subsequent login.
  if (req.body.onboardingComplete !== undefined && req.body.onboardingComplete !== true)
    return res.status(400).json({ error: 'onboardingComplete accepts only true' });

  // v1.9.3: validate fakeSiteUrl BEFORE mutating cfg, so a bad value can never
  // be persisted or fed to buildCaddyfile(). Empty string is allowed (= reset
  // to the built-in default fake site). Non-empty must be a plain http(s) URL.
  if (req.body.fakeSiteUrl !== undefined) {
    const fu = String(req.body.fakeSiteUrl || '').trim();
    if (fu !== '' && !/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(fu)) {
      return res.status(400).json({ error: 'fakeSiteUrl must be a valid http(s):// URL or empty' });
    }
  }

  // v1.9.5: validate federationNodes BEFORE mutating cfg. It must be an array of
  // { name, url, token, enabled } objects with plausible http(s) urls. A bad
  // payload is rejected with 400 so a malformed list can never reach /sub.
  if (req.body.federationNodes !== undefined) {
    const arr = req.body.federationNodes;
    if (!Array.isArray(arr)) {
      return res.status(400).json({ error: 'federationNodes must be an array' });
    }
    for (const n of arr) {
      if (!n || typeof n !== 'object') {
        return res.status(400).json({ error: 'each federation node must be an object' });
      }
      const url = String(n.url || '').trim();
      if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(url)) {
        return res.status(400).json({ error: 'each federation node needs a valid http(s):// url' });
      }
    }
  }

  Object.assign(cfg, endpoints);
  ['naivePort', ...(!Object.hasOwn(cfg, 'mieruPortBindings') ? ['mieruPortStart', 'mieruPortEnd', 'udpEnabled'] : []),
   'trafficPattern','mtu','language',
   'probeSecret','fakeSiteUrl','serverFlag',
   'federationToken','federationNodes','onboardingComplete'].forEach(k => {
    if (req.body[k] !== undefined) cfg[k] = req.body[k];
  });
  // v1.9.5: normalize federationToken (trim; empty allowed = node role off).
  if (typeof cfg.federationToken === 'string') {
    cfg.federationToken = cfg.federationToken.trim();
  }
  // v1.9.5: normalize federationNodes — assign stable ids, coerce fields, strip
  // trailing slash on urls, default enabled=true. Never touched by Caddy; used
  // live by /sub, so edits are instant and cannot break the local server.
  //
  // Token preservation: GET /api/config never returns node tokens (only a
  // `tokenSet` boolean), so the browser sends back an empty/placeholder token
  // for an existing node it didn't edit. When an incoming node matches a known
  // id and carries no fresh token, we KEEP the previously stored token instead
  // of wiping it — so re-saving the list from the UI can never blank a secret.
  if (Array.isArray(cfg.federationNodes)) {
    const prevById = new Map((prevFedNodes || []).map(n => [String(n.id), n]));
    cfg.federationNodes = cfg.federationNodes.map(n => {
      const id  = String(n.id || crypto.randomBytes(6).toString('hex'));
      let token = String(n.token || '').trim();
      if (!token && prevById.has(id)) token = String(prevById.get(id).token || '');
      return {
        id,
        name:    String(n.name || '').trim().slice(0, 64),
        url:     String(n.url || '').trim().replace(/\/+$/, ''),
        token,
        enabled: n.enabled !== false,
      };
    });
  }
  // v1.9.4: normalize serverFlag (trim only; empty allowed = no flag). It's a
  // cosmetic display prefix, applied LIVE by the sub builders — no Caddy
  // rebuild, no service restart, so toggling it is instant and risk-free.
  if (typeof cfg.serverFlag === 'string') {
    cfg.serverFlag = cfg.serverFlag.trim().slice(0, 32); // cap length, keep it a label
  }
  // v1.8.7: normalize subBaseUrl (trim; strip trailing slash; allow clearing).
  if (typeof cfg.subBaseUrl === 'string') {
    cfg.subBaseUrl = cfg.subBaseUrl.trim().replace(/\/+$/, '');
  }
  // v1.9.3: normalize fakeSiteUrl (trim; strip trailing slash; allow clearing).
  if (typeof cfg.fakeSiteUrl === 'string') {
    cfg.fakeSiteUrl = cfg.fakeSiteUrl.trim().replace(/\/+$/, '');
  }
  // v1.8.7 + v1.9.3: rebuild the Caddyfile if EITHER the sub domain OR the
  // masquerade (fake-site) URL changed. subBaseUrl affects the sub.<domain>
  // block + its TLS cert; fakeSiteUrl swaps the site block between file_server
  // (default fake site) and reverse_proxy (a real site). Both are best-effort +
  // logged and must never block the save (the config is already persisted).
  const subChanged  = (cfg.subBaseUrl  || '') !== prevSubBase;
  const fakeChanged = (cfg.fakeSiteUrl || '') !== prevFake;
  const subTlsChanged = ['subTlsMode', 'subTlsEmail', 'vpnTlsMode', 'vpnTlsEmail']
    .some(field => Object.hasOwn(endpoints, field));

  // v1.11.1 (SELF-HEAL): the `prev !== new` guards above only rebuild the
  // Caddyfile when a value CHANGES. If config.json and the on-disk Caddyfile
  // ever drift out of sync — e.g. subBaseUrl was written by install/restore or
  // a previous rebuild failed — re-saving the SAME value is a no-op, so the
  // Caddyfile can stay permanently stale (observed in the field: subBaseUrl set
  // in config.json but the sub-domain block, incl. /api/federation/*, missing
  // from the Caddyfile → hub deploy/undeploy hit probe_resistance and failed
  // 0/N). Fix: additionally compare the DESIRED Caddyfile against what is
  // actually on disk and rebuild on any drift. This is idempotent for healthy
  // single-server installs (desired === on-disk → no rebuild, no reload) and
  // heals the drift for everyone else. Also covers other Caddy-affecting fields
  // (probeMode/probeSecret, domain, naivePort, panel block, etc.) that had no
  // dedicated change-guard at all.
  let driftHeal = false;
  let desiredCaddyfile = null;
  try {
    desiredCaddyfile = buildCaddyfile(cfg, getAllUsers());
    const onDisk = fs.existsSync(resolvedCaddyFile)
      ? fs.readFileSync(resolvedCaddyFile, 'utf8')
      : '';
    if (desiredCaddyfile !== onDisk) driftHeal = true;
  } catch (e) {
    console.warn('[CONFIG] Caddyfile drift check failed (non-fatal):', e && e.message);
  }

  if (subChanged || fakeChanged || driftHeal || Object.keys(endpoints).length) {
    try {
      // Reuse the already-rendered desiredCaddyfile when available to avoid a
      // second build; fall back to a fresh build if the drift check threw.
      const result = hy2Candidate
        ? applyHy2DomainSwitch(previous, hy2Candidate, desiredCaddyfile || buildCaddyfile(cfg, getAllUsers()))
        : saveAndApplyCaddySettings(previous, desiredCaddyfile, { reloadOnly: subTlsChanged });
      if (!result.ok) return res.status(409).json(result);
      if (subChanged)
        console.log('[SUB] Caddy reloaded for subBaseUrl change ->', cfg.subBaseUrl || '(cleared)');
      if (fakeChanged)
        console.log('[FAKE] Caddy reloaded for fakeSiteUrl change ->', cfg.fakeSiteUrl || '(default fake site)');
      if (driftHeal && !subChanged && !fakeChanged)
        console.log('[HEAL] Caddyfile was stale vs config — rebuilt to re-sync (v1.11.1 self-heal)');
    } catch (e) {
      cfg = previous;
      return res.status(409).json({ error: e.message });
    }
  } else if (!saveConfig()) {
    cfg = previous;
    return res.status(500).json({ error: 'Could not persist panel settings' });
  }
  if (hy2Candidate) return res.json({ ok: true, hysteriaRestarted: true });
  // No caller consumes a config echo here. Returning cfg used to expose stored
  // Basic Auth, federation and cascade secrets after an otherwise harmless
  // settings write. Keep mutation responses deliberately content-free.
  res.json({ ok: true });
}

app.post('/api/config/password', requireAuth, (req, res) => {
  const { current, newPass } = req.body;
  if (!current || !newPass) return res.status(400).json({ error: 'Missing fields' });
  if (newPass.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  const valid = cfg.adminPassHash && bcrypt.compareSync(current, cfg.adminPassHash);
  if (!valid) return res.status(401).json({ error: 'Current password incorrect' });
  cfg.adminPassHash = bcrypt.hashSync(newPass, 12);
  saveConfig();
  const username = req.session.username;
  req.session.regenerate(error => {
    if (error) return res.status(500).json({ error: 'Password changed but session rotation failed; sign in again' });
    req.session.authenticated = true;
    req.session.username = username;
    req.session.csrfToken = newCsrfToken();
    req.session.save(saveError => {
      if (saveError) return res.status(500).json({ error: 'Password changed but session could not be persisted' });
      res.json({ ok: true, csrfToken: req.session.csrfToken });
    });
  });
});

// ── v1.6.0: Backup (export) / Restore (import) ───────────────────────────────
// Disaster-recovery: export EVERYTHING needed to bring a fresh server back to
// the exact same state — all users (INCLUDING plaintext passwords + bcrypt
// hashes, which are what regenerate the SAME working keys) and the full panel
// config (domains, ports, protocols, cascade/WARP, admin credentials).
//
// Why plaintext passwords are inside the encrypted payload: a NaiveProxy/Mieru key is
// `…://<user>:<pass>@…`. To make an existing client keep working after a
// server move, the restored server MUST reissue the identical user/pass. The
// bcrypt `passHash` alone cannot reproduce the plaintext, so we carry both.
// New exports wrap that payload in authenticated encryption; only legacy JSON
// imports may still contain these values directly.
//
// Restore is idempotent and non-destructive to the mechanism: it upserts users
// by id, writes the config, then rebuilds the Caddyfile + mita config and
// restarts the services — the very same code path used by every normal
// add/delete, so nothing bespoke can drift.
function buildPortableBackup() {
  const users = getAllUsers().map(u => ({
      id:        u.id,
      email:     u.email || null,
      username:  u.username,
      passHash:  u.passHash,
      password:  u.password || '',
      expiry:    u.expiry || null,
      protocols: u.protocols || '["naive","mieru"]',
      quotaMB:   u.quotaMB || 0,
      usedMB:    u.usedMB || 0,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      lastSeen:  u.lastSeen || null,
      sub_token: u.sub_token || null,
      bonus_links: u.bonus_links || null,
      vless_uuid: u.vless_uuid || null,
      vlessProfiles: readVlessProfiles(u.vlessProfiles),
      vlessUploadBytes: u.vlessUploadBytes || 0,
      vlessDownloadBytes: u.vlessDownloadBytes || 0,
      vlessLastUploadBytes: u.vlessLastUploadBytes || 0,
      vlessLastDownloadBytes: u.vlessLastDownloadBytes || 0,
      hy2Traffic: u.hy2Traffic || null,
      mieruAllowLoopbackIP: u.mieruAllowLoopbackIP ? 1 : 0,
      mieruAllowPrivateIP: u.mieruAllowPrivateIP ? 1 : 0,
      mieruHashedPassword: u.mieruHashedPassword ?? null
  }));
  return {
    format: BACKUP_FORMAT,
    schema: Object.hasOwn(cfg, 'mieruPortBindings') ? BACKUP_SCHEMA : 7,
    version: readPanelVersion(),
    exportedAt: new Date().toISOString(),
    config: cfg,
    users,
  };
}

function writeSafetyBackup(label) {
  return createOperationBackup(buildPortableBackup(), label);
}

function backupFilename(suffix) {
  const domainTag = (cfg.domain || 'server').replace(/[^A-Za-z0-9._-]/g, '_');
  const dateTag = new Date().toISOString().slice(0, 10);
  return `vertaflux-backup-${domainTag}-${dateTag}.${suffix}`;
}

app.post('/api/backup/export/encrypted', requireAuth, backupSecretLimiter, (req, res) => {
  const input = req.body || {};
  if (typeof input.adminPassword !== 'string' || !cfg.adminPassHash ||
      !bcrypt.compareSync(input.adminPassword, cfg.adminPassHash))
    return res.status(403).json({ error: 'Administrator password confirmation failed' });
  try {
    const envelope = encryptBackup(buildPortableBackup(), input.passphrase);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition',
      `attachment; filename="${backupFilename('enc.json')}"`);
    res.setHeader('Content-Type', 'application/json');
    res.json(envelope);
  } catch (e) {
    console.error('[BACKUP] encrypted export failed:', e && e.message);
    res.status(400).json({ error: 'Encrypted backup export failed: ' + (e && e.message) });
  }
});

app.post('/api/backup/inspect', requireAuth, backupSecretLimiter, (req, res) => {
  try {
    let backup = req.body && req.body.backup;
    if (backup && [ENCRYPTED_BACKUP_FORMAT, LEGACY_ENCRYPTED_BACKUP_FORMAT].includes(backup.format))
      backup = decryptBackup(backup, req.body && req.body.passphrase);
    validateBackup(backup);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      encrypted: !!(req.body && req.body.backup &&
        [ENCRYPTED_BACKUP_FORMAT, LEGACY_ENCRYPTED_BACKUP_FORMAT].includes(req.body.backup.format)),
      users: backup.users.length,
      domain: backup.config.domain || '',
      exportedAt: backup.exportedAt || null,
    });
  } catch (e) {
    res.status(400).json({ error: 'Backup inspection failed: ' + (e && e.message) });
  }
});

function requireMoveReady(incoming) {
  const reject = message => { throw Object.assign(new Error(message), { code: 'MOVE_NOT_READY' }); };
  const bind = process.env.PANEL_HOST || cfg.panelHost || '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(bind))
    reject('Open the destination panel through its loopback listener before restoring');
  if (!hasPublicVpnHost(incoming.domain)) reject('The backup does not have a public VPN domain');
  if (incoming.stack?.vless) {
    let matches = false;
    try {
      matches = xrayInstalled() &&
        realityKeyMatches(getVlessRealitySettings().privateKey, incoming.vlessReality?.publicKey);
    } catch { /* Missing or invalid destination Xray configuration. */ }
    if (!matches) reject('The destination Xray does not have the original REALITY private key');
  }
  if (incoming.stack?.hy2) {
    if (!hy2Installed() || configuredHy2Tls(incoming.domain).state !== 'matches')
      reject('Prepare Hysteria2 TLS for the restored VPN domain on the destination server');
    const config = fs.readFileSync(HY2_CONFIG, 'utf8');
    const listen = config.match(/^listen:[ \t]*["']?[^\s"']*:(\d{1,5})["']?[ \t]*(?:#.*)?$/m);
    if (!listen || Number(listen[1]) !== (Number(incoming.hy2Port) || 443))
      reject('The destination Hysteria2 UDP port must match the backup');
  }
}

// 'move' keeps backup public domains and ports, with the destination IP and local admin access.
app.post('/api/backup/import', requireAuth, backupSecretLimiter, offloadConfigOperation(restorePanelBackup));
function restorePanelBackup(req, res) {
  if (cfg.mieruAdoptionPending)
    return res.status(409).json({ error: 'Mieru migration preparation is in progress' });
  let backup       = req.body && req.body.backup;
  const domainMode = req.body?.domainMode ?? 'backup';
  if (!BACKUP_DOMAIN_MODES.includes(domainMode))
    return res.status(400).json({ error: 'Invalid backup restore mode' });

  try {
    if (backup && [ENCRYPTED_BACKUP_FORMAT, LEGACY_ENCRYPTED_BACKUP_FORMAT].includes(backup.format))
      backup = decryptBackup(backup, req.body && req.body.passphrase);
    validateBackup(backup);
    let transaction;
    let memorySnapshot;
    if (db) {
      transaction = fn => db.transaction(fn)();
    } else {
      transaction = fn => {
        memorySnapshot = new Map(memUsers);
        try { return fn(); }
        catch (error) {
          memUsers.clear();
          for (const [key, value] of memorySnapshot) memUsers.set(key, value);
          throw error;
        }
      };
    }
    const previous = cfg;
    const restored = restoreBackupState({
      backup, domainMode, currentConfig: previous,
      setConfig: value => { cfg = value; },
      saveConfig: () => { if (!saveConfig()) throw new Error('could not persist restored config'); },
      upsertUser: user => upsertUser(user, true), applyAllConfigs, transaction,
      validateIncoming: domainMode === 'move' ? requireMoveReady : undefined,
    });
    updateMieruFirewall(previous, cfg);
    const apply = restored.apply;

    res.json({
      ok: true,
      restoredUsers: restored.restoredUsers,
      domainMode,
      domain: cfg.domain,
      ...(domainMode === 'move' ? { serverIp: cfg.serverIp, exposePanel: false } : {}),
      servicesReloaded: apply.servicesReloaded,
      caddyOk: apply.caddyOk,
      mitaOk:  apply.mitaOk,
      hy2Ok:   apply.hy2Ok,
      caddyError: apply.caddyError || undefined,
      mitaError: apply.mitaError || undefined,
      hy2Error: apply.hy2Error || undefined,
      message: `Restored ${restored.restoredUsers} user(s). ` +
        (domainMode === 'move'
          ? 'Backup domains restored with the destination IP. Check DNS and TLS before switching clients.'
          : domainMode === 'backup'
            ? 'Domains/ports taken from the backup — verify DNS and service certificates before switching clients.'
            : 'Kept this server\'s current domains/ports — clients must download fresh keys.')
    });
  } catch (e) {
    if (e.code === 'MOVE_NOT_READY') return res.status(409).json({ error: e.message, code: e.code });
    console.error('[BACKUP] import failed:', e && e.message);
    const validationError = /No backup|bad format|Unsupported backup schema|missing its|malformed user|Backup passphrase|Encrypted backup|supported encrypted/.test(e && e.message);
    res.status(validationError ? 400 : 500).json({
      error: 'Backup import failed: ' + (e && e.message),
      previousStateRestored: validationError ? undefined : !!e.recoverySucceeded,
    });
  }
}

// ── v1.4.0: external panel access (domain + TLS + basic auth + webBasePath) ───
// All changes regenerate the Caddyfile (which now contains the panel subdomain
// block) and apply it ATOMICALLY (Bug 91): write → restart caddy-naive → verify
// is-active. On failure we roll back config + Caddyfile and report a clear error
// so the panel never stays in a broken state.

// Generate a random 16-hex webBasePath (does NOT persist — UI persists via save).
app.get('/api/panel/webbasepath/generate', requireAuth, (req, res) => {
  res.json({ webBasePath: crypto.randomBytes(8).toString('hex') });
});

// v1.9.5: generate a random 64-hex federation NODE token (does NOT persist —
// the UI persists it via POST /api/config { federationToken }). This is the
// bearer secret another panel presents to pull this server's configs.
app.get('/api/federation/token/generate', requireAuth, (req, res) => {
  res.json({ federationToken: crypto.randomBytes(32).toString('hex') });
});

// ── v1.10.2: federation node connectivity self-test (admin-only) ────────────
// Diagnoses WHY a broadcast/pull can't reach a node WITHOUT changing anything on
// the node. For each configured node it does a harmless read-only POST to that
// node's /api/federation/fetch (the same endpoint the pull path already uses)
// with a probe email, and classifies the outcome:
//   • ok:true, reachable, tokenOk   → 200 JSON → connectivity + TLS + token all good
//   • reachable:true, tokenOk:false → 404      → reached the node but token/feature wrong
//                                                (or that node is < v1.9.6 / sub-domain
//                                                 not exposing /api/federation/*)
//   • reachable:false                → transport error → DNS/TLS/refused/timeout
//     with a human-readable `error` (from describeFetchError).
// This is the fastest way to tell a "fetch failed" apart: DNS vs TLS vs wrong
// token vs node-not-updated. It NEVER creates or mutates anything.
app.post('/api/federation/nodes/test', requireAuth, async (req, res) => {
  const nodes = Array.isArray(cfg.federationNodes) ? cfg.federationNodes : [];
  const probeEmail = 'connectivity-probe@federation.local';   // won't match a real user
  const results = await Promise.all(nodes.map(async (n) => {
    const base = { id: n.id, name: n.name || n.url, url: n.url, enabled: n.enabled !== false };
    if (!n.url)   return { ...base, reachable: false, tokenOk: false, error: 'no URL configured' };
    if (!n.token) return { ...base, reachable: false, tokenOk: false, error: 'no token configured' };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FED_FETCH_TIMEOUT_MS);
    try {
      const r = await fetch(`${String(n.url).replace(/\/+$/, '')}/api/federation/fetch`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json',
                   'Authorization': `Bearer ${n.token}` },
        body:    JSON.stringify({ email: probeEmail }),
        signal:  ctrl.signal,
      });
      if (r.status === 200) {
        // Confirm it's really our federation endpoint (valid JSON with a uris key).
        const data = await r.json().catch(() => null);
        const looksReal = data && Array.isArray(data.uris);
        return { ...base, reachable: true, tokenOk: true, status: 200,
                 ok: !!looksReal,
                 error: looksReal ? null : 'reached a 200 endpoint but it is not a federation node (check the URL/sub-domain)' };
      }
      if (r.status === 404) {
        return { ...base, reachable: true, tokenOk: false, status: 404, ok: false,
                 error: 'reached the node but got 404 — wrong node token, federation disabled on that node, or its sub-domain is not exposing /api/federation/* (update that node to ≥ v1.10.1 and reload Caddy)' };
      }
      return { ...base, reachable: true, tokenOk: false, status: r.status, ok: false,
               error: `node returned HTTP ${r.status}` };
    } catch (e) {
      const why = describeFetchError(e);
      console.warn(`[FED] node test "${n.name || n.url}" (${n.url}): ${why}`);
      // v1.10.3: probe_resistance aborting our plain TLS probe means the node is
      // UP and correctly hardened — NOT a failure. The real, authenticated
      // federation request (with a bearer token + real payload) still works, so
      // report it as reachable with an informational (not error) status.
      if (isProbeResistance(e)) {
        return { ...base, reachable: true, tokenOk: null, ok: true,
                 probeResistance: true, error: why };
      }
      return { ...base, reachable: false, tokenOk: false, ok: false, error: why };
    } finally {
      clearTimeout(timer);
    }
  }));
  res.json({ ok: true, results });
});

// BUG-155: a valid bcrypt token is exactly  $2[aby]$NN$<53 base64-ish chars>.
// We use this to (a) sieve a hasher's stdout down to the one valid line and
// (b) reject any multi-line / package-manager-polluted value before it reaches
// config.json or the Caddyfile (which is what put caddy-naive in a failed loop).
const BCRYPT_RE = /\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}/;
function isValidBcrypt(s) {
  return typeof s === 'string' && /^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$/.test(s);
}
// Extract a single valid bcrypt token from arbitrary text (the last match wins,
// matching how `caddy hash-password` prints the hash on the final line even if
// something noisy preceded it).
function extractBcrypt(text) {
  const m = String(text || '').match(/\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}/g);
  return m && m.length ? m[m.length - 1] : '';
}

// Hash a basic-auth password with `caddy hash-password` (bcrypt). Falls back to
// bcryptjs so the panel works even if the caddy binary lacks the subcommand.
// BUG-155: always sieve the output to a single valid bcrypt token so a polluted
// stdout can never be stored.
function caddyHashPassword(plain) {
  try {
    const out = execFileSync(resolvedCaddyBin, ['hash-password'],
      { input: String(plain), timeout: 8000 }).toString();
    const tok = extractBcrypt(out);
    if (tok) return tok;
  } catch (_) { /* fall through */ }
  const fb = bcrypt.hashSync(String(plain), 12);
  return isValidBcrypt(fb) ? fb : extractBcrypt(fb) || fb;
}

const WEBBASE_RE = /^[A-Za-z0-9._~-]{1,64}$/;
const HOSTNAME_RE = /^(?=.{1,253}$)([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}$/;

app.post('/api/panel/external-access', requireAuth, (req, res) => {
  const body = req.body || {};
  const enabled = !!body.enabled;
  if (body.basicAuthEnabled !== undefined && typeof body.basicAuthEnabled !== 'boolean')
    return res.status(400).json({ error: 'basicAuthEnabled must be a boolean' });
  const basicAuthEnabled = body.basicAuthEnabled ?? (cfg.panelBasicAuthDisabled !== true);

  const previous = { ...cfg };
  const oldWebBasePath = String(previous.webBasePath || '');

  if (enabled) {
    const domain = String(body.panelDomain || cfg.panelDomain || '').trim();
    if (!domain || !HOSTNAME_RE.test(domain))
      return res.status(400).json({ error: 'Valid panel subdomain required (e.g. panel.example.com)' });

    // webBasePath: explicit value (sanitized) or keep existing or generate.
    let wbp = String(body.webBasePath || cfg.webBasePath || '').trim().replace(/^\/+|\/+$/g, '');
    if (!wbp) wbp = crypto.randomBytes(8).toString('hex');
    if (!WEBBASE_RE.test(wbp))
      return res.status(400).json({ error: 'webBasePath must match [A-Za-z0-9._~-] (1–64 chars)' });

    if (basicAuthEnabled) {
      const baUser = String(body.basicAuthUser || cfg.panelBasicAuthUser || 'admin').trim();
      if (!USERNAME_RE.test(baUser))
        return res.status(400).json({ error: 'basic-auth login must match [a-zA-Z0-9_.-] (max 64)' });

      // Older installers could leave extra output around the stored bcrypt hash.
      let baHash = extractBcrypt(cfg.panelBasicAuthHash || '');
      const newPass = body.basicAuthPass != null ? String(body.basicAuthPass) : '';
      if (newPass) {
        if (newPass.length < 6) return res.status(400).json({ error: 'basic-auth password too short (min 6)' });
        baHash = caddyHashPassword(newPass);
      }
      if (!isValidBcrypt(baHash))
        return res.status(400).json({ error: 'A valid basic-auth password is required to enable HTTP Basic Auth' });
      cfg.panelBasicAuthUser = baUser;
      cfg.panelBasicAuthHash = baHash;
    }

    cfg.exposePanel        = true;
    cfg.panelDomain        = domain;
    cfg.webBasePath        = wbp;
    cfg.panelBasicAuthDisabled = !basicAuthEnabled;
    cfg.panelHost          = '127.0.0.1';   // never bind externally
    cfg.panelPort          = cfg.panelPort || 3000;
    if (!cfg.panelStubPage) cfg.panelStubPage = '/var/www/panel-stub/index.html';
  } else {
    // Disable: keep panelDomain/webBasePath/hash so it can be re-enabled later.
    cfg.exposePanel = false;
    cfg.panelHost   = '127.0.0.1';
  }

  const reloadOnly = (cfg.panelBasicAuthDisabled === true) !== (previous.panelBasicAuthDisabled === true);
  const applied = saveAndApplyCaddySettings(previous, undefined, { reloadOnly });
  if (!applied.ok)
    return res.status(500).json({ error: applied.error });

  // Build the response: new full URL + whether webBasePath changed.
  const result = { ok: true, exposePanel: cfg.exposePanel };
  if (cfg.exposePanel) {
    result.url = `https://${cfg.panelDomain}/${cfg.webBasePath}/`;
    result.panelDomain = cfg.panelDomain;
    result.webBasePath = cfg.webBasePath;
    result.basicAuthUser = cfg.panelBasicAuthUser;
    if (oldWebBasePath && oldWebBasePath !== cfg.webBasePath) {
      result.webBasePathChanged = true;
      result.warning = 'webBasePath changed — the old URL/tab now shows the stub. Open the new URL.';
    }
  }
  res.json(result);
});

// ── BUG-141: custom panel-stub HTML editor ────────────────────────────────────
// The panel-stub is the static page Caddy serves at the panel subdomain root and
// for any path outside webBasePath. It is a SEPARATE entity from the naive
// fake-site (probe-resistance). The operator can replace it with their own HTML.
function panelStubFile() {
  return String(cfg.panelStubPage || '/var/www/panel-stub/index.html').trim()
    || '/var/www/panel-stub/index.html';
}

app.get('/api/panel/stub', requireAuth, (req, res) => {
  const f = panelStubFile();
  let html = '';
  try { html = fs.readFileSync(f, 'utf8'); } catch (_) { html = ''; }
  res.json({ path: f, html });
});

app.post('/api/panel/stub', requireAuth, (req, res) => {
  const body = req.body || {};
  let html = body.html != null ? String(body.html) : '';
  // Strip a stray leading "Copy" token (clipboard artifact) and BOM.
  html = html.replace(/^\uFEFF/, '').replace(/^Copy(?=\s*<)/, '');
  if (!html.trim()) return res.status(400).json({ error: 'Stub HTML must not be empty' });
  if (html.length > 256 * 1024) return res.status(400).json({ error: 'Stub HTML too large (max 256 KiB)' });

  const f = panelStubFile();
  const dir = path.dirname(f);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = f + '.new';
    fs.writeFileSync(tmp, html, { mode: 0o644 });
    fs.renameSync(tmp, f);           // atomic replace — no half-written stub
    try { fs.chmodSync(f, 0o644); } catch (_) {}
  } catch (e) {
    return res.status(500).json({ error: 'Failed to write stub file: ' + e.message });
  }
  // file_server serves the file directly; no Caddy restart needed.
  res.json({ ok: true, path: f, bytes: Buffer.byteLength(html) });
});

// ── Validation helpers ────────────────────────────────────────────────────────
const VALID_PROTOCOLS = ['naive', 'mieru', 'hy2', 'vless'];
const USERNAME_RE     = /^[a-zA-Z0-9_.-]{1,64}$/;
const EMAIL_RE        = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Bug 35: generate a password from a SAFE alphabet only ([a-zA-Z0-9]).
//   Special characters (and Cyrillic) in a password break NaiveProxy clients
//   such as Karing/NekoBox: the naive link encodes the password with
//   encodeURIComponent, but some clients do not URL-decode it back before
//   handing it to the proxy, so "@ : / # % +" etc. corrupt the credential.
//   A pure alphanumeric password is byte-identical whether parsed from the
//   link or from JSON, so it works everywhere with no encoding ambiguity.
//   Bug 100: previously used crypto.randomInt() — that was only added in Node
//   v14.10.0, and on the production box (older Node) the call threw
//   "TypeError: crypto.randomInt is not a function".  We now do unbiased
//   selection with crypto.randomBytes() + rejection sampling, which works on
//   every Node version that ships crypto (i.e. all of them).
const SAFE_PW_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function generateSafePassword(len) {
  let n = parseInt(len, 10);
  if (isNaN(n) || n < 8)  n = 16;   // sensible default / floor
  if (n > 64)             n = 64;   // matches USERNAME_RE-style sanity cap

  const alphabetLen = SAFE_PW_ALPHABET.length;          // 62
  // Largest multiple of alphabetLen that fits in a byte; bytes >= this are
  // rejected so every character is equally likely (no modulo bias).
  const limit = 256 - (256 % alphabetLen);              // 248 for len 62
  let out = '';
  while (out.length < n) {
    // Over-allocate a bit to reduce the number of randomBytes() calls.
    const buf = crypto.randomBytes(n - out.length + 8);
    for (let i = 0; i < buf.length && out.length < n; i++) {
      const b = buf[i];
      if (b >= limit) continue;                         // reject to avoid bias
      out += SAFE_PW_ALPHABET[b % alphabetLen];
    }
  }
  return out;
}

/**
 * Bug 8: normalise quota — accept quotaMB or quotaGb (gb * 1024 → MB).
 * Bug 9: validate all user input fields.
 */
function validateUserInput({ email, username, password, protocols, quotaMB, quotaGb }, requirePassword) {
  if (!username || !USERNAME_RE.test(username))
    return { error: 'username required and must match [a-zA-Z0-9_.-] (max 64 chars)' };
  // Email is optional (TLS cert is configured at install time via Caddy ACME,
  // not per-user). If provided, it must still be a valid address.
  if (email !== undefined && email !== null && email !== '' && !EMAIL_RE.test(email))
    return { error: 'email is invalid' };
  if (requirePassword) {
    if (!password) return { error: 'password is required for new users' };
    if (password.length < 8) return { error: 'password must be at least 8 characters' };
  } else if (password !== undefined && password !== null && password !== '' && password.length < 8) {
    return { error: 'new password must be at least 8 characters' };
  }
  // Bug 8: accept quotaGb; convert to quotaMB
  let resolvedQuotaMB = 0;
  if (quotaMB !== undefined && quotaMB !== null) {
    resolvedQuotaMB = parseInt(quotaMB, 10);
    if (isNaN(resolvedQuotaMB) || resolvedQuotaMB < 0)
      return { error: 'quotaMB must be a non-negative integer' };
  } else if (quotaGb !== undefined && quotaGb !== null) {
    const gb = parseFloat(quotaGb);
    if (isNaN(gb) || gb < 0) return { error: 'quotaGb must be a non-negative number' };
    resolvedQuotaMB = Math.round(gb * 1024);
  }
  // Bug 9: protocols allowlist
  let resolvedProtocols = ['naive', 'mieru'];
  if (protocols !== undefined) {
    if (!Array.isArray(protocols))
      return { error: 'protocols must be an array' };
    const invalid = protocols.filter(p => !VALID_PROTOCOLS.includes(p));
    if (invalid.length)
      return { error: `unknown protocol(s): ${invalid.join(', ')}. Allowed: ${VALID_PROTOCOLS.join(', ')}` };
    if (!protocols.length)
      return { error: 'at least one protocol is required (naive, mieru, hy2, vless)' };
    resolvedProtocols = protocols;
  }
  if (resolvedProtocols.includes('vless') && (!xrayInstalled() || !(cfg.stack && cfg.stack.vless)))
    return { error: 'VLESS REALITY must be installed and enabled before assigning it to users' };
  return { quotaMB: resolvedQuotaMB, protocols: resolvedProtocols };
}

/**
 * Bug 7: parse all TEXT JSON columns back to JS types when returning user rows.
 */
function parseUserRow(u) {
  const { mieruHashedPassword, hy2Traffic, sub_token, ...safe } = u;
  return {
    ...safe,
    mieruLegacyCredentials: Boolean(mieruHashedPassword),
    protocols: typeof u.protocols === 'string'
      ? (() => { try { return JSON.parse(u.protocols); } catch { return []; } })()
      : (u.protocols || []),
    // v1.9.0: personal bonus links. Stored as a JSON array of {url, enabled}.
    // NULL/empty/garbage all normalize to [] so an un-migrated or bonus-less
    // user behaves EXACTLY as before.
    bonus_links: normalizeBonusLinks(u.bonus_links),
    vlessProfiles: readVlessProfiles(u.vlessProfiles),
  };
}

// v1.9.0: normalize whatever is stored in the bonus_links column into a clean
// array of {url:string, enabled:boolean}. Accepts a JSON string (from SQLite),
// an already-parsed array (mem fallback), or NULL/undefined → []. Never throws.
// Content is stored AS-IS (no url validation) per spec — we only coerce shape.
function normalizeBonusLinks(raw) {
  let arr = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return [];
    try { arr = JSON.parse(s); } catch { return []; }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map(item => {
      if (typeof item === 'string') return { url: item, enabled: true };
      if (item && typeof item === 'object' && typeof item.url === 'string')
        return { url: item.url, enabled: item.enabled !== false };
      return null;
    })
    .filter(x => x && x.url.trim() !== '');
}

// ── Password generator (Bug 35) ───────────────────────────────────────────────
// Returns a fresh safe ([a-zA-Z0-9]) password for the "Random password" button
// in the key-issuance UI. Default length 16. The backend user-creation flow is
// untouched — the admin still submits whatever password they choose; this
// endpoint only suggests a safe one.
app.get('/api/password/generate', requireAuth, (req, res) => {
  const length = req.query.length || 16;
  res.json({ password: generateSafePassword(length) });
});

// ── Users API ─────────────────────────────────────────────────────────────────
app.get('/api/users', requireAuth, (req, res) => {
  const users = getAllUsers().map(u => {
    const { passHash, password, ...rest } = u;
    return parseUserRow(rest);
  });
  res.json(users);
});

const importJobs = new Map();
let activeImportJob;
const IMPORT_PREVIEW_TTL = 15 * 60 * 1000;
const IMPORT_REPORT_TTL = 60 * 60 * 1000;

const parseImportBody = express.raw({ type: [XLSX_TYPE, 'application/octet-stream'],
  limit: UPLOAD_LIMIT, inflate: false });
function importBody(req, res, next) {
  res.set('Cache-Control', 'no-store');
  parseImportBody(req, res, error => {
    if (error) return res.status(error.status === 413 ? 413 : 400).json({ error: 'Invalid XLSX upload or file exceeds 2 MB' });
    if (!Buffer.isBuffer(req.body)) return res.status(415).json({ error: 'Upload an XLSX workbook' });
    next();
  });
}

function sendUsersWorkbook(res, workbook, filename) {
  res.set('Cache-Control', 'no-store').attachment(filename).type(XLSX_TYPE);
  workbook.on('error', () => res.destroy());
  res.on('close', () => workbook.destroy());
  workbook.pipe(res);
}

function inspectUserImport(rows) {
  const emails = new Set(getAllUsers().filter(user => user.email).map(user => user.email.toLowerCase()));
  return inspectImport(rows, {
    validate: validateUserInput,
    usernameExists: getUserByUsername,
    emailExists: email => emails.has(email.toLowerCase()),
    hy2Enabled: hy2Installed() && !!cfg.stack?.hy2,
  });
}

function importFingerprint(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function getImportJob(sessionId) {
  const job = importJobs.get(sessionId);
  if (!job || job.expires <= Date.now()) {
    importJobs.delete(sessionId);
    return null;
  }
  return job;
}

app.get('/api/users/import/template.xlsx', requireAuth, (req, res) => {
  sendUsersWorkbook(res, writeImportTemplate(), 'vertaflux-users-template.xlsx');
});

app.post('/api/users/import/preview', requireAuth, importBody, async (req, res, next) => {
  try {
    delete req.session.userImportPreview;
    const rows = inspectUserImport(await readImport(req.body));
    const canConfirm = rows.some(row => row.status === 'ready') && !rows.some(row => row.status === 'invalid');
    if (canConfirm) req.session.userImportPreview = { digest: importFingerprint(req.body),
      expires: Date.now() + IMPORT_PREVIEW_TTL };
    res.json({ rows: rows.map(publicRow), canConfirm });
  } catch (error) {
    if (error instanceof ImportError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

app.post('/api/users/import/commit', requireAuth, importBody, async (req, res, next) => {
  try {
    const digest = importFingerprint(req.body);
    const preview = req.session.userImportPreview;
    const existing = getImportJob(req.sessionID);
    if (existing && existing === activeImportJob && existing.digest === digest)
      return res.status(202).json({ jobId: existing.id });
    if (!preview || preview.expires <= Date.now() || preview.digest !== digest)
      return res.status(409).json({ error: 'Preview this exact workbook before confirming' });
    if (activeImportJob)
      return res.status(409).json({ error: 'A different import is running; retry after it finishes' });
    const source = await readImport(req.body);
    const rows = inspectUserImport(source);
    if (rows.some(row => row.status === 'invalid'))
      return res.status(409).json({ error: 'Validation changed; preview the workbook again' });
    if (activeImportJob) return res.status(409).json({ error: 'An import is already running' });
    if (!db) return res.status(503).json({ error: 'Persistent database is unavailable' });
    delete req.session.userImportPreview;
    const job = { id: uuidv4(), digest, status: 'running', expires: Infinity, processed: 0,
      total: rows.filter(row => row.status === 'ready').length };
    for (const [key, value] of importJobs) {
      if (value.expires <= Date.now()) importJobs.delete(key);
    }
    if (importJobs.size >= 24) importJobs.delete(importJobs.keys().next().value);
    const sessionId = req.sessionID;
    importJobs.set(sessionId, job);
    activeImportJob = job;
    res.status(202).json({ jobId: job.id });
    commitImportRows(rows, {
      async prepare(row) {
        const password = row.password ?? generateSafePassword();
        const passHash = await bcrypt.hash(password, 12);
        return newUserRecord({ ...row, password }, row.validation, passHash);
      },
      async transaction(run) {
        while (exclusiveConfigOperation) await exclusiveConfigOperation;
        if (cfg.maintenanceMode === true) throw new ImportError('Maintenance mode was enabled');
        const ready = rows.filter(row => row.status === 'ready');
        const needsHysteria = ready.some(row => row.validation.protocols.includes('hy2'));
        const needsVless = ready.some(row => row.validation.protocols.includes('vless'));
        if ((needsHysteria && (!hy2Installed() || !cfg.stack?.hy2)) ||
            (needsVless && (!xrayInstalled() || !cfg.stack?.vless)))
          throw new ImportError('A selected protocol is now disabled; preview the workbook again');
        if (ready.length) {
          try { writeSafetyBackup('user-keys'); }
          catch { throw new ImportError('Safety backup failed; no changes were made'); }
        }
        return db.transaction(run).immediate();
      },
      conflict: row => {
        if (getUserByUsername(row.username)) return { field: 'username', message: 'Login already exists' };
        if (row.email && db.prepare('SELECT 1 FROM users WHERE lower(email) = lower(?)').get(row.email))
          return { field: 'email', message: 'Email already exists' };
        return null;
      },
      insert: createUserAtomic,
      link: userSubscriptionLink,
      async apply() {
        const result = await applyAllConfigsAsync();
        const components = { caddy: 'caddyOk', mieru: 'mitaOk', hysteria2: 'hy2Ok', xray: 'xrayOk' };
        return Object.fromEntries(Object.entries(components).map(([name, ok]) => {
          const skipped = result.skipped?.[name];
          return [name, !result[ok] ? 'failed' : skipped === 'unchanged' ? 'unchanged' : skipped ? 'skipped' : 'applied'];
        }));
      },
      progress: processed => { job.processed = processed; },
    }).then(result => {
      Object.assign(job, result, { status: 'done' });
    }).catch(error => {
      job.status = 'failed';
      job.error = error instanceof ImportError ? error.message : 'Import could not be saved to the database';
      job.rows = rows.map(row => row.status === 'ready' ? {
        ...publicRow(row), status: 'failed', issues: [{ field: 'import', message: job.error }],
      } : publicRow(row));
    }).finally(() => {
      job.expires = Date.now() + IMPORT_REPORT_TTL;
      setTimeout(() => {
        if (importJobs.get(sessionId) === job) importJobs.delete(sessionId);
      }, IMPORT_REPORT_TTL).unref();
      activeImportJob = null;
    });
  } catch (error) {
    if (error instanceof ImportError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

function publicImportJob({ id, status, processed, total, applied, protocols, error, rows }) {
  return { id, status, processed, total, applied, protocols, error, rows: rows?.map(publicRow) };
}

app.get('/api/users/import/status', requireAuth, (req, res) => {
  const job = getImportJob(req.sessionID);
  res.set('Cache-Control', 'no-store').json(job ? publicImportJob(job) : null);
});

app.get('/api/users/import/jobs/:jobId', requireAuth, (req, res) => {
  const job = getImportJob(req.sessionID);
  res.set('Cache-Control', 'no-store');
  if (job?.id !== req.params.jobId) return res.status(404).json({ error: 'Import report expired or unavailable' });
  res.json(publicImportJob(job));
});

app.get('/api/users/import/jobs/:jobId/report.xlsx', requireAuth, (req, res) => {
  const job = getImportJob(req.sessionID);
  res.set('Cache-Control', 'no-store');
  if (job?.id !== req.params.jobId || !job.rows)
    return res.status(404).json({ error: 'Import report expired or unavailable' });
  sendUsersWorkbook(res, writeImportReport(job.rows, job.protocols), 'vertaflux-users-import-report.xlsx');
});

app.get('/api/users/export.xlsx', requireAuth, (req, res) => {
  const base = subBaseUrl();
  const users = getAllUsers().map(user => ({ ...user, protocols: parseUserRow(user).protocols }));
  const workbook = writeUserExport(users, user => userSubscriptionLink(user, base));
  sendUsersWorkbook(res, workbook, 'vertaflux-users.xlsx');
});

app.get('/api/users/:id/connection-diagnostics', requireAuth, async (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const report = await collectCompleteDiagnostics();
  let hy2OnlineClients = null;
  if (cfg.stack?.hy2 && report.services?.hysteria2 === 'active' && selectedProtocols(user).includes('hy2')) {
    try {
      const config = await fs.promises.readFile(HY2_CONFIG, 'utf8');
      hy2OnlineClients = await readHy2OnlineClients(config, user, localHy2Token());
    } catch { /* Missing configuration or token makes the measurement unavailable. */ }
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json(buildUserConnectionDiagnostics(user, cfg, report, userAccessState(user), hy2OnlineClients));
});

// BUG-176: outcome of the most recent background applyAllConfigsAsync() run.
// The UI polls this after a user CRUD (servicesReloading:true) to learn whether
// caddy/mita/hy2 actually reloaded, without blocking the CRUD request itself.
app.get('/api/apply-status', requireAuth, (req, res) => {
  res.json(_lastApplyResult);
});

function newUserRecord({ email, username, password, expiry, mieruAllowLoopbackIP, mieruAllowPrivateIP }, validation, passHash) {
  const now = new Date().toISOString();
  return {
    id:        uuidv4(),
    // Email is optional: store NULL (not '') so the UNIQUE constraint allows
    // multiple users without an email.
    email,
    username,
    passHash,
    password,
    expiry:    expiry || null,
    protocols: JSON.stringify(validation.protocols),
    quotaMB:   validation.quotaMB,
    usedMB:    0,
    // v1.8.7: mint a random subscription token (128-bit hex) up-front so the
    // /sub/:token link works the instant the user is created.
    sub_token: crypto.randomBytes(16).toString('hex'),
    vless_uuid: uuidv4(),
    vlessProfiles: validation.vlessProfiles ? JSON.stringify(validation.vlessProfiles) : null,
    mieruAllowLoopbackIP: mieruAllowLoopbackIP === true ? 1 : 0,
    mieruAllowPrivateIP: mieruAllowPrivateIP === true ? 1 : 0,
    createdAt: now, updatedAt: now, lastSeen: null
  };
}

function requestedVlessProfiles(value, protocols, previous) {
  if (value === undefined) return undefined;
  const profiles = validateVlessProfiles(value);
  if (profiles && !protocols.includes('vless')) throw new Error('Enable VLESS to select its profiles');
  if (profiles?.profiles) {
    const existing = new Set([...VLESS_PROFILES, ...readNamedVlessProfiles(cfg).map(profile => profile.id)]);
    const savedIds = readVlessProfiles(previous)?.profiles || [];
    if (profiles.profiles.some(id => !existing.has(id) && !savedIds.includes(id)))
      throw new Error('A selected VLESS profile no longer exists');
  }
  return profiles;
}

app.post('/api/users', requireAuth, async (req, res) => {
  const { email, username, password, expiry, protocols, quotaMB, quotaGb,
    mieruAllowLoopbackIP, mieruAllowPrivateIP } = req.body;
  const validation = validateUserInput(
    { email, username, password, protocols, quotaMB, quotaGb }, true);
  if (validation.error)
    return res.status(400).json({ error: validation.error });

  try { validation.vlessProfiles = requestedVlessProfiles(req.body.vlessProfiles, validation.protocols); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  const normEmail = (email && email.trim()) ? email.trim() : null;

  if (expiry && isNaN(Date.parse(expiry)))
    return res.status(400).json({ error: 'expiry must be a valid ISO date string' });

  // Bug 149 (race, v1.4.5): coalesce a rapid double-submit BEFORE any duplicate
  // gate. This is critical and must be the very first thing after validation:
  // under Node's microtask ordering the FIRST request's INSERT (behind an
  // `await`) completes before the SECOND request's handler even begins. So if
  // we ran ANY synchronous duplicate check first (username OR email), the twin
  // would see the row the first request just inserted and wrongly 409 — that
  // was the "Email already in use" symptom: the email pre-check fired before
  // the in-flight check. By consulting the in-flight map FIRST (keyed by
  // username), the twin awaits the SAME promise and gets the winner's identical
  // success — no false error, no duplicate row. The entry survives until the
  // winner fully resolves (its `finally` deletes it), so the twin always finds
  // it.
  if (inflightCreates.has(username)) {
    try {
      const r = await inflightCreates.get(username);
      return res.status(r.status).json(r.payload);
    } catch {
      return res.status(500).json({ error: 'Could not save user (database error)' });
    }
  }

  // Bug 149 (v1.4.5): idempotent double-submit handling. Two rapid HTTP POSTs
  // (double-click / Enter+click) do NOT overlap at the JS level — Node drains
  // microtasks between socket events, so request #1 fully completes (INSERT +
  // in-flight cleanup) before request #2's handler even starts. The in-flight
  // map alone therefore can't catch them, and #2 would see the row #1 just
  // created and wrongly 409. So when the username already exists we decide:
  //   • password matches the stored hash  → this is the SAME submit replayed
  //     (a double-submit) → idempotent SUCCESS, return the existing user (200).
  //   • password differs                  → a genuine clash with a different,
  //     pre-existing user → real 409 "Username already exists".
  // This satisfies "повторный/двойной клик не плодит ошибку" without masking a
  // real collision. (A double-submit always carries the identical password the
  // user just typed; a different user would have a different password.)
  const existingByName = getUserByUsername(username);
  if (existingByName) {
    const samePassword = password && existingByName.passHash &&
      bcrypt.compareSync(password, existingByName.passHash);
    if (samePassword) {
      const { passHash, password: _p, ...safe } = existingByName;
      return res.status(200).json({ ok: true, idempotent: true, ...parseUserRow(safe) });
    }
    return res.status(409).json({ error: 'Username already exists' });
  }
  // Email is optional and used only as a note. Only reject when the email
  // belongs to a DIFFERENT, already-existing user — never when empty (NULL is
  // exempt from UNIQUE). A same-submit replay was already handled above.
  if (normEmail) {
    const emailOwner = getUserByEmail(normEmail);
    if (emailOwner && emailOwner.username !== username)
      return res.status(409).json({ error: 'Email already in use' });
  }

  const work = (async () => {
    // Yield once so a near-simultaneous twin request observes the in-flight
    // entry (set below) and coalesces onto this promise instead of racing.
    await Promise.resolve();
    const user = newUserRecord({ email: normEmail, username, password, expiry,
      mieruAllowLoopbackIP, mieruAllowPrivateIP }, validation, bcrypt.hashSync(password, 12));

    // Atomic create: INSERT ... ON CONFLICT(username) DO NOTHING. Because we
    // verified the username did NOT exist before this request, a no-op insert
    // here can only mean a concurrent twin won the race → treat as success
    // (idempotent) and return that row. A genuine pre-existing clash was already
    // rejected above.
    let result;
    try {
      result = createUserAtomic(user);
    } catch (e) {
      const d = describeDbError(e);
      console.error('[USERS] create failed:', e.message);
      return { status: d.status, payload: { error: d.error } };
    }

    // Run the (heavier) service rebuild only when WE actually inserted the row.
    // BUG-176: do it in the background so the POST returns promptly (avoids the
    // dropped-connection "Failed to fetch" during the 3 sequential restarts).
    if (result.created) applyAllConfigsAsync();
    const row = result.user || user;
    const { passHash, password: _p, ...safe } = row;
    return { status: 201, payload: { ok: true, ...parseUserRow(safe),
             servicesReloading: !!result.created } };
  })();

  inflightCreates.set(username, work);
  try {
    const r = await work;
    return res.status(r.status).json(r.payload);
  } catch (e) {
    console.error('[USERS] create failed:', e && e.message);
    return res.status(500).json({ error: 'Could not save user (database error)' });
  } finally {
    inflightCreates.delete(username);
  }
});

app.put('/api/users/:id', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const { email, username, password, expiry, protocols, quotaMB, quotaGb,
    mieruAllowLoopbackIP, mieruAllowPrivateIP } = req.body;
  if (user.mieruHashedPassword && username !== undefined && username !== user.username)
    return res.status(409).json({ error: 'Cannot rename a user with an imported Mieru credential' });
  const validation = validateUserInput(
    { email: email ?? user.email,
      username: username ?? user.username,
      password,
      protocols,
      quotaMB: quotaMB !== undefined ? quotaMB : undefined,
      quotaGb: quotaGb !== undefined ? quotaGb : undefined }, false);
  if (validation.error)
    return res.status(400).json({ error: validation.error });

  let vlessProfiles;
  try {
    vlessProfiles = requestedVlessProfiles(req.body.vlessProfiles,
      protocols === undefined ? parseUserRow(user).protocols : validation.protocols, user.vlessProfiles);
  } catch (error) { return res.status(400).json({ error: error.message }); }

  if (expiry !== undefined && expiry !== null && isNaN(Date.parse(expiry)))
    return res.status(400).json({ error: 'expiry must be a valid ISO date string' });

  const newEmail = email !== undefined
    ? ((email && email.trim()) ? email.trim() : null)
    : user.email;

  // Bug 149: if the email is changing to a non-empty value already used by a
  // DIFFERENT user, return a clean 409 rather than throwing a UNIQUE error.
  if (newEmail) {
    const clash = getUserByEmail(newEmail);
    if (clash && clash.id !== user.id)
      return res.status(409).json({ error: 'Email already in use' });
  }
  // Same guard for a username change.
  if (username && username !== user.username && getUserByUsername(username))
    return res.status(409).json({ error: 'Username already exists' });

  const updated = {
    ...user,
    email:     newEmail,
    username:  username  ?? user.username,
    expiry:    expiry    !== undefined ? (expiry || null) : user.expiry,
    protocols: protocols
      ? JSON.stringify(validation.protocols)
      : user.protocols,
    vlessProfiles: vlessProfiles === undefined ? user.vlessProfiles : (vlessProfiles ? JSON.stringify(vlessProfiles) : null),
    quotaMB:   (quotaMB !== undefined || quotaGb !== undefined)
      ? validation.quotaMB
      : user.quotaMB,
    mieruAllowLoopbackIP: mieruAllowLoopbackIP === undefined
      ? user.mieruAllowLoopbackIP : (mieruAllowLoopbackIP === true ? 1 : 0),
    mieruAllowPrivateIP: mieruAllowPrivateIP === undefined
      ? user.mieruAllowPrivateIP : (mieruAllowPrivateIP === true ? 1 : 0),
    updatedAt: new Date().toISOString()
  };
  if (password) {
    updated.passHash = bcrypt.hashSync(password, 12);
    updated.password = password;
    updated.mieruHashedPassword = null;
  }
  try {
    upsertUser(updated);
  } catch (e) {
    const d = describeDbError(e);
    console.error('[USERS] update failed:', e.message);
    return res.status(d.status).json({ error: d.error });
  }

  // BUG-176: apply configs in the background so the response returns promptly
  // (the DB write above is already durable). servicesReloading tells the UI to
  // poll /api/apply-status for the outcome instead of waiting on this request.
  applyAllConfigsAsync();

  const { passHash, password: _p, ...safe } = updated;
  res.json({ ok: true, ...parseUserRow(safe), servicesReloading: true });
});

app.delete('/api/users/:id', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  deleteUser(req.params.id);
  applyAllConfigsAsync();   // BUG-176: background apply
  res.json({ ok: true, servicesReloading: true });
});

// ── Server settings ───────────────────────────────────────────────────────────

// Caddy port: rebuild Caddyfile + full restart (port binding change)
// Bug 52: verify caddy-naive is active after restart; return HTTP 500 if not
app.post('/api/settings/naive-port', requireAuth, offloadConfigOperation(changeNaivePort));
function changeNaivePort(req, res) {
  const p = parseInt(req.body.port, 10);
  if (!p || p < 1 || p > 65535)
    return res.status(400).json({ error: 'Invalid port (1–65535)' });
  const previous = cfg;
  const next = { ...cfg, naivePort: p };
  if (bindingIncludes(mieruBindings(cfg), 'TCP', p))
    return res.status(400).json({ error: `NaiveProxy port ${p} conflicts with Mieru TCP` });
  try { readNamedVlessProfiles(next); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  cfg = next;
  const result = saveAndApplyCaddySettings(previous);
  if (!result.ok) return res.status(409).json(result);
  const changed = Number(previous.naivePort) !== p;
  res.json({ ok: true, changed, message: changed
    ? `NaiveProxy port changed to ${p}. Clients must download new configs.` : 'NaiveProxy port unchanged.' });
}

function validateMieruPortAvailability(config) {
  readNamedVlessProfiles(config);
  const tcp = new Set([80, 443, config.panelPort || 3000, config.naivePort || 443].map(Number));
  if (config.stack?.vless) {
    tcp.add(10085);
    if (config.stack.vlessReality !== false) tcp.add(Number(config.vlessPort || 8443));
    if (config.stack.vlessXhttp) tcp.add(Number(config.vlessXhttpPort || 10443));
  }
  if (config.stack?.hy2) tcp.add(9999);
  const { other } = mitaSocketInventory();
  for (const { protocol, port } of bindingPorts(mieruBindings(config))) {
    if ((protocol === 'TCP' && tcp.has(port)) ||
        (protocol === 'UDP' && config.stack?.hy2 && port === Number(config.hy2Port || 443)) ||
        other.has(`${protocol}:${port}`)) throw new Error(`Mieru ${protocol} port ${port} is already in use`);
  }
}

function updateMieruFirewall(previous, current) {
  if (current.useUfw === false) return;
  const rules = config => compactMieruBindings(mieruBindings(config));
  const oldRules = rules(previous), newRules = rules(current);
  const differs = (rule, others) => !others.some(item => item.protocol === rule.protocol &&
    item.start === rule.start && item.end === rule.end);
  for (const rule of newRules.filter(item => differs(item, oldRules)))
    ufwMieruRule('', rule.start, rule.end, rule.protocol.toLowerCase(), `Mieru ${rule.protocol}`);
  for (const rule of oldRules.filter(item => differs(item, newRules)))
    ufwMieruRule('delete', rule.start, rule.end, rule.protocol.toLowerCase(), '');
}

// Settings are serialized by the existing configuration worker.
app.post('/api/settings/mieru-ports', requireAuth, offloadConfigOperation(changeMieruPorts));
function changeMieruPorts(req, res) {
  if (cfg.mieruAdoptionPending)
    return res.status(409).json({ error: 'Mieru migration preparation is in progress' });
  const previous = cfg;
  const next = { ...cfg };
  try {
    if (req.body.bindings !== undefined) {
      next.mieruPortBindings = normalizeMieruBindings(req.body.bindings);
    } else {
      if (Object.hasOwn(cfg, 'mieruPortBindings') && req.body.useRange !== true)
        return res.status(409).json({ error: 'Mieru uses explicit TCP/UDP bindings' });
      const start = Number(req.body.portStart), end = Number(req.body.portEnd);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1025 || end > 65535 || end < start)
        throw new Error('Invalid port range (1025–65535, end ≥ start)');
      if (Object.hasOwn(req.body, 'udpEnabled')) {
        if (typeof req.body.udpEnabled !== 'boolean') throw new Error('Invalid UDP setting');
        next.udpEnabled = req.body.udpEnabled;
      }
      Object.assign(next, { mieruPortStart: start, mieruPortEnd: end });
      delete next.mieruPortBindings;
    }
    const old = compactMieruBindings(mieruBindings(previous));
    const bindingChange = JSON.stringify(old) !== JSON.stringify(compactMieruBindings(mieruBindings(next)));
    if (req.body.preview === true) {
      if (bindingChange) validateMieruPortAvailability(next);
      const bindings = compactMieruBindings(mieruBindings(next)).map(({ protocol, start, end }) =>
        start === end ? { protocol, port: start } : { protocol, portRange: `${start}-${end}` });
      return res.json({ ok: true, changed: bindingChange, bindings });
    }
    if (bindingChange) validateMieruPortAvailability(next);
    cfg = next;
    if (!saveConfig()) { cfg = previous; return res.status(500).json({ error: 'Could not persist Mieru ports' }); }
    if (!bindingChange) return res.json({ ok: true, changed: false });
  }
  catch (error) { return res.status(400).json({ error: error.message }); }
  let error;
  try { if (!applyMitaConfig()) error = getLastMitaError() || 'Mita could not apply the new port bindings'; }
  catch (failure) { error = failure.message; }
  if (error) {
    cfg = previous;
    const restored = saveConfig();
    return res.status(409).json({ error, rolledBack: restored && !!lastMitaTransaction?.rolledBack });
  }
  updateMieruFirewall(previous, next);
  res.json({ ok: true, changed: true });
}

// ── Hy2 (Hysteria2) settings ─────────────────────────────────────────────────

app.get('/api/settings/vless/profile-options', requireAuth, (_req, res) => {
  const options = readNamedVlessProfiles(cfg).map(({ id, type, name, enabled }) => ({ id, type, name, enabled }));
  res.set('Cache-Control', 'no-store').json(options);
});

// Installed Xray version and service state share the monitoring probes.
app.get('/api/settings/vless', requireAuth, async (_req, res, next) => {
  try {
    const installed = xrayInstalled();
    const [snapshot, version] = await Promise.all([vpnStatusSnapshot(), installed ? readVpnVersion(XRAY_BIN) : '']);
    const service = snapshot.services.vless;
    const reality = cfg.vlessReality || {};
    res.set('Cache-Control', 'no-store').json({
      installed, enabled: !!cfg.stack?.vless, active: service.active,
      state: service.state, version, applyFailed: service.applyFailed,
      port: Number(cfg.vlessPort) || 8443,
      serverName: reality.serverName || '', target: reality.target || '',
      publicKey: reality.publicKey || '', shortId: reality.shortId || '',
      users: getVlessUsers().length,
      tuning: normalizeXrayTuning(cfg.xrayTuning),
      logLevel: normalizeXrayLogLevel(cfg.xrayLogLevel),
      realityEnabled: !!cfg.stack?.vless && cfg.stack.vlessReality !== false,
      namedProfiles: readNamedVlessProfiles(cfg),
      xhttp: {
        enabled: !!(cfg.stack && cfg.stack.vlessXhttp),
        port: Number(cfg.vlessXhttpPort) || 10443,
        host: String(cfg.vlessXhttp && cfg.vlessXhttp.host || ''),
        path: String(cfg.vlessXhttp && cfg.vlessXhttp.path || ''),
      },
    });
  } catch (error) { next(error); }
});

function applyVlessProfileChange(next, apply, res, profile) {
  const previous = cfg;
  cfg = next;
  if (!saveConfig()) {
    cfg = previous;
    return res.status(500).json({ error: 'Could not save VLESS profile settings' });
  }
  let result;
  try { result = apply(); }
  catch (error) { result = { ok: false, error: redactLogText(error.message) }; }
  if (!result.ok) {
    cfg = previous;
    const settingsRestored = saveConfig();
    return res.status(settingsRestored ? 409 : 500).json({
      error: settingsRestored ? result.error : 'Could not restore the previous VLESS profile settings',
      rollbackError: result.rollbackError || '', rolledBack: result.rolledBack === true, settingsRestored,
    });
  }
  return res.json({ ok: true, ...profile,
    xrayRestarted: result.changed === true && result.touched?.xray !== false,
    caddyReloaded: result.changed === true && result.touched?.caddy === true,
  });
}

app.post('/api/settings/vless/profiles', requireAuth, offloadConfigOperation(changeNamedVlessProfile));
function changeNamedVlessProfile(req, res) {
  if (!xrayInstalled() || !cfg.stack?.vless)
    return res.status(409).json({ error: 'VLESS is not installed or enabled' });
  const { action, id, type, name, port, path: requestPath, enabled } = req.body || {};
  if (!['create', 'update', 'delete'].includes(action))
    return res.status(400).json({ error: 'Unknown VLESS profile action' });
  const profiles = readNamedVlessProfiles(cfg);
  const existing = profiles.find(profile => profile.id === id);
  if (action !== 'create' && !existing) return res.status(404).json({ error: 'VLESS profile not found' });
  const profile = action === 'delete' ? null : {
    id: action === 'create' ? 'vf-' + crypto.randomBytes(6).toString('hex') : existing.id,
    type: existing ? existing.type : type,
    name, port, enabled: action === 'create' ? false : enabled,
    path: requestPath || existing?.path || ('/xhttp_' + crypto.randomBytes(18).toString('hex')),
  };
  const entries = profiles.filter(item => item !== existing || action === 'create');
  if (action === 'create') entries.push(profile);
  if (action === 'update') entries.splice(profiles.indexOf(existing), 0, profile);
  const next = { ...cfg, vlessNamedProfiles: entries };
  let normalized;
  try { normalized = readNamedVlessProfiles(next); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  // Host and mode are derived from panel settings whenever the profile is read.
  next.vlessNamedProfiles = normalized.map(({ host, mode, ...stored }) => stored);
  const updated = normalized.find(item => item.id === profile?.id);
  const previousActive = existing?.enabled === true;
  const nextActive = updated?.enabled === true;
  const configChanged = previousActive !== nextActive ||
    (previousActive && (existing.port !== updated.port || existing.path !== updated.path));
  const apply = !configChanged ? () => ({ ok: true, changed: false })
    : (updated || existing).type === 'xhttp' ? () => applyXhttpStackTransaction({ allowDisabled: true })
      : applyXrayConfig;
  return applyVlessProfileChange(next, apply, res, { namedProfiles: normalized });
}

app.post('/api/settings/vless/reality', requireAuth, offloadConfigOperation(changeRealityProfile));
function changeRealityProfile(req, res) {
  if (!xrayInstalled() || !cfg.stack?.vless)
    return res.status(409).json({ error: 'VLESS is not installed or enabled' });
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Profile status must be a boolean' });
  if (!enabled && (!cfg.stack.vlessXhttp || !unitIsActive('caddy-naive')))
    return res.status(409).json({ error: 'Enable XHTTP with an active Caddy service before disabling REALITY' });
  const next = { ...cfg, stack: { ...cfg.stack, vlessReality: enabled } };
  return applyVlessProfileChange(next, applyXrayConfig, res, { enabled });
}

app.post('/api/settings/vless/xhttp', requireAuth, offloadConfigOperation(changeXhttp));
function changeXhttp(req, res) {
  if (!xrayInstalled() || !cfg.stack?.vless)
    return res.status(409).json({ error: 'VLESS is not installed or enabled' });
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Profile status must be a boolean' });
  if (!enabled && cfg.stack.vlessReality === false)
    return res.status(409).json({ error: 'Enable REALITY before disabling the last VLESS profile' });

  let port = Number(cfg.vlessXhttpPort) || 10443;
  let settings = cfg.vlessXhttp || {};
  if (enabled) {
    const host = String(req.body.host ?? (settings.host || cfg.domain || '')).trim();
    const inputPath = String(req.body.path ?? '').trim();
    const requestPath = inputPath || settings.path || ('/xhttp_' + crypto.randomBytes(18).toString('hex'));
    try {
      const candidate = normalizeXhttpSettings({ host, path: requestPath, port: req.body.port ?? port });
      port = candidate.port;
      settings = { host: candidate.host, path: candidate.path };
    } catch (error) { return res.status(400).json({ error: error.message }); }
    const conflict = [cfg.vlessPort || 8443, cfg.panelPort || 3000, cfg.naivePort || 443].some(value => Number(value) === port) ||
      bindingIncludes(mieruBindings(cfg), 'TCP', port);
    if (conflict) return res.status(400).json({ error: 'XHTTP loopback port conflicts with a panel-managed TCP port' });
  }
  const next = { ...cfg, stack: { ...cfg.stack, vlessXhttp: enabled }, vlessXhttpPort: port, vlessXhttp: settings };
  try { readNamedVlessProfiles(next); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  return applyVlessProfileChange(next, () => applyXhttpStackTransaction({ allowDisabled: true }),
    res, { enabled, port, host: settings.host || '', path: settings.path || '' });
}

app.post('/api/settings/vless/log-level', requireAuth, offloadConfigOperation(changeXrayLogLevel));
function changeXrayLogLevel(req, res) {
  if (!xrayInstalled() || !cfg.stack?.vless)
    return res.status(409).json({ error: 'Xray is not installed or enabled' });
  let logLevel;
  try {
    if (typeof req.body?.logLevel !== 'string') throw new Error('Xray log level is required');
    logLevel = normalizeXrayLogLevel(req.body.logLevel);
  } catch (error) { return res.status(400).json({ error: error.message }); }

  const previous = cfg;
  if (logLevel === (cfg.xrayLogLevel ?? 'warning'))
    return res.json({ ok: true, logLevel, xrayRestarted: false });

  cfg = { ...cfg, xrayLogLevel: logLevel };
  if (!saveConfig()) {
    cfg = previous;
    return res.status(500).json({ error: 'Could not save the Xray log level' });
  }
  const result = applyXrayConfig();
  if (!result.ok) {
    cfg = previous;
    const settingsRestored = saveConfig();
    return res.status(settingsRestored ? 409 : 500).json({
      error: settingsRestored ? result.error : 'Could not restore the previous Xray log level',
      rolledBack: result.rolledBack === true, settingsRestored,
    });
  }
  return res.json({ ok: true, logLevel, xrayRestarted: result.changed === true });
}

app.post('/api/settings/vless/rebuild', requireAuth, offloadConfigOperation(rebuildXray));
function rebuildXray(_req, res) {
  if (!xrayInstalled()) return res.status(409).json({ error: 'Xray is not installed' });
  const result = applyXrayConfig();
  res.status(result.ok ? 200 : 409).json(result);
}

function collectXrayTuningFacts() {
  const readCommand = (command, args) => {
    try { return execFileSync(command, args, { timeout: 3000, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
  };
  const controls = readCommand('sysctl', ['-n', 'net.ipv4.tcp_available_congestion_control'])
    .split(/\s+/).filter(Boolean);
  const route = readCommand('ip', ['route', 'get', '1.1.1.1']);
  const device = route.match(/\bdev\s+(\S+)/)?.[1] || '';
  let routeMtu = Number(route.match(/\bmtu\s+(\d+)/)?.[1] || 0);
  if (!routeMtu && device && /^[a-zA-Z0-9_.:-]+$/.test(device)) {
    try { routeMtu = Number(fs.readFileSync(`/sys/class/net/${device}/mtu`, 'utf8').trim()) || 0; }
    catch { routeMtu = 0; }
  }
  const established = readCommand('ss', ['-Hnt', 'state', 'established']);
  const cores = Math.max(1, os.cpus().length);
  return {
    generatedAt: new Date().toISOString(),
    cpuCores: cores,
    cpuLoadPercent: Math.round((os.loadavg()[0] / cores) * 100),
    memoryMB: Math.round(os.totalmem() / 1048576),
    routeDevice: device,
    routeMtu,
    ipv6Default: !!readCommand('ip', ['-6', 'route', 'show', 'default']),
    tcpFastOpen: Number(readCommand('sysctl', ['-n', 'net.ipv4.tcp_fastopen'])) || 0,
    congestionControls: controls,
    currentCongestion: readCommand('sysctl', ['-n', 'net.ipv4.tcp_congestion_control']),
    establishedTcpConnections: established ? established.split(/\r?\n/).length : 0,
    vlessUsers: getVlessUsers().length,
  };
}

app.get('/api/settings/vless/tuning/recommendation', requireAuth, (_req, res) => {
  const facts = collectXrayTuningFacts();
  const recommendation = recommendXrayTuning(facts);
  const diff = settingsDiff(currentTuning('xray'), recommendation.settings);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ facts, ...recommendation, diff });
});

app.post('/api/settings/vless/tuning', requireAuth, offloadConfigOperation(tuneXray));
function tuneXray(req, res) {
  if (!xrayInstalled() || !(cfg.stack && cfg.stack.vless))
    return res.status(409).json({ error: 'VLESS REALITY is not installed or enabled' });
  let tuning;
  try { tuning = normalizeXrayTuning({ ...(req.body || {}), enabled: true }); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const available = collectXrayTuningFacts().congestionControls;
  if (tuning.tcpCongestion && !available.includes(tuning.tcpCongestion))
    return res.status(400).json({ error: `TCP congestion control ${tuning.tcpCongestion} is unavailable` });
  const diff = settingsDiff(currentTuning('xray'), tuning);
  const previous = cfg.xrayTuning;
  cfg.xrayTuning = tuning;
  try { if (!saveConfig()) throw new Error('Could not persist Xray tuning'); }
  catch (error) { cfg.xrayTuning = previous; return res.status(500).json({ error: error.message }); }
  const result = applyXrayConfig();
  if (!result.ok) {
    cfg.xrayTuning = previous;
    try { saveConfig(); } catch {}
    return res.status(409).json({ error: result.error, rolledBack: result.rolledBack });
  }
  recordTuning('xray', 'applied', tuning, diff);
  return res.json({ ok: true, tuning, xrayRestarted: result.changed === true,
    otherServicesRestarted: false });
}

function collectCaddyTuningFacts() {
  const facts = collectXrayTuningFacts();
  let installedVersion = '';
  try { installedVersion = execFileSync(resolvedCaddyBin, ['version'], { timeout: 3000,
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0]; } catch {}
  return { generatedAt: facts.generatedAt, cpuCores: facts.cpuCores,
    cpuLoadPercent: facts.cpuLoadPercent, memoryMB: facts.memoryMB,
    establishedTcpConnections: facts.establishedTcpConnections, installedVersion,
    current: normalizeCaddyTuning(cfg.caddyTuning || {}) };
}

app.get('/api/settings/naive/tuning/recommendation', requireAuth, (_req, res) => {
  const facts = collectCaddyTuningFacts();
  const recommendation = recommendCaddyTuning(facts);
  const diff = settingsDiff(currentTuning('naive'), recommendation.settings);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ facts, ...recommendation, diff });
});

app.post('/api/settings/naive/tuning', requireAuth, offloadConfigOperation(tuneNaive));
function tuneNaive(req, res) {
  let tuning;
  try { tuning = normalizeCaddyTuning({ ...(req.body || {}), enabled: true }); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const diff = settingsDiff(currentTuning('naive'), tuning);
  const previous = cfg.caddyTuning;
  cfg.caddyTuning = tuning;
  if (!saveConfig()) {
    cfg.caddyTuning = previous;
    return res.status(500).json({ error: 'Could not persist NaiveProxy tuning' });
  }
  let result;
  try { result = applyCaddyTransaction(buildCaddyfile(cfg, getAllUsers())); }
  catch (error) { result = { ok: false, error: error.message, rolledBack: false }; }
  if (!result.ok) {
    cfg.caddyTuning = previous;
    try { saveConfig(); } catch {}
    return res.status(409).json({ error: result.error, rolledBack: result.rolledBack });
  }
  recordTuning('naive', 'applied', tuning, diff);
  return res.json({ ok: true, tuning, caddyReloaded: result.skipped !== 'unchanged', otherServicesRestarted: false });
}

// Change only the REALITY camouflage target. The isolated script validates the
// primary domain's local TLS certificate, preserves every key/UUID, restarts
// Xray only, and refuses success if caddy-naive's PID changes.
app.post('/api/settings/vless/reality-target', requireAuth, offloadConfigOperation(changeRealityTarget));
function changeRealityTarget(req, res) {
  if (!xrayInstalled()) return res.status(409).json({ error: 'Xray is not installed' });
  const serverName = String(req.body?.serverName || cfg.domain || '').trim().toLowerCase();
  if (!serverName || serverName !== String(cfg.domain || '').trim().toLowerCase())
    return res.status(400).json({ error: 'REALITY target must use the configured primary domain' });
  try {
    const output = execFileSync('bash', [XRAY_TARGET_SCRIPT, serverName], {
      timeout: 60000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    cfg = runConfigMigrations(JSON.parse(fs.readFileSync(PANEL_CONFIG, 'utf8'))).config;
    return res.json(JSON.parse(output));
  } catch (error) {
    const detail = String(error.stderr || error.stdout || error.message).trim().split('\n').slice(-2).join(' ');
    return res.status(409).json({ error: `REALITY target change failed: ${detail}` });
  }
}

app.post('/api/settings/vless/install', requireAuth, offloadConfigOperation(installXray));
function installXray(req, res) {
  if (xrayInstalled()) return res.status(409).json({ error: 'Xray is already installed' });
  const port = Number(req.body && req.body.port || 8443);
  const serverName = String(req.body && req.body.serverName || cfg.domain || '').trim().toLowerCase();
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    return res.status(400).json({ error: 'VLESS port must be 1024..65535' });
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(serverName))
    return res.status(400).json({ error: 'REALITY server name must be a DNS hostname' });
  if (serverName !== String(cfg.domain || '').trim().toLowerCase())
    return res.status(400).json({ error: 'REALITY target must use the configured primary domain' });
  try {
    execFileSync('bash', [XRAY_INSTALL_SCRIPT], {
      timeout: 180000,
      env: { ...process.env, XRAY_PORT: String(port), XRAY_SERVER_NAME: serverName },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    cfg = runConfigMigrations(JSON.parse(fs.readFileSync(PANEL_CONFIG, 'utf8'))).config;
    const result = applyXrayConfig();
    if (!result.ok) return res.status(409).json({ error: result.error, ...result });
    return res.json({ ok: true, installed: true, port, serverName });
  } catch (error) {
    const detail = String(error.stderr || error.stdout || error.message).trim().split('\n').slice(-3).join(' ');
    return res.status(500).json({ error: `Xray installation failed: ${detail}` });
  }
}

app.get('/api/settings/hy2', requireAuth, (req, res) => {
  const installed = hy2Installed();
  const auth = installedHy2AuthMode();
  let active = false;
  if (installed) {
    try { active = execSync('systemctl is-active hysteria-server 2>/dev/null', { timeout: 5000 }).toString().trim() === 'active'; } catch {}
  }
  res.json({
    installed,
    active,
    port: parseInt(cfg.hy2Port, 10) || 443,
    stack: cfg.stack || { naive: true, mieru: true, hy2: false },
    hy2UserCount: (() => { try { return getHy2Users().length; } catch { return 0; } })(),
    authMode: auth.url ? 'live' : auth.type || null,
    tuning: normalizeHy2Tuning(cfg.hy2Tuning),
  });
});

app.post('/api/settings/hy2/live-auth', requireAuth, offloadConfigOperation(enableHy2LiveAuth));
function enableHy2LiveAuth(_req, res) {
  const result = activateHy2LiveAuth();
  return res.status(result.ok ? 200 : 409).json(result);
}

app.get('/api/settings/hy2/tuning/recommendation', requireAuth, (_req, res) => {
  const facts = collectXrayTuningFacts();
  const recommendation = recommendHy2Tuning(facts);
  const diff = settingsDiff(currentTuning('hy2'), recommendation.settings);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ facts, ...recommendation, diff });
});

app.post('/api/settings/hy2/tuning', requireAuth, offloadConfigOperation(tuneHysteria));
function tuneHysteria(req, res) {
  if (!hy2Installed() || !(cfg.stack && cfg.stack.hy2))
    return res.status(409).json({ error: 'Hysteria2 is not installed or enabled' });
  let tuning, candidate;
  try {
    tuning = normalizeHy2Tuning({ ...(req.body || {}), enabled: true });
    candidate = spliceHy2Tuning(fs.readFileSync(HY2_CONFIG, 'utf8'), tuning);
  } catch (error) { return res.status(400).json({ error: error.message }); }
  const diff = settingsDiff(currentTuning('hy2'), tuning);
  const previous = cfg.hy2Tuning;
  cfg.hy2Tuning = tuning;
  try { if (!saveConfig()) throw new Error('Could not persist Hysteria2 tuning'); }
  catch (error) { cfg.hy2Tuning = previous; return res.status(500).json({ error: error.message }); }
  const unchanged = configMatches(HY2_CONFIG, candidate) && unitIsActive('hysteria-server');
  const result = unchanged ? { ok: true } : applyHysteriaCandidate(candidate);
  if (!result.ok) {
    cfg.hy2Tuning = previous;
    try { saveConfig(); } catch {}
    return res.status(409).json({ error: result.error, rolledBack: result.rolledBack });
  }
  recordTuning('hy2', 'applied', tuning, diff);
  return res.json({ ok: true, tuning, hysteriaRestarted: !unchanged,
    otherServicesRestarted: false });
}

function applyHysteriaCandidate(content, health) {
  try {
    return applyFileTransaction({ targetPath: HY2_CONFIG, content, mode: 0o640,
      validate: file => ({ ok: hy2ConfigLooksValid(fs.readFileSync(file, 'utf8')),
        error: 'invalid Hysteria2 config structure' }),
      afterWrite: () => hy2ChownConfig(HY2_CONFIG),
      apply: reloadHysteria, rollbackApply: reloadHysteria, health,
    });
  } catch (error) { return { ok: false, error: error.message, rolledBack: false }; }
}

// Install (or reinstall) the Hy2 server. Runs install_hysteria.sh with the
// configured domain/port and USE_CADDY_CERT=1 (reuse Caddy cert, no 2nd email),
// then immediately writes the userpass map from the shared pool.
app.post('/api/settings/hy2/install', requireAuth, offloadConfigOperation(installHysteria));
function installHysteria(req, res) {
  if (!cfg.domain || cfg.domain === 'localhost')
    return res.status(400).json({ error: 'A real domain must be configured before installing Hy2 (TLS/SNI required).' });

  // Optional one-shot port override at install time.
  if (req.body && req.body.port !== undefined) {
    const p = parseInt(req.body.port, 10);
    if (!p || p < 1 || p > 65535) return res.status(400).json({ error: 'Invalid port (1–65535)' });
    cfg.hy2Port = p;
  }
  const useCaddyCert = !(req.body && req.body.useCaddyCert === false);

  const r = runInstallHysteria({ port: cfg.hy2Port, useCaddyCert });
  if (!r.ok) {
    return res.status(500).json({ ok: false, error: 'Hy2 install failed', output: r.output });
  }
  // Mark installed and persist BEFORE writing users so a restart mid-flow still
  // knows Hy2 is present.
  cfg.stack = cfg.stack || {};
  cfg.stack.hy2 = true;
  saveConfig();

  // Operator request: auto-enroll all EXISTING keys into Hy2 so they light up
  // the Hy2 checkbox and can use it immediately (no per-user re-edit). Opt-out
  // with { enrollAll:false }. Default true (installing Hy2 = "I want everyone
  // on Hy2"). Idempotent, so re-installing never double-adds.
  const enrollAll = !(req.body && req.body.enrollAll === false);
  let enrolled = 0;
  if (enrollAll) {
    try { enrolled = enrollAllHy2(); } catch (e) { try { console.error('[HY2 enroll]', e.message); } catch {} }
  }

  // Push the shared-pool users into the userpass map right away.
  const liveAuth = activateHy2LiveAuth();
  let hy2Sync = liveAuth;
  if (!liveAuth.ok) {
    try { hy2Sync = writeHysteriaConfig(); } catch (e) { hy2Sync = { ok: false, error: e.message }; }
  }

  let active = false;
  try { active = execSync('systemctl is-active hysteria-server 2>/dev/null', { timeout: 5000 }).toString().trim() === 'active'; } catch {}

  res.json({
    ok: true,
    installed: true,
    active,
    port: cfg.hy2Port,
    hy2Sync,
    liveAuth: liveAuth.ok,
    enrolled,
    message: `Hysteria2 установлен на порт ${cfg.hy2Port}/udp.` +
             (enrolled ? ` Hy2 включён на ${enrolled} существующих ключах.` : ' Пользователи с протоколом hy2 добавлены.') +
             ' Клиенты могут скачать hy2-ссылку.',
    output: r.output
  });
}

// Enroll all existing keys into Hy2 on demand (operator button), without
// re-running the installer. Only meaningful once Hy2 is installed.
app.post('/api/settings/hy2/enroll-all', requireAuth, offloadConfigOperation(enrollHysteriaUsers));
function enrollHysteriaUsers(req, res) {
  if (!hy2Installed())
    return res.status(400).json({ error: 'Hysteria2 не установлен на этом сервере.' });
  let enrolled = 0;
  try { enrolled = enrollAllHy2(); } catch (e) { return res.status(500).json({ error: e.message }); }
  let hy2Sync = { ok: true };
  try { hy2Sync = writeHysteriaConfig(); } catch (e) { hy2Sync = { ok: false, error: e.message }; }
  res.json({ ok: true, enrolled, hy2Sync,
    message: enrolled ? `Hy2 включён на ${enrolled} ключах.` : 'Все ключи уже используют Hy2.' });
}

// Change the Hy2 UDP port: update config.yaml's listen directive + restart.
app.post('/api/settings/hy2-port', requireAuth, offloadConfigOperation(changeHysteriaPort));
function changeHysteriaPort(req, res) {
  const p = parseInt(req.body.port, 10);
  if (!p || p < 1 || p > 65535)
    return res.status(400).json({ error: 'Invalid port (1–65535)' });
  if (bindingIncludes(mieruBindings(cfg), 'UDP', p))
    return res.status(400).json({ error: `Hysteria2 port ${p} conflicts with Mieru UDP` });

  const previous = cfg;
  const oldPort = parseInt(cfg.hy2Port, 10) || 443;
  const installed = hy2Installed();
  let candidate;
  if (installed) {
    try {
      const current = fs.readFileSync(HY2_CONFIG, 'utf8');
      candidate = /^listen:/m.test(current) ? current.replace(/^listen:.*$/m, `listen: :${p}`) : `listen: :${p}\n` + current;
      if (oldPort === p && candidate === current && unitIsActive('hysteria-server'))
        return res.json({ ok: true, port: p, installed, changed: false });
    } catch (error) { return res.status(500).json({ error: error.message }); }
  }
  cfg = { ...cfg, hy2Port: p };
  if (!saveConfig()) {
    cfg = previous;
    return res.status(500).json({ error: 'Could not persist Hysteria2 port' });
  }
  if (!installed) return res.json({ ok: true, port: p, installed });
  const result = applyHysteriaCandidate(candidate);
  if (!result.ok) {
    cfg = previous;
    const restored = saveConfig();
    return res.status(409).json({ error: restored ? result.error : `${result.error}; panel config rollback failed`,
      rolledBack: restored && result.rolledBack });
  }
  // Publish firewall changes only after the new listener passed its health check.
  try {
    execSync(`command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi 'Status: active' && ufw allow ${p}/udp >/dev/null 2>&1 || true`, { timeout: 8000 });
    if (oldPort !== p) execSync(`command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi 'Status: active' && ufw delete allow ${oldPort}/udp >/dev/null 2>&1 || true`, { timeout: 8000 });
  } catch {}
  return res.json({ ok: true, port: p, installed });
}

function collectMieruTuningFacts() {
  const facts = collectXrayTuningFacts();
  let installedVersion = '';
  try { installedVersion = execFileSync('mita', ['version'], { timeout: 3000, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0]; } catch {}
  return { generatedAt: facts.generatedAt, cpuCores: facts.cpuCores,
    cpuLoadPercent: facts.cpuLoadPercent, memoryMB: facts.memoryMB,
    routeDevice: facts.routeDevice, routeMtu: facts.routeMtu,
    installedVersion, current: normalizeMieruTuning({ enabled: cfg.mieruTuning?.enabled === true,
      profile: cfg.mieruTuning?.profile || 'balanced', mtu: cfg.mtu || 1400,
      multiplexing: cfg.mieruTuning?.multiplexing || 'MULTIPLEXING_HIGH',
      transport: cfg.udpEnabled ? 'TCP_UDP' : 'TCP', trafficPattern: cfg.trafficPattern || 'NOOP' }) };
}

app.get('/api/settings/mieru/tuning/recommendation', requireAuth, (_req, res) => {
  const facts = collectMieruTuningFacts();
  const recommendation = recommendMieruTuning(facts);
  const diff = settingsDiff(currentTuning('mieru'), recommendation.settings);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ facts, ...recommendation, diff });
});

app.post('/api/settings/mieru/tuning', requireAuth, offloadConfigOperation(tuneMieru));
function tuneMieru(req, res) {
  if (cfg.mieruAdoptionPending)
    return res.status(409).json({ error: 'Mieru migration preparation is in progress' });
  let tuning;
  try { tuning = normalizeMieruTuning({ ...(req.body || {}), enabled: true }); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const explicitBindings = Object.hasOwn(cfg, 'mieruPortBindings');
  if (explicitBindings) tuning.transport = mieruBindings(cfg).some(binding => binding.protocol === 'UDP') ? 'TCP_UDP' : 'TCP';
  const diff = settingsDiff(currentTuning('mieru'), tuning);
  const previous = { tuning: cfg.mieruTuning, mtu: cfg.mtu,
    udpEnabled: cfg.udpEnabled, trafficPattern: cfg.trafficPattern };
  cfg.mieruTuning = tuning;
  cfg.mtu = tuning.mtu;
  if (!explicitBindings) cfg.udpEnabled = tuning.transport === 'TCP_UDP';
  cfg.trafficPattern = tuning.trafficPattern;
  try { if (!saveConfig()) throw new Error('Could not persist Mieru tuning'); }
  catch (error) {
    cfg.mieruTuning = previous.tuning; cfg.mtu = previous.mtu;
    cfg.udpEnabled = previous.udpEnabled; cfg.trafficPattern = previous.trafficPattern;
    return res.status(500).json({ error: error.message });
  }
  const unchanged = configMatches(resolvedMitaFile, buildMitaStateContent(), true) && unitIsActive('mita');
  const ok = unchanged || restartMieru();
  if (!ok) {
    cfg.mieruTuning = previous.tuning; cfg.mtu = previous.mtu;
    cfg.udpEnabled = previous.udpEnabled; cfg.trafficPattern = previous.trafficPattern;
    try { saveConfig(); } catch {}
    const rolledBack = restartMieru();
    return res.status(409).json({ error: 'Mieru failed to restart with the proposed settings', rolledBack });
  }
  try {
    const action = cfg.udpEnabled ? '' : 'delete';
    if (!explicitBindings) ufwMieruRule(action, cfg.mieruPortStart, cfg.mieruPortEnd, 'udp', cfg.udpEnabled ? 'Mieru UDP' : '');
  } catch {}
  recordTuning('mieru', 'applied', tuning, diff);
  return res.json({ ok: true, tuning, mieruRestarted: !unchanged, otherServicesRestarted: false });
}

// Traffic pattern + MTU: mita reload
app.post('/api/settings/traffic-pattern', requireAuth, offloadConfigOperation(changeMieruTrafficPattern));
function changeMieruTrafficPattern(req, res) {
  const validPatterns = ['NOOP', 'RANDOM_PADDING', 'RANDOM_PADDING_AGGRESSIVE'];
  const { pattern, mtu } = req.body;
  if (!validPatterns.includes(pattern))
    return res.status(400).json({ error: `Invalid pattern. Valid: ${validPatterns.join(', ')}` });
  const previous = { ...cfg };
  if (mtu !== undefined) {
    const m = parseInt(mtu, 10);
    if (!Number.isInteger(m) || m < 1280 || m > 1400) return res.status(400).json({ error: 'MTU must be 1280–1400' });
    cfg.mtu = m;
  }
  cfg.trafficPattern = pattern;
  if (!saveConfig()) {
    cfg = previous;
    return res.status(500).json({ error: 'Could not persist Mieru traffic settings' });
  }
  let error;
  try {
    if (applyMitaConfig()) return res.json({ ok: true, pattern, mtu: cfg.mtu });
    error = getLastMitaError();
  } catch (failure) { error = failure.message; }
  cfg = previous;
  const restored = saveConfig();
  return res.status(409).json({ ok: false, error: restored ? error : `${error}; panel config rollback failed`,
    mitaError: error, rolledBack: restored && !!lastMitaTransaction?.rolledBack });
}

// UDP toggle: requires full Mieru restart (port bindings change)
app.post('/api/settings/udp-toggle', requireAuth, offloadConfigOperation(toggleMieruUdp));
function toggleMieruUdp(req, res) {
  if (cfg.mieruAdoptionPending)
    return res.status(409).json({ error: 'Mieru migration preparation is in progress' });
  if (Object.hasOwn(cfg, 'mieruPortBindings'))
    return res.status(409).json({ error: 'Change UDP using the explicit Mieru port bindings' });
  const enable = req.body.enabled === true || req.body.enabled === 'true';
  const previous = cfg;
  if (enable === !!cfg.udpEnabled) return res.json({ ok: true, udpEnabled: enable, changed: false });
  cfg = { ...cfg, udpEnabled: enable };
  if (!saveConfig()) {
    cfg = previous;
    return res.status(500).json({ error: 'Could not persist Mieru transport settings' });
  }
  if (!restartMieru()) {
    cfg = previous;
    return res.status(409).json({ error: 'Mieru failed to start with the requested transport', rolledBack: saveConfig() && restartMieru() });
  }
  try {
    const s = cfg.mieruPortStart, e = cfg.mieruPortEnd;
    // Bug 7: use single-port helper to avoid UFW crash when start===end
    if (enable) {
      ufwMieruRule('', s, e, 'udp', 'Mieru UDP');
    } else {
      ufwMieruRule('delete', s, e, 'udp', '');
    }
  } catch {}
  res.json({ ok: true, udpEnabled: enable,
    message: `UDP ${enable ? 'enabled' : 'disabled'}. Mieru restarted.` });
}

// Language setting
app.post('/api/settings/language', requireAuth, (req, res) => {
  const { language } = req.body;
  if (!['ru', 'en'].includes(language))
    return res.status(400).json({ error: 'Supported languages: ru, en' });
  cfg.language = language;
  saveConfig();
  res.json({ ok: true, language });
});

// Probe secret update — rebuilds Caddyfile and reloads Caddy.
// Setting a secret also switches probeMode to 'secret'.
app.post('/api/settings/probe-secret', requireAuth, offloadConfigOperation(changeProbeSecret));
function changeProbeSecret(req, res) {
  const { probeSecret } = req.body;
  if (!probeSecret || probeSecret.length < 8)
    return res.status(400).json({ error: 'probe_secret must be at least 8 characters' });
  return changeProbeMode({ body: { probeMode: 'secret', probeSecret } }, res);
}

// Bug 81: probe_resistance mode toggle ('off' | 'bare' | 'secret').
//   'off'    → remove probe_resistance entirely
//   'bare'   → bare  probe_resistance  (no secret) — matches known-good ref server
//   'secret' → probe_resistance <secret>  (requires an existing/provided secret)
app.post('/api/settings/probe-mode', requireAuth, offloadConfigOperation(changeProbeMode));
function changeProbeMode(req, res) {
  const { probeMode, probeSecret } = req.body || {};
  const mode = String(probeMode || '').trim().toLowerCase();
  if (!['off', 'bare', 'secret'].includes(mode))
    return res.status(400).json({ error: "probeMode must be one of: off, bare, secret" });

  const previous = { ...cfg };
  if (mode === 'secret') {
    // A secret is required — either provided now or already stored.
    const newSecret = (probeSecret || '').trim();
    if (newSecret) {
      if (newSecret.length < 8)
        return res.status(400).json({ error: 'probe_secret must be at least 8 characters' });
      cfg.probeSecret = newSecret;
    } else if (!(cfg.probeSecret || '').trim()) {
      return res.status(400).json({ error: "secret mode requires a probe_secret (>= 8 chars)" });
    }
  }

  cfg.probeMode = mode;
  const result = saveAndApplyCaddySettings(previous);
  if (!result.ok) return res.status(409).json(result);
  if (mode === 'secret' && cfg.probeSecret !== previous.probeSecret) {
    try { fs.writeFileSync(path.join(resolvedCaddyCfgDir, 'probe_secret'), cfg.probeSecret, { mode: 0o600 }); } catch {}
  }
  res.json({ ok: true, probeMode: mode, changed: result.skipped !== 'unchanged' });
}

// Bug 15: /api/services/rebuild-all — used by update.sh --repair
app.post('/api/services/rebuild-all', requireAuth, async (req, res) => {
  try {
    const result = await applyAllConfigsAsync();
    res.status(result.servicesReloaded ? 200 : 409).json({
      ok: result.servicesReloaded, ...result,
      message: 'Managed service configs rebuilt from database.'
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── v1.2.6: Cascade settings (Variant B) ──────────────────────────────────────
// Naive cascade  → Caddyfile `upstream` (handled by buildCaddyfile).
// Mieru cascade  → Variant B (mieru-client + redsocks + iptables) orchestrated
//                  by scripts/cascade_mieru.sh. The entry mita stays plain.
app.get('/api/settings/cascade', requireAuth, (req, res) => {
  const m = cfg.cascadeMieru || {};
  res.json({
    cascadeEnabled: !!cfg.cascadeEnabled,
    cascadeNaiveUpstream: cfg.cascadeNaiveUpstream || '',
    cascadeMieru: {
      host:      m.host || '',
      portStart: m.portStart || 2012,
      portEnd:   m.portEnd   || 2022,
      user:      m.user || '',
      mtu:       m.mtu || 1400,
      // never return the stored exit password; UI shows a placeholder
      hasPass:   !!m.pass
    }
  });
});

// Live cascade status — Bug 93: diagnose BOTH legs (Naive + Mieru).
let cascadeMonitor;
try { cascadeMonitor = createCascadeMonitor({ config: () => cfg, db }); }
catch { cascadeMonitor = createCascadeMonitor({ config: () => cfg }); }

app.get('/api/settings/cascade/monitor', requireAuth, (req, res) => {
  res.json({ sample: cascadeMonitor.status(), history: req.query.range ? cascadeMonitor.series(req.query.range) : undefined });
});

app.get('/api/settings/cascade/monitor/config', requireAuth, (req, res) => {
  try { res.json(monitorSettings(cfg.cascadeMonitor)); }
  catch { res.status(409).json({ error: 'Invalid saved cascade monitoring settings' }); }
});

app.post('/api/settings/cascade/monitor/config', requireAuth, (req, res) => {
  let settings;
  try { settings = monitorSettings(req.body); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const previous = cfg.cascadeMonitor;
  cfg.cascadeMonitor = settings;
  if (!saveConfig()) {
    cfg.cascadeMonitor = previous;
    return res.status(503).json({ error: 'Could not save cascade monitoring settings' });
  }
  res.json({ ok: true, settings });
});

app.get('/api/settings/cascade/status', requireAuth, (req, res) => {
  let naiveOut = '';
  try { naiveOut = naiveCascadeStatusText(); }
  catch (e) { naiveOut = '=== NAIVE CASCADE ===\n(error: ' + e.message + ')'; }

  const m = runCascadeMieru('status');
  const mieruOut = '=== MIERU CASCADE (Variant B) ===\n' + (m.output || '(no output)');
  const xrayEgress = probeXrayEgress();
  const xrayOut = '=== XRAY/VLESS EGRESS ===\n' +
    (xrayEgress.ip || (xrayEgress.available ? xrayEgress.error : 'not installed'));

  const output = naiveOut + '\n\n' + mieruOut + '\n\n' + xrayOut;
  const health = cascadeMonitor.status();
  res.json({
    ok: m.ok && (health.state === 'off' || health.state === 'ok'),
    enabled: !!cfg.cascadeEnabled,
    naiveConfigured: !!(cfg.cascadeEnabled && cfg.cascadeNaiveUpstream),
    mieruConfigured: !!(cfg.cascadeEnabled && cfg.cascadeMieru?.host),
    output,
    xrayEgress,
    health
  });
});

let redsocksChange = false;

function runRedsocksResources(action, input) {
  return new Promise(resolve => {
    const child = execFile('bash', [CASCADE_SCRIPT, `resources-${action}`], { maxBuffer: 128 * 1024 },
      (error, stdout) => {
        try { resolve(JSON.parse(stdout)); }
        catch { resolve({ ok: false, code: 'unavailable', error: 'Could not read the redsocks helper result' }); }
      });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input || {}));
  });
}

app.get('/api/settings/cascade/redsocks', requireAuth, async (req, res) => {
  const result = await runRedsocksResources('status');
  res.status(result.ok ? 200 : 409).json(result);
});

app.post('/api/settings/cascade/redsocks/:action', requireAuth, async (req, res) => {
  const { action } = req.params;
  if (!['import', 'save', 'apply', 'recover'].includes(action)) return res.sendStatus(404);
  if (redsocksChange) return res.status(409).json({ error: 'A redsocks operation is running', code: 'busy' });
  if (action === 'recover' && req.body?.confirm !== true)
    return res.status(400).json({ error: 'Explicit confirmation is required' });
  redsocksChange = true;
  try {
    const result = await runRedsocksResources(action, req.body);
    return res.status(result.ok ? 200 : result.code === 'rollbackFailed' ? 503 : 409).json(result);
  } finally { redsocksChange = false; }
});

app.post('/api/settings/cascade', requireAuth, (req, res) => {
  if (redsocksChange) return res.status(409).json({ error: 'A redsocks operation is running', code: 'busy' });
  const { cascadeEnabled, cascadeNaiveUpstream, cascadeMieru } = req.body;
  const enabled = !!cascadeEnabled;

  // MUTUAL EXCLUSION: enabling the cascade must first fully disable + tear down
  // WARP (only one egress mode active at a time; BUG-150 clean-teardown rule).
  if (enabled && cfg.warpEnabled) {
    cfg.warpEnabled = false;
    try { runWarpEgress('teardown'); } catch {}
  }

  cfg.cascadeEnabled = enabled;
  if (cascadeNaiveUpstream !== undefined) {
    // Bug 92: normalize on store too (defense in depth) — strip "naive+" etc. so
    // the saved config and the generated Caddyfile both carry a clean https:// URL.
    const raw = String(cascadeNaiveUpstream || '').trim();
    cfg.cascadeNaiveUpstream = raw ? normalizeUpstream(raw) : '';
  }

  // Merge Mieru exit settings. A blank password means "keep existing".
  const prev = cfg.cascadeMieru || {};
  if (cascadeMieru !== undefined) {
    const m = cascadeMieru || {};
    cfg.cascadeMieru = {
      host:      String(m.host ?? prev.host ?? '').trim(),
      portStart: parseInt(m.portStart ?? prev.portStart ?? 2012, 10) || 2012,
      portEnd:   parseInt(m.portEnd   ?? prev.portEnd   ?? 2022, 10) || 2022,
      user:      String(m.user ?? prev.user ?? '').trim(),
      pass:      (m.pass !== undefined && String(m.pass).length > 0)
                   ? String(m.pass)
                   : (prev.pass || ''),
      // Bug 95: mtu must match the exit (mita). Default 1400, clamp 1280-1400.
      mtu:       (() => {
                   const v = parseInt(m.mtu ?? prev.mtu ?? cfg.mtu ?? 1400, 10) || 1400;
                   return (v < 1280 || v > 1400) ? 1400 : v;
                 })()
    };
  }
  saveConfig();

  try {
    // 1) Naive leg — rebuild Caddyfile (upstream applied when enabled).
    // Bug 90: writeCaddyfileAtomic chowns root:caddy.
    // Bug 91: applyCaddyConfig does a full restart + is-active verify and
    //         returns the real error (no more silent reload masking failures).
    const content = buildCaddyfile(cfg, getAllUsers());
    writeCaddyfileAtomic(content);
    const caddyRes = applyCaddyConfig();
    const caddyOk = caddyRes.ok;

    // 2) Mieru leg — Variant B orchestration.
    let cascadeOk = true, cascadeOut = '';
    const m = cfg.cascadeMieru || {};
    const hasMieruExit = enabled && m.host && m.user && m.pass;
    if (hasMieruExit) {
      const r = runCascadeMieru('setup', {
        host: m.host, portStart: m.portStart, portEnd: m.portEnd,
        user: m.user, pass: m.pass, mtu: m.mtu
      });
      cascadeOk = r.ok; cascadeOut = r.output;
    } else {
      // Cascade disabled (or no Mieru exit configured) → ensure relay is down.
      const r = runCascadeMieru('teardown');
      cascadeOk = r.ok; cascadeOut = r.output;
    }

    // Entry mita stays a plain server in Variant B — just re-apply its config.
    const mitaOk = applyMitaConfig();

    res.json({
      ok: caddyOk && cascadeOk,
      caddyOk, mitaOk, cascadeOk,
      // Bug 91: surface the real caddy-naive error to the UI on failure.
      caddyError: caddyOk ? '' : (caddyRes.error || ''),
      cascadeOutput: cascadeOut,
      message: enabled
        ? (hasMieruExit
            ? 'Cascade enabled. Naive upstream + Mieru relay (Variant B) applied.'
            : 'Cascade enabled for Naive only (no Mieru exit configured).')
        : 'Cascade disabled. Relay torn down.'
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Доработка 1 / Bug 150: explicit "Reset cascade" — one atomic, idempotent
// operation that returns the server to its exact pre-cascade state across EVERY
// layer, independent of the enable checkbox:
//   • UI/config state  : cascadeEnabled=false, clear Naive upstream + Mieru exit
//   • Caddyfile        : rebuilt with NO upstream (Naive leg back to direct)
//   • Network          : full Variant-B teardown (iptables/redsocks/mieru-client/
//                        watchdog/redsocks.conf) via cascade_mieru.sh teardown
//   • mita             : rebuilt from DB with the NATIVE users (Bug 151) and
//                        reset-failed + (re)started, or left idle if no keys
// Running it twice is safe (every step tolerates "already clean").
app.post('/api/settings/cascade/reset', requireAuth, (req, res) => {
  if (redsocksChange) return res.status(409).json({ error: 'A redsocks operation is running', code: 'busy' });
  try {
    // 1) Wipe cascade state from config so nothing re-applies it on next boot.
    cfg.cascadeEnabled       = false;
    cfg.cascadeNaiveUpstream = '';
    const prevMieru = cfg.cascadeMieru || {};
    cfg.cascadeMieru = {
      host: '', portStart: prevMieru.portStart || 2012,
      portEnd: prevMieru.portEnd || 2022, user: '', pass: '',
      mtu: prevMieru.mtu || cfg.mtu || 1400
    };
    // Drop any legacy Variant-A native egress too.
    cfg.cascadeMieruEgress = {};
    saveConfig();

    // 2) Naive leg → Caddyfile with no upstream (back to direct).
    let caddyOk = false, caddyError = '';
    try {
      const content = buildCaddyfile(cfg, getAllUsers());
      writeCaddyfileAtomic(content);
      const r = applyCaddyConfig();
      caddyOk = r.ok; caddyError = r.ok ? '' : (r.error || '');
    } catch (e) { caddyError = e.message; }

    // 3) Mieru leg → full Variant-B teardown (idempotent).
    const td = runCascadeMieru('teardown');

    // 4) Entry mita → rebuild from DB with native users (Bug 151) + (re)start,
    //    or stay idle on an empty base.
    const mitaOk = applyMitaConfig();

    // 5) Report native egress so the operator sees egress=RU immediately.
    let egress = '';
    try {
      egress = execSync(
        "curl -s --max-time 8 https://api.ipify.org 2>/dev/null",
        { timeout: 10000 }
      ).toString().trim();
    } catch { egress = ''; }

    res.json({
      ok: caddyOk && td.ok,
      caddyOk, mitaOk, teardownOk: td.ok, caddyError,
      cascadeOutput: td.output || '',
      nativeEgress: egress || '(unknown)',
      message: 'Каскад полностью сброшен: конфиг очищен, Caddy без upstream, '
             + 'relay снят (iptables/redsocks/mieru-client/watchdog), '
             + 'mita пересобрана с родными ключами.'
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Cloudflare WARP egress (server-wide) ─────────────────────────────────────
// Exactly one egress mode is active: native IP / Mieru cascade / WARP. WARP and
// cascade are MUTUALLY EXCLUSIVE — enabling WARP force-disables the cascade (and
// tears its relay down), and the cascade endpoints likewise disable WARP. The
// UI also blocks enabling both, but the server enforces it as the source of truth.

// Current WARP settings + a low-RAM advisory.
app.get('/api/settings/warp', requireAuth, (req, res) => {
  const ram = totalRamMB();
  res.json({
    warpEnabled:    !!cfg.warpEnabled,
    warpPersist:    !!cfg.warpPersist,
    cascadeEnabled: !!cfg.cascadeEnabled,   // so the UI can show the lockout
    ramMB:          ram,
    // The extra WireGuard layer adds memory/CPU pressure on tiny VPS.
    lowRam:         ram > 0 && ram <= 1024,
    lowRamWarning:  (ram > 0 && ram <= 1024)
      ? 'На VPS с ≤1 ГБ RAM дополнительный сетевой слой WARP (WireGuard) нагружает память — включайте только при необходимости.'
      : ''
  });
});

// Live WARP status incl. the measured public egress IP (should be Cloudflare).
app.get('/api/settings/warp/status', requireAuth, (req, res) => {
  const r = runWarpEgress('status');
  const xrayEgress = probeXrayEgress();
  const output = (r.output || '') + '\n\n=== XRAY/VLESS EGRESS ===\n' +
    (xrayEgress.ip || (xrayEgress.available ? xrayEgress.error : 'not installed'));
  res.json({ ok: r.ok, enabled: !!cfg.warpEnabled, output, xrayEgress });
});

// Toggle WARP egress on/off.
app.post('/api/settings/warp', requireAuth, (req, res) => {
  const enabled = !!(req.body && req.body.warpEnabled);
  if (enabled && cfg.cascadeEnabled && redsocksChange)
    return res.status(409).json({ error: 'A redsocks operation is running', code: 'busy' });

  // MUTUAL EXCLUSION: enabling WARP must first fully disable + tear down the
  // Mieru cascade (BUG-150 lesson: a clean teardown, no leftover routes).
  let cascadeTorn = false, cascadeOut = '';
  if (enabled && cfg.cascadeEnabled) {
    cfg.cascadeEnabled       = false;
    cfg.cascadeNaiveUpstream = '';
    const prevMieru = cfg.cascadeMieru || {};
    cfg.cascadeMieru = {
      host: '', portStart: prevMieru.portStart || 2012,
      portEnd: prevMieru.portEnd || 2022, user: '', pass: '',
      mtu: prevMieru.mtu || cfg.mtu || 1400
    };
    cfg.cascadeMieruEgress = {};
    // Naive leg back to direct (no upstream) + Mieru relay torn down.
    try {
      const content = buildCaddyfile(cfg, getAllUsers());
      writeCaddyfileAtomic(content);
      applyCaddyConfig();
    } catch {}
    const td = runCascadeMieru('teardown');
    cascadeTorn = td.ok; cascadeOut = td.output;
    try { applyMitaConfig(); } catch {}
  }

  // BUG-162: boot-persistence (autostart) only when the operator EXPLICITLY
  //   opts in via `persist: true`. Default = NOT persistent, so a faulty tunnel
  //   can never silently re-down the box on reboot — a restart restores access.
  const persist = !!(req.body && req.body.persist);
  cfg.warpEnabled = enabled;
  cfg.warpPersist = enabled ? persist : false;
  saveConfig();

  // Apply the WARP layer (passing the management ports + persist flag).
  const r = enabled
    ? runWarpEgress('setup', { persist })
    : runWarpEgress('teardown');

  // BUG-168: classify the outcome so the UI can show a friendly explanation.
  const wr = parseWarpResult(r.output);

  // If WARP was requested but the script rolled back (blocked / no handshake),
  //   the tunnel is DOWN — reflect that in config so the panel state is honest.
  const rolledBack = enabled && (!r.ok || wr.code === 'blocked_return' || wr.code === 'no_handshake');
  if (rolledBack) {
    cfg.warpEnabled = false;
    cfg.warpPersist = false;
    saveConfig();
  }

  // Report the egress IP so the operator can confirm it changed to Cloudflare.
  let egress = wr.egressIP || '';
  if (!egress) {
    try { egress = execSync('curl -s --max-time 8 https://api.ipify.org 2>/dev/null', { timeout: 10000 }).toString().trim(); }
    catch { egress = ''; }
  }

  // BUG-168: build a classified result {severity, code, message} for the panel.
  //   severity: 'success' (green) | 'warning' (yellow, NOT a panel error).
  const fmtBytes = (n) => (n == null ? '?' : (n >= 1024 ? (n / 1024).toFixed(1) + ' KiB' : n + ' B'));
  let warpResult;
  if (!enabled) {
    warpResult = { severity: 'success', code: 'disabled',
      message: 'WARP выключен. Возврат к родному IP сервера.' };
  } else if (wr.code === 'ok' || (r.ok && !rolledBack)) {
    warpResult = { severity: 'success', code: 'ok', egressIP: egress || '(unknown)',
      message: (cascadeTorn
        ? `WARP включён — egress теперь через Cloudflare (IP ${egress || '?'}). Каскад был автоматически отключён. SSH и панель доступны напрямую.`
        : (persist
            ? `WARP включён и добавлен в автозагрузку — egress через Cloudflare (IP ${egress || '?'}). В туннель идёт только исходящий прокси-трафик; SSH и панель доступны напрямую.`
            : `WARP включён — egress через Cloudflare (IP ${egress || '?'}). В туннель идёт только исходящий прокси-трафик; SSH и панель доступны напрямую. Автозагрузка ВЫКЛЮЧЕНА (после ребута WARP не поднимется автоматически).`)) };
  } else if (wr.code === 'blocked_return') {
    // Handshake OK but no return traffic → the HOSTING PROVIDER blocks WARP.
    warpResult = { severity: 'warning', code: 'blocked_return',
      message: 'WARP не удалось включить: ваш хостинг-провайдер блокирует входящий трафик Cloudflare WARP (WireGuard/UDP). '
        + 'Это ограничение сервера, не панели. Всё откачено, доступ к серверу сохранён, текущая работа не нарушена. '
        + 'Если нужен WARP — смените хостера на не блокирующего WireGuard, либо используйте каскад (chain). '
        + `(Туннель отправил ${fmtBytes(wr.tx)}, получил ${fmtBytes(wr.rx)} — обратный трафик заблокирован.)` };
  } else if (wr.code === 'no_handshake') {
    warpResult = { severity: 'warning', code: 'no_handshake',
      message: 'WARP не смог подключиться к Cloudflare ни на одном порту (2408/500/1701/4500). '
        + 'Вероятно, провайдер режет UDP. Всё откачено, доступ сохранён. Попробуйте другой сервер или каскад.' };
  } else {
    // Unknown failure — surface a safe generic message; rollback already ran.
    warpResult = { severity: 'warning', code: 'unknown',
      message: 'WARP включить не удалось. Всё откачено, доступ к серверу сохранён. '
        + 'Подробности в технических логах ниже.' };
  }

  res.json({
    ok: enabled ? (!rolledBack) : r.ok,
    warpEnabled: cfg.warpEnabled,
    warpPersist: cfg.warpPersist,
    rolledBack: rolledBack || undefined,
    cascadeDisabled: cascadeTorn || undefined,
    cascadeOutput: cascadeOut || undefined,
    egressIP: egress || '(unknown)',
    output: r.output,
    warpResult,                       // BUG-168: classified {severity, code, message}
    message: warpResult.message       // back-compat: plain message string
  });
});

// Explicit idempotent WARP reset — full teardown regardless of the toggle.
app.post('/api/settings/warp/reset', requireAuth, (req, res) => {
  cfg.warpEnabled = false;
  saveConfig();
  const r = runWarpEgress('teardown');
  let egress = '';
  try { egress = execSync('curl -s --max-time 8 https://api.ipify.org 2>/dev/null', { timeout: 10000 }).toString().trim(); }
  catch { egress = ''; }
  res.json({
    ok: r.ok, warpEnabled: false,
    nativeEgress: egress || '(unknown)',
    output: r.output,
    message: 'WARP полностью снят: интерфейс/маршруты/правила удалены, возврат к родному IP.'
  });
});

// ── Client configs ────────────────────────────────────────────────────────────

// Naive link (used with caddy-forwardproxy)
app.get('/api/users/:id/config/naive', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (!hasPublicVpnHost(cfg.domain))
    return res.status(409).json({ error: 'Configure the public VPN address before exporting NaiveProxy' });
  const password = req.query.password || user.password || 'YOUR_PASSWORD';
  // naive+https:// link for caddy-forwardproxy-naive
  const link = buildNaiveLink({ username: user.username, password, domain: cfg.domain, port: cfg.naivePort });
  res.json({ link, username: user.username });
});

app.get('/api/users/:id/config/mieru', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.mieruHashedPassword)
    return res.status(409).json({ error: 'Use the existing Mieru client profile' });
  const password = req.query.password || user.password || 'YOUR_PASSWORD';

  res.setHeader('Cache-Control', 'no-store');
  if (req.query.format === 'native') {
    let trafficPattern;
    try { trafficPattern = JSON.parse(fs.readFileSync(resolvedMitaFile, 'utf8')).trafficPattern; }
    catch {
      if (cfg.trafficPattern && cfg.trafficPattern !== 'NOOP')
        return res.status(409).json({ error: 'Could not read the applied Mieru traffic pattern' });
    }
    res.attachment(`mieru-native-${user.username}.json`);
    return res.json(buildNativeMieruConfig(cfg, user.username, password, trafficPattern));
  }

  const binding = clientMieruBinding(cfg, req.query.port, req.query.protocol);

  // Bug 74: align mieru outbound with the field-tested working client format
  // (Karing / sing-box mieru):
  //   - use `multiplexing: "MULTIPLEXING_HIGH"` (string enum), NOT
  //     `multiplex: { enabled: false }` (that object form is for other
  //     protocols' stream multiplexing and silently breaks the mieru parser);
  //   - use a single `server_port` (the working config does NOT send a
  //     `server_ports` array — sending both confuses the client);
  //   - prefer the raw server IP (mieru is IP-based, no SNI/TLS).
  const singboxCfg = {
    log: { level: 'info' },
    dns: {
      servers: [
        { tag: 'google', address: '8.8.8.8' },
        { tag: 'local',  address: '1.1.1.1', detour: 'direct' }
      ]
    },
    outbounds: [
      {
        type: 'mieru', tag: 'mieru-out',
        server: cfg.serverIp || cfg.domain,
        server_port: binding.port,
        // Bug 5: transport field (TCP/UDP) — not protocol
        transport: binding.protocol,
        username: user.username, password,
        // Bug 74: string enum, not an object
        multiplexing: cfg.mieruTuning?.multiplexing || 'MULTIPLEXING_HIGH'
      },
      { type: 'direct', tag: 'direct' }
    ],
    route: { final: 'mieru-out' }
  };
  const filename = `mieru-${user.username}-${cfg.domain}.json`;
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', 'application/json');
  res.json(singboxCfg);
});

// ── Mieru share-link (mierus://) — for routers (Keenetic / OpenWRT) ───────────
// Feature request: export Mieru not only as a sing-box JSON file but as a single
// copy-paste share link, like the Naive link. The canonical mieru share-link
// (as consumed by e.g. hoaxisr/awg-manager and the reference mieru client) is:
//
//   mierus://<user>:<pass>@<host>?profile=<name>&port=<p>&protocol=<TCP|UDP>[&port=&protocol=…][&multiplexing=<LEVEL>]
//
// Round-trip rules that matter for real router parsers:
//   • scheme is `mierus` (the plain-text share form; `mieru://` is base64 proto);
//   • username AND password are both mandatory (userinfo);
//   • `profile` is mandatory (we use "default");
//   • EACH port gets its OWN paired `protocol` (awg-manager issue #516: a single
//     `protocol` for several `port`s used to be rejected — pairing is the safe,
//     canonical shape that imports back cleanly);
//   • host is the raw server IP (mieru is IP-based, no SNI/TLS);
//   • userinfo + query values are percent-encoded so odd passwords stay valid.
// ── v1.9.4: per-server display flag/prefix ────────────────────────────────────
// Prepend the configured serverFlag to a config's DISPLAY NAME (not its
// credentials, host or protocol — purely cosmetic, so it can never break a
// connection). Empty/whitespace flag ⇒ the name is returned unchanged, so
// existing installs and clients see byte-identical labels. Used for the
// naive/mieru/hy2 configs this server issues; bonus links are left to the admin.
function applyServerFlag(name) {
  const flag = String(cfg.serverFlag || '').trim();
  const base = String(name == null ? '' : name);
  return flag ? `${flag} ${base}`.trim() : base;
}

function buildMierusLink({ username, password, host, ports, transport, multiplexing, name }) {
  const enc = encodeURIComponent;
  const userinfo = `${enc(username)}:${enc(password)}`;
  const parts = [`profile=default`];
  for (const p of ports) {
    parts.push(`port=${enc(String(p.portRange ?? p.port ?? p))}`);
    parts.push(`protocol=${enc(p.protocol || transport || 'TCP')}`);
  }
  if (multiplexing) parts.push(`multiplexing=${enc(multiplexing)}`);
  // v1.9.4: optional #fragment display label (carries the server flag). Clients
  // that read the fragment show it; those that don't simply ignore it — so this
  // is a safe, additive change. Omitted entirely when no name is supplied.
  const frag = name ? `#${enc(name)}` : '';
  return `mierus://${userinfo}@${host}?${parts.join('&')}${frag}`;
}

app.get('/api/users/:id/config/mieru-link', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.mieruHashedPassword)
    return res.status(409).json({ error: 'Use the existing Mieru client profile' });
  const password = req.query.password || user.password || 'YOUR_PASSWORD';

  const range = req.query.range;
  const ports = range === 'compact' ? configuredMieruBindings(cfg) :
    range === '1' ? bindingPorts(mieruBindings(cfg))
      .filter(binding => Object.hasOwn(cfg, 'mieruPortBindings') || binding.protocol === 'TCP') :
      [clientMieruBinding(cfg, req.query.port, req.query.protocol)];

  const link = buildMierusLink({
    username: user.username,
    password,
    host: cfg.serverIp || cfg.domain,
    ports,
    multiplexing: cfg.mieruTuning?.multiplexing || 'MULTIPLEXING_HIGH'
  });
  res.json({ link, username: user.username });
});

// Hy2 (Hysteria2) share link. Canonical form consumed by NekoBox/Karing/
// Shadowrocket/Streisand:
//   hysteria2://user:pass@domain:port?sni=domain&insecure=0#user
// Host is the DOMAIN (Hy2 uses real TLS SNI + a shared Caddy cert), port is the
// configurable cfg.hy2Port (default 443/udp). We percent-encode userinfo so odd
// passwords stay valid; `insecure=0` because the cert is a real trusted one.
function buildHy2Link({ username, password, domain, port, name }) {
  const enc = encodeURIComponent;
  const userinfo = `${enc(username)}:${enc(password)}`;
  const q = `sni=${enc(domain)}&insecure=0`;
  // v1.9.4: the #fragment is the DISPLAY label. Default to the username (old
  // behaviour); callers pass a flagged name to prepend the server flag.
  const label = name != null ? name : username;
  return `hysteria2://${userinfo}@${domain}:${port}?${q}#${enc(label)}`;
}

// ── Naive share-link (naive+https://) ────────────────────────────────────────
// Extracted so both the single-link route and the subscription builder share
// ONE canonical form. Matches the caddy-forwardproxy-naive client key.
// NOTE: this `naive+https://` form is what Karing/sing-box-family clients want,
// and it is also what the config-modal single-link button hands to the user.
// Shadowrocket does NOT parse `naive+https://` from a subscription — see
// buildShadowrocketHttpsLink() below for the form Shadowrocket actually eats.
function buildNaiveLink({ username, password, domain, port }) {
  const enc = encodeURIComponent;
  return `naive+https://${username}:${enc(password)}@${domain}:${port}`;
}

// ── v1.8.8: Shadowrocket-native Naive URI (HTTPS proxy scheme) ────────────────
// Field test (v1.8.7) proved Shadowrocket silently DROPS `naive+https://` lines
// from a subscription — so Naive never appeared, while Mieru/Hy2 did.
//
// Naive is, on the wire, just an HTTP CONNECT proxy tunnelled over TLS. That is
// exactly Shadowrocket's built-in "HTTPS" proxy type (shown in the UI as
// `HTTPS / AUTO`). Shadowrocket's subscription URI for an HTTPS proxy is:
//
//     https://<urlSafeBase64( username:password@host:port )>?remarks=<name>
//
// (Confirmed against the canonical subconverter `explodeHTTPSub` parser: it
// strips the scheme, url-safe-base64-decodes the remainder, then regex-matches
// `user:pass@host:port`; the `https://` scheme flags TLS on.) The `#name`
// fragment is NOT used by that path — the label comes from `?remarks=`.
function buildShadowrocketHttpsLink({ username, password, domain, port, name }) {
  const creds  = `${username}:${password}@${domain}:${port}`;
  // URL-safe base64, no padding — matches urlSafeBase64Decode() expectations.
  const b64    = Buffer.from(creds, 'utf8').toString('base64')
                   .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const remark = encodeURIComponent(name || username);
  return `https://${b64}?remarks=${remark}`;
}

// ── v1.8.7: shared per-user URI list for the subscription feature ─────────────
// Returns the list of client URI strings for exactly the protocols the user has
// enabled (respects the shared-pool checkboxes). This is the SINGLE source of
// truth for both:
//   • the base64 URI subscription (Shadowrocket / v2ray-style clients)
//   • the config modal single-link buttons (indirectly, via the same builders)
//
// `opts.client` (optional) lets a caller drop protocols a given client can't
// consume. NOTE (per field test on real devices, v1.8.7): Shadowrocket DOES
// support Mieru via the `mierus://` URI — so we do NOT filter Mieru for it.
// Karing consumes Mieru only via sing-box JSON (handled separately), so the
// Karing path uses buildSingboxConfig(), NOT this URI list.
function namedVlessLinks(user) {
  const client = { id: user.vless_uuid, email: user.username };
  return readNamedVlessProfiles(cfg)
    .filter(profile => profile.enabled && allowsVlessProfile(user, profile.type, profile.id))
    .map(profile => {
      const label = `VLESS ${profile.name} (${profile.id})`;
      const link = profile.type === 'reality'
        ? buildVlessRealityLink({ ...getVlessRealitySettings(), port: profile.port }, client, applyServerFlag(label))
        : buildVlessXhttpLink(profile, client, applyServerFlag(label));
      return { label, link };
    });
}

function buildUserUris(user, opts = {}) {
  const protos   = parseUserRow(user).protocols || [];
  const password = opts.password || user.password || 'YOUR_PASSWORD';
  const uris = [];


  if (protos.includes('naive') && hasPublicVpnHost(cfg.domain)) {
    // v1.8.8: this URI list feeds the base64 subscription consumed by
    // Shadowrocket / v2ray-style clients. Shadowrocket ignores `naive+https://`,
    // so emit its native HTTPS-proxy scheme instead (Naive == HTTP CONNECT over
    // TLS). Karing does NOT use this list — it gets Naive as a JSON outbound via
    // buildSingboxConfig(), which still uses buildNaiveLink()'s server key.
    uris.push(buildShadowrocketHttpsLink({
      username: user.username, password,
      domain: cfg.domain, port: cfg.naivePort,
      name: applyServerFlag(user.username)   // v1.9.4: server flag in the label
    }));
  }
  if (protos.includes('mieru') && !user.mieruHashedPassword) {
    uris.push(buildMierusLink({
      username: user.username, password,
      host: cfg.serverIp || cfg.domain,
      ports: [clientMieruBinding(cfg, opts.port, opts.protocol)],
      multiplexing: cfg.mieruTuning?.multiplexing || 'MULTIPLEXING_HIGH',
      name: applyServerFlag(user.username)   // v1.9.4: server flag in the label
    }));
  }
  if (protos.includes('hy2') && cfg.stack && cfg.stack.hy2) {
    uris.push(buildHy2Link({
      username: user.username, password,
      domain: cfg.domain, port: parseInt(cfg.hy2Port, 10) || 443,
      name: applyServerFlag(user.username)   // v1.9.4: server flag in the label
    }));
  }
  if (protos.includes('vless') && cfg.stack && cfg.stack.vless && xrayInstalled()) {
    try {
      if (cfg.stack.vlessReality !== false && allowsVlessProfile(user, 'reality')) {
        uris.push(buildVlessRealityLink(getVlessRealitySettings(), {
          id: user.vless_uuid, email: user.username,
        }, applyServerFlag(user.username)));
      }
      if (cfg.stack.vlessXhttp && allowsVlessProfile(user, 'xhttp')) {
        uris.push(buildVlessXhttpLink({ port: cfg.vlessXhttpPort,
          host: cfg.vlessXhttp && cfg.vlessXhttp.host,
          path: cfg.vlessXhttp && cfg.vlessXhttp.path }, {
          id: user.vless_uuid, email: user.username,
        }, `${applyServerFlag(user.username)} XHTTP`));
      }
      if (cfg.vlessNamedProfiles?.length) uris.push(...namedVlessLinks(user).map(item => item.link));
    } catch (error) {
      console.error('[XRAY] could not build VLESS link for', user.username, error.message);
    }
  }
  return uris;
}

// v1.9.0: return the list of ENABLED bonus-link URL strings for a user, in
// stored order, ready to be pushed onto the subscription URI list. Disabled
// entries are skipped; a user with no bonuses returns []. Strings are returned
// AS-IS (no validation / no mutation) — the admin owns their correctness.
function enabledBonusUrls(user) {
  return normalizeBonusLinks(user && user.bonus_links)
    .filter(b => b.enabled)
    .map(b => b.url);
}

// ── v1.9.2: bonus URI → sing-box outbound ─────────────────────────────────────
// The base64 subscription (Shadowrocket / v2ray) already appends the admin's
// personal bonus links verbatim. But the sing-box-family clients (Karing,
// NekoBox, Exclave, Throne) consume JSON outbounds, not a URI list, so those
// bonus links were previously INVISIBLE to them. This parser converts the most
// common bonus schemes into sing-box outbound objects so they show up for
// sing-box clients too. Anything it can't parse (unknown scheme, malformed URL)
// returns null and is SILENTLY SKIPPED — a bad bonus link must never break the
// whole JSON. `tag` guarantees a unique, JSON-safe outbound name.
//
// Supported: vless:// vmess:// trojan:// ss:// (SIP002) hysteria2://|hy2://
// The admin owns correctness of the link; we only translate structure, we do
// not validate that the remote actually works.
//
// ── v1.11.3 (issue #106): shared V2Ray-transport translator ───────────────────
// Converts the `type=` query params of a vless/trojan share-link into the
// sing-box `transport` object. Handles ws / grpc / httpupgrade / http (h2) and
// — critically — xhttp / splithttp (Karing & sing-box forks; upstream sing-box
// has no xhttp so plain http is the closest fallback there, but Karing consumes
// the xhttp object natively).
//
// Returns:
//   • a transport object for tcp-less transports,
//   • null for plain "tcp"/"raw"/"" (no transport key needed),
//   • the string 'UNSUPPORTED' for an unknown transport — the caller then
//     REFUSES to emit the outbound instead of silently downgrading to TCP
//     (a TCP outbound against an xhttp server just fails, per issue #106).
//
// `extra` (URL-encoded JSON or base64url JSON) is decoded and its supported
// keys — including xmux — are folded into the xhttp transport.
function parseXhttpExtra(rawExtra) {
  const s = String(rawExtra || '').trim();
  if (!s) return null;
  // Try plain / URL-decoded JSON first, then base64url JSON.
  const tryParse = (txt) => { try { const o = JSON.parse(txt); return (o && typeof o === 'object') ? o : null; } catch { return null; } };
  let obj = tryParse(s);
  if (!obj) { try { obj = tryParse(decodeURIComponent(s)); } catch { /* ignore */ } }
  if (!obj) {
    try {
      const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
      const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      obj = tryParse(Buffer.from(pad, 'base64').toString('utf8'));
    } catch { /* ignore */ }
  }
  return obj;
}

// v1.11.3.1 (issue #106 follow-up): xmux keys → sing-box snake_case (docs-lx §1.7).
// Xray share-links carry camelCase; sing-box/sing-box-lx silently ignore unknown
// (camelCase) keys, so xmux was dropped and url-test failed. Map known keys,
// pass any already-snake_case key through unchanged.
function xmuxToSnake(xmux) {
  if (!xmux || typeof xmux !== 'object') return undefined;
  const MAP = {
    maxConcurrency: 'max_concurrency', maxConnections: 'max_connections',
    cMaxReuseTimes: 'c_max_reuse_times', hMaxRequestTimes: 'h_max_request_times',
    hMaxReusableSecs: 'h_max_reusable_secs', hKeepAlivePeriod: 'h_keep_alive_period',
  };
  const out = {};
  for (const [k, v] of Object.entries(xmux)) out[MAP[k] || k] = v;
  return Object.keys(out).length ? out : undefined;
}

function buildV2rayTransport(rawType, q) {
  let type = String(rawType || 'tcp').toLowerCase();
  // splithttp is the legacy name for xhttp — normalize (per xray share-link spec).
  if (type === 'splithttp') type = 'xhttp';

  if (type === 'tcp' || type === 'raw' || type === '' || type === 'none') return null;

  if (type === 'ws') {
    return { type: 'ws', path: q.get('path') || '/', headers: q.get('host') ? { Host: q.get('host') } : undefined };
  }
  if (type === 'grpc') {
    return { type: 'grpc', service_name: q.get('serviceName') || q.get('servicename') || '' };
  }
  if (type === 'httpupgrade') {
    return { type: 'httpupgrade', path: q.get('path') || '/', host: q.get('host') || undefined };
  }
  if (type === 'http' || type === 'h2') {
    const host = q.get('host');
    return { type: 'http', path: q.get('path') || '/', host: host ? host.split(',').map(h => h.trim()).filter(Boolean) : undefined };
  }
  if (type === 'xhttp') {
    const t = { type: 'xhttp' };
    const mode = (q.get('mode') || 'auto').toLowerCase();
    t.mode = mode || 'auto';
    if (q.get('path')) t.path = q.get('path');
    if (q.get('host')) t.host = q.get('host');
    // v1.11.3.1 (issue #106 follow-up): sing-box / sing-box-lx (the fork Karing
    // & RX-PRO use for XHTTP) require **snake_case** transport + xmux keys — the
    // Xray share-link `extra` carries camelCase, which sing-box silently ignored
    // (xmux dropped → url-test failed even though the node pinged). Convert here.
    const extra = parseXhttpExtra(q.get('extra'));
    if (extra) {
      // top-level xhttp knobs (camelCase → snake_case, per docs-lx §1.2/§1.5/§1.6)
      const TOP_MAP = {
        xPaddingBytes: 'x_padding_bytes', noGRPCHeader: 'no_grpc_header',
        scMaxEachPostBytes: 'sc_max_each_post_bytes', scMinPostsIntervalMs: 'sc_min_posts_interval_ms',
        scMaxBufferedPosts: 'sc_max_buffered_posts', scStreamUpServerSecs: 'sc_stream_up_server_secs',
      };
      for (const [camel, snake] of Object.entries(TOP_MAP)) {
        if (extra[camel] !== undefined && t[snake] === undefined) t[snake] = extra[camel];
        if (extra[snake] !== undefined) t[snake] = extra[snake]; // already snake in some links
      }
      // xmux sub-object (camelCase → snake_case, per docs-lx §1.7)
      const xmux = xmuxToSnake(extra.xmux);
      if (xmux) t.xmux = xmux;
    }
    return t;
  }
  // Unknown transport: signal the caller to REFUSE (never silent-downgrade to TCP).
  return 'UNSUPPORTED';
}

function bonusUrlToSingboxOutbound(rawUrl, tag) {
  const url = String(rawUrl || '').trim();
  if (!url) return null;
  const safeTag = String(tag || 'bonus');

  try {
    // ── VLESS ── vless://<uuid>@host:port?params#name
    if (url.startsWith('vless://')) {
      const u = new URL(url);
      const port = parseInt(u.port, 10);
      if (!u.username || !u.hostname || !port) return null;
      const q = u.searchParams;
      const security = (q.get('security') || 'none').toLowerCase();
      const out = {
        type: 'vless', tag: safeTag,
        server: u.hostname, server_port: port,
        uuid: decodeURIComponent(u.username),
        flow: q.get('flow') || undefined
      };
      if (security === 'tls' || security === 'reality') {
        out.tls = { enabled: true, server_name: q.get('sni') || q.get('host') || u.hostname };
        if (q.get('fp')) out.tls.utls = { enabled: true, fingerprint: q.get('fp') };
        if (security === 'reality') {
          out.tls.reality = { enabled: true, public_key: q.get('pbk') || '', short_id: q.get('sid') || '' };
        }
      }
      // v1.11.3 (issue #106): translate ws/grpc/xhttp/splithttp/httpupgrade/http.
      const tr = buildV2rayTransport(q.get('type'), q);
      if (tr === 'UNSUPPORTED') return null;   // never silent-downgrade to TCP
      if (tr) out.transport = tr;
      return out;
    }

    // ── Trojan ── trojan://<password>@host:port?params#name
    if (url.startsWith('trojan://')) {
      const u = new URL(url);
      const port = parseInt(u.port, 10);
      if (!u.username || !u.hostname || !port) return null;
      const q = u.searchParams;
      const out = {
        type: 'trojan', tag: safeTag,
        server: u.hostname, server_port: port,
        password: decodeURIComponent(u.username),
        tls: { enabled: true, server_name: q.get('sni') || q.get('host') || u.hostname }
      };
      // v1.11.3 (issue #106): translate ws/grpc/xhttp/splithttp/httpupgrade/http.
      const tr = buildV2rayTransport(q.get('type'), q);
      if (tr === 'UNSUPPORTED') return null;   // never silent-downgrade to TCP
      if (tr) out.transport = tr;
      return out;
    }

    // ── Hysteria2 ── hysteria2://|hy2://<auth>@host:port?params#name
    if (url.startsWith('hysteria2://') || url.startsWith('hy2://')) {
      const u = new URL(url.replace(/^hy2:\/\//, 'hysteria2://'));
      const port = parseInt(u.port, 10);
      if (!u.hostname || !port) return null;
      const q = u.searchParams;
      return {
        type: 'hysteria2', tag: safeTag,
        server: u.hostname, server_port: port,
        password: decodeURIComponent(u.username || u.password || ''),
        tls: { enabled: true, server_name: q.get('sni') || u.hostname,
               insecure: q.get('insecure') === '1' || q.get('insecure') === 'true' }
      };
    }

    // ── Shadowsocks ── ss://base64(method:pass)@host:port#name  (SIP002)
    if (url.startsWith('ss://')) {
      const u = new URL(url);
      const port = parseInt(u.port, 10);
      if (!u.hostname || !port) return null;
      let method = '', pass = '';
      if (u.username && !u.password) {
        // userinfo is base64(method:password)
        const dec = Buffer.from(decodeURIComponent(u.username), 'base64').toString('utf8');
        const i = dec.indexOf(':');
        if (i < 0) return null;
        method = dec.slice(0, i); pass = dec.slice(i + 1);
      } else {
        method = decodeURIComponent(u.username || '');
        pass   = decodeURIComponent(u.password || '');
      }
      if (!method || !pass) return null;
      return { type: 'shadowsocks', tag: safeTag,
               server: u.hostname, server_port: port, method, password: pass };
    }

    // ── VMess ── vmess://base64(json)
    if (url.startsWith('vmess://')) {
      const b64 = url.slice('vmess://'.length).trim();
      const json = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
      const port = parseInt(json.port, 10);
      if (!json.add || !json.id || !port) return null;
      const out = {
        type: 'vmess', tag: safeTag,
        server: json.add, server_port: port,
        uuid: json.id, security: 'auto',
        alter_id: parseInt(json.aid, 10) || 0
      };
      if ((json.tls || '').toLowerCase() === 'tls')
        out.tls = { enabled: true, server_name: json.sni || json.host || json.add };
      // v1.11.3 (issue #106): VMess uses JSON fields (net/path/host) rather than
      // query params. Handle ws/grpc/xhttp/splithttp/httpupgrade/http and refuse
      // unknown transports instead of silently downgrading to TCP.
      let net = (json.net || 'tcp').toLowerCase();
      if (net === 'splithttp') net = 'xhttp';
      if (net === 'ws')          out.transport = { type: 'ws',   path: json.path || '/', headers: json.host ? { Host: json.host } : undefined };
      else if (net === 'grpc')   out.transport = { type: 'grpc', service_name: json.path || '' };
      else if (net === 'httpupgrade') out.transport = { type: 'httpupgrade', path: json.path || '/', host: json.host || undefined };
      else if (net === 'h2' || net === 'http') out.transport = { type: 'http', path: json.path || '/', host: json.host ? String(json.host).split(',').map(h => h.trim()).filter(Boolean) : undefined };
      else if (net === 'xhttp') {
        const t = { type: 'xhttp', mode: (json.mode || 'auto') };
        if (json.path) t.path = json.path;
        if (json.host) t.host = json.host;
        const extra = parseXhttpExtra(json.extra);
        const xmux = extra && xmuxToSnake(extra.xmux);
        if (xmux) t.xmux = xmux;
        out.transport = t;
      }
      else if (net !== 'tcp' && net !== 'raw' && net !== 'none' && net !== '') return null; // unknown → refuse
      return out;
    }
  } catch { /* malformed → skip */ }

  return null; // unknown scheme → silently skipped
}

function singboxOutboundIdentity(outbound) {
  if (!outbound || typeof outbound !== 'object') return '';
  if (outbound.type === 'vless')
    return ['vless', outbound.uuid, outbound.server, outbound.server_port].join('|').toLowerCase();
  return '';
}

// ── v1.8.7: sing-box JSON builder (universal download + Karing subscription) ──
// Builds a complete sing-box config containing an outbound for EACH protocol
// the user has enabled (naive / mieru / hy2). The urltest selector is built
// dynamically from the enabled tags. This is what fixes "Hy2 missing from the
// universal config" AND powers the Karing subscription (which needs Mieru as a
// JSON outbound, not a URI).
// ── v1.9.8: shared builder for a user's sing-box PROXY outbounds ──────────────
// Extracted from buildSingboxConfig() so the SAME correct naive/mieru/hy2 (plus
// bonus) outbounds can be reused by the federation endpoint. Returns
// { proxyOutbounds, selectTags } where selectTags are the flagged tags to add to
// the urltest/selector. `opts.tagSuffix` (e.g. "-fed-2") makes every tag unique
// when several servers' outbounds are merged into one config (a hub pulling
// peers). Byte-identical to the old inline code when tagSuffix is empty.
function buildProxyOutbounds(user, opts = {}) {
  const protos   = parseUserRow(user).protocols || [];
  const password = opts.password || user.password || 'YOUR_PASSWORD';
  const suffix   = opts.tagSuffix || '';


  const proxyOutbounds = [];
  const selectTags     = [];

  // v1.9.4: the outbound `tag` is BOTH the client-visible node name AND the id
  // the urltest selector references. We prepend the server flag to the tag and
  // push the SAME flagged string into selectTags, so the reference stays valid
  // while the client shows e.g. "🇷🇺 naive-out". Empty flag ⇒ tags are exactly
  // "naive-out"/"mieru-out"/"hy2-out" as before (byte-identical for old installs).
  const tagFor = base => applyServerFlag(base) + suffix;

  if (protos.includes('naive') && hasPublicVpnHost(cfg.domain)) {
    const tag = tagFor('naive-out');
    selectTags.push(tag);
    proxyOutbounds.push({
      type: 'naive', tag,
      server: cfg.domain, server_port: cfg.naivePort,
      username: user.username, password,
      quic: false,
      tls: { enabled: true, server_name: cfg.domain }
    });
  }
  if (protos.includes('mieru') && !user.mieruHashedPassword) {
    const binding = clientMieruBinding(cfg, opts.port, opts.protocol);
    const endpoints = opts.allMieruPorts ? karingMieruEndpoints(cfg) :
      [{ server_port: binding.port, transport: binding.protocol }];
    for (const endpoint of endpoints) {
      const tag = tagFor(endpoint.transport === binding.protocol ? 'mieru-out' : 'mieru-' + endpoint.transport.toLowerCase());
      selectTags.push(tag);
      proxyOutbounds.push({
        type: 'mieru', tag,
        server: cfg.serverIp || cfg.domain,
        ...endpoint,
        username: user.username, password,
        multiplexing: cfg.mieruTuning?.multiplexing || 'MULTIPLEXING_HIGH'
      });
    }
  }
  if (protos.includes('hy2') && cfg.stack && cfg.stack.hy2) {
    const tag = tagFor('hy2-out');
    selectTags.push(tag);
    proxyOutbounds.push({
      type: 'hysteria2', tag,
      server: cfg.domain, server_port: parseInt(cfg.hy2Port, 10) || 443,
      password: `${user.username}:${password}`,
      tls: { enabled: true, server_name: cfg.domain, insecure: false }
    });
  }
  if (protos.includes('vless') && cfg.stack && cfg.stack.vless && xrayInstalled()) {
    try {
      if (cfg.stack.vlessReality !== false && allowsVlessProfile(user, 'reality')) {
        const tag = tagFor('vless-out');
        const link = buildVlessRealityLink(getVlessRealitySettings(), {
          id: user.vless_uuid, email: user.username,
        }, tag);
        const outbound = bonusUrlToSingboxOutbound(link, tag);
        if (outbound) { proxyOutbounds.push(outbound); selectTags.push(tag); }
      }
      if (cfg.stack.vlessXhttp && allowsVlessProfile(user, 'xhttp')) {
        const xhttpTag = tagFor('vless-xhttp-out');
        const xhttpLink = buildVlessXhttpLink({ port: cfg.vlessXhttpPort,
          host: cfg.vlessXhttp && cfg.vlessXhttp.host,
          path: cfg.vlessXhttp && cfg.vlessXhttp.path }, {
          id: user.vless_uuid, email: user.username,
        }, xhttpTag);
        const xhttpOutbound = bonusUrlToSingboxOutbound(xhttpLink, xhttpTag);
        if (xhttpOutbound) { proxyOutbounds.push(xhttpOutbound); selectTags.push(xhttpTag); }
      }
      if (cfg.vlessNamedProfiles?.length) {
        for (const { label, link } of namedVlessLinks(user)) {
          const tag = tagFor(label);
          const outbound = bonusUrlToSingboxOutbound(link, tag);
          if (outbound) { proxyOutbounds.push(outbound); selectTags.push(tag); }
        }
      }
    } catch (error) {
      console.error('[XRAY] could not build sing-box VLESS outbound for', user.username, error.message);
    }
  }

  // Personal bonus links → sing-box outbounds (unparseable ones skipped).
  const bonusUrls = enabledBonusUrls(user);
  const identities = new Set(proxyOutbounds.map(singboxOutboundIdentity).filter(Boolean));
  for (let i = 0; i < bonusUrls.length; i++) {
    const ob = bonusUrlToSingboxOutbound(bonusUrls[i], `bonus-${i + 1}${suffix}`);
    if (!ob) continue;
    const identity = singboxOutboundIdentity(ob);
    if (identity && identities.has(identity)) continue;
    if (identity) identities.add(identity);
    proxyOutbounds.push(ob); selectTags.push(ob.tag);
  }

  return { proxyOutbounds, selectTags };
}

function buildSingboxConfig(user, opts = {}) {
  // v1.9.8: the naive/mieru/hy2 + bonus outbounds are now built by the shared
  // buildProxyOutbounds() helper (so the federation endpoint emits IDENTICAL
  // outbounds). No tagSuffix here ⇒ tags are byte-identical to old installs.
  const { proxyOutbounds, selectTags } = buildProxyOutbounds(user, {
    password: opts.password, port: opts.port, protocol: opts.protocol, allMieruPorts: opts.allMieruPorts
  });

  // Fallback: if the user somehow has no proxy protocols enabled, keep the
  // config valid (direct only) rather than emitting a broken urltest.
  const hasProxies = proxyOutbounds.length > 0;

  const outbounds = [];
  if (hasProxies) {
    outbounds.push({
      type: 'urltest', tag: 'select',
      outbounds: selectTags,
      url: 'https://www.gstatic.com/generate_204',
      interval: '3m', tolerance: 50
    });
  }
  outbounds.push(...proxyOutbounds);
  outbounds.push({ type: 'direct', tag: 'direct' });

  return {
    log: { level: 'info', timestamp: true },
    dns: {
      // sing-box 1.14 removed the legacy `address` DNS server form. Use the
      // typed local resolver so proxy hostnames can be resolved without a
      // circular dependency on the not-yet-connected proxy outbound.
      servers: [{ type: 'local', tag: 'local' }],
      final: 'local'
    },
    outbounds,
    route: {
      // Built-in GeoIP/Geosite databases were removed in sing-box 1.12.
      // Keep only the dependency-free private-address safety bypass; regional
      // routing belongs in explicitly managed rule-sets in a later feature.
      rules: [{ ip_is_private: true, action: 'route', outbound: 'direct' }],
      final: hasProxies ? 'select' : 'direct',
      auto_detect_interface: true
    }
  };
}

app.get('/api/users/:id/config/hy2', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // Guard: the user must actually have Hy2 enabled in the shared pool.
  const protos = parseUserRow(user).protocols || [];
  if (!protos.includes('hy2'))
    return res.status(409).json({ error: 'User does not have the hy2 protocol enabled' });
  const password = req.query.password || user.password || 'YOUR_PASSWORD';
  const port = parseInt(cfg.hy2Port, 10) || 443;
  const link = buildHy2Link({
    username: user.username,
    password,
    domain: cfg.domain,
    port
  });
  res.json({ link, username: user.username });
});

app.get('/api/users/:id/config/vless', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (!xrayInstalled() || !cfg.stack?.vless || cfg.stack.vlessReality === false)
    return res.status(409).json({ error: 'VLESS REALITY is not installed or enabled' });
  const protocols = parseUserRow(user).protocols || [];
  if (!protocols.includes('vless'))
    return res.status(409).json({ error: 'VLESS is not enabled for this user' });
  if (!allowsVlessProfile(user, 'reality'))
    return res.status(409).json({ error: 'This VLESS profile is not enabled for this user' });
  try {
    const link = buildVlessRealityLink(getVlessRealitySettings(), {
      id: user.vless_uuid, email: user.username,
    }, applyServerFlag(user.username));
    res.json({ link });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/users/:id/config/vless-xhttp', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (!xrayInstalled() || !(cfg.stack && cfg.stack.vless && cfg.stack.vlessXhttp))
    return res.status(409).json({ error: 'VLESS XHTTP is not enabled' });
  if (!(parseUserRow(user).protocols || []).includes('vless'))
    return res.status(409).json({ error: 'VLESS is not enabled for this user' });
  if (!allowsVlessProfile(user, 'xhttp'))
    return res.status(409).json({ error: 'This VLESS profile is not enabled for this user' });
  try {
    const link = buildVlessXhttpLink({ port: cfg.vlessXhttpPort,
      host: cfg.vlessXhttp && cfg.vlessXhttp.host,
      path: cfg.vlessXhttp && cfg.vlessXhttp.path }, {
      id: user.vless_uuid, email: user.username,
    }, `${applyServerFlag(user.username)} XHTTP`);
    res.json({ link });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/users/:id/config/universal', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  // v1.8.7: delegate to the shared sing-box builder. This now adds a Hy2
  // outbound (was previously MISSING — the universal config only ever had
  // naive+mieru) AND respects the user's enabled-protocol checkboxes instead of
  // hard-coding both. The urltest selector is built from the enabled tags.
  const universalCfg = buildSingboxConfig(user, {
    password: req.query.password,
    port: req.query.port, protocol: req.query.protocol
  });
  const filename = `universal-${user.username}-${cfg.domain}.json`;
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', 'application/json');
  res.json(universalCfg);
});

// Back-compat aliases
app.get('/api/users/:id/naive-link', requireAuth, (req, res) => {
  res.redirect(307, `/api/users/${req.params.id}/config/naive${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`);
});
app.get('/api/users/:id/mieru-config', requireAuth, (req, res) => {
  res.redirect(307, `/api/users/${req.params.id}/config/mieru${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`);
});
app.get('/api/users/:id/universal-config', requireAuth, (req, res) => {
  res.redirect(307, `/api/users/${req.params.id}/config/universal${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`);
});

// ══════════════════════════════════════════════════════════════════════════════
// v1.8.7: PUBLIC SUBSCRIPTION LINK  —  GET /sub/:token
// ══════════════════════════════════════════════════════════════════════════════
// One "smart" URL the admin hands to a client. The client pastes it into their
// app and it auto-pulls every protocol the user has enabled (2 or 3 configs,
// per the checkboxes). NO admin login — auth is the unguessable 128-bit token.
//
// Client auto-detection (by User-Agent), overridable with ?client=:
//   • Shadowrocket / v2ray-style / unknown → base64 list of URI strings
//     (naive+https:// , mierus:// , hysteria2://). Shadowrocket parses ALL of
//     these, including Mieru (confirmed on a real device).
//   • Karing / sing-box → full sing-box JSON (Karing needs Mieru as a JSON
//     outbound, not a URI). ?format=singbox forces this for any client.
//
// Response headers (both formats):
//   • Subscription-Userinfo: upload=…; download=…; total=…; expire=…
//       → clients show remaining traffic + key expiry. total=0 ⇒ unlimited.
//   • Profile-Update-Interval: 24  → hint clients to refresh once a day.
// The body is generated LIVE on every request, so toggling a protocol checkbox
// or changing the password/ports is reflected the next time the client refreshes
// — no re-issuing, no manual JSON downloads.
//
// Rate-limited independently (public endpoint) to blunt token brute-forcing.
const subLimiter = rateLimit({ windowMs: 60 * 1000, max: 60,
  message: 'Rate limit exceeded' });

// v1.9.2: the sing-box FAMILY of clients. Karing, NekoBox (android), Exclave
// (android) and Throne are all sing-box-engine clients and consume the same
// sing-box JSON we already build for Karing. We collapse them all onto the
// 'karing' branch so there is exactly ONE JSON code path to maintain. Notes
// gathered 19.08.2026:
//   • NekoBox  — sing-box outbounds (also parses ClashMeta + v2ray base64).
//   • Exclave  — sing-box/mihomo-compatible: mieru v3, Hysteria2 and VLESS are
//                native; NaiveProxy needs a standalone plugin. If the plugin is
//                absent only the naive outbound fails to start — mieru/hy2/vless
//                still work, so the JSON stays useful (soft degradation).
//   • Throne   — sing-box outbounds (also base64-subscription).
// Shadowrocket + anything unknown stay on the base64 URI list (safe default).
const SINGBOX_FAMILY_UA = ['karing', 'sing-box', 'singbox', 'nekobox', 'exclave', 'throne'];

function detectSubClient(req) {
  // Manual force via ?client= (handy for support/testing). Every sing-box-family
  // name maps to the same 'karing' JSON branch. ?format=singbox also forces it.
  const forced = String(req.query.client || '').trim().toLowerCase();
  if (forced === 'shadowrocket' || forced === 'sr')      return 'shadowrocket';
  if (forced === 'happ') return 'happ';
  if (forced === 'karing' || forced === 'singbox' || forced === 'sing-box' ||
      forced === 'nekobox' || forced === 'exclave' || forced === 'throne')
    return 'karing';
  if (String(req.query.format || '').toLowerCase() === 'singbox') return 'karing';
  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  if (/(?:^|\s)happ(?:\/|\s|$)/.test(ua)) return 'happ';
  if (SINGBOX_FAMILY_UA.some(name => ua.includes(name))) return 'karing';
  if (ua.includes('shadowrocket')) return 'shadowrocket';
  // Safe default: base64 URI list — the widest-compatibility format.
  return 'shadowrocket';
}

function subscriptionUsesMieruRanges(req) {
  const { port, protocol, mieruPorts, client } = req.query;
  if (port !== undefined || protocol !== undefined || mieruPorts === 'single') return false;
  if (mieruPorts === 'all') return true;
  const forced = String(client || '').trim().toLowerCase();
  return forced ? forced === 'karing' : String(req.get('User-Agent') || '').toLowerCase().includes('karing');
}

// Build the Subscription-Userinfo header value from the user's quota/usage/expiry.
function buildSubUserinfo(user) {
  const MB = 1024 * 1024;
  const usedBytes  = Math.round(measuredUsageMB(user) * MB);
  const totalBytes = Math.max(0, Math.round((parseFloat(user.quotaMB) || 0) * MB)); // 0 ⇒ unlimited
  // We don't split upload/download here; report all usage as download so the
  // client's "used" figure is correct. upload=0 keeps the header well-formed.
  let val = `upload=0; download=${usedBytes}; total=${totalBytes}`;
  if (user.expiry) {
    const ts = Date.parse(user.expiry);
    if (!isNaN(ts)) val += `; expire=${Math.floor(ts / 1000)}`;
  }
  return val;
}

// ── v1.9.5: Federation node endpoint ─────────────────────────────────────────
// A HUB panel calls this on each of its enabled peer NODES while building a
// user's /sub, to pull that node's configs for the same person (matched by
// email). Security model (deliberately paranoid — this is a public POST that
// hands out working proxy configs):
//   • POST only. GET/other verbs are handled elsewhere / fall through to 404.
//   • Bearer token required and must equal THIS server's cfg.federationToken.
//     If no token is configured the feature is OFF → always 404 (indistinguish-
//     able from "route doesn't exist", so a probe can't even detect the feature).
//   • Constant-time token compare (crypto.timingSafeEqual) — no early-exit leak.
//   • ANY failure (missing/short/mismatched token, feature off) returns the SAME
//     bare 404 "Not found" — never 401/403, never a hint.
//   • Unknown email → 200 with an empty list (a valid peer asking about a user
//     that simply isn't on this node — not an error, just nothing to add).
//   • Rate-limited by the global apiLimiter (300/min) PLUS its own fedLimiter.
// Returns JSON { uris: [...] } — the RAW (un-base64'd) URI list for that user on
// this node, INCLUDING their enabled bonus links, so the hub can splice them
// straight into the aggregated subscription.
const fedLimiter = rateLimit({ windowMs: 60 * 1000, max: 120,
  message: { error: 'Rate limit exceeded' } });

// Constant-time string equality that never throws and never short-circuits on
// length (compares fixed-size SHA-256 digests so lengths don't leak either).
function safeTokenEqual(a, b) {
  try {
    const ha = crypto.createHash('sha256').update(String(a || ''), 'utf8').digest();
    const hb = crypto.createHash('sha256').update(String(b || ''), 'utf8').digest();
    return crypto.timingSafeEqual(ha, hb);
  } catch { return false; }
}

app.post('/api/federation/fetch', fedLimiter, (req, res) => {
  const notFound = () => res.status(404).type('text/plain').send('Not found');

  // Feature off (no node token configured) ⇒ behave as if the route is absent.
  const nodeToken = String(cfg.federationToken || '').trim();
  if (!nodeToken) return notFound();

  // Extract bearer token. A missing/malformed header is a 404, not a 401.
  const auth = String(req.headers['authorization'] || '');
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return notFound();
  const presented = m[1].trim();
  if (!safeTokenEqual(presented, nodeToken)) return notFound();

  // Authenticated peer. Look up the user by email; unknown ⇒ empty list (200).
  const email = String((req.body && req.body.email) || '').trim();
  const user = getUserByEmail(email);
  const wantSingbox = String((req.body && req.body.format) || '').toLowerCase() === 'singbox';
  if (!user) return res.json(wantSingbox ? { uris: [], outbounds: [] } : { uris: [] });

  // Same URI set the base64 /sub path produces for this user, plus their bonus
  // links — the hub will merge these into the aggregated subscription. Wrapped
  // in try/catch so a single bad user row can never 500 a peer's subscription.
  //
  // v1.9.8: a sing-box-family hub (NekoBox/Karing/…) asks with format:'singbox'
  // and we ALSO return proper sing-box `outbounds`. This fixes the bug where the
  // hub tried to translate our URI list back into outbounds — but naive
  // (https://…) and mieru (mierus://…) URIs are NOT parseable by the hub's URI
  // translator, so only Hy2 survived (the lone "fed-3" the field test saw). By
  // handing over ready outbounds, all of the peer's protocols cross the link.
  // `uris` is always included too, so an OLDER hub keeps working unchanged.
  try {
    const options = { port: req.body?.port, protocol: req.body?.protocol };
    const uris = buildUserUris(user, options);
    for (const url of enabledBonusUrls(user)) uris.push(url);
    if (wantSingbox) {
      const { proxyOutbounds } = buildProxyOutbounds(user, options);
      return res.json({ uris, outbounds: proxyOutbounds });
    }
    return res.json({ uris });
  } catch (e) {
    console.warn('[FED] fetch build failed:', e && e.message);
    return res.json(wantSingbox ? { uris: [], outbounds: [] } : { uris: [] });
  }
});

// ── v1.10.0 (PR-3b): POST /api/federation/provision ─────────────────────────
// The WRITE counterpart of /api/federation/fetch. A hub calls this on a node to
// "довыпуск" — provision (create-or-update) the SAME user on this node, keyed by
// email, so a single click on the hub can broadcast a user to every peer.
//
// Hardened IDENTICALLY to /api/federation/fetch (this is the ONLY mutating
// federation endpoint, so its guards must be at least as strict):
//   • POST only.
//   • Feature OFF when no cfg.federationToken is configured ⇒ bare 404
//     (indistinguishable from "route absent"; a probe can't detect the feature).
//   • Bearer token required, constant-time compare (safeTokenEqual). ANY failure
//     ⇒ the SAME bare 404 — never 401/403, never a hint.
//   • Rate-limited by the global apiLimiter (300/min) PLUS fedLimiter (120/min).
//
// Idempotent upsert-by-email semantics (so re-clicking "deploy" is always safe):
//   • email is REQUIRED (it's the cross-server key) → 400 on missing/invalid.
//   • If a user with that email already EXISTS on this node → UPDATE their
//     protocols / expiry / quota to match the hub. The password and sub_token
//     are LEFT UNTOUCHED (each node keeps its own local password — a node never
//     learns another node's password, and re-provisioning never rotates it).
//     → { action:'updated' }.
//   • If NO such user exists → CREATE one. Because a node never receives a
//     password from the hub, we mint a fresh RANDOM password (24 bytes hex) and
//     a fresh sub_token, so the user is immediately usable on this node.
//     → { action:'created' }.
//   • The username is derived from the request (falling back to the email
//     local-part), de-collided against existing usernames on this node so a
//     provision can never 409 on a username clash — it just picks a free suffix.
//   • Returns the ready-to-share sub link for this node so the hub can show it.
//
// Never throws to the client: any internal failure is caught and reported as a
// clean JSON error, so a hub's broadcast loop can summarize per-node outcomes.
app.post('/api/federation/provision', fedLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const notFound = () => res.status(404).type('text/plain').send('Not found');

  // Feature off (no node token) ⇒ behave as if the route is absent.
  const nodeToken = String(cfg.federationToken || '').trim();
  if (!nodeToken) return notFound();

  // Bearer token — a missing/malformed/mismatched header is a 404, not a 401.
  const auth = String(req.headers['authorization'] || '');
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return notFound();
  if (!safeTokenEqual(m[1].trim(), nodeToken)) return notFound();

  // Authenticated peer. From here on we speak JSON errors (the caller is a
  // trusted hub, not an anonymous probe).
  const email = String((req.body && req.body.email) || '').trim();
  if (!email || !EMAIL_RE.test(email))
    return res.status(400).json({ error: 'email is required and must be valid (it is the federation key)' });

  // Validate the desired protocols/quota/expiry exactly like the local create
  // path, so a node can never be pushed an invalid config.
  const v = validateUserInput({
    email,
    // username validated separately below (we de-collide it), pass a safe stub.
    username: 'fed',
    password: undefined,               // password is minted locally, never sent
    protocols: (req.body && req.body.protocols),
    quotaMB:   (req.body && req.body.quotaMB),
    quotaGb:   (req.body && req.body.quotaGb),
  }, false);
  if (v.error) return res.status(400).json({ error: v.error });

  // Never acknowledge a federated VLESS deployment that this node cannot
  // actually serve. The hub gets an explicit per-node capability failure
  // instead of a misleading action:"created" with no working Xray listener.
  if (v.protocols.includes('vless') &&
      (!xrayInstalled() || !(cfg.stack && cfg.stack.vless))) {
    return res.status(409).json({
      error: 'VLESS is not installed or enabled on this node',
      unsupportedProtocols: ['vless'],
    });
  }

  const expiry = (req.body && req.body.expiry) || null;
  if (expiry && isNaN(Date.parse(expiry)))
    return res.status(400).json({ error: 'expiry must be a valid ISO date string' });

  let safetyBackup;
  try { safetyBackup = writeSafetyBackup('federation-keys'); }
  catch (error) {
    return res.status(503).json({ error: `Safety backup failed; no changes were made: ${error.message}` });
  }

  try {
    const now      = new Date().toISOString();
    const existing = getUserByEmail(email);

    if (existing) {
      // UPDATE in place — keep this node's own password + sub_token untouched.
      const updated = {
        ...existing,
        protocols: JSON.stringify(v.protocols),
        quotaMB:   v.quotaMB,
        expiry:    expiry || existing.expiry || null,
        updatedAt: now,
      };
      upsertUser(updated);
      applyAllConfigsAsync();
      const token = updated.sub_token || existing.sub_token;
      return res.json({
        ok: true, action: 'updated',
        username: updated.username,
        subLink: userSubscriptionLink({ sub_token: token }),
        safetyBackup,
      });
    }

    // CREATE — mint a random local password + sub_token.
    //
    // v1.10.1: use the SAME username the hub sent (so the user looks identical
    // across the mesh — the operator asked for this explicitly). The email is
    // already guaranteed identical (it's the match key). We only fall back to a
    // derived name if the hub sent no usable username, and we only append a
    // numeric suffix if that exact username is ALREADY taken on this node by a
    // DIFFERENT user (we're in the "no user with this email" branch, so any
    // existing holder of the name must be someone else — appending a suffix
    // avoids a UNIQUE(username) failure without ever touching that other user).
    let baseName = String((req.body && req.body.username) || '').trim();
    if (!baseName || !USERNAME_RE.test(baseName)) {
      baseName = email.split('@')[0].replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 48) || 'fed-user';
    }
    let username = baseName;
    for (let i = 2; getUserByUsername(username); i++) {
      username = `${baseName.slice(0, 56)}-${i}`;
    }

    const password  = crypto.randomBytes(24).toString('hex');   // random per node
    const sub_token = crypto.randomBytes(16).toString('hex');
    const user = {
      id:        uuidv4(),
      email,
      username,
      passHash:  bcrypt.hashSync(password, 12),
      password,
      expiry:    expiry || null,
      protocols: JSON.stringify(v.protocols),
      quotaMB:   v.quotaMB,
      usedMB:    0,
      sub_token,
      createdAt: now, updatedAt: now, lastSeen: null,
    };
    const result = createUserAtomic(user);
    if (result.created) applyAllConfigsAsync();
    const row   = result.user || user;
    const token = row.sub_token || sub_token;
    return res.json({
      ok: true, action: result.created ? 'created' : 'updated',
      username: row.username,
      subLink: userSubscriptionLink({ sub_token: token }),
      safetyBackup,
    });
  } catch (e) {
    console.warn('[FED] provision failed:', e && e.message);
    return res.status(500).json({ error: 'provision failed on node' });
  }
});

// ── v1.11.0 (PR-3c): POST /api/federation/deprovision ───────────────────────
// The DELETE counterpart of /api/federation/provision. A hub calls this on a
// node to remove ("отозвать") the SAME user from this node, keyed by email, so
// a single click on the hub can revoke a user across the whole mesh.
//
// Hardened IDENTICALLY to /provision (this is a mutating federation endpoint, so
// its guards are exactly as strict):
//   • POST only.
//   • Feature OFF when no cfg.federationToken ⇒ bare 404 (route looks absent).
//   • Bearer token required, constant-time compare (safeTokenEqual). ANY failure
//     ⇒ the SAME bare 404 — never 401/403, never a hint.
//   • Rate-limited by fedLimiter (120/min) + the global apiLimiter.
//
// Idempotent delete-by-email (so re-clicking "undeploy" is always safe):
//   • email is REQUIRED (it's the cross-server key) → 400 on missing/invalid.
//   • If a user with that email EXISTS on this node → DELETE it locally and
//     rebuild the node's proxy configs.  → { ok:true, action:'deleted' }.
//   • If NO such user exists → this is a NO-OP success (the desired end state —
//     "user absent on this node" — already holds).  → { ok:true, action:'absent' }.
//
// SAFETY: this endpoint ONLY ever deletes the single row whose email matches the
// hub's request. It can never touch a different user, and — like /provision — it
// only does anything at all when the operator has explicitly enabled federation
// (set a node token) AND a hub presents that exact token. A single-server install
// (no token) returns 404 and nothing is ever deleted.
app.post('/api/federation/deprovision', fedLimiter, (req, res) => {
  const notFound = () => res.status(404).type('text/plain').send('Not found');

  // Feature off (no node token) ⇒ behave as if the route is absent.
  const nodeToken = String(cfg.federationToken || '').trim();
  if (!nodeToken) return notFound();

  // Bearer token — a missing/malformed/mismatched header is a 404, not a 401.
  const auth = String(req.headers['authorization'] || '');
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return notFound();
  if (!safeTokenEqual(m[1].trim(), nodeToken)) return notFound();

  // Authenticated peer. From here on we speak JSON (the caller is a trusted hub).
  const email = String((req.body && req.body.email) || '').trim();
  if (!email || !EMAIL_RE.test(email))
    return res.status(400).json({ error: 'email is required and must be valid (it is the federation key)' });

  try {
    const existing = getUserByEmail(email);
    if (!existing) {
      // Desired end state already holds — report success, do nothing.
      return res.json({ ok: true, action: 'absent' });
    }
    let safetyBackup;
    try { safetyBackup = writeSafetyBackup('federation-keys'); }
    catch (error) {
      return res.status(503).json({ error: `Safety backup failed; no changes were made: ${error.message}` });
    }
    deleteUser(existing.id);
    applyAllConfigsAsync();
    return res.json({ ok: true, action: 'deleted', username: existing.username || null, safetyBackup });
  } catch (e) {
    console.warn('[FED] deprovision failed:', e && e.message);
    return res.status(500).json({ error: 'deprovision failed on node' });
  }
});

// v1.9.5: pull configs for THIS user from every enabled federation peer NODE
// and return the flat, de-duplicated URI list to splice into the subscription.
//
// Design guarantees (so federation can NEVER break a working subscription):
//   • No email ⇒ return [] immediately (email is the only cross-server key).
//   • No enabled nodes ⇒ return [] (byte-identical /sub to pre-federation).
//   • Each peer is fetched in PARALLEL with a hard per-node timeout (Abort
//     controller). A slow/dead/erroring/HTTP-non-200 node is SILENTLY skipped —
//     never throws, never delays the whole subscription past the timeout.
//   • Malformed peer JSON / non-array `uris` ⇒ that node contributes nothing.
//   • Results are de-duplicated against the local URIs (passed in) so a mesh
//     of servers sharing a flag/name can't emit the exact same line twice.
const FED_FETCH_TIMEOUT_MS = 6000;

// v1.10.2: Node's global fetch throws a bare `TypeError: fetch failed` for ANY
// transport-level failure and hides the real reason on `err.cause`. That made
// federation "довыпуск" errors uninformative ("fetch failed" with no hint why).
// This turns a fetch/abort error into a short, human-actionable string so the
// admin can tell a DNS miss from a refused port from a TLS/cert problem.
// v1.10.3: A NaiveProxy node (caddy-forwardproxy-naive) runs `probe_resistance`,
// which deliberately ABORTS the TLS handshake for any client that "looks like a
// scanner" — i.e. a plain TLS client that is not a real authenticated Naive
// client. Our own connectivity self-test is exactly such a plain client, so the
// node answers `fatal internal_error` (ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR /
// ECONNRESET on the raw ClientHello). That is NOT a fault: the node is alive and
// the real, authenticated federation request still succeeds. We surface it as a
// distinct, non-alarming signal so the self-test doesn't cry wolf.
// The `.probeResistance` flag lets callers (nodes/test) treat it as "reachable".
const PROBE_RESISTANCE_CODES = new Set([
  'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR',
  'ERR_SSL_TLSV1_ALERT_HANDSHAKE_FAILURE',
  'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
]);

function describeFetchError(err) {
  if (!err) return 'request failed';
  if (err.name === 'AbortError') return `timed out after ${FED_FETCH_TIMEOUT_MS}ms`;
  // fetch wraps the underlying network error on .cause (may itself nest).
  const cause = err.cause || err;
  const code  = cause && (cause.code || cause.errno);
  // caddy-forwardproxy-naive probe_resistance closes the handshake — node is UP.
  if (code && PROBE_RESISTANCE_CODES.has(code)) {
    return `node reachable — TLS probe rejected by probe_resistance (${code}); this is expected for a NaiveProxy node, the authenticated federation request still works`;
  }
  const map = {
    ENOTFOUND:      'DNS lookup failed (sub-domain does not resolve)',
    EAI_AGAIN:      'DNS lookup timed out',
    ECONNREFUSED:   'connection refused (nothing is listening on that host/port)',
    ECONNRESET:     'connection reset by the peer',
    ETIMEDOUT:      'connection timed out',
    EHOSTUNREACH:   'host unreachable',
    ENETUNREACH:    'network unreachable',
    CERT_HAS_EXPIRED:                 'TLS certificate has expired',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE:  'TLS certificate could not be verified',
    DEPTH_ZERO_SELF_SIGNED_CERT:      'TLS certificate is self-signed / untrusted',
    ERR_TLS_CERT_ALTNAME_INVALID:     'TLS certificate does not match the sub-domain',
  };
  if (code && map[code]) return `${map[code]} (${code})`;
  if (code) return `network error ${code}`;
  const msg = String((cause && cause.message) || err.message || 'fetch failed');
  // A bare "fetch failed" with no cause usually means TLS handshake / connect.
  return msg === 'fetch failed' ? 'could not connect (DNS/TLS/network)' : msg;
}

// v1.10.3: does this fetch error mean "node up, but probe_resistance rejected our
// plain TLS probe"? Used by the connectivity self-test to avoid false alarms.
function isProbeResistance(err) {
  const cause = (err && err.cause) || err;
  const code  = cause && (cause.code || cause.errno);
  return !!(code && PROBE_RESISTANCE_CODES.has(code));
}

async function fetchFederatedUris(user, localUris = [], opts = {}) {
  const email = String((user && user.email) || '').trim();
  if (!email) return [];
  const nodes = Array.isArray(cfg.federationNodes) ? cfg.federationNodes : [];
  const active = nodes.filter(n => n && n.enabled !== false && n.url && n.token);
  if (!active.length) return [];

  const results = await Promise.all(active.map(async (n) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FED_FETCH_TIMEOUT_MS);
    try {
      const r = await fetch(`${String(n.url).replace(/\/+$/, '')}/api/federation/fetch`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json',
                   'Authorization': `Bearer ${n.token}` },
        body:    JSON.stringify({ email, port: opts.port, protocol: opts.protocol }),
        signal:  ctrl.signal,
      });
      if (!r.ok) return [];
      const data = await r.json().catch(() => null);
      if (!data || !Array.isArray(data.uris)) return [];
      return data.uris.filter(u => typeof u === 'string' && u.trim());
    } catch (e) {
      // dead/slow/aborted peer — soft-skip. Log once at debug level only.
      console.warn(`[FED] node "${n.name || n.url}" skipped:`, e && e.message);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }));

  const seen = new Set(localUris);
  const out = [];
  for (const list of results) {
    for (const u of list) {
      if (seen.has(u)) continue;
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}

// v1.9.8: pull READY sing-box outbounds for THIS user from every enabled peer,
// for sing-box-family hub clients (NekoBox / Karing / …). This replaces the old
// lossy path where the hub translated a peer's URI list back into outbounds —
// naive (https://…) and mieru (mierus://…) URIs are NOT parseable by that
// translator, so only Hy2 crossed the link. We now ask each peer with
// `format:'singbox'` and it returns proper `outbounds` for every protocol.
//
// Same safety guarantees as fetchFederatedUris(): parallel, hard per-node
// timeout, dead/slow/error/non-200 peers are SILENTLY skipped, and a peer that
// only knows the OLD protocol (returns `uris` but no `outbounds`) is handled by
// translating whatever of its URIs we CAN parse — so an un-upgraded peer still
// contributes at least its Hy2/VLESS/… (exactly the pre-v1.9.8 behaviour).
//
// Returns a flat array of sing-box outbound objects with UNIQUE tags. `existingTags`
// (a Set) is honoured/extended so tags never collide with the local config.
async function fetchFederatedOutbounds(user, existingTags = new Set(), opts = {}) {
  const email = String((user && user.email) || '').trim();
  if (!email) return [];
  const nodes = Array.isArray(cfg.federationNodes) ? cfg.federationNodes : [];
  const active = nodes.filter(n => n && n.enabled !== false && n.url && n.token);
  if (!active.length) return [];

  // Fetch each peer once (asking for the sing-box form). Keep node order stable
  // so tag suffixes (-fedN) are deterministic.
  const perNode = await Promise.all(active.map(async (n, idx) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FED_FETCH_TIMEOUT_MS);
    try {
      const r = await fetch(`${String(n.url).replace(/\/+$/, '')}/api/federation/fetch`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json',
                   'Authorization': `Bearer ${n.token}` },
        body:    JSON.stringify({ email, port: opts.port, protocol: opts.protocol, format: 'singbox' }),
        signal:  ctrl.signal,
      });
      if (!r.ok) return { idx, obs: [] };
      const data = await r.json().catch(() => null);
      if (!data) return { idx, obs: [] };

      // Preferred path: the peer speaks v1.9.8 and returned ready outbounds.
      if (Array.isArray(data.outbounds) && data.outbounds.length) {
        const obs = data.outbounds.filter(o => o && typeof o === 'object' && o.type && o.tag);
        return { idx, obs };
      }
      // Fallback: an OLD peer only sent `uris`. Translate what we can (Hy2/VLESS/
      // VMess/Trojan/SS) — the same lossy set as before, but at least non-empty.
      if (Array.isArray(data.uris)) {
        const obs = [];
        let k = 0;
        for (const uri of data.uris) {
          const ob = bonusUrlToSingboxOutbound(uri, `fed${idx + 1}-${++k}`);
          if (ob) obs.push(ob);
        }
        return { idx, obs };
      }
      return { idx, obs: [] };
    } catch (e) {
      console.warn(`[FED] node "${n.name || n.url}" (singbox) skipped:`, e && e.message);
      return { idx, obs: [] };
    } finally {
      clearTimeout(timer);
    }
  }));

  // Merge, guaranteeing globally-unique tags (append -fedN, then -2/-3 if needed).
  const out = [];
  for (const { idx, obs } of perNode) {
    for (const ob of obs) {
      let base = `${ob.tag}-fed${idx + 1}`;
      let tag  = base;
      let bump = 2;
      while (existingTags.has(tag)) tag = `${base}-${bump++}`;
      existingTags.add(tag);
      out.push(Object.assign({}, ob, { tag }));
    }
  }
  return out;
}

// ── v1.10.0 (PR-3b): broadcastProvision(user) ───────────────────────────────
// Hub-side counterpart of the node /api/federation/provision endpoint. Pushes
// (create-or-update, keyed by email) THIS user to every enabled federation peer
// so one click on the hub "довыпускает" the user across the whole mesh.
//
// Same safety guarantees as the read-side fetch helpers — a broadcast can NEVER
// throw, hang, or leave the hub in a bad state:
//   • No email ⇒ nothing to broadcast (email is the only cross-server key).
//   • No enabled nodes ⇒ empty result (byte-identical to pre-federation).
//   • Each peer is POSTed in PARALLEL with a hard per-node timeout (AbortController).
//   • A slow/dead/erroring/non-200/non-JSON peer is reported as { ok:false, ... }
//     — it never aborts the other peers and never throws.
// Returns a per-node result array so the UI can show a summary:
//   [{ id, name, url, ok, action?, username?, subLink?, error? }, ...]
async function broadcastProvision(user) {
  const email = String((user && user.email) || '').trim();
  if (!email) return { email: null, results: [], skipped: 'no-email' };

  const nodes  = Array.isArray(cfg.federationNodes) ? cfg.federationNodes : [];
  const active = nodes.filter(n => n && n.enabled !== false && n.url && n.token);
  if (!active.length) return { email, results: [] };

  // The config we ask each node to provision. We deliberately send NO password:
  // each node mints its own random local password (see the node endpoint).
  const payload = {
    email,
    username:  user.username || undefined,
    protocols: (() => {
      try { return Array.isArray(user.protocols) ? user.protocols : JSON.parse(user.protocols || '[]'); }
      catch { return undefined; }
    })(),
    quotaMB:   (user.quotaMB !== undefined && user.quotaMB !== null) ? user.quotaMB : undefined,
    expiry:    user.expiry || undefined,
  };

  const results = await Promise.all(active.map(async (n) => {
    const base = { id: n.id, name: n.name || n.url, url: n.url };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FED_FETCH_TIMEOUT_MS);
    try {
      const r = await fetch(`${String(n.url).replace(/\/+$/, '')}/api/federation/provision`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json',
                   'Authorization': `Bearer ${n.token}` },
        body:    JSON.stringify(payload),
        signal:  ctrl.signal,
      });
      if (!r.ok) {
        // 404 = feature off / wrong token / old node (no provision endpoint).
        const failure = await r.json().catch(() => null);
        return { ...base, ok: false,
                 error: r.status === 404 ? 'node unreachable or federation write disabled'
                   : (failure && failure.error) || `node returned HTTP ${r.status}`,
                 unsupportedProtocols: failure && Array.isArray(failure.unsupportedProtocols)
                   ? failure.unsupportedProtocols : undefined };
      }
      const data = await r.json().catch(() => null);
      if (!data || data.ok !== true)
        return { ...base, ok: false, error: (data && data.error) || 'invalid response from node' };
      return { ...base, ok: true, action: data.action || 'ok',
               username: data.username || null, subLink: data.subLink || null };
    } catch (e) {
      // v1.10.2: surface the REAL transport cause (DNS/TLS/refused/timeout)
      // instead of a bare "fetch failed", and log it server-side for journalctl.
      const why = describeFetchError(e);
      console.warn(`[FED] provision → node "${n.name || n.url}" (${n.url}) failed: ${why}`,
                   e && e.cause ? `[cause: ${e.cause.code || e.cause.message || e.cause}]` : '');
      return { ...base, ok: false, error: why };
    } finally {
      clearTimeout(timer);
    }
  }));

  return { email, results };
}

// ── v1.11.0 (PR-3c): broadcastDeprovision(email) ────────────────────────────
// Hub-side counterpart of the node /api/federation/deprovision endpoint. Asks
// every enabled federation peer to REMOVE the user with this email, so one click
// on the hub "отзывает" (revokes) the user across the whole mesh.
//
// Same safety guarantees as broadcastProvision — a broadcast can NEVER throw,
// hang, or leave the hub in a bad state:
//   • No email ⇒ nothing to broadcast (email is the only cross-server key).
//   • No enabled nodes ⇒ empty result (byte-identical to pre-federation).
//   • Each peer is POSTed in PARALLEL with a hard per-node timeout (AbortController).
//   • A slow/dead/erroring/non-200/non-JSON peer is reported as { ok:false, ... }
//     — it never aborts the other peers and never throws.
//   • A node that already lacks the user reports { ok:true, action:'absent' } —
//     idempotent, exactly like re-running a delete.
// Returns a per-node result array so the UI can show a summary:
//   [{ id, name, url, ok, action?('deleted'|'absent'), username?, error? }, ...]
async function broadcastDeprovision(email) {
  const key = String(email || '').trim();
  if (!key) return { email: null, results: [], skipped: 'no-email' };

  const nodes  = Array.isArray(cfg.federationNodes) ? cfg.federationNodes : [];
  const active = nodes.filter(n => n && n.enabled !== false && n.url && n.token);
  if (!active.length) return { email: key, results: [] };

  const results = await Promise.all(active.map(async (n) => {
    const base = { id: n.id, name: n.name || n.url, url: n.url };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FED_FETCH_TIMEOUT_MS);
    try {
      const r = await fetch(`${String(n.url).replace(/\/+$/, '')}/api/federation/deprovision`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json',
                   'Authorization': `Bearer ${n.token}` },
        body:    JSON.stringify({ email: key }),
        signal:  ctrl.signal,
      });
      if (!r.ok) {
        // 404 = feature off / wrong token / old node (no deprovision endpoint).
        return { ...base, ok: false,
                 error: r.status === 404 ? 'node unreachable or federation write disabled (or node too old to support revoke)'
                                         : `node returned HTTP ${r.status}` };
      }
      const data = await r.json().catch(() => null);
      if (!data || data.ok !== true)
        return { ...base, ok: false, error: (data && data.error) || 'invalid response from node' };
      return { ...base, ok: true, action: data.action || 'ok',
               username: data.username || null };
    } catch (e) {
      const why = describeFetchError(e);
      console.warn(`[FED] deprovision → node "${n.name || n.url}" (${n.url}) failed: ${why}`,
                   e && e.cause ? `[cause: ${e.cause.code || e.cause.message || e.cause}]` : '');
      return { ...base, ok: false, error: why };
    } finally {
      clearTimeout(timer);
    }
  }));

  return { email: key, results };
}

function sendSubscription(res, type, body) {
  // Express normally hashes only the body. Clients that reuse a local copy
  // on 304 also need a new representation when profile metadata changes.
  const headers = ['Subscription-Userinfo', 'Content-Disposition', 'Profile-Update-Interval'];
  const fingerprint = JSON.stringify([type, body, ...headers.map(name => res.get(name))]);
  const etag = crypto.createHash('sha256').update(fingerprint).digest('base64url');
  return res.type(type).set('ETag', `W/"${etag}"`).send(body);
}

app.use('/sub', (_req, res, next) => {
  res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
  res.vary('User-Agent');
  next();
});

app.get('/sub/:token', subLimiter, async (req, res) => {
  // Preview services should not retrieve profiles when a link is pasted in chat.
  if (/TelegramBot|Bitrix/i.test(req.get('User-Agent') || ''))
    return res.status(404).type('text/plain').send('Not found');
  const user = getUserBySubToken(req.params.token);
  if (!user) return res.status(404).type('text/plain').send('Not found');

  const client = detectSubClient(req);
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('Profile-Update-Interval', '24');
  res.setHeader('Subscription-Userinfo', buildSubUserinfo(user));
  // A friendly profile title shown by most clients.
  res.setHeader('Content-Disposition',
    `inline; filename="${encodeURIComponent(user.username)}"`);

  if (client === 'karing') {
    // sing-box JSON (Mieru works here as a JSON outbound).
    const singbox = buildSingboxConfig(user, { port: req.query.port, protocol: req.query.protocol,
      allMieruPorts: subscriptionUsesMieruRanges(req) });
    // v1.9.8 FIX (federation into sing-box clients): fold in configs from peer
    // nodes for the SAME user (by email) as READY sing-box outbounds. Previously
    // we pulled the peer's URI list and translated each URI back into an
    // outbound — but a peer's naive (https://…) and mieru (mierus://…) URIs are
    // NOT parseable by that translator, so only Hy2 survived (the lone "fed-3"
    // seen on NekoBox+). Now the peer hands us proper outbounds for EVERY
    // protocol. Each fed outbound gets a globally-unique tag and is added to the
    // urltest/selector so the client can actually pick it. A down/old peer still
    // contributes what it can (see fetchFederatedOutbounds) — never breaks JSON.
    try {
      if (singbox && Array.isArray(singbox.outbounds)) {
        const selectors = singbox.outbounds.filter(o =>
          o && (o.type === 'selector' || o.type === 'urltest') && Array.isArray(o.outbounds));
        // Seed the uniqueness set with every tag already in the config.
        const existingTags = new Set(singbox.outbounds.map(o => o && o.tag).filter(Boolean));
        const fedObs = await fetchFederatedOutbounds(user, existingTags, { port: req.query.port, protocol: req.query.protocol });
        for (const ob of fedObs) {
          singbox.outbounds.push(ob);
          for (const sel of selectors) sel.outbounds.push(ob.tag);
        }
      }
    } catch (e) {
      console.warn('[FED] sing-box aggregation skipped:', e && e.message);
    }
    return sendSubscription(res, 'application/json', JSON.stringify(singbox, null, 2));
  }

  // Default: base64 of the newline-joined URI list (Shadowrocket / v2ray style).
  const uris = buildUserUris(user, { port: req.query.port, protocol: req.query.protocol });
  // v1.9.0: append THIS user's enabled personal bonus links AFTER the standard
  // Naive/Mieru/Hy2 URIs, joined with the same '\n' separator, then base64 the
  // whole thing — exactly the one-point change the feature spec calls for:
  //   lines = [naiveLink, mieruLink, hy2Link, ...bonusLinksOfThisUser]
  //   return base64(lines.join('\n'))
  // When the user has no (enabled) bonuses this array is empty, so `uris` is
  // untouched and the response is byte-for-byte identical to before.
  for (const url of enabledBonusUrls(user)) uris.push(url);
  // v1.9.5: append configs pulled from enabled federation peer nodes for the
  // same user (by email), de-duplicated against the local list. No email / no
  // enabled peers ⇒ fedUris is empty ⇒ output is identical to pre-federation.
  try {
    const fedUris = await fetchFederatedUris(user, uris, { port: req.query.port, protocol: req.query.protocol });
    for (const url of fedUris) uris.push(url);
  } catch (e) {
    console.warn('[FED] base64 aggregation skipped:', e && e.message);
  }
  if (client === 'happ') {
    const supported = uris.filter(uri => /^(?:vless|vmess|trojan|ss|socks5?|hysteria2|hy2):\/\//i.test(uri));
    return sendSubscription(res, 'text/plain', supported.join('\n'));
  }
  return sendSubscription(res, 'text/plain', Buffer.from(uris.join('\n'), 'utf8').toString('base64'));
});

// v1.8.7: admin-only helper — returns the ready-to-share sub URL for a user
// (respecting the optional subBaseUrl setting; falls back to the panel domain).
app.get('/api/users/:id/sub-link', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const token = user.sub_token;
  if (!token) return res.status(409).json({ error: 'User has no subscription token' });
  const base = subBaseUrl();
  if (!base) return res.status(409).json({ error: 'Configure the public subscription or VPN domain first' });
  const link = userSubscriptionLink(user, base);
  res.set('Cache-Control', 'no-store').json({ link, token, base, username: user.username });
});

app.post('/api/users/:id/sub-link/rotate', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const base = subBaseUrl();
  if (!base) return res.status(409).json({ error: 'Configure the public subscription or VPN domain first' });
  const token = crypto.randomBytes(16).toString('hex');
  if (db) db.prepare('UPDATE users SET sub_token = ? WHERE id = ?').run(token, user.id);
  else user.sub_token = token;
  res.set('Cache-Control', 'no-store').json({ link: userSubscriptionLink({ sub_token: token }, base) });
});

// ── v1.10.0 (PR-3b): POST /api/users/:id/federation/deploy ──────────────────
// Admin-only "довыпуск" — broadcast this user to every enabled federation node
// (create-or-update, keyed by email). Idempotent: re-clicking is always safe.
// Returns a per-node summary so the UI can show which nodes got the user.
//   • 404 if the user doesn't exist locally.
//   • 400 if the user has no email (email is the only cross-server key).
//   • 200 with { ok:true, email, results:[...] } otherwise. `results` reports
//     each node individually — a dead/old/wrong-token node is { ok:false, error }
//     and never fails the whole request (partial success is a valid outcome).
app.post('/api/users/:id/federation/deploy', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const email = (user.email && String(user.email).trim()) ? String(user.email).trim() : '';
  if (!email)
    return res.status(400).json({ error: 'This user has no email. Federation links users by email — set an email first.' });

  const nodes  = Array.isArray(cfg.federationNodes) ? cfg.federationNodes : [];
  const active = nodes.filter(n => n && n.enabled !== false && n.url && n.token);
  if (!active.length)
    return res.status(400).json({ error: 'No enabled federation nodes are configured.' });

  try {
    const { results } = await broadcastProvision(user);
    return res.json({ ok: true, email, results });
  } catch (e) {
    console.error('[FED] deploy failed:', e && e.message);
    return res.status(500).json({ error: 'Broadcast failed' });
  }
});

// ── v1.11.0 (PR-3c): POST /api/users/:id/federation/undeploy ────────────────
// Admin-only "отзыв" — broadcast a REVOKE of this user to every enabled
// federation node (delete-by-email). Idempotent: re-clicking is always safe, and
// a node that already lacks the user reports action:'absent'.
//
// This is the DELETE-propagation counterpart of /deploy. It is a SEPARATE,
// explicit action — the local DELETE /api/users/:id is intentionally left
// unchanged so that removing a user on the hub NEVER silently reaches out to the
// mesh. The operator revokes across nodes only when they explicitly ask to.
//
//   • 404 if the user doesn't exist locally AND no fallback email is supplied.
//     (v1.11.0: if the local user was already deleted, the caller may pass
//      { email } in the body to still purge that email from the nodes.)
//   • 400 if there is no usable email (email is the only cross-server key).
//   • 200 with { ok:true, email, results:[...] } otherwise. `results` reports
//     each node individually — a dead/old/wrong-token node is { ok:false, error }
//     and never fails the whole request (partial success is a valid outcome).
app.post('/api/users/:id/federation/undeploy', requireAuth, async (req, res) => {
  const user = getUserById(req.params.id);
  // Allow an explicit email fallback so a user already removed locally can still
  // be purged from the nodes (the id lookup then legitimately misses).
  const bodyEmail = (req.body && req.body.email && String(req.body.email).trim()) || '';
  const email = user && user.email && String(user.email).trim()
    ? String(user.email).trim()
    : bodyEmail;

  if (!user && !bodyEmail)
    return res.status(404).json({ error: 'User not found' });
  if (!email)
    return res.status(400).json({ error: 'This user has no email. Federation links users by email — nothing to revoke.' });

  const nodes  = Array.isArray(cfg.federationNodes) ? cfg.federationNodes : [];
  const active = nodes.filter(n => n && n.enabled !== false && n.url && n.token);
  if (!active.length)
    return res.status(400).json({ error: 'No enabled federation nodes are configured.' });

  try {
    const { results } = await broadcastDeprovision(email);
    return res.json({ ok: true, email, results });
  } catch (e) {
    console.error('[FED] undeploy failed:', e && e.message);
    return res.status(500).json({ error: 'Broadcast failed' });
  }
});

// ── v1.9.0: personal bonus links (admin-only, per-user) ─────────────────────
// GET  → the user's current bonus-link list (normalized [{url, enabled}]).
// PUT  → replace the whole list. The body is `{ links: [...] }` where each item
//        may be a raw string or {url, enabled}. NO content/liveness validation —
//        the string is stored AS-IS. Empty list clears the column back to '[]',
//        restoring the byte-identical baseline subscription.
app.get('/api/users/:id/bonus-links', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ links: normalizeBonusLinks(user.bonus_links) });
});

app.put('/api/users/:id/bonus-links', requireAuth, (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // Accept `{ links: [...] }`; normalizeBonusLinks tolerates strings or objects
  // and drops blank URLs. No url-format validation by design.
  const links = normalizeBonusLinks((req.body && req.body.links) || []);
  const json  = JSON.stringify(links);
  try {
    if (db) {
      db.prepare('UPDATE users SET bonus_links = ?, updatedAt = ? WHERE id = ?')
        .run(json, new Date().toISOString(), user.id);
    } else {
      const mem = memUsers.get(user.id);
      if (mem) { mem.bonus_links = json; mem.updatedAt = new Date().toISOString(); }
    }
  } catch (e) {
    const d = describeDbError(e);
    return res.status(d.status).json({ error: d.error });
  }
  res.json({ links });
});

// ── Monitoring — /api/status ──────────────────────────────────────────────────
async function readVpnVersion(bin, arg = 'version') {
  try {
    const { stdout } = await execFileAsync(bin, [arg], { timeout: 3000 });
    return stdout.trim().split(/\r?\n/, 1)[0];
  } catch { return ''; }
}

async function vpnStatusSnapshot() {
  const { states, checkedAt } = await readVpnUnitStates();
  const services = buildVpnServiceStatus(states, {
    hy2: { installed: hy2Installed(), enabled: !!cfg.stack?.hy2 },
    vless: { installed: xrayInstalled(), enabled: !!cfg.stack?.vless },
  }, _lastApplyResult);
  services.vless.realityEnabled = !!cfg.stack?.vless && cfg.stack.vlessReality !== false;
  services.vless.xhttpEnabled = !!cfg.stack?.vless && cfg.stack.vlessXhttp === true;
  return { services, serviceCheckedAt: checkedAt };
}

app.get('/api/status', requireAuth, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (req.query.servicesOnly === '1') return res.json(await vpnStatusSnapshot());
    const [cpu, mem, disk, osInfo, snapshot] = await Promise.all([
      si.currentLoad(), si.mem(), si.fsSize(), si.osInfo(), vpnStatusSnapshot(),
    ]);
    const [caddyVersion, mitaVersion, hy2Version, xrayVersion] = await Promise.all([
      readVpnVersion(resolvedCaddyBin).then(version => version || readVpnVersion(resolvedCaddyBin, '--version')),
      readVpnVersion('mita'),
      snapshot.services.hy2.installed ? readVpnVersion('/usr/local/bin/hysteria') : '',
      snapshot.services.vless.installed ? readVpnVersion(XRAY_BIN) : '',
    ]);

    res.json({
      serviceCheckedAt: snapshot.serviceCheckedAt,
      services: {
        naive: {   // kept as 'naive' key for front-end compatibility
          ...snapshot.services.naive,
          version: caddyVersion
        },
        mieru: {
          ...snapshot.services.mieru,
          version: mitaVersion
        },
        // Hy2: only report as a service if installed; UI hides the card
        // otherwise. `installed:false` lets the UI show a "Доустановить Hy2".
        hy2: {
          ...snapshot.services.hy2,
          version:   hy2Version,
          port:      parseInt(cfg.hy2Port, 10) || 443
        },
        vless: {
          ...snapshot.services.vless,
          version: xrayVersion,
          port: parseInt(cfg.vlessPort, 10) || 8443
        },
        panel: { active: true }
      },
      system: {
        cpuPercent:  Math.round(cpu.currentLoad),
        ramUsedMB:   Math.round((mem.total - mem.available) / 1048576),
        ramTotalMB:  Math.round(mem.total / 1048576),
        diskUsedGB:  disk.length ? Math.round(disk[0].used / 1073741824) : 0,
        diskTotalGB: disk.length ? Math.round(disk[0].size / 1073741824) : 0,
        uptime: Math.floor(process.uptime()),
        os:   osInfo.distro + ' ' + osInfo.release,
        arch: osInfo.arch
      },
      panel:    { userCount: getAllUsers().length, version: readPanelVersion() },
      domain:   cfg.domain,
      serverIp: cfg.serverIp,
      language: cfg.language || 'ru'
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// User traffic stats
async function readXrayTraffic() {
  if (!xrayInstalled() || !(cfg.stack && cfg.stack.vless)) return {};
  try {
    const { stdout } = await execFileAsync(XRAY_BIN, [
      'api', 'statsquery', '--server=127.0.0.1:10085', '-pattern', 'user>>>',
    ], { timeout: 7000 });
    const payload = JSON.parse(stdout);
    if (!Array.isArray(payload?.stat)) return {};
    const live = parseXrayStats(payload);
    if (!db || exclusiveConfigOperation) return live;
    const totals = accumulateXrayStats(db, live, getAllUsers());
    return Object.fromEntries(Object.entries(totals)
      .filter(([name, sample]) => Object.hasOwn(live, name) || sample.usedMB > 0));
  } catch { return {}; }
}

async function readMitaTraffic() {
  const { stdout } = await execFileAsync('mita', ['get', 'users'], { timeout: 5000 });
  return parseMitaUsers(stdout) || [];
}

let userTrafficInFlight;
function readUserTraffic() {
  if (!userTrafficInFlight) {
    // Share reads between HTTP clients and the snapshot job so slow commands
    // do not pile up or reorder the accumulated Xray counter samples.
    userTrafficInFlight = Promise.all([readMitaTraffic().catch(() => []), readHy2Traffic(), readXrayTraffic()])
      .then(result => {
        if (!exclusiveConfigOperation) reconcileAccessPolicies();
        return result;
      })
      .finally(() => { userTrafficInFlight = null; });
  }
  return userTrafficInFlight;
}

app.get('/api/stats/users', requireAuth, (req, res, next) => {
  Promise.all([readUserTraffic(), readNaiveTotalMB()])
    .then(([[live, hy2, vless], naiveServerTotalMB]) => sendUserTraffic(res, live, naiveServerTotalMB, hy2, vless))
    .catch(next);
});

function sendUserTraffic(res, live, naiveServerTotalMB, hy2, vless) {
  // Naive CONNECT is not attributed to users by Caddy's access log. The
  // entries it does record can still contribute to the existing quota total.
  const naive = parseCaddyTraffic(LOG_CADDY);
  const mieru = new Map(live.map(sample => [sample.username, sample]));
  const users = getAllUsers().map(user => {
    const { username, email, expiry, quotaMB } = user;
    const configured = parseUserRow(user).protocols;
    const protocols = Array.isArray(configured) ? configured : [];
    const samples = {
      naive: Object.hasOwn(naive, username) ? naive[username] : null,
      mieru: mieru.get(username),
      hy2: Object.hasOwn(hy2, username) ? hy2[username] : null,
      vless: Object.hasOwn(vless, username) ? vless[username] : null,
    };
    const reported = protocols.map(protocol => samples[protocol]);
    const sumDirection = key => reported.length && reported.every(sample => Number.isFinite(sample?.[key]))
      ? reported.reduce((sum, sample) => sum + sample[key], 0) : null;
    const observed = Object.values(samples).reduce((sum, sample) => sum + (sample?.usedMB || 0), 0);
    const lastSeen = [samples.mieru?.lastSeen, samples.naive?.lastSeen, user.lastSeen].filter(Boolean).sort().at(-1) || null;
    return {
      username, email, expiry, protocols, quotaMB, lastSeen,
      usedMB: Math.max(measuredUsageMB(user), observed),
      uploadMB: sumDirection('uploadMB'),
      downloadMB: sumDirection('downloadMB'),
      naiveMB: samples.naive?.usedMB ?? null,
      mieruMB: samples.mieru?.usedMB ?? null,
      hy2MB: samples.hy2?.usedMB ?? null,
      vlessMB: samples.vless?.usedMB ?? null,
    };
  });

  res.json({ users, naiveServerTotalMB, naivePerUser: false });
}

async function readNaiveTotalMB() {
  try {
    const { stdout } = await execFileAsync(
      'systemctl', ['show', 'caddy-naive', '-p', 'IPIngressBytes', '-p', 'IPEgressBytes'],
      { timeout: 5000 }
    );
    const counters = [...stdout.matchAll(/^IP(?:Ingress|Egress)Bytes=(\d+)$/gm)].map(match => Number(match[1]));
    if (counters.length === 2 && counters.every(Number.isSafeInteger)) {
      return (counters[0] + counters[1]) / 1048576;
    }
  } catch { /* No systemd accounting sample. */ }
  return null;
}

async function readHy2Traffic() {
  let sample;
  try {
    if (db && hy2Installed() && !exclusiveConfigOperation) sample = await collectHy2Sample();
  } catch { /* Reuse the last committed sample while Hysteria2 is unavailable. */ }
  if (!db) return {};
  try { return accumulateHy2Traffic(db, exclusiveConfigOperation ? null : sample); }
  catch { return {}; }
}

// Bug 78: parse the `mita get users` table.
//   User  LastActive            1DayDownload  1DayUpload  30DaysDownload  30DaysUpload
//   abcd  2025-04-23T01:02:03Z  938.1MiB      12.9MiB     4.0GiB          31.8MiB
//   "used" = 30-day download + 30-day upload (best per-key cumulative metric mita exposes).
//   Sizes use binary IEC units (B / KiB / MiB / GiB / TiB) and may also appear as KB/MB/GB.
function parseMitaUsers(raw) {
  const users = [];
  if (!raw) return users;
  const sizeRe = /^([\d.]+)\s*([KMGT]?i?B)$/i;
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    // The byte columns distinguish data rows from headers, even for "user-*".
    const cols = line.split(/\s+/);
    if (cols.length < 6) continue;
    const username = cols[0];
    const lastActive = cols[1];
    // last 4 columns are the size figures
    const sizeCols = cols.slice(-4);
    const vals = sizeCols.map(c => {
      const m = c.match(sizeRe);
      return m ? toMB(parseFloat(m[1]), m[2]) : null;
    });
    if (vals.some(v => v === null)) continue; // not a data row
    const [d1, u1, d30, u30] = vals;
    void d1; void u1;
    const downloadMB = d30;
    const uploadMB   = u30;
    users.push({
      username,
      uploadMB,
      downloadMB,
      usedMB:   uploadMB + downloadMB,
      lastSeen: /^\d{4}-\d{2}-\d{2}T/.test(lastActive) ? lastActive : null
    });
  }
  return users;
}
// Convert a size value to MB. Accepts both IEC (KiB/MiB/GiB/TiB) and
//   decimal-ish (KB/MB/GB/TB) unit spellings; bare "B" → bytes.
function toMB(v, unit) {
  switch ((unit || '').toUpperCase()) {
    case 'B':                return v / 1048576;
    case 'KB': case 'KIB':   return v / 1024;
    case 'GB': case 'GIB':   return v * 1024;
    case 'TB': case 'TIB':   return v * 1048576;
    default:                 return v; // MB / MiB
  }
}

// ── Bug 97: Naive (Caddy) per-user traffic accounting ────────────────────────
// Mieru traffic comes from `mita get users`, but NaiveProxy traffic was never
// accounted, so naive-only users always showed 0.0. caddy-forwardproxy-naive
// writes a JSON access log (the global `log { format json }` block). Each
// handled CONNECT request carries the authenticated basic_auth username under
// request.user_id and byte counters (bytes_read = client→server upload,
// size/bytes_written = server→client download). We sum per user over the
// current (un-rolled) log file. This is a best-effort "since last log roll"
// figure — the same character as mita's 30-day window — and is additive with
// the Mieru figure for users that have both protocols.
//
// Returns: { username: { uploadMB, downloadMB, usedMB, lastSeen } }
// Read one Caddy access-log file (capped tail) and fold its per-user byte
// counters into `out`. Returns nothing; mutates `out`.
function foldCaddyLogFile(file, out) {
  let raw;
  try {
    if (!fs.existsSync(file)) return;
    // Cap how much we read so a large log never blocks the event loop /
    // exhausts memory. 32 MiB tail is plenty for a 50mb-rolled file.
    const stat = fs.statSync(file);
    if (stat.size === 0) return;
    const MAX = 32 * 1024 * 1024;
    if (stat.size > MAX) {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(MAX);
      fs.readSync(fd, buf, 0, MAX, stat.size - MAX);
      fs.closeSync(fd);
      raw = buf.toString('utf8');
      // Drop the first (likely partial) line.
      const nl = raw.indexOf('\n');
      if (nl >= 0) raw = raw.slice(nl + 1);
    } else {
      raw = fs.readFileSync(file, 'utf8');
    }
  } catch { return; }

  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s || s[0] !== '{') continue;
    let e;
    try { e = JSON.parse(s); } catch { continue; }
    const req = e.request || {};
    // user_id is the basic_auth username for authenticated forward_proxy reqs.
    const user = req.user_id || e.user_id || '';
    if (!user) continue;
    const up   = Number(e.bytes_read)    || 0;                     // client → server
    const down = Number(e.size != null ? e.size : e.bytes_written) || 0; // server → client
    const ts   = e.ts;
    if (!out[user]) out[user] = { uploadB: 0, downloadB: 0, lastTs: 0 };
    out[user].uploadB   += up;
    out[user].downloadB += down;
    if (typeof ts === 'number' && ts > out[user].lastTs) out[user].lastTs = ts;
  }
}

// Traffic accounting: survive log rotation. Caddy rolls the access log to a
// sibling file in the same directory named like `access-2025-06-22T01-02-03.000.log`
// (older ones may be gzipped to `.log.gz`). The previous parser only read the
// single current file, so every roll silently reset Naive usage to 0. We now
// sum the current log PLUS all plain (un-gzipped) rolled siblings, so the figure
// is stable across rotations. (.gz files are skipped to avoid blocking the event
// loop on decompression — a best-effort, same character as mita's window.)
function parseCaddyTraffic(logPath) {
  const out = {};
  const file = logPath || LOG_CADDY;

  // 1) the current (live) access log
  foldCaddyLogFile(file, out);

  // 2) rolled siblings in the same directory: `<base>-<ts>.log`
  try {
    const dir  = path.dirname(file);
    const base = path.basename(file).replace(/\.log$/i, '');
    const rollRe = new RegExp('^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-.*\\.log$', 'i');
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (name === path.basename(file)) continue;   // already counted
        if (!rollRe.test(name)) continue;             // not a rolled sibling
        foldCaddyLogFile(path.join(dir, name), out);
      }
    }
  } catch { /* best-effort: rolled files are a bonus, never fatal */ }

  const result = {};
  for (const [user, v] of Object.entries(out)) {
    const uploadMB   = v.uploadB   / 1048576;
    const downloadMB = v.downloadB / 1048576;
    result[user] = {
      uploadMB,
      downloadMB,
      usedMB:   uploadMB + downloadMB,
      // Caddy ts is float seconds since epoch.
      lastSeen: v.lastTs ? new Date(v.lastTs * 1000).toISOString() : null
    };
  }
  return result;
}

// ── Logs API ──────────────────────────────────────────────────────────────────
app.get('/api/logs/:service', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { service } = req.params;
  const requestedLines = parseInt(req.query.lines || '100', 10);
  const lines = Number.isInteger(requestedLines) ? Math.min(Math.max(requestedLines, 1), 1000) : 100;
  if (service === 'audit') {
    if (!db) return res.json({ logs: '(audit log unavailable without SQLite)' });
    const rows = db.prepare(`SELECT ts,username,method,path,status,remoteAddress,durationMs
      FROM admin_audit ORDER BY id DESC LIMIT ?`).all(lines);
    const logs = rows.map(row =>
      `${row.ts} user=${row.username} ${row.method} ${row.path} status=${row.status} ip=${row.remoteAddress || '-'} duration=${row.durationMs}ms`
    ).reverse().join('\n');
    return res.json({ logs: redactLogText(logs) || '(empty)' });
  }
  const units = { naive: 'caddy-naive', caddy: 'caddy-naive', mieru: 'mita',
    hy2: 'hysteria-server', hysteria: 'hysteria-server', vless: 'xray', xray: 'xray' };
  if (service !== 'panel' && !Object.hasOwn(units, service))
    return res.status(400).json({ error: 'Unknown service' });
  const capture = { timeout: 6000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
  const tail = file => execFileSync('tail', ['-n', String(lines), file], capture);
  if (service === 'panel') {
    try { return res.json({ logs: redactLogText(tail(LOG_PANEL)) }); }
    catch (error) {
      if (error.code === 'ENOENT' || !fs.existsSync(LOG_PANEL)) return res.json({ logs: '(no logs available)' });
      return res.status(503).json({ error: commandLogError(error) });
    }
  }
  try { return res.json({ logs: readUnitLog(units[service], lines) }); }
  catch (error) {
    try {
      if (units[service] === 'caddy-naive') return res.json({ logs: formatCaddyAccessLog(tail(LOG_CADDY)) });
      if (service === 'mieru') {
        const output = execFileSync('mita', ['describe', 'log'], capture);
        return res.json({ logs: redactLogText(output).trimEnd().split('\n').slice(-lines).join('\n') });
      }
    } catch {}
    return res.status(503).json({ error: commandLogError(error) });
  }
});

// ── Diagnostics ───────────────────────────────────────────────────────────────
// Build an explicit allowlist report. Never return command stdout or config
// contents: Mita/Xray/Caddy files contain credentials and client identities.
function collectSafeDiagnostics() {
  const chkPort = p => {
    const port = Number(p);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    try {
      return execFileSync('ss', ['-H', '-tlnup', 'sport', '=', `:${port}`],
        { timeout: 3000, encoding: 'utf8' }).trim().length > 0;
    } catch { return false; }
  };
  const serviceState = unit => {
    try {
      return execFileSync('systemctl', ['is-active', unit],
        { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'active'
        ? 'active' : 'inactive';
    } catch { return 'inactive'; }
  };
  const fileSummary = (file, summarize = () => ({})) => {
    if (!fs.existsSync(file)) return { exists: false, validJson: false };
    try { return { exists: true, validJson: true, ...summarize(JSON.parse(fs.readFileSync(file, 'utf8'))) }; }
    catch { return { exists: true, validJson: false }; }
  };

  // v1.2.3: caddy-naive version check (replaces naive --version)
  let caddyVersionOk = false, caddyVersionStr = '';
  try {
    try {
      caddyVersionStr = execFileSync(resolvedCaddyBin, ['version'],
        { timeout: 6000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      caddyVersionStr = execFileSync(resolvedCaddyBin, ['--version'],
        { timeout: 6000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    }
    caddyVersionStr = caddyVersionStr.split(/\r?\n/, 1)[0]
      .replace(/[^A-Za-z0-9._+()\- /]/g, '').slice(0, 160);
    caddyVersionOk  = caddyVersionStr.length > 0;
  } catch { caddyVersionStr = 'unavailable'; }

  let boundMieruPorts;
  try { boundMieruPorts = mitaSocketInventory().mita; } catch { /* Mita listener state is unavailable. */ }
  let mieruPortStatus = { configured: [], listening: [], missing: null, state: 'unavailable' };
  try { mieruPortStatus = summarizeMieruPorts(cfg, boundMieruPorts); } catch { /* Invalid saved bindings. */ }

  const mitaConfigSummary = fileSummary(resolvedMitaFile, state => ({
    users: Array.isArray(state.users) ? state.users.length : 0,
    portBindings: Array.isArray(state.portBindings) ? state.portBindings.length : 0,
  }));
  let openflux = { installed: false, profiles: 0, activeProfiles: 0 };
  try {
    if (openFluxService.installed()) {
      const profiles = openFluxService.list();
      openflux = { installed: true, profiles: profiles.length,
        activeProfiles: profiles.filter(profile => profile.active).length,
        healthyProfiles: profiles.filter(profile => profile.healthy).length };
    }
  } catch { /* optional component must never break the main diagnostic report */ }

  return {
    format: 'vertaflux-diagnostics',
    schema: 1,
    generatedAt: new Date().toISOString(),
    panelVersion: readPanelVersion(),
    runtime: { platform: process.platform, arch: process.arch, node: process.version },
    ports: {
      naive:       chkPort(cfg.naivePort),
      mieru:       mieruPortStatus.listening.length > 0,
      mieruPorts:  [...new Set(mieruPortStatus.listening.map(binding => binding.port))],
      mieruBindings: mieruPortStatus.listening,
      mieruPortStatus: { state: mieruPortStatus.state, configured: mieruPortStatus.configured,
        missing: mieruPortStatus.missing },
      // Hy2 listens on UDP; chkPort uses `ss -tlnup` which covers UDP too.
      hy2:         hy2Installed() ? chkPort(cfg.hy2Port) : false,
      hy2Port:     parseInt(cfg.hy2Port, 10) || 443,
      hy2Installed: hy2Installed(),
      vless: fs.existsSync(XRAY_BIN) ? chkPort(cfg.vlessPort) : false,
      vlessPort: parseInt(cfg.vlessPort, 10) || 8443,
      vlessXhttp: cfg.stack?.vlessXhttp === true ? chkPort(cfg.vlessXhttpPort) : false,
      vlessXhttpPort: parseInt(cfg.vlessXhttpPort, 10) || 10443,
      vlessNamed: Object.fromEntries(readNamedVlessProfiles(cfg).filter(profile => profile.enabled)
        .map(profile => [profile.id, chkPort(profile.port)])),
    },
    services: {
      caddy: serviceState('caddy-naive'),
      mieru: serviceState('mita'),
      panel: serviceState('pm2-root'),
      hysteria2: hy2Installed() ? serviceState('hysteria-server') : 'not-installed',
      xray: fs.existsSync(XRAY_BIN) ? serviceState('xray') : 'not-installed',
    },
    naiveVersionOk:    caddyVersionOk,
    naiveVersion:      caddyVersionStr,    // kept as 'naiveVersion' for front-end compat
    naiveConfigExists: fs.existsSync(resolvedCaddyFile),
    htpasswdExists:    false,              // htpasswd removed in v1.2.3 (users in Caddyfile)
    htpasswdUsers:     0,
    caddyfileExists:   fs.existsSync(resolvedCaddyFile),
    caddyfileUsers:    (() => {
      if (!fs.existsSync(resolvedCaddyFile)) return 0;
      const content = fs.readFileSync(resolvedCaddyFile, 'utf8');
      // Bug 23: directive is now "basic_auth" (underscore), not "basicauth"
      return (content.match(/^\s*basic_auth\s+\S+\s+\S+/gm) || []).length;
    })(),
    mitaStatus: serviceState('mita'),
    mitaConfig: mitaConfigSummary,
    xrayConfig: fileSummary(XRAY_CONFIG),
    openflux,
    timeSynced: (() => {
      try { return execFileSync('timedatectl', ['show', '-p', 'NTPSynchronized', '--value'],
        { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'yes'; }
      catch { return false; }
    })(),
    probeSecretSet: !!(cfg.probeSecret),
    probeMode: (cfg.probeMode || (cfg.probeSecret ? 'secret' : 'bare'))
  };
}

async function collectCompleteDiagnostics({ includeAcme = false } = {}) {
  const report = collectSafeDiagnostics();
  const config = cfg;
  const [network, acme] = await Promise.all([
    checkDnsTls(config),
    includeAcme ? readAcmeDiagnostics(diagnosticTargets(config).map(target => target.host)) : null,
  ]);
  report.network = network;
  if (config.stack?.hy2 && report.ports.hy2Installed) report.hy2Tls = configuredHy2Tls(config.domain);
  if (acme) report.acme = acme;
  return report;
}

let certificateSnapshot;
let certificateRenewal;
const tlsRenewalCooldown = 15 * 60_000;
const caddyTlsFiles = { caddy: resolvedCaddyBin, caddyFile: resolvedCaddyFile, dataHome: '/var/lib/caddy' };

function reloadCaddyForTls({ body }, res) {
  const result = body.initial
    ? applyCaddyConfig({ reloadOnly: true })
    : applyCaddyTransaction(body.content, { reloadOnly: true });
  res.json({ ok: result.ok });
}

app.get('/api/certificates/renew', requireAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ operation: certificateRenewal || null });
});

app.post('/api/certificates/renew', requireAuth, (req, res) => {
  const { host, port, action = 'renew' } = req.body || {};
  if (!['issue', 'renew'].includes(action)) return res.status(400).json({ error: 'invalid_action' });
  const isConfigured = () => hasPublicVpnHost(host) &&
    diagnosticTargets(cfg).some(target => target.host === host && target.port === port);
  if (!isConfigured()) return res.status(400).json({ error: 'invalid_domain' });
  if (certificateRenewal && !certificateRenewal.finishedAt) {
    return res.status(409).json({ error: 'renewal_in_progress' });
  }
  const now = Date.now();
  const clockFile = path.join(path.dirname(cfg.dbPath), '.tls-renew-' +
    crypto.createHash('sha256').update(host).digest('hex'));
  const readDeadline = () => {
    try { return Number(fs.readFileSync(clockFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  };
  const writeDeadline = deadline => fs.writeFileSync(clockFile, String(deadline), { mode: 0o600 });
  try {
    const deadline = readDeadline();
    if (deadline > now) {
      res.setHeader('Retry-After', String(Math.ceil((deadline - now) / 1000)));
      return res.status(429).json({ error: 'renewal_cooldown' });
    }
    writeDeadline(now + tlsRenewalCooldown);
  } catch { return res.status(503).json({ error: 'renewal_unavailable' }); }
  const operation = { host, port, action, phase: 'preparing', startedAt: new Date(now).toISOString() };
  certificateRenewal = operation;
  const uidOrGid = async option => {
    const { stdout } = await execFileAsync('id', [option, 'caddy'], { timeout: 3000 });
    const value = Number(stdout.trim());
    if (!Number.isInteger(value) || value <= 0) throw new Error('Invalid Caddy account');
    return value;
  };
  Promise.resolve().then(async () => {
    const options = { ...caddyTlsFiles, host, port, stillConfigured: isConfigured,
      withConfigLock: enqueueConfigOperation, progress: phase => { operation.phase = phase; } };
    const apply = async body => (await runApplyWorker('reloadCaddyForTls', { body })).response.body;
    if (action === 'issue') {
      operation.result = await issueManagedTls({ ...options, reload: () => apply({ initial: true }) });
      operation.phase = 'verified';
      return;
    }
    const [uid, gid] = await Promise.all([uidOrGid('-u'), uidOrGid('-g')]);
    operation.result = await renewManagedTls({
      ...options, workerIdentity: { uid, gid }, applyConfig: content => apply({ content }),
    });
    operation.phase = 'verified';
  }).catch(error => {
    operation.phase = 'failed';
    const safeCodes = ['unsupported_config', 'no_working_pair', 'worker_failed', 'timeout',
      'acme_refused', 'untrusted_replacement', 'replacement_not_newer', 'config_changed',
      'awaiting_cache', 'reload_failed', 'restore_failed', 'pair_exists'];
    operation.error = safeCodes.includes(error.code) ? error.code : 'renewal_unavailable';
    operation.reason = error.reason || null;
    operation.previousStillServed = error.previousStillServed === true;
    if (error.reason === 'rate_limit') {
      try { writeDeadline(Date.now() + 60 * 60_000); } catch { /* The initial cooldown still applies. */ }
    }
  }).finally(() => {
    certificateSnapshot = undefined;
    operation.finishedAt = new Date().toISOString();
  });
  res.setHeader('Cache-Control', 'no-store');
  res.status(202).json({ operation });
});

app.get('/api/certificates/status', requireAuth, async (_req, res, next) => {
  const config = cfg;
  const targets = diagnosticTargets(config);
  const closedHost = !config.exposePanel && String(config.panelDomain || '').trim().toLowerCase().replace(/\.$/, '');
  const closedPanel = closedHost && hasPublicVpnHost(closedHost) &&
    !targets.some(target => target.host === closedHost && target.port === 443)
    ? { host: closedHost, port: 443, roles: ['Panel'], inactive: true } : null;
  const key = JSON.stringify([config.serverIp, targets, closedPanel]);
  if (certificateSnapshot?.key !== key || Date.now() >= certificateSnapshot.expires) {
    const snapshot = { key, expires: Date.now() + 60_000 };
    snapshot.result = Promise.all([
      checkDnsTls(config), readAcmeDiagnostics(targets.map(target => target.host)),
    ]).then(async ([network, acme]) => {
      const endpoints = closedPanel ? [...network, closedPanel] : network;
      const disk = await inspectCaddyDisks({ ...caddyTlsFiles, targets: endpoints });
      return { network: endpoints.map((target, index) => ({ ...target, disk: disk[index] })),
        acme, checkedAt: new Date().toISOString() };
    });
    certificateSnapshot = snapshot;
  }
  const snapshot = certificateSnapshot;
  res.setHeader('Cache-Control', 'no-store');
  try { res.json(await snapshot.result); }
  catch (error) {
    if (certificateSnapshot === snapshot) certificateSnapshot = undefined;
    next(error);
  }
});

app.get('/api/diagnostics', requireAuth, async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await collectCompleteDiagnostics({ includeAcme: true }));
});

app.get('/api/diagnostics/export', requireAuth, async (_req, res) => {
  const report = await collectCompleteDiagnostics({ includeAcme: true });
  const dateTag = report.generatedAt.slice(0, 10);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="vertaflux-diagnostics-${dateTag}.json"`);
  res.send(JSON.stringify(report, null, 2));
});

// ── Service control ───────────────────────────────────────────────────────────
app.post('/api/service/:name/:action', requireAuth, offloadConfigOperation(controlVpnService));
function controlVpnService(req, res) {
  const { name, action } = req.params;
  // Map legacy 'naive' name to 'caddy-naive'; keep 'mita' as-is
  const svcMap = { 'naive': 'caddy-naive', 'caddy-naive': 'caddy-naive', 'mita': 'mita',
                   'hy2': 'hysteria-server', 'hysteria-server': 'hysteria-server',
                   'vless': 'xray', 'xray': 'xray' };
  const svcName = svcMap[name];
  if (!svcName)
    return res.status(400).json({ error: 'Unknown service (valid: naive/caddy-naive, mita, hy2/hysteria-server, vless/xray)' });
  if (!['start','stop','restart','reload'].includes(action))
    return res.status(400).json({ error: 'Unknown action' });
  try {
    // BUG-155: never (re)start caddy-naive against an invalid Caddyfile — that's
    // exactly what put it in a "repeated too quickly" loop. Validate first and
    // refuse with the reason, leaving the currently-running service untouched.
    if (svcName === 'caddy-naive' && ['start','restart','reload'].includes(action)) {
      const v = validateCaddyfile();
      if (!v.ok)
        return res.status(409).json({ error: 'Caddyfile is invalid — not ' + action + 'ing caddy-naive: ' + v.error });
    }
    // Bug 96: before a manual start/restart, clear any lingering systemd
    //   "failed" state so the command is actually honoured (otherwise the
    //   unit can stay failed → "no user found" / mita=failed).
    if (['start','restart'].includes(action)) {
      try { execSync(`systemctl reset-failed ${svcName} 2>/dev/null || true`, { timeout: 5000 }); } catch {}
    }
    execSync(`systemctl ${action} ${svcName} 2>&1`, { timeout: 15000 });
    res.json({ ok: true, service: svcName, action });
  } catch (e) { res.status(500).json({ error: e.stdout?.toString() || e.message }); }
}

// ── WebSocket — real-time metrics ─────────────────────────────────────────────
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', ws => {
  let iv;
  const push = async () => {
    if (ws.readyState !== ws.OPEN) { clearInterval(iv); return; }
    try {
      const [cpu, mem, { services }] = await Promise.all([si.currentLoad(), si.mem(), vpnStatusSnapshot()]);
      ws.send(JSON.stringify({
        type:       'metrics',
        ts:         Date.now(),
        cpu:        Math.round(cpu.currentLoad),
        ramUsedMB:  Math.round((mem.total - mem.available) / 1048576),
        ramTotalMB: Math.round(mem.total / 1048576),
        // v1.2.3: check caddy-naive service
        naive:      services.naive.active,
        mieru:      services.mieru.active,
        // Hy2: only meaningful when installed; false otherwise (UI hides card).
        hy2:        services.hy2.installed && services.hy2.active,
        vless:      services.vless.installed && services.vless.active
      }));
    } catch {}
  };
  iv = setInterval(push, 5000);
  push();
  ws.on('message', d => { try { const m = JSON.parse(d); if (m.type==='ping') ws.send(JSON.stringify({type:'pong'})); } catch {} });
  ws.on('close',  () => clearInterval(iv));
  ws.on('error',  () => clearInterval(iv));
});

// ── Access-policy cron — every 5 min ──────────────────────────────────────────
// Expiry/quota suspend credentials; they must not destroy the user record.
// Keeping the row lets an administrator extend/increase the limit and restore
// every protocol, password, UUID, subscription URL, and traffic history.
let _suspendedAccessIds = new Set();
function reconcileAccessPolicies(retryHy2 = false) {
  if (panelUpdater.busy()) return;
  const allUsers = getAllUsers();
  const next = new Set(allUsers.filter(user => !userAccessActive(user)).map(user => user.id));
  const changed = next.size !== _suspendedAccessIds.size ||
    [...next].some(id => !_suspendedAccessIds.has(id));
  if (!changed && (!retryHy2 || _lastApplyResult.hy2Ok || !installedHy2AuthMode().url)) return;
  for (const user of allUsers) {
    if (next.has(user.id) && !_suspendedAccessIds.has(user.id))
      console.log(`[CRON] Suspending user (${userAccessState(user).reason}):`, user.username);
    if (!next.has(user.id) && _suspendedAccessIds.has(user.id))
      console.log('[CRON] Restoring user after policy change:', user.username);
  }
  _suspendedAccessIds = next;
  applyAllConfigsAsync();
}
cron.schedule('*/5 * * * *', () => reconcileAccessPolicies(true));

cron.schedule('*/30 * * * * *', () => {
  if (!panelUpdater.busy() && !redsocksChange && !exclusiveConfigOperation) void cascadeMonitor.tick();
});

// ── Traffic snapshot cron — every 60 s ───────────────────────────────────────
cron.schedule('* * * * *', async () => {
  if (!db || exclusiveConfigOperation || panelUpdater.busy()) return;
  try {
    // Snapshot Xray independently of dashboard visits. accumulateXrayStats()
    // detects service restarts and carries the completed generation forward.
    const [live, hy2] = await readUserTraffic();
    if (exclusiveConfigOperation || panelUpdater.busy()) return;
    // Bug 97: also fold in NaiveProxy traffic from the Caddy access log so
    //   naive-only users are persisted with non-zero usage.
    const naive = parseCaddyTraffic(LOG_CADDY);

    // Build a combined per-username map.
    const combined = {};
    live.forEach(s => {
      combined[s.username] = {
        uploadMB:   s.uploadMB   || 0,
        downloadMB: s.downloadMB || 0,
        usedMB:     s.usedMB     || 0,
        lastSeen:   s.lastSeen   || null
      };
    });
    for (const [user, n] of Object.entries(naive)) {
      const c = combined[user] || { uploadMB: 0, downloadMB: 0, usedMB: 0, lastSeen: null };
      c.uploadMB   += n.uploadMB   || 0;
      c.downloadMB += n.downloadMB || 0;
      c.usedMB     += n.usedMB     || 0;
      if (n.lastSeen && (!c.lastSeen || n.lastSeen > c.lastSeen)) c.lastSeen = n.lastSeen;
      combined[user] = c;
    }
    for (const [user, h] of Object.entries(hy2)) {
      const c = combined[user] || { uploadMB: 0, downloadMB: 0, usedMB: 0, lastSeen: null };
      c.uploadMB += h.uploadMB || 0;
      c.downloadMB += h.downloadMB || 0;
      c.usedMB += h.usedMB || 0;
      combined[user] = c;
    }

    const entries = Object.entries(combined);
    if (!entries.length) return;
    const ts   = new Date().toISOString();
    const ins  = db.prepare('INSERT INTO traffic_snapshots (username,uploadMB,downloadMB,ts) VALUES (?,?,?,?)');
    entries.forEach(([username, s]) => ins.run(username, s.uploadMB, s.downloadMB, ts));
    entries.forEach(([username, s]) => {
      const u = getUserByUsername(username);
      // Never lower persisted measured usage when a runtime counter restarts or
      // a rolling log/window expires. This prevents quota bypass by restart.
      if (u) upsertUser({ ...u, usedMB: Math.max(Number(u.usedMB) || 0, s.usedMB || 0),
        lastSeen: s.lastSeen || u.lastSeen || ts, updatedAt: ts });
    });
  } catch {}
});

// ── SPA catch-all ─────────────────────────────────────────────────────────────
app.use('/sub', (_req, res) => res.status(404).type('text/plain').send('Not found'));
app.get('*', sendPanelIndex);

// ── Global error handler (Bug 149) ───────────────────────────────────────────
// Last-resort safety net: any error thrown synchronously inside a route (e.g. a
// SqliteError from an unguarded DB call) must NOT reach the client as a raw
// Express HTML stacktrace exposing internal file paths like
// "/opt/panel-naive-mieru/server/index.js:206". Log the detail server-side and
// return a clean JSON error. UNIQUE violations are mapped to a friendly 409.
// (Express identifies error-handling middleware by its 4-arg signature.)
app.use((err, req, res, next) => {     // eslint-disable-line no-unused-vars
  if (res.headersSent) return next(err);
  console.error('[ERR]', req && req.method, req && req.path, '-', err && err.message);
  const d = (err && /SqliteError|UNIQUE constraint/i.test(String(err.message || err.code || '')))
    ? describeDbError(err)
    : { status: 500, error: 'Internal server error' };
  res.status(d.status).json({ error: d.error });
});

// ── Start ─────────────────────────────────────────────────────────────────────
const HOST = process.env.PANEL_HOST || cfg.panelHost || '127.0.0.1';
const PORT = parseInt(process.env.PANEL_PORT || String(cfg.panelPort || 3000), 10);

server.listen(PORT, HOST, () => {
  const lines = [
    '',
    '  ╭──────────────────────────────────────╮',
    '  │              VERTAFLUX               │',
    '  ╰──────────────────────────────────────╯',
    `  VertaFlux v${readPanelVersion()}  (universal proxy control)`,
    `  http://${HOST}:${PORT}/`,
    HOST === '127.0.0.1' ? `  ⚠  SSH-only: ssh -L 3000:127.0.0.1:3000 root@<server>` : '',
    ''
  ];
  lines.forEach(l => console.log(l));
});

module.exports = app;
