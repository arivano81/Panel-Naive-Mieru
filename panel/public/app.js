/**
 * VertaFlux — Universal Proxy Control frontend
 * Bug 1 fix: ALL inline event handlers removed; wired via delegated addEventListener
 * Bug 10 fix: 401 auto-redirect to login; toast on every API error
 * v1.2.5: probe-secret setting, disabled-button+spinner on all submit handlers,
 *         dashboard shows caddy-naive version label, config version bump
 * v1.2.6: cascade/relay settings (Naive upstream + Mieru egress SOCKS5)
 */
'use strict';

// ══════════════════════════════════════════════════════════════
// BASE PATH (v1.4.0, BUG-140)
// ══════════════════════════════════════════════════════════════
// When external access is enabled the panel is served behind a secret
// webBasePath:  https://panel.<domain>/<webBasePath>/ . Caddy's
// `handle_path /<webBasePath>/*` STRIPS the prefix before reverse-proxying,
// so the Express app itself is unaware of the prefix — but the BROWSER is.
// Therefore every request the browser makes ( /api/*, /locales/* ) MUST carry
// the prefix back, otherwise Caddy can't match it and serves the stub → 404.
//
// We derive the prefix from THIS script's own URL. `app.js` is loaded with a
// relative <script src="app.js">, so its resolved URL is
//   https://panel.<domain>/<webBasePath>/app.js
// and the directory part ("/<webBasePath>/") is exactly the base we need.
// This is robust for deep links and page refreshes (location.pathname can be
// any sub-route, but the script URL is always the panel root).
const BASE_PATH = (function () {
  try {
    const self = (document.currentScript && document.currentScript.src) || '';
    if (self) {
      const p = new URL(self).pathname;          // /<webBasePath>/app.js  (or /app.js)
      const dir = p.replace(/[^/]*$/, '');        // /<webBasePath>/        (or /)
      return dir.replace(/\/+$/, '');             // /<webBasePath>         (or '')
    }
  } catch (_) {}
  return '';
})();

// Prefix an absolute server path ("/api/...", "/locales/...") with BASE_PATH.
// Leaves already-absolute http(s) URLs and non-rooted paths untouched.
function apiUrl(p) {
  if (typeof p !== 'string') return p;
  if (/^https?:\/\//i.test(p)) return p;
  if (p[0] !== '/') return p;
  return BASE_PATH + p;
}

// ══════════════════════════════════════════════════════════════
// I18N SYSTEM
// ══════════════════════════════════════════════════════════════

const SUPPORTED_LANGS = ['ru', 'en'];
let locale = {};

async function loadLocale(lang) {
  try {
    const res = await fetch(apiUrl(`/locales/${lang}.json`), { cache: 'no-cache' });
    if (!res.ok) throw new Error('locale not found');
    locale = await res.json();
  } catch {
    locale = {};
  }
}

function t(key, vars) {
  const parts = key.split('.');
  let val = locale;
  for (const p of parts) {
    val = val?.[p];
    if (val === undefined) return key;
  }
  if (typeof val !== 'string') return key;
  if (vars) {
    Object.entries(vars).forEach(([k, v]) => {
      val = val.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), v);
    });
  }
  return val;
}

function applyI18n() {
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    const translated = t(key);
    if (translated !== key) el.textContent = translated;
  });
  document.querySelectorAll('[data-i18n-ph]').forEach(el => {
    const key = el.getAttribute('data-i18n-ph');
    const translated = t(key);
    if (translated !== key) el.placeholder = translated;
  });
  for (const [attribute, name] of [['data-i18n-label', 'aria-label'], ['data-i18n-title', 'title']]) {
    document.querySelectorAll(`[${attribute}]`).forEach(node => {
      const key = node.getAttribute(attribute);
      const text = t(key);
      if (text !== key) node.setAttribute(name, text);
    });
  }
  document.documentElement.lang = currentLang;
  const label = currentLang.toUpperCase();
  ['login-lang-btn', 'topbar-lang-btn'].forEach(id => {
    const btn = document.getElementById(id);
    if (btn) btn.textContent = label;
  });
}

// ══════════════════════════════════════════════════════════════
// THEME SYSTEM
// ══════════════════════════════════════════════════════════════

const MOON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>
</svg>`;
const SUN_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
  <circle cx="12" cy="12" r="5"/>
  <line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/>
  <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/>
  <line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/>
  <line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>
</svg>`;

let currentTheme = 'dark';

function applyTheme(theme) {
  currentTheme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  const isDark = theme === 'dark';
  const iconHtml = isDark ? SUN_SVG : MOON_SVG;
  ['login-theme-btn', 'topbar-theme-btn'].forEach(id => {
    const btn = document.getElementById(id);
    if (btn) btn.innerHTML = iconHtml;
  });
  localStorage.setItem('vertaflux-theme', theme);
}

function toggleTheme() {
  applyTheme(currentTheme === 'dark' ? 'light' : 'dark');
}

// ══════════════════════════════════════════════════════════════
// LANGUAGE SWITCHING
// ══════════════════════════════════════════════════════════════

let currentLang = 'ru';

function savedBrowserLanguage() {
  const saved = localStorage.getItem('vertaflux-lang') || localStorage.getItem('rixxx-lang');
  return SUPPORTED_LANGS.includes(saved) ? saved : null;
}

async function setLang(lang, persist = true) {
  if (!SUPPORTED_LANGS.includes(lang)) lang = 'ru';
  currentLang = lang;
  await loadLocale(lang);
  applyI18n();
  if (state.authenticated) {
    const titles = buildTitles();
    const titleEl = document.getElementById('topbar-title');
    if (titleEl) titleEl.textContent = titles[state.currentPage] || state.currentPage;
    navigateTo(state.currentPage);
  }
  if (persist) localStorage.setItem('vertaflux-lang', lang);
}

async function cycleLang() {
  const idx = SUPPORTED_LANGS.indexOf(currentLang);
  const next = SUPPORTED_LANGS[(idx + 1) % SUPPORTED_LANGS.length];
  await setLang(next);
}

function buildTitles() {
  return {
    dashboard:   t('nav.dashboard'),
    users:       t('nav.users'),
    settings:    t('nav.settings'),
    updates:     t('nav.updates'),
    openflux:    'OpenFlux',
    federation:  t('nav.federation'),
    monitoring:  t('nav.monitoring'),
    logs:        t('nav.logs'),
    clients:     t('nav.clients'),
    diagnostics: t('nav.diagnostics'),
  };
}

// ══════════════════════════════════════════════════════════════
// APP STATE
// ══════════════════════════════════════════════════════════════

const state = {
  authenticated: false,
  username: '',
  csrfToken: '',
  config: {},
  users: [],
  currentPage: 'dashboard',
  onboardingStep: 0,
  ws: null,
  wsReconnectTimer: null,
  selectedUserId: null,
};

let currentLogService = 'caddy';

// ══════════════════════════════════════════════════════════════
// INIT — wire ALL event listeners here (Bug 1: no inline handlers)
// ══════════════════════════════════════════════════════════════

document.addEventListener('DOMContentLoaded', async () => {
  // Restore persisted preferences FIRST
  const savedTheme = localStorage.getItem('vertaflux-theme') || localStorage.getItem('rixxx-theme') || 'dark';
  applyTheme(savedTheme);
  await setLang(savedBrowserLanguage() || 'ru', false);

  // ── Delegated click handler (Bug 1) ──────────────────────────
  document.addEventListener('click', handleDelegatedClick);

  // ── Log-lines select change (Bug 1: was onchange inline) ─────
  el('p-vless')?.addEventListener('change', updateVlessProfilePicker);
  el('p-vless-exact')?.addEventListener('change', changeVlessProfileMode);
  document.getElementById('log-lines')?.addEventListener('change', () => {
    loadLogs(currentLogService);
  });

  // ── v1.6.0: hidden backup file input → import handler ─────────
  document.getElementById('backup-file-input')?.addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) backupImportFile(f);
  });
  for (const id of ['s-sub-base-url', 's-vpn-domain', 's-sub-tls-mode', 's-vpn-tls-mode'])
    el(id).addEventListener('input', syncSubscriptionTlsForm);
  el('backup-restore-mode').addEventListener('change', renderBackupRestorePreview);
  el('backup-unlock-passphrase').addEventListener('input', () => {
    if (backupRestore) backupRestore.preview = null;
    renderBackupRestorePreview();
  });

  // ── Login form ────────────────────────────────────────────────
  document.getElementById('login-form').addEventListener('submit', handleLogin);
  el('panel-update-form').addEventListener('submit', submitPanelUpdate);
  el('panel-update-seamless').addEventListener('change', updateCaddyImpact);
  el('panel-update-dialog').addEventListener('close', () => { el('panel-update-password').value = ''; });
  el('panel-update-dialog').addEventListener('cancel', event => {
    if (el('panel-update-submit').disabled) event.preventDefault();
  });

  // ── Sidebar navigation ────────────────────────────────────────
  document.querySelectorAll('.nav-item').forEach(el => {
    el.addEventListener('click', e => {
      e.preventDefault();
      navigateTo(el.dataset.page);
    });
  });

  // ── Check existing session ────────────────────────────────────
  fetch(apiUrl('/api/me'))
    .then(r => r.ok ? r.json() : null)
    .then(data => {
      if (data && data.authenticated) {
        state.authenticated = true;
        state.username = data.username;
        state.csrfToken = data.csrfToken || '';
        enterApp();
      }
    })
    .catch(() => {});
});

/**
 * Central delegated click dispatcher — handles ALL data-action buttons
 * This replaces every inline onclick="..." in the HTML (Bug 1 fix)
 */
function handleDelegatedClick(e) {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  // Доработка 2: the delegated handler bypasses the native `disabled` attribute,
  // so honour it explicitly — a greyed-out (foolproof-gated) button must NOT act.
  if (btn.disabled || btn.classList.contains('is-disabled')) { e.preventDefault(); return; }
  const action = btn.dataset.action;

  switch (action) {
    // ── Global controls
    case 'toggle-pw':        togglePw(btn.dataset.target); break;
    case 'cycle-lang':       cycleLang(); break;
    case 'toggle-theme':     toggleTheme(); break;

    // ── First-run orientation
    case 'onboarding-later': closeOnboarding(); break;
    case 'onboarding-back':  setOnboardingStep(state.onboardingStep - 1); break;
    case 'onboarding-next':  setOnboardingStep(state.onboardingStep + 1); break;
    case 'onboarding-finish': finishOnboarding(); break;

    // ── Auth
    case 'logout':           logout(); break;

    // ── Sidebar toggle (mobile)
    case 'toggle-sidebar':   toggleSidebar(); break;

    // ── Users page
    case 'open-add-user':    openAddUser(); break;
    case 'export-users':     exportUsers(); break;
    case 'open-users-import': openUserImport(); break;
    case 'close-users-import': el('users-import-dialog').close(); break;
    case 'preview-users-import': previewUserImport(); break;
    case 'commit-users-import': commitUserImport(); break;
    case 'download-users-template': downloadUserImportFile(false); break;
    case 'download-users-report': downloadUserImportFile(true); break;
    case 'close-user-modal': closeUserModal(); break;
    case 'save-user':        saveUser(); break;
    case 'gen-password':     generatePassword(); break;
    case 'copy-password':    copyPasswordField(); break;
    case 'edit-user':        openEditUser(btn.dataset.id); break;
    case 'delete-user':      deleteUser(btn.dataset.id, btn.dataset.username); break;
    case 'open-config':      openConfigDownload(btn.dataset.id); break;
    case 'deploy-user':      deployUser(btn.dataset.id, btn.dataset.username); break;
    case 'undeploy-user':    undeployUser(btn.dataset.id, btn.dataset.username, btn.dataset.email); break;
    case 'close-config-modal': closeConfigModal(); break;
    case 'dl-naive-link':    downloadNaiveLink(); break;
    case 'dl-mieru-link':    downloadMieruLink(); break;
    case 'dl-hy2-link':      downloadHy2Link(); break;
    case 'dl-vless-link':    downloadVlessLink(); break;
    case 'dl-vless-xhttp-link': downloadVlessXhttpLink(); break;
    case 'dl-mieru-config':  downloadMieruConfig(); break;
    case 'dl-mieru-native':  downloadMieruConfig(true); break;
    case 'dl-universal-config': downloadUniversalConfig(); break;
    case 'dl-sub-link':      downloadSubLink(); break;
    case 'dl-karing-sub-link': downloadSubLink('karing'); break;
    case 'show-sub-qr':      downloadSubLink('qr'); break;
    case 'rotate-sub-link':  downloadSubLink('rotate'); break;

    // ── v1.9.0: personal bonus links
    case 'add-bonus-link':    addBonusLink(); break;
    case 'save-bonus-links':  saveBonusLinks(); break;
    case 'del-bonus-link':    removeBonusLink(parseInt(btn.dataset.idx, 10)); break;
    case 'toggle-bonus-link': toggleBonusLink(parseInt(btn.dataset.idx, 10)); break;

    // ── Dashboard service buttons
    case 'svc':              svcAction(btn.dataset.svc, btn.dataset.svcAction); break;

    // ── Settings page
    case 'change-naive-port':    changeNaivePort(); break;
    case 'analyze-caddy-tuning': analyzeCaddyTuning(); break;
    case 'apply-caddy-tuning':   applyCaddyTuning(); break;
    case 'refresh-tuning-history': loadTuningHistory(); break;
    case 'change-mieru-ports':   changeMieruPorts(); break;
    case 'save-sub-base-url':    saveSubBaseUrl(); break;
    case 'check-certificates':  refreshCertificates('s-certificates', btn); break;
    case 'renew-certificate':   renewCertificate(btn); break;
    case 'save-fake-site-url':   saveFakeSiteUrl(); break;
    case 'save-server-flag':     saveServerFlag(); break;

    // ── Federation page
    case 'gen-federation-token':  genFederationToken(); break;
    case 'copy-federation-token': copyFederationToken(); break;
    case 'save-federation-token': saveFederationToken(); break;
    case 'add-federation-node':   addFederationNode(); break;
    case 'test-federation-nodes': testFederationNodes(); break;
    case 'toggle-federation-node': toggleFederationNode(btn.dataset.nodeId); break;
    case 'remove-federation-node': removeFederationNode(btn.dataset.nodeId); break;

    case 'install-hy2':          installHy2(false); break;
    case 'reinstall-hy2':        installHy2(true); break;
    case 'change-hy2-port':      changeHy2Port(); break;
    case 'analyze-hy2-tuning':   analyzeHy2Tuning(); break;
    case 'apply-hy2-tuning':     applyHy2Tuning(); break;
    case 'enable-hy2-live-auth': enableHy2LiveAuth(); break;
    case 'install-vless':        installVless(); break;
    case 'change-vless-target':  changeVlessTarget(); break;
    case 'rebuild-vless':        rebuildVless(); break;
    case 'save-xray-log-level': saveXrayLogLevel(); break;
    case 'analyze-xray-tuning':  analyzeXrayTuning(); break;
    case 'apply-xray-tuning':    applyXrayTuning(); break;
    case 'toggle-vless-reality': toggleVlessReality(); break;
    case 'save-vless-xhttp':     saveVlessXhttp(); break;
    case 'save-named-vless':     changeNamedVlessProfile(false); break;
    case 'delete-named-vless':   changeNamedVlessProfile(true); break;
    case 'openflux-install':     installOpenFlux(); break;
    case 'openflux-update':      updateOpenFlux(); break;
    case 'openflux-uninstall':   uninstallOpenFlux(); break;
    case 'openflux-create':      createOpenFluxProfile(); break;
    case 'openflux-refresh':     loadOpenFlux(); break;
    case 'openflux-action':      openFluxProfileAction(btn.dataset.id, btn.dataset.profileAction); break;
    case 'openflux-remove':      removeOpenFluxProfile(btn.dataset.id); break;
    case 'openflux-logs':        loadOpenFluxLogs(btn.dataset.id); break;
    case 'openflux-bundle':      downloadOpenFluxBundle(btn.dataset.id); break;
    case 'openflux-rotate':      rotateOpenFluxKey(btn.dataset.id); break;
    case 'analyze-mieru-tuning': analyzeMieruTuning(); break;
    case 'apply-mieru-tuning': applyMieruTuning(); break;
    case 'change-language':      changeLanguage(); break;
    case 'change-password':      changePassword(); break;
    case 'toggle-maintenance':   toggleMaintenance(); break;
    case 'totp-setup':          setupTotp(); break;
    case 'totp-enable':         enableTotp(); break;
    case 'totp-disable':        disableTotp(); break;
    case 'apply-probe-mode':     applyProbeMode(); break;
    case 'change-cascade':       changeCascade(); break;
    case 'cascade-status':       checkCascadeStatus(); break;
    case 'reset-cascade':        resetCascade(); break;
    case 'redsocks-refresh':     updateRedsocksResources('refresh'); break;
    case 'redsocks-import':      updateRedsocksResources('import'); break;
    case 'redsocks-save':        updateRedsocksResources('save'); break;
    case 'redsocks-apply':       updateRedsocksResources('apply'); break;
    case 'redsocks-recover':     updateRedsocksResources('recover'); break;
    case 'save-cascade-monitor': saveCascadeMonitoring(); break;
    case 'apply-warp':           applyWarp(); break;
    case 'warp-status':          checkWarpStatus(); break;
    case 'reset-warp':           resetWarp(); break;
    // ── v1.4.0: external panel access
    case 'gen-web-base-path':    generateWebBasePath(); break;
    case 'save-external-access': saveExternalAccess(); break;
    case 'toggle-external-fields': toggleExternalFields(); break;
    case 'load-panel-stub':      loadPanelStub(); break;
    case 'save-panel-stub':      savePanelStub(); break;
    // ── v1.6.0: backup / restore
    case 'backup-export':        backupExport(); break;
    case 'backup-import-pick':   el('backup-file-input').click(); break;
    case 'backup-restore-preview': previewBackupRestore(); break;
    case 'backup-restore-commit': restoreSelectedBackup(); break;

    // ── Monitoring
    case 'refresh-stats':    refreshStats(); break;

    case 'load-updates':     loadUpdates(true); break;
    case 'confirm-managed-update': openPanelUpdate(btn.dataset.kind); break;
    case 'cancel-panel-update':  el('panel-update-dialog').close(); break;

    // ── Logs
    case 'load-logs':        loadLogs(btn.dataset.logSvc); break;
    case 'refresh-logs':     loadLogs(currentLogService); break;

    // ── Diagnostics
    case 'run-diagnostics':  runDiagnostics(); break;
    case 'export-diagnostics': exportDiagnostics(); break;
    case 'diagnose-user': diagnoseUserConnection(); break;

  }
}

// Wire lang + theme buttons via data-action (added as fallback; buttons already
// have data-action so the delegated handler above covers them too)
document.addEventListener('DOMContentLoaded', () => {
  ['login-lang-btn', 'topbar-lang-btn'].forEach(id => {
    document.getElementById(id)?.setAttribute('data-action', 'cycle-lang');
  });
  ['login-theme-btn', 'topbar-theme-btn'].forEach(id => {
    document.getElementById(id)?.setAttribute('data-action', 'toggle-theme');
  });
  document.getElementById('btn-logout')    ?.setAttribute('data-action', 'logout');
  document.getElementById('menu-toggle')   ?.setAttribute('data-action', 'toggle-sidebar');
});

// ══════════════════════════════════════════════════════════════
// LOGIN
// ══════════════════════════════════════════════════════════════

async function handleLogin(e) {
  e.preventDefault();
  const btn = document.getElementById('login-btn');
  const err = document.getElementById('login-error');
  const username = document.getElementById('login-user').value.trim();
  const password = document.getElementById('login-pass').value;
  const totp = document.getElementById('login-totp').value.trim();

  btn.disabled = true;
  btn.innerHTML = `<span>${t('login.signingIn') || '…'}</span>`;
  err.classList.add('hidden');

  try {
    const res = await api('POST', '/api/login', { username, password, totp });
    state.authenticated = true;
    state.username = res.username;
    enterApp();
  } catch (ex) {
    if (ex.code === 'TOTP_REQUIRED') {
      el('login-totp-group').classList.remove('hidden');
      el('login-totp').required = true;
      el('login-totp').value = '';
      el('login-totp').focus();
    }
    err.textContent = ex.code === 'TOTP_REQUIRED' ? t('login.totpRequired') :
      ex.message === 'Invalid credentials' ? t('login.invalidCreds') : ex.message || t('login.invalidCreds');
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<span>${t('login.signIn')}</span>`;
  }
}

function enterApp() {
  el('login-totp').value = '';
  el('login-totp').required = false;
  el('login-totp-group').classList.add('hidden');
  document.getElementById('page-login').classList.remove('active');
  document.getElementById('app').classList.remove('hidden');

  const uname = state.username || 'admin';
  document.getElementById('sidebar-uname').textContent = uname;
  document.getElementById('sidebar-avatar').textContent = uname[0].toUpperCase();

  syncVersionDisplay();
  startPanelConnection();

  loadConfig().then(async () => {
    const serverLanguage = state.config.language;
    if (!savedBrowserLanguage() && SUPPORTED_LANGS.includes(serverLanguage) && serverLanguage !== currentLang)
      await setLang(serverLanguage, false);
    navigateTo(sessionStorage.getItem('vertaflux-panel-update') ? 'updates' : 'dashboard');
    showOnboarding();
  });
}

async function syncVersionDisplay() {
  try {
    const status = await api('GET', '/api/status', null, { silent: true });
    const version = status?.panel?.version;
    el('topbar-version').textContent = version ? `v${version}` : t('settings.versionUnavailable');
  } catch {
    el('topbar-version').textContent = t('settings.versionUnavailable');
  }
}

function updateCard(component) {
  const { id, installed, available, compatibility, status } = component;
  const colors = { updateAvailable: 'blue', current: 'green', ahead: 'yellow', unknown: 'gray', notInstalled: 'gray' };
  const compatibilityColors = { supported: 'green', unsupported: 'yellow', unknown: 'gray' };
  const installedVersion = installed.version ?
    (installed.coreVersion ? t('updates.coreVersion', { version: installed.version }) : installed.version) :
    t(installed.state === 'absent' ? 'updates.notInstalled' : 'updates.versionUnknown');
  const links = [[available?.sourceUrl, 'source'], [available?.changesUrl, 'changes']]
    .filter(([url]) => url?.startsWith('https://github.com/'))
    .map(([url, label]) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(t(`updates.${label}`))}</a>`);
  const restart = installed.state === 'absent' ? 'notInstalled' : id;
  const kind = componentUpdateKinds[id];
  const canUpdate = Boolean(updateOffers[kind]);
  const label = t(id === 'panel' ? 'updates.apply' : 'updates.applyNamed', {
    component: t(`updates.component.${id}`)
  });
  return `<article class="card update-card">
    <header class="card-header">
      <h4>${esc(t(`updates.component.${id}`))}</h4>
      <span class="badge badge-${colors[status] || 'gray'}">${esc(t(`updates.status.${status}`))}</span>
    </header>
    <div class="card-body">
      <dl class="update-versions">
        <div><dt>${esc(t('updates.installed'))}</dt><dd>${esc(installedVersion)}</dd></div>
        <div><dt>${esc(t('updates.available'))}</dt><dd>${esc(available?.version || t('updates.versionUnknown'))}</dd></div>
        <div><dt>${esc(t('updates.compatibility'))}</dt><dd><span class="badge badge-${compatibilityColors[compatibility] || 'gray'}">${esc(t(`updates.support.${compatibility}`))}</span></dd></div>
      </dl>
      <p class="card-desc"><strong>${esc(t('updates.restartLabel'))}</strong> ${esc(t(`updates.restart.${restart}`))}</p>
      ${canUpdate || links.length ? `<div class="btn-row update-actions">
        ${canUpdate ? `<button id="updates-apply-${kind}" class="btn btn-primary btn-sm" type="button" data-action="confirm-managed-update" data-kind="${kind}">${esc(label)}</button>` : ''}
        ${links.join('')}
      </div>` : ''}
      ${status === 'updateAvailable' && !canUpdate ?
        `<p class="card-desc">${esc(t('updates.buildNotManaged'))}</p>` : ''}
    </div>
  </article>`;
}

const componentUpdateKinds = {
  panel: 'panel', caddyNaive: 'caddy', mieru: 'mita', mieruClient: 'mieruClient',
  hysteria2: 'hysteria2', vless: 'xray', openflux: 'openflux', wgcf: 'wgcf'
};
const updateLabels = {
  panel: { confirm: 'confirm', job: 'job' },
  xray: { confirm: 'confirmXray', job: 'xrayJob' },
  caddy: { confirm: 'confirmCaddy', job: 'caddyJob' },
};
let updateOffers = {}, confirmedPanelUpdate, panelUpdateJob, panelUpdateTimer;

function renderPanelUpdate(job) {
  panelUpdateJob = job;
  const active = job?.status === 'starting' || job?.status === 'running';
  const label = el('updates-job');
  label.classList.toggle('hidden', !job);
  if (job) {
    const group = updateLabels[job.kind]?.job || 'componentJob';
    const id = Object.keys(componentUpdateKinds).find(id => componentUpdateKinds[id] === job.kind);
    const status = job.seamless && job.status === 'running' ? 'seamlessRunning' : job.status;
    label.textContent = t(`updates.${group}.${status}`, {
      component: t(`updates.component.${id}`), version: job.version, previous: job.fromVersion
    });
  }
  for (const kind of Object.values(componentUpdateKinds)) {
    const button = el(`updates-apply-${kind}`);
    if (button) button.disabled = active;
  }
  return active;
}

async function monitorPanelUpdate() {
  clearTimeout(panelUpdateTimer);
  let pending = !!sessionStorage.getItem('vertaflux-panel-update');
  try {
    const { job } = await api('GET', '/api/updates/panel', null, { silent: true });
    const previous = panelUpdateJob?.status;
    pending = renderPanelUpdate(job);
    if (pending) sessionStorage.setItem('vertaflux-panel-update', '1');
    else {
      sessionStorage.removeItem('vertaflux-panel-update');
      if (previous === 'running' || previous === 'starting') {
        loadUpdates();
        syncVersionDisplay();
      }
    }
  } catch { /* The listener may be offline while PM2 starts the new code. */ }
  if (pending && state.authenticated && state.currentPage === 'updates')
    panelUpdateTimer = setTimeout(monitorPanelUpdate, 2500);
}

function updateCaddyImpact() {
  const confirm = el('panel-update-seamless').checked ? 'confirmCaddySeamless' : 'confirmCaddy';
  el('panel-update-impact').textContent = t('updates.' + confirm);
}

function openPanelUpdate(kind) {
  const target = updateOffers[kind];
  if (!target || el(`updates-apply-${kind}`)?.disabled) return;
  confirmedPanelUpdate = { kind, ...target };
  el('panel-update-seamless-row').classList.toggle('hidden', kind !== 'caddy');
  el('panel-update-seamless').checked = false;
  const labels = updateLabels[kind];
  const id = Object.keys(componentUpdateKinds).find(id => componentUpdateKinds[id] === kind);
  const title = t('updates.confirmTitle', { component: t(`updates.component.${id}`) });
  el('panel-update-title').textContent = title;
  el('panel-update-submit').textContent = t('updates.applyComponent');
  el('panel-update-impact').textContent = labels ? t(`updates.${labels.confirm}`) :
    `${t(`updates.restart.${id}`)} ${t('updates.confirmComponent')}`;
  el('panel-update-target').textContent = t('updates.target', { version: confirmedPanelUpdate.version });
  el('panel-update-error').textContent = '';
  el('panel-update-password').value = '';
  el('panel-update-dialog').showModal();
  el('panel-update-password').focus();
}

async function submitPanelUpdate(event) {
  event.preventDefault();
  const submit = el('panel-update-submit');
  if (submit.disabled || !confirmedPanelUpdate) return;
  submit.disabled = true;
  const cancel = el('panel-update-cancel');
  cancel.disabled = true;
  const password = el('panel-update-password').value;
  el('panel-update-password').value = '';
  sessionStorage.setItem('vertaflux-panel-update', '1');
  try {
    const { job } = await api('POST', `/api/updates/${confirmedPanelUpdate.kind}`,
      { commit: confirmedPanelUpdate.commit, password,
        seamless: confirmedPanelUpdate.kind === 'caddy' && el('panel-update-seamless').checked },
      { silent: true });
    el('panel-update-dialog').close();
    renderPanelUpdate(job);
    monitorPanelUpdate();
  } catch (error) {
    if (error instanceof TypeError || [502, 504].includes(error.status) || !state.authenticated) {
      el('panel-update-dialog').close();
      monitorPanelUpdate();
    } else {
      sessionStorage.removeItem('vertaflux-panel-update');
      const key = `updates.errors.${error.code || 'updateFailed'}`;
      const message = t(key);
      el('panel-update-error').textContent = message === key ? t('updates.errors.updateFailed') : message;
      if (error.code === 'updateTarget') loadUpdates(true);
    }
  } finally { submit.disabled = false; cancel.disabled = false; }
}

async function loadUpdates(refresh = false) {
  const list = el('updates-list'), summary = el('updates-summary'), button = el('updates-refresh');
  if (button.disabled) return;
  button.disabled = true;
  list.setAttribute('aria-busy', 'true');
  summary.textContent = t('updates.loading');
  try {
    const inventory = await api('GET', refresh ? '/api/updates?refresh=1' : '/api/updates');
    const { environment, checkedAt, catalogAvailable, components } = inventory;
    const system = [environment.distribution, environment.release].filter(Boolean).join(' ') || environment.platform;
    const time = new Intl.DateTimeFormat(currentLang, { dateStyle: 'medium', timeStyle: 'short' }).format(checkedAt);
    summary.textContent = t(catalogAvailable ? 'updates.checked' : 'updates.catalogUnavailable',
      { system, arch: environment.arch, time });
    updateOffers = {};
    for (const { id, status, available } of components) {
      const kind = componentUpdateKinds[id];
      if (kind && available && status === 'updateAvailable' && (kind === 'panel' || available.managed))
        updateOffers[kind] = available;
    }
    list.innerHTML = components.map(updateCard).join('');
  } catch {
    updateOffers = {};
    summary.textContent = t('updates.loadFailed');
    list.replaceChildren();
  } finally {
    list.setAttribute('aria-busy', 'false');
    button.disabled = false;
    renderPanelUpdate(panelUpdateJob);
  }
}

async function logout() {
  await fetch(apiUrl('/api/logout'), { method: 'POST', credentials: 'include',
    headers: state.csrfToken ? { 'X-CSRF-Token': state.csrfToken } : {} }).catch(() => {});
  state.authenticated = false;
  state.csrfToken = '';
  stopPanelConnection();
  closeConfigModal();
  document.getElementById('app').classList.add('hidden');
  document.getElementById('page-login').classList.add('active');
  document.getElementById('login-pass').value = '';
}

// ══════════════════════════════════════════════════════════════
// NAVIGATION
// ══════════════════════════════════════════════════════════════

let certificateTimer;
function navigateTo(page) {
  if (page !== 'updates') clearTimeout(panelUpdateTimer);
  if (page !== 'monitoring') clearInterval(monitoringTimer);
  clearInterval(certificateTimer);
  state.currentPage = page;

  document.querySelectorAll('.nav-item').forEach(el => {
    el.classList.toggle('active', el.dataset.page === page);
  });
  document.querySelectorAll('.content-page').forEach(el => {
    el.classList.toggle('active', el.id === `page-${page}`);
  });

  const titles = buildTitles();
  const title = titles[page] || page;
  el('topbar-title').textContent = title;
  const heading = el(`page-${page}`)?.querySelector('.page-header h3');
  heading?.classList.toggle('visually-hidden', heading.textContent.trim() === title);

  switch (page) {
    case 'dashboard':
      loadDashboard();
      refreshCertificates('d-certificates');
      certificateTimer = setInterval(() => {
        if (state.authenticated && !document.hidden) refreshCertificates('d-certificates');
      }, 300_000);
      break;
    case 'users':       loadUsers();       break;
    case 'settings':    loadSettings();    break;
    case 'updates':     loadUpdates(); monitorPanelUpdate(); break;
    case 'openflux':    loadOpenFlux();    break;
    case 'federation':  loadFederation();  break;
    case 'monitoring':  loadMonitoring();  break;
    case 'logs':        loadLogs(currentLogService); break;
    case 'diagnostics': runDiagnostics(); loadDiagnosticUsers(); break;
  }

  if (window.innerWidth <= 768) {
    document.getElementById('sidebar').classList.remove('open');
  }
}

function toggleSidebar() {
  const sidebar = document.getElementById('sidebar');
  sidebar.classList.toggle('open');
  let overlay = document.getElementById('sidebar-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'sidebar-overlay';
    overlay.className = 'sidebar-overlay';
    overlay.addEventListener('click', () => {
      sidebar.classList.remove('open');
      overlay.classList.remove('active');
    });
    document.body.appendChild(overlay);
  }
  overlay.classList.toggle('active', sidebar.classList.contains('open'));
}

// ══════════════════════════════════════════════════════════════
// CONFIG
// ══════════════════════════════════════════════════════════════

async function loadConfig() {
  try {
    state.config = await api('GET', '/api/config');
    renderMaintenance(state.config.maintenanceMode === true);
    if (state.config.version) el('topbar-version').textContent = `v${state.config.version}`;
  } catch {}
}

// ══════════════════════════════════════════════════════════════
// FIRST-RUN ORIENTATION
// ══════════════════════════════════════════════════════════════

function showOnboarding() {
  if (state.config.onboardingComplete !== false) return;
  const value = (id, text) => { const node = el(id); if (node) node.textContent = text || '—'; };
  value('onboarding-domain', state.config.domain);
  const { exposePanel, panelDomain, panelPort, webBasePath, domain, subBaseUrl, serverIp } = state.config;
  const localPort = Number(panelPort) || 3000;
  const accessPath = String(webBasePath || '').replace(/^\/+|\/+$/g, '');
  value('onboarding-panel-domain', exposePanel && panelDomain && accessPath
    ? `https://${panelDomain}/${accessPath}/`
    : 'ssh -L ' + localPort + ':127.0.0.1:' + localPort + ' user@' + (serverIp || domain || 'vpn.example.com'));
  value('onboarding-sub-domain', subBaseUrl || (domain ? `https://${domain}` : t('onboarding.notConfigured')));
  value('onboarding-access', state.config.exposePanel
    ? t('onboarding.enabled') : t('onboarding.disabled'));
  value('onboarding-totp', state.config.totpEnabled
    ? t('onboarding.enabled') : t('onboarding.disabled'));
  setOnboardingStep(0);
  el('onboarding-modal').classList.remove('hidden');
  el('onboarding-next')?.focus();
}

function setOnboardingStep(step) {
  state.onboardingStep = Math.max(0, Math.min(2, step));
  document.querySelectorAll('.onboarding-step').forEach(node => {
    node.classList.toggle('active', Number(node.dataset.onboardingStep) === state.onboardingStep);
  });
  document.querySelectorAll('.onboarding-progress span').forEach((node, index) => {
    node.classList.toggle('active', index <= state.onboardingStep);
  });
  el('onboarding-back')?.classList.toggle('hidden', state.onboardingStep === 0);
  el('onboarding-next')?.classList.toggle('hidden', state.onboardingStep === 2);
  el('onboarding-finish')?.classList.toggle('hidden', state.onboardingStep !== 2);
}

function closeOnboarding() {
  el('onboarding-modal')?.classList.add('hidden');
}

async function finishOnboarding() {
  const button = el('onboarding-finish');
  if (button) button.disabled = true;
  try {
    await api('POST', '/api/config', { onboardingComplete: true });
    state.config.onboardingComplete = true;
    closeOnboarding();
    navigateTo('dashboard');
    toast(t('onboarding.completed'), 'success');
  } finally {
    if (button) button.disabled = false;
  }
}

// ══════════════════════════════════════════════════════════════
// DASHBOARD
// ══════════════════════════════════════════════════════════════

async function loadDashboard() {
  try {
    const status = await api('GET', '/api/status');
    state.config = { ...state.config, domain: status.domain, serverIp: status.serverIp };

    el('d-naive-status').innerHTML = badge(status.services.naive.active,
      t('dashboard.active'), t('dashboard.inactive'));
    el('d-mieru-status').innerHTML = badge(status.services.mieru.active,
      t('dashboard.active'), t('dashboard.inactive'));
    // Hy2 card: only show when installed; reflect active/inactive.
    const hy2 = status.services.hy2 || {};
    state.hy2Installed = !!hy2.installed;
    const hy2Card = el('d-hy2-card');
    if (hy2Card) {
      if (hy2.installed) {
        hy2Card.classList.remove('hidden');
        el('d-hy2-status').innerHTML = badge(hy2.active,
          t('dashboard.active'), t('dashboard.inactive'));
      } else {
        hy2Card.classList.add('hidden');
      }
    }
    const vless = status.services.vless || {};
    state.vlessInstalled = !!vless.installed;
    state.vlessRealityEnabled = vless.realityEnabled !== false;
    state.vlessXhttpEnabled = !!vless.xhttpEnabled;
    const xrayCard = el('d-xray-card');
    if (xrayCard) {
      xrayCard.classList.toggle('hidden', !vless.installed);
      if (vless.installed) el('d-xray-status').innerHTML = badge(vless.active,
        t('dashboard.active'), t('dashboard.inactive'));
    }
    renderServiceActions('naive', status.services.naive.active);
    renderServiceActions('mita', status.services.mieru.active);
    renderServiceActions('hy2', hy2.active);
    renderServiceActions('xray', vless.active);
    el('d-user-count').textContent = status.panel.userCount;
    el('d-domain').textContent     = status.domain || '—';

    const cpu = status.system.cpuPercent || 0;
    el('d-cpu').textContent = `${cpu}%`;
    setProgress('d-cpu-bar', cpu);

    const ramPct = status.system.ramTotalMB
      ? Math.round((status.system.ramUsedMB / status.system.ramTotalMB) * 100) : 0;
    el('d-ram').textContent = `${fmtMB(status.system.ramUsedMB)} / ${fmtMB(status.system.ramTotalMB)}`;
    setProgress('d-ram-bar', ramPct);

    const diskPct = status.system.diskTotalGB
      ? Math.round((status.system.diskUsedGB / status.system.diskTotalGB) * 100) : 0;
    el('d-disk').textContent = `${status.system.diskUsedGB} GB / ${status.system.diskTotalGB} GB`;
    setProgress('d-disk-bar', diskPct);

    el('d-sysinfo').innerHTML = infoList([
      [t('dashboard.domain'),       status.domain],
      [t('dashboard.serverIp'),     status.serverIp],
      [t('dashboard.os'),           status.system.os],
      [t('dashboard.architecture'), status.system.arch],
      [t('dashboard.uptime'),       fmtUptime(status.system.uptime)],
      [t('dashboard.naivePort'),    state.config.naivePort],
      [t('dashboard.mieruPorts'),   describeMieruBindings(state.config)],
      [t('dashboard.naiveVersion'), status.services.naive.version || '—'],
      [t('dashboard.mieruVersion'), status.services.mieru.version || '—'],
    ]);

    if (status.panel.version) el('topbar-version').textContent = `v${status.panel.version}`;
  } catch (err) {
    console.error('Dashboard error:', err);
  }
}

async function refreshCertificates(id, button) {
  const box = el(id);
  if (!box || box.ariaBusy === 'true') return;
  box.ariaBusy = 'true';
  if (!box.textContent) box.textContent = t('diagnostics.checking');
  if (button) button.disabled = true;
  try {
    const snapshot = await api('GET', '/api/certificates/status', undefined,
      { silent: true, signal: AbortSignal.timeout(15_000) });
    const events = new Map(snapshot.acme.events.map(event => [event.host, event]));
    const settings = id === 's-certificates';
    box.innerHTML = snapshot.network.filter(item => settings || !item.inactive).map(item => {
      const event = events.get(item.host);
      const cert = item.certificate;
      const acmeFailed = event && ['failed', 'retrying'].includes(event.type);
      const ok = item.dnsOk && cert?.ok && item.localCertificate?.ok && item.sameCertificate !== false;
      const expiring = cert?.ok && Number.isFinite(cert.daysRemaining) && cert.daysRemaining <= 14;
      const roles = item.roles.map(role => t('diagnostics.endpoint_' + role)).join(' / ');
      const unset = item.dnsError === 'public-address-unset';
      const title = unset ? roles : `${roles} · ${item.host}:${item.port}`;
      const details = item.inactive ? [] : unset ? [t('diagnostics.publicAddressUnset')] : [
        !item.dnsOk && t('diagnostics.check_network'),
        cert?.ok ? t('diagnostics.certificateDays', { days: cert.daysRemaining }) : cert?.error,
        cert?.issuer,
        item.sameCertificate === false && t('diagnostics.certificatesDiffer'),
        item.localCertificate?.ok === false && t('diagnostics.certLocalUnavailable'),
        event && t(`diagnostics.acme_${event.type}`),
        event?.reason && t(`diagnostics.acmeReason_${event.reason}`),
      ];
      if (button && cert?.subjectAltName) details.push(cert.subjectAltName);
      if (button && cert?.validTo) details.push(fmtDate(cert.validTo));
      const disk = item.disk;
      const diskDetails = settings && disk ? [
        t('diagnostics.tlsDiskCertificate', { state: t(`diagnostics.tlsDiskStates.${disk.certificate}`) }),
        t('diagnostics.tlsDiskKey', { state: t(`diagnostics.tlsDiskStates.${disk.key}`) }),
        disk.validTo && t('diagnostics.tlsDiskValidTo', { date: fmtDate(disk.validTo) }),
        disk.sameAsServed === false && t('diagnostics.tlsDiskDiffers'),
      ].filter(Boolean) : [];
      const diskProblem = settings && disk && (disk.certificate !== 'valid' || disk.key !== 'matches' || disk.sameAsServed === false);
      const color = !ok ? 'red' : expiring || acmeFailed || diskProblem ? 'yellow' : 'green';
      const action = disk?.canIssue ? 'issue' : item.localCertificate?.ok && disk?.managed && disk.sameAsServed &&
        disk.certificate === 'valid' && disk.key === 'matches' ? 'renew' : '';
      const tlsAction = settings && action && !item.inactive
        ? `<button type="button" class="btn btn-secondary" data-action="renew-certificate" data-host="${esc(item.host)}"
            data-port="${item.port}" data-tls-action="${action}">${esc(t(action === 'issue' ? 'diagnostics.tlsIssueAction' : 'diagnostics.tlsRenewAction'))}</button>`
        : '';
      return `<div class="info-row"><span><strong>${esc(title)}</strong>
        <small style="display:block;color:var(--text-muted)">${esc(details.filter(Boolean).join(' · '))}</small>
        ${diskDetails.length ? `<small style="display:block;color:var(--text-muted)">${esc(diskDetails.join(' · '))}</small>` : ''}</span>
        <span class="badge${item.inactive ? '' : ' badge-' + color}">${esc(t(item.inactive ? 'diagnostics.tlsClosedPanel' :
          color === 'green' ? 'diagnostics.healthy' : 'diagnostics.attention'))}</span>${tlsAction}</div>`;
    }).join('') || `<p class="text-muted">${esc(t('diagnostics.noDomains'))}</p>`;
    const at = new Date(snapshot.checkedAt).toLocaleString(currentLang === 'ru' ? 'ru-RU' : 'en-GB');
    box.insertAdjacentHTML('beforeend', `<small class="text-muted">${esc(t('diagnostics.certStatusChecked', { at }))}</small>`);
  } catch {
    box.textContent = t('diagnostics.certStatusUnavailable');
  } finally {
    box.ariaBusy = 'false';
    if (button) button.disabled = false;
  }
}

let watchingTlsRenewal = false;
async function renewCertificate(button) {
  const { host, port, tlsAction: action } = button.dataset;
  const issue = action === 'issue';
  if (watchingTlsRenewal || !confirm(t(issue ? 'diagnostics.tlsIssueConfirm' : 'diagnostics.tlsRenewConfirm', { host }))) return;
  const output = el('s-tls-renewal');
  watchingTlsRenewal = true;
  button.disabled = true;
  const options = { silent: true, signal: AbortSignal.timeout(10_000) };
  try {
    let { operation } = await api('POST', '/api/certificates/renew', { host, port: Number(port), action }, options);
    for (let attempt = 0; !operation?.finishedAt && attempt < 75; attempt++) {
      output.textContent = t('diagnostics.tlsRenewPending', { host });
      await new Promise(resolve => setTimeout(resolve, 2000));
      try {
        ({ operation } = await api('GET', '/api/certificates/renew', undefined, {
          ...options, signal: AbortSignal.timeout(4000),
        }));
      } catch {
        if (!state.authenticated) return;
      }
      if (operation?.host !== host) break;
    }
    if (operation?.phase === 'verified') {
      output.textContent = t('diagnostics.tlsRenewVerified', { host, date: fmtDate(operation.result.validTo) });
    } else if (operation?.phase === 'failed') {
      const reason = operation.reason ? t(`diagnostics.acmeReason_${operation.reason}`) : '';
      const message = t(`diagnostics.tlsRenewErrors.${operation.error}`);
      output.textContent = [host, message, reason,
        operation.previousStillServed && t('diagnostics.tlsRenewPreserved')].filter(Boolean).join(' · ');
    } else {
      output.textContent = t('diagnostics.tlsRenewUnknown', { host });
    }
    await refreshCertificates('s-certificates', document.querySelector('[data-action="check-certificates"]'));
  } catch (error) {
    const key = `diagnostics.tlsRenewErrors.${error.message}`;
    const message = t(key);
    output.textContent = message === key ? t('diagnostics.tlsRenewUnknown', { host }) : message;
  } finally {
    watchingTlsRenewal = false;
    button.disabled = false;
  }
}

// ══════════════════════════════════════════════════════════════
// USERS
// ══════════════════════════════════════════════════════════════

async function loadUsers(opts = {}) {
  // v1.9.7: opts.retry (>0) enables a SILENT, retrying GET — used by saveUser()
  // to survive the brief window where Caddy is reloading in the background after
  // a user CRUD (BUG-176). Without a retry we render the loading row up-front;
  // with one (a background refresh) we keep whatever is already on screen so the
  // table doesn't flash an empty "loading…" state during the retry window.
  const tbody = el('users-tbody');
  const apiOpts = { retry: opts.retry, silent: !!opts.retry };
  if (!opts.retry) {
    tbody.innerHTML = `<tr><td colspan="9" class="table-empty">${t('users.loading')}</td></tr>`;
  }
  try {
    // BUG-163/165: the Users table showed 0 in «Naive (МБ)»/«Mieru (МБ)» because
    //   /api/users carries NO traffic fields — the per-key figures live in
    //   /api/stats/users. Fetch both and merge the per-key numbers in.
    const [users, stats, namedVlessOptions] = await Promise.all([
      api('GET', '/api/users', null, apiOpts),
      api('GET', '/api/stats/users', null, apiOpts).catch(() => ({ users: [] })),
      api('GET', '/api/settings/vless/profile-options', null, apiOpts),
    ]);
    state.namedVlessOptions = namedVlessOptions;
    // Support both the new {users,…} object and a legacy bare array.
    const statRows = Array.isArray(stats) ? stats : (stats.users || []);
    const byName = {};
    statRows.forEach(s => { byName[s.username] = s; });
    state.users = users.map(u => {
      const s = byName[u.username] || {};
      return Object.assign({}, u, {
        naiveMB: s.naiveMB ?? null,
        mieruMB: s.mieruMB ?? null,
        hy2MB:   s.hy2MB   ?? null,
        vlessMB: s.vlessMB ?? null,
      });
    });
    removeNaiveServerBanner();   // BUG-165: drop any stale server-wide banner
    renderUsersTable(state.users);
    // Доработка 2: re-evaluate the foolproof gates whenever the key list changes.
    applyFoolproofGates(state.users.length);
  } catch (err) {
    // v1.9.7: a background refresh (opts.retry) is triggered right after a
    // successful save. If it still fails after all retries, DON'T paint a red
    // error over the (already-saved) table — re-throw so saveUser() can show a
    // gentle "refresh shortly" hint instead of a false "save failed".
    if (opts.retry) throw err;
    tbody.innerHTML = `<tr><td colspan="9" class="table-empty" style="color:var(--red)">${esc(err.message)}</td></tr>`;
  }
}

// BUG-165: the «Naive (сервер, суммарно)» banner was removed. In v1.5.2+ Naive
//   traffic is shown PER KEY in the Users table, so the server-wide banner was
//   both incorrect and confusing. We also remove any banner left in the DOM by a
//   previously-loaded (cached) build.
function removeNaiveServerBanner() {
  const host = el('naive-server-total');
  if (host && host.parentNode) host.parentNode.removeChild(host);
}

// Доработка 2 (защита от дурака): most service crashes happen because operators
// enable the cascade or restart mita BEFORE the first key exists (mita then
// FATALs "no user found"). While there are 0 keys we grey-out and disable the
// cascade-apply and service restart/start buttons with an explanatory tooltip.
//
// BUG-154: the gate must use the LIVE key count, not the cached `state.users`
// (which is initialised to [] and only filled by loadUsers() — so a direct
// entry into Settings saw length 0 and falsely blocked the buttons). When
// `count` is not passed we ask the backend; on any error we FAIL-OPEN (treat
// as having keys) so a flaky request never blocks a configured server.
//
// BUG-154: "Сбросить каскад" is deliberately NOT gated — it is a safe cleanup
// that must always work (otherwise a stuck cascade + a glitchy gate could
// leave the operator unable to reset it).
async function applyFoolproofGates(count) {
  let n = count;
  if (typeof n !== 'number') {
    // Always read the live count from the backend; do not trust the cache.
    try {
      const st = await api('GET', '/api/status');
      n = st && st.panel ? st.panel.userCount : undefined;
    } catch { n = undefined; }
    // Secondary best-effort from the cache, then FAIL-OPEN (assume keys exist).
    if (typeof n !== 'number') {
      n = Array.isArray(state.users) && state.users.length ? state.users.length : 1;
    }
  }
  const noKeys = (n || 0) === 0;
  const tip = t('settings.needKeyFirst') || 'Сначала создайте хотя бы один ключ';
  // Buttons blocked on an empty base. NOTE: reset-cascade is intentionally
  // excluded — it is a safe teardown that must always be available.
  const selectors = [
    '[data-action="change-cascade"]',
    '[data-action="svc"][data-svc="mita"][data-svc-action="restart"]',
    '[data-action="svc"][data-svc="mita"][data-svc-action="start"]'
  ];
  selectors.forEach(sel => {
    document.querySelectorAll(sel).forEach(btn => {
      btn.disabled = noKeys;
      btn.classList.toggle('is-disabled', noKeys);
      if (noKeys) { btn.title = tip; btn.style.opacity = '0.5'; btn.style.cursor = 'not-allowed'; }
      else        { btn.title = ''; btn.style.opacity = ''; btn.style.cursor = ''; }
    });
  });
  // BUG-154: actively un-gate "Сбросить каскад" in case an earlier build (or a
  // stale class) left it disabled — it must always be clickable.
  document.querySelectorAll('[data-action="reset-cascade"]').forEach(btn => {
    btn.disabled = false;
    btn.classList.remove('is-disabled');
    btn.title = ''; btn.style.opacity = ''; btn.style.cursor = '';
  });
}

async function exportUsers() {
  const button = el('btn-export-users');
  button.disabled = true;
  try {
    const response = await fetch(apiUrl('/api/users/export.xlsx'), { credentials: 'same-origin' });
    if (!response.ok || !response.headers.get('Content-Type')?.includes('spreadsheetml')) {
      throw new Error(t('users.exportFailed'));
    }
    downloadBlob(await response.blob(), 'vertaflux-users.xlsx');
  } catch {
    toast(t('users.exportFailed'), 'error');
  } finally {
    button.disabled = false;
  }
}

const userImportPath = '/api/users/import';
const userImport = { file: null, job: null, busy: false };

function setUserImportBusy(busy) {
  userImport.busy = busy;
  el('users-import-file').disabled = busy;
  el('users-import-preview').disabled = busy;
  el('users-import-commit').disabled = busy || !userImport.file;
}

function renderUserImportRows(rows) {
  const tbody = el('users-import-rows');
  tbody.replaceChildren();
  el('users-import-results').classList.toggle('hidden', !rows.length);
  for (const row of rows) {
    const tr = tbody.insertRow();
    for (const value of [row.row, row.username, row.email || '—']) tr.insertCell().textContent = value;
    const result = tr.insertCell();
    result.textContent = t('userImport.' + row.status);
    for (const issue of row.issues) {
      const detail = document.createElement('div');
      detail.textContent = issue.field + ' · ' + issue.message;
      result.append(detail);
    }
  }
}

async function userImportRequest(path, file) {
  const options = file ? {
    method: 'POST', body: file, credentials: 'same-origin',
    headers: { 'Content-Type': 'application/octet-stream', 'X-CSRF-Token': state.csrfToken },
  } : { credentials: 'same-origin' };
  const response = await fetch(apiUrl(userImportPath + path), options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || t('userImport.error'));
  return data;
}

async function openUserImport() {
  const dialog = el('users-import-dialog');
  if (dialog.open) return;
  const file = el('users-import-file');
  file.onchange = () => {
    userImport.file = null;
    setUserImportBusy(false);
    renderUserImportRows([]);
    el('users-import-status').textContent = '';
  };
  dialog.showModal();
  if (userImport.busy || userImport.file) return;
  setUserImportBusy(true);
  try {
    const job = await userImportRequest('/status');
    if (job?.id) await showUserImportJob(job);
  } catch {
    el('users-import-status').textContent = t('userImport.error');
  } finally {
    setUserImportBusy(false);
  }
}

async function previewUserImport() {
  const file = el('users-import-file').files[0];
  const status = el('users-import-status');
  userImport.file = null;
  renderUserImportRows([]);
  if (!file || !/\.xlsx$/i.test(file.name) || file.size > 2 * 1024 * 1024) {
    status.textContent = t('userImport.hint');
    setUserImportBusy(false);
    return;
  }
  setUserImportBusy(true);
  el('users-import-report').classList.add('hidden');
  status.textContent = t('userImport.checking');
  try {
    const { rows, canConfirm } = await userImportRequest('/preview', file);
    userImport.file = canConfirm ? file : null;
    renderUserImportRows(rows);
    status.textContent = !rows.length ? t('userImport.empty') :
      canConfirm ? t('userImport.previewDone', { count: rows.filter(row => row.status === 'ready').length }) :
        t('userImport.previewBlocked');
  } catch (error) {
    status.textContent = t('userImport.error') + ' ' + error.message;
  } finally {
    setUserImportBusy(false);
  }
}

async function showUserImportJob(initialJob) {
  let job = initialJob;
  const status = el('users-import-status');
  userImport.job = job.id;
  while (job.status === 'running') {
    status.textContent = t('userImport.running', { done: job.processed, total: job.total });
    await new Promise(resolve => setTimeout(resolve, 1500));
    job = await userImportRequest('/jobs/' + encodeURIComponent(job.id));
  }
  renderUserImportRows(job.rows || []);
  el('users-import-report').classList.toggle('hidden', !job.rows);
  if (job.status === 'failed') status.textContent = t('userImport.error') + ' ' + job.error;
  else {
    const count = job.rows.filter(row => row.status === 'created').length;
    const skipped = job.rows.filter(row => row.status === 'skipped').length;
    status.textContent = t('userImport.done', { count, skipped }) +
      (job.applied === false ? ' ' + t('userImport.applyError') : '');
    if (job.protocols) {
      const names = { caddy: 'Caddy / NaiveProxy', mieru: 'Mieru', hysteria2: 'Hysteria2', xray: 'Xray / VLESS' };
      const line = document.createElement('span');
      line.className = 'users-import-protocols';
      line.textContent = Object.entries(job.protocols).map(([name, result]) =>
        names[name] + ' · ' + t('userImport.apply_' + result)).join('  |  ');
      status.append(line);
    }
    if (count) loadUsers();
  }
}

async function commitUserImport() {
  const file = userImport.file;
  if (!file || userImport.busy) return;
  setUserImportBusy(true);
  const status = el('users-import-status');
  status.textContent = t('userImport.starting');
  try {
    const { jobId } = await userImportRequest('/commit', file);
    userImport.file = null;
    el('users-import-file').value = '';
    await showUserImportJob(await userImportRequest('/jobs/' + encodeURIComponent(jobId)));
  } catch (error) {
    status.textContent = t('userImport.error') + ' ' + error.message;
  } finally {
    setUserImportBusy(false);
  }
}

async function downloadUserImportFile(report) {
  if (report && !userImport.job) return;
  const suffix = report ? '/jobs/' + encodeURIComponent(userImport.job) + '/report.xlsx' : '/template.xlsx';
  try {
    const result = await fetch(apiUrl(userImportPath + suffix), { credentials: 'same-origin' });
    if (!result.ok || !result.headers.get('Content-Type')?.includes('spreadsheetml')) throw new Error();
    downloadBlob(await result.blob(), report ? 'vertaflux-users-import-report.xlsx' : 'vertaflux-users-template.xlsx');
  } catch {
    toast(t('userImport.error'), 'error');
  }
}

function renderUsersTable(users) {
  const tbody = el('users-tbody');
  if (!users.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="table-empty">${t('users.noUsers')}</td></tr>`;
    return;
  }
  tbody.innerHTML = users.map(u => {
    // Bug 7 fix: protocols is already an array from server (parsed in GET /api/users)
    const protocols = Array.isArray(u.protocols) ? u.protocols : safeParseJSON(u.protocols, []);
    const protocolCell = (protocol, traffic) => {
      const enabled = protocols.includes(protocol);
      const status = esc(t(enabled ? 'users.protocolEnabled' : 'users.protocolDisabled'));
      return `<td class="user-protocol"><span class="user-protocol-status ${enabled ? 'enabled' : ''}"
        role="img" aria-label="${status}" title="${status}">${enabled ? '✓' : '×'}</span><span>${fmtNum(traffic)}</span></td>`;
    };
    const expBadge  = u.expiry
      ? (new Date(u.expiry) < new Date()
          ? `<span class="badge badge-red">${t('users.expired')}</span>`
          : `<span class="badge badge-yellow">${fmtDate(u.expiry)}</span>`)
      : `<span class="badge badge-gray">${t('users.never')}</span>`;

    const quotaPct = u.quotaMB > 0 ? Math.min(100, Math.round((u.usedMB / u.quotaMB) * 100)) : 0;
    const quotaStr = u.quotaMB > 0
      ? `<div class="user-quota-progress"><div class="quota-bar" aria-hidden="true"><div class="quota-fill${quotaPct>80?' warn':''}" style="width:${quotaPct}%"></div></div><span>${quotaPct}%</span></div>
        <small class="user-secondary">${fmtNum(u.quotaMB)} ${t('users.trafficUnit')}</small>`
      : `<span class="badge badge-gray">${t('users.unlimited')}</span>`;

    // v1.10.0 (PR-3b): "Deploy to all nodes" (довыпуск) is only meaningful when
    // this hub has at least one enabled federation node AND the user has an email
    // (email is the cross-server key). Otherwise the button is hidden — keeping
    // single-server installs byte-identical to before federation existed.
    const fedNodes    = Array.isArray(state.config?.federationNodes) ? state.config.federationNodes : [];
    const hasFedNodes = fedNodes.some(n => n && n.enabled !== false && n.url);
    const canDeploy   = hasFedNodes && !!(u.email && String(u.email).trim());
    const deployBtn   = canDeploy
      ? `<button class="btn btn-xs btn-ghost" data-action="deploy-user" data-id="${u.id}" data-username="${esc(u.username)}">${t('federation.deploy') || 'Deploy'}</button>`
      : '';
    // v1.11.0 (PR-3c): "Undeploy" (revoke) — same visibility gate as Deploy.
    // Broadcasts a delete-by-email to every enabled node. Confirmation-gated.
    const undeployBtn = canDeploy
      ? `<button class="btn btn-xs btn-ghost" data-action="undeploy-user" data-id="${u.id}" data-username="${esc(u.username)}" data-email="${esc(u.email || '')}">${t('federation.undeploy') || 'Undeploy'}</button>`
      : '';

    // Bug 1 fix: use data-action + data-id instead of onclick="..."
    return `<tr>
      <td class="user-identity"><strong title="${esc(u.username)}">${esc(u.username)}</strong>${u.email
        ? `<small class="user-secondary" title="${esc(u.email)}">${esc(u.email)}</small>` : ''}</td>
      <td>${expBadge}</td>
      ${protocolCell('naive', u.naiveMB)}
      ${protocolCell('mieru', u.mieruMB)}
      ${protocolCell('hy2', u.hy2MB)}
      ${protocolCell('vless', u.vlessMB)}
      <td>${quotaStr}</td>
      <td>${fmtLastSeen(u.lastSeen)}</td>
      <td>
        <div class="user-row-actions">
          <button class="btn btn-xs btn-secondary" data-action="edit-user"   data-id="${u.id}">${t('users.edit')}</button>
          <button class="btn btn-xs btn-ghost"     data-action="open-config" data-id="${u.id}">${t('users.config')}</button>
          ${deployBtn}
          ${undeployBtn}
          <button class="btn btn-xs btn-danger"    data-action="delete-user" data-id="${u.id}" data-username="${esc(u.username)}">${t('users.delete')}</button>
        </div>
      </td>
    </tr>`;
  }).join('');
}

function openAddUser() {
  state.selectedUserId = null;
  el('user-modal-title').textContent = t('users.addTitle');
  el('user-id').value      = '';
  el('u-username').value   = '';
  el('u-email').value      = '';
  el('u-password').value   = '';
  el('u-expiry').value     = '';
  el('u-quota').value      = '0';
  el('p-naive').checked    = true;
  el('p-mieru').checked    = true;
  el('u-mieru-loopback').checked = false;
  el('u-mieru-private').checked = false;
  if (el('p-hy2')) el('p-hy2').checked = false;
  if (el('p-vless')) el('p-vless').checked = false;
  applyHy2Gate();
  applyVlessGate();
  setVlessProfileSelection(null);
  el('u-pass-hint').textContent = t('users.passwordHintNew');
  el('user-modal-error').classList.add('hidden');
  el('user-modal').classList.remove('hidden');
}

// Gate the Hy2 protocol checkbox: enabled only when Hy2 is installed on the
// server. When not installed, disable it and show an inline hint. state.hy2Installed
// is refreshed by loadDashboard()/loadSettings() from /api/status /api/settings/hy2.
function applyHy2Gate() {
  const cb   = el('p-hy2');
  const hint = el('p-hy2-hint');
  if (!cb) return;
  const installed = !!state.hy2Installed;
  cb.disabled = !installed;
  if (!installed) cb.checked = false;
  if (hint) hint.classList.toggle('hidden', installed);
}

function applyVlessGate() {
  const cb = el('p-vless');
  const hint = el('p-vless-hint');
  if (!cb) return;
  const installed = !!state.vlessInstalled;
  cb.disabled = !installed;
  if (!installed) cb.checked = false;
  if (hint) hint.classList.toggle('hidden', installed);
}

function updateVlessProfilePicker() {
  el('vless-profile-picker').classList.toggle('hidden', !el('p-vless').checked);
  const exact = el('p-vless-exact').checked;
  el('vless-named-options').classList.toggle('hidden', !exact);
  const hint = el('vless-profile-hint');
  hint.dataset.i18n = exact ? 'users.vlessExactHint' : 'users.vlessProfilesHint';
  hint.textContent = t(hint.dataset.i18n);
}

function selectedVlessTransports() {
  return ['reality', 'xhttp'].filter(profile => el('p-vless-' + profile).checked);
}

function selectedVlessProfiles() {
  const base = selectedVlessTransports();
  if (!el('p-vless-exact').checked) return base;
  const named = [...el('vless-named-options').querySelectorAll('input:checked')].map(input => input.value);
  return { profiles: [...base, ...named].sort() };
}

function changeVlessProfileMode() {
  const picker = el('vless-profile-picker');
  if (el('p-vless-exact').checked && picker.dataset.exactVisited !== 'true') {
    const transports = selectedVlessTransports();
    for (const input of el('vless-named-options').querySelectorAll('input'))
      input.checked = transports.includes(input.dataset.transport);
    picker.dataset.exactVisited = 'true';
  }
  updateVlessProfilePicker();
}

function setVlessProfileSelection(selection) {
  const exactIds = selection?.profiles;
  const profiles = exactIds || selection || ['reality', 'xhttp'];
  el('p-vless-reality').checked = profiles.includes('reality');
  el('p-vless-xhttp').checked = profiles.includes('xhttp');
  el('p-vless-exact').checked = !!exactIds;
  const options = el('vless-named-options');
  options.replaceChildren();
  const catalog = state.namedVlessOptions || [];
  const currentIds = new Set(catalog.map(profile => profile.id));
  const missing = (exactIds || []).filter(id => id.startsWith('vf-') && !currentIds.has(id));
  for (const profile of [...catalog, ...missing.map(id => ({ id }))]) {
    const label = document.createElement('label');
    label.className = 'checkbox';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = profile.id;
    input.dataset.transport = profile.type || '';
    input.checked = !!exactIds?.includes(profile.id);
    const text = document.createElement('span');
    text.textContent = profile.type
      ? `${profile.name} · ${profile.type.toUpperCase()}${profile.enabled ? '' : ' · ' + t('users.vlessProfileDisabled')}`
      : t('users.vlessProfileMissing', { id: profile.id });
    label.append(input, text);
    options.append(label);
  }
  el('vless-profile-picker').dataset.exactVisited = String(!!exactIds);
  el('vless-profile-picker').dataset.saved = JSON.stringify(selectedVlessProfiles());
  updateVlessProfilePicker();
}

function openEditUser(id) {
  const user = state.users.find(u => u.id === id);
  if (!user) return;
  state.selectedUserId = id;
  // Bug 7 fix: protocols already an array from server
  const protocols = Array.isArray(user.protocols) ? user.protocols : safeParseJSON(user.protocols, []);

  el('user-modal-title').textContent = t('users.editTitle');
  el('user-id').value    = id;
  el('u-username').value = user.username;
  el('u-email').value    = user.email;
  el('u-password').value = '';
  el('u-expiry').value   = user.expiry ? user.expiry.slice(0, 16) : '';
  el('u-quota').value    = user.quotaMB || 0;
  el('p-naive').checked  = protocols.includes('naive');
  el('p-mieru').checked  = protocols.includes('mieru');
  el('u-mieru-loopback').checked = !!user.mieruAllowLoopbackIP;
  el('u-mieru-private').checked = !!user.mieruAllowPrivateIP;
  applyHy2Gate();
  applyVlessGate();
  // After gating: reflect the saved hy2 state (a user may already have hy2 even
  // if the checkbox got disabled — keep it checked so an edit doesn't drop it).
  if (el('p-hy2')) {
    el('p-hy2').checked = protocols.includes('hy2');
    if (protocols.includes('hy2')) el('p-hy2').disabled = false;
  }
  if (el('p-vless')) {
    el('p-vless').checked = protocols.includes('vless');
    if (protocols.includes('vless')) el('p-vless').disabled = false;
  }
  setVlessProfileSelection(user.vlessProfiles);
  el('u-pass-hint').textContent = t('users.passwordHintEdit');
  el('user-modal-error').classList.add('hidden');
  el('user-modal').classList.remove('hidden');
}

function closeUserModal() { el('user-modal').classList.add('hidden'); }

let _savingUser = false;   // Bug 149 (race): re-entrancy guard against double-submit
async function saveUser() {
  // Bug 149: if a save is already in flight (double-click, Enter+click, etc.),
  // ignore the extra invocation entirely so we never fire two POST /api/users.
  if (_savingUser) return;

  const id       = el('user-id').value;
  const username = el('u-username').value.trim();
  const email    = el('u-email').value.trim();
  const password = el('u-password').value;
  const expiry   = el('u-expiry').value ? new Date(el('u-expiry').value).toISOString() : null;
  const quotaMB  = parseInt(el('u-quota').value, 10) || 0;
  const protocols = [];
  if (el('p-naive').checked) protocols.push('naive');
  if (el('p-mieru').checked) protocols.push('mieru');
  if (el('p-hy2') && el('p-hy2').checked) protocols.push('hy2');
  if (el('p-vless') && el('p-vless').checked) protocols.push('vless');

  if (!username)            return showUserError(t('users.usernameRequired'));
  if (!id && !password)     return showUserError(t('users.passwordRequired'));
  if (password && password.length < 8) return showUserError(t('users.passwordTooShort'));
  if (!protocols.length)    return showUserError(t('users.protocolRequired'));

  const body = {
    email, username, expiry, protocols, quotaMB,
    mieruAllowLoopbackIP: el('u-mieru-loopback').checked,
    mieruAllowPrivateIP: el('u-mieru-private').checked,
  };
  if (protocols.includes('vless')) {
    const profiles = selectedVlessProfiles();
    if (JSON.stringify(profiles) !== el('vless-profile-picker').dataset.saved) {
      if (!(profiles.profiles || profiles).length) return showUserError(t('users.vlessProfileRequired'));
      body.vlessProfiles = profiles;
    }
  }
  if (password) body.password = password;

  // v1.2.5: disabled-button + spinner pattern
  const saveBtn = el('btn-save-user');
  _savingUser = true;
  setBtnBusy(saveBtn, true);

  try {
    if (id) {
      const res = await api('PUT', `/api/users/${id}`, body);
      toast(t('users.updated'), 'success');
      pollApplyStatus(res);   // BUG-176: services reload in the background now
    } else {
      const res = await api('POST', '/api/users', body);
      toast(t('users.created'), 'success');
      pollApplyStatus(res);   // BUG-176
    }
    // v1.9.7: the WRITE succeeded above. The modal + list refresh below are
    // purely cosmetic — a failure there (typically a brief connection drop while
    // Caddy reloads in the background) must NOT be reported as a save error, or
    // the user sees "failed" on an edit that actually persisted. So close the
    // modal first, then refresh with a silent, retrying GET; if it still can't
    // reach the server, hint a manual refresh instead of showing a save error.
    closeUserModal();
    try {
      await loadUsers({ retry: 3 });   // Bug 149 + user-edit race: refresh w/ retry
    } catch (_) {
      toast(t('users.savedRefreshHint')
        || 'Saved. The list will update shortly — refresh if it looks stale.', 'info');
    }
  } catch (err) {
    showUserError(err.message);
  } finally {
    _savingUser = false;
    setBtnBusy(saveBtn, false);
  }
}

// BUG-176: after a CRUD, the server applies caddy/mita/hy2 in the background
// (servicesReloading:true) so the request returns instantly instead of dropping
// the connection ("Failed to fetch") during ~3×20s of restarts. Poll the
// outcome and only warn if a service genuinely failed to reload.
async function pollApplyStatus(res) {
  if (!res || res.servicesReloading !== true) {
    // Legacy synchronous shape (older server): honour it directly.
    if (res && res.servicesReloaded === false)
      toast(t('users.serviceReloadWarning'), 'error');
    return;
  }
  for (let i = 0; i < 15; i++) {              // up to ~30s of polling
    await new Promise(r => setTimeout(r, 2000));
    let st;
    try { st = await api('GET', '/api/apply-status'); } catch { continue; }
    if (st && st.running === false) {
      if (st.servicesReloaded === false) {
        const why = st.xrayError ? ('Xray: ' + st.xrayError)
                  : st.hy2Error ? ('Hy2: ' + st.hy2Error)
                  : st.caddyError ? ('Caddy: ' + st.caddyError)
                  : (t('users.serviceReloadWarning'));
        toast(why, 'error');
      }
      loadUsers();   // refresh traffic/last-active once services settled
      return;
    }
  }
}

function showUserError(msg) {
  const errEl = el('user-modal-error');
  errEl.textContent = msg;
  errEl.classList.remove('hidden');
}

async function deleteUser(id, username) {
  if (!confirm(t('users.deleteConfirm', { name: username }))) return;
  try {
    await api('DELETE', `/api/users/${id}`);
    toast(t('users.deleted', { name: username }), 'success');
    // BUG-153: the server already regenerated Caddyfile + mita-state.json and
    // restarted services in the DELETE handler (applyAllConfigs). The UI must
    // now re-sync from the backend WITHOUT a manual F5: await the user list,
    // refresh the dashboard service/user-count state, and re-evaluate the
    // foolproof gates (cascade/restart get disabled again if this was the last
    // key). Awaited so any failure surfaces instead of leaving a stale list.
    await loadUsers();
    if (typeof loadDashboard === 'function') { try { await loadDashboard(); } catch {} }
    if (typeof applyFoolproofGates === 'function') { try { await applyFoolproofGates(); } catch {} }
  } catch (err) {
    toast(err.message, 'error');
  }
}

// v1.10.0 (PR-3b): broadcast (довыпуск) this user to every enabled federation
// node. Idempotent create-or-update keyed by email — re-clicking is always safe.
// Shows a per-node summary so the admin sees exactly which nodes got the user.
async function deployUser(id, username) {
  if (!confirm(t('federation.deployConfirm', { name: username })
      || `Deploy "${username}" to all federation nodes?`)) return;
  const btns = document.querySelectorAll(`[data-action="deploy-user"][data-id="${id}"]`);
  btns.forEach(b => { b.disabled = true; });
  try {
    const res     = await api('POST', `/api/users/${id}/federation/deploy`);
    const results = Array.isArray(res.results) ? res.results : [];
    const okCount = results.filter(r => r && r.ok).length;
    const failed  = results.filter(r => r && !r.ok);

    if (!results.length) {
      toast(t('federation.deployNoNodes') || 'No federation nodes to deploy to.', 'info');
    } else if (!failed.length) {
      toast(t('federation.deployOk', { ok: okCount, total: results.length })
            || `Deployed to ${okCount}/${results.length} nodes.`, 'success');
    } else {
      // Partial success — name the failing nodes so the admin can act.
      const names = failed.map(r => `${r.name || r.url}: ${r.error || 'error'}`).join('; ');
      toast((t('federation.deployPartial', { ok: okCount, total: results.length })
            || `Deployed to ${okCount}/${results.length} nodes.`) + ' — ' + names,
            okCount ? 'info' : 'error');
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btns.forEach(b => { b.disabled = false; });
  }
}

// v1.11.0 (PR-3c): "Undeploy" (revoke) — broadcast a delete-by-email to every
// enabled federation node so the user is removed across the whole mesh. This
// does NOT touch the local user — deleting locally is a separate action. Guarded
// by an explicit confirmation because it removes access on the peers.
// Idempotent: a node that already lacks the user reports action:'absent'.
async function undeployUser(id, username, email) {
  if (!confirm(t('federation.undeployConfirm', { name: username })
      || `Revoke "${username}" from ALL federation nodes? This removes the user on every peer (the local user stays).`)) return;
  const btns = document.querySelectorAll(`[data-action="undeploy-user"][data-id="${id}"]`);
  btns.forEach(b => { b.disabled = true; });
  try {
    // Send the email as a fallback so revoke works even if the local user was
    // already deleted (the server prefers the local user's email when present).
    const res     = await api('POST', `/api/users/${id}/federation/undeploy`,
                              email ? { email } : undefined);
    const results = Array.isArray(res.results) ? res.results : [];
    const okCount = results.filter(r => r && r.ok).length;
    const failed  = results.filter(r => r && !r.ok);

    if (!results.length) {
      toast(t('federation.deployNoNodes') || 'No federation nodes to revoke from.', 'info');
    } else if (!failed.length) {
      toast(t('federation.undeployOk', { ok: okCount, total: results.length })
            || `Revoked from ${okCount}/${results.length} nodes.`, 'success');
    } else {
      const names = failed.map(r => `${r.name || r.url}: ${r.error || 'error'}`).join('; ');
      toast((t('federation.undeployPartial', { ok: okCount, total: results.length })
            || `Revoked from ${okCount}/${results.length} nodes.`) + ' — ' + names,
            okCount ? 'info' : 'error');
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btns.forEach(b => { b.disabled = false; });
  }
}

// ══════════════════════════════════════════════════════════════
// CLIENT CONFIGS + QR CODE
// ══════════════════════════════════════════════════════════════

function openConfigDownload(id) {
  state.selectedUserId = id;
  el('naive-link-box').classList.add('hidden');
  el('naive-link-box').textContent = '';
  el('qr-container').classList.add('hidden');
  el('protocol-qr-image').removeAttribute('src');
  clearSubscriptionDisplay();
  el('config-exports').open = false;
  el('config-link-management').open = false;
  el('config-modal').classList.remove('hidden');
  // P3 (selectable mieru port): prefill the port selector from server config.
  const start = parseInt(state.config?.mieruPortStart, 10) || 2012;
  const end   = parseInt(state.config?.mieruPortEnd,   10) || 2022;
  const bindings = state.config?.mieruPortBindings;
  const transport = el('cfg-mieru-transport');
  transport.value = '';
  transport.classList.toggle('hidden', !bindings);
  for (const option of [...transport.options].slice(1)) option.disabled = !bindings?.some(item => item.protocol === option.value);
  const portEl = el('cfg-mieru-port');
  if (portEl) {
    portEl.min = bindings ? 1 : 1025; portEl.max = 65535;
    portEl.placeholder = bindings ? String(bindings[0].port ?? bindings[0].portRange.split('-')[0]) : String(start);
    portEl.value = '';                       // empty → server falls back to range start
    portEl.dataset.start = String(start);
    portEl.dataset.end   = String(end);
  }
  const rangeEl = el('cfg-mieru-port-range');
  if (rangeEl) rangeEl.textContent = ` (${describeMieruBindings(state.config)})`;
  // Show the Hy2 link button only when THIS user has hy2 enabled AND Hy2 is
  // installed on the server (state.hy2Installed refreshed elsewhere).
  const user = state.users.find(u => u.id === id);
  const uProtos = user ? (Array.isArray(user.protocols) ? user.protocols : safeParseJSON(user.protocols, [])) : [];
  const legacyMieru = uProtos.includes('mieru') && user?.mieruLegacyCredentials === true;
  const canExportMieru = uProtos.includes('mieru') && !legacyMieru;
  el('btn-dl-naive-link').classList.toggle('hidden', !uProtos.includes('naive'));
  el('config-legacy-mieru').classList.toggle('hidden', !legacyMieru);
  el('config-mieru-ports').classList.toggle('hidden', !canExportMieru);
  for (const id of ['btn-karing-mieru-ports', 'btn-dl-mieru-native', 'btn-dl-mieru-link', 'btn-dl-mieru-config'])
    el(id).classList.toggle('hidden', !canExportMieru);
  const hy2Btn = el('btn-dl-hy2-link');
  if (hy2Btn) hy2Btn.classList.toggle('hidden', !(state.hy2Installed && uProtos.includes('hy2')));
  const vlessBtn = el('btn-dl-vless-link');
  if (vlessBtn) vlessBtn.classList.toggle('hidden', !(state.vlessInstalled && state.vlessRealityEnabled !== false && uProtos.includes('vless') &&
      (user.vlessProfiles == null || (user.vlessProfiles.profiles || user.vlessProfiles).includes('reality'))));
  const xhttpBtn = el('btn-dl-vless-xhttp-link');
  if (xhttpBtn) xhttpBtn.classList.toggle('hidden',
    !(state.vlessInstalled && state.vlessXhttpEnabled && uProtos.includes('vless') &&
      (user.vlessProfiles == null || (user.vlessProfiles.profiles || user.vlessProfiles).includes('xhttp'))));
  loadBonusLinks();
}

// ══════════════════════════════════════════════════════════════
// v1.9.0: PERSONAL BONUS LINKS (per-user, mixed into their sub)
// ══════════════════════════════════════════════════════════════
// In-memory working copy while the modal is open. Saved atomically on
// "Save bonus links". Shape: [{ url:string, enabled:boolean }].
let bonusLinksDraft = [];

async function loadBonusLinks() {
  const userId = state.selectedUserId;
  bonusLinksDraft = [];
  const input = el('bonus-link-input');
  if (input) input.value = '';
  renderBonusLinks();
  try {
    const data = await api('GET', `/api/users/${encodeURIComponent(userId)}/bonus-links`);
    if (userId !== state.selectedUserId) return;
    bonusLinksDraft = Array.isArray(data.links) ? data.links : [];
    renderBonusLinks();
  } catch { /* The empty state is already visible. */ }
}

function renderBonusLinks() {
  const box = el('bonus-links-list');
  if (!box) return;
  if (!bonusLinksDraft.length) {
    box.innerHTML =
      `<p style="color:var(--text-secondary);font-size:12px;margin:0">`
      + `${esc(t('bonus.empty') || 'No bonus links yet.')}</p>`;
    return;
  }
  box.innerHTML = bonusLinksDraft.map((b, i) => `
    <div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border)">
      <input type="checkbox" data-action="toggle-bonus-link" data-idx="${i}"
             ${b.enabled ? 'checked' : ''}
             title="${esc(t('bonus.toggle') || 'Enabled')}" />
      <code style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;${b.enabled ? '' : 'opacity:.5;text-decoration:line-through'}"
            title="${esc(b.url)}">${esc(b.url)}</code>
      <button class="btn btn-ghost btn-sm" type="button"
              data-action="del-bonus-link" data-idx="${i}"
              title="${esc(t('bonus.delete') || 'Delete')}">✕</button>
    </div>`).join('');
}

function addBonusLink() {
  const input = el('bonus-link-input');
  if (!input) return;
  const url = input.value.trim();
  if (!url) return;
  bonusLinksDraft.push({ url, enabled: true });
  input.value = '';
  renderBonusLinks();
}

function removeBonusLink(idx) {
  if (!Number.isInteger(idx)) return;
  bonusLinksDraft.splice(idx, 1);
  renderBonusLinks();
}

function toggleBonusLink(idx) {
  if (!Number.isInteger(idx) || !bonusLinksDraft[idx]) return;
  bonusLinksDraft[idx].enabled = !bonusLinksDraft[idx].enabled;
  renderBonusLinks();
}

async function saveBonusLinks() {
  try {
    const data = await api('PUT',
      `/api/users/${state.selectedUserId}/bonus-links`,
      { links: bonusLinksDraft });
    bonusLinksDraft = Array.isArray(data.links) ? data.links : [];
    renderBonusLinks();
    toast(t('bonus.saved') || 'Bonus links saved', 'success');
  } catch (err) { toast(err.message, 'error'); }
}

// P3: build a `?port=` query string from the modal's port selector, validating
//   the value against the configured mieru range. Returns '' when empty/invalid
//   so the server falls back to the range start.
function mieruPortQuery() {
  const portEl = el('cfg-mieru-port');
  if (!portEl) return '';
  const v = parseInt(portEl.value, 10);
  const bindings = state.config?.mieruPortBindings;
  const protocol = el('cfg-mieru-transport').value;
  if (!Number.isInteger(v)) return bindings && protocol ? `?protocol=${protocol}` : '';
  if (bindings) {
    const binding = bindings.find(item => {
      const [first, last] = String(item.portRange ?? item.port).split('-').map(Number);
      return (!protocol || protocol === item.protocol) && v >= first && v <= (last ?? first);
    });
    if (!binding) { toast(t('settings.mieruUnbound'), 'error'); return null; }
    return `?port=${v}&protocol=${binding.protocol}`;
  }
  const start = parseInt(portEl.dataset.start, 10) || 1025;
  const end   = parseInt(portEl.dataset.end,   10) || 65535;
  if (v < start || v > end) {
    toast(t('config.mieruPortOutOfRange') || `Port must be ${start}–${end}`, 'error');
    return null; // signal invalid → caller should abort
  }
  return `?port=${v}`;
}

function closeConfigModal() {
  clearSubscriptionDisplay();
  state.selectedUserId = null;
  el('config-modal').classList.add('hidden');
}

function downloadNaiveLink() {
  return copyProtocolLink('naive', 'config.naiveCopied');
}

function downloadMieruLink() {
  const query = mieruPortQuery();
  if (query === null) return;
  return copyProtocolLink('mieru-link' + (query || '?range=compact'), 'config.mieruLinkCopied');
}

function downloadHy2Link() {
  return copyProtocolLink('hy2', 'config.hy2LinkCopied');
}

function downloadVlessLink() {
  return copyProtocolLink('vless', 'config.realityCopied');
}

function downloadVlessXhttpLink() {
  return copyProtocolLink('vless-xhttp', 'config.xhttpCopied');
}

async function copyProtocolLink(path, successKey) {
  const id = state.selectedUserId;
  if (!id) return;
  try {
    const data = await api('GET', `/api/users/${encodeURIComponent(id)}/config/${path}`, null, { silent: true });
    if (id !== state.selectedUserId) return;
    el('naive-link-box').textContent = data.link;
    el('naive-link-box').classList.remove('hidden');
    generateQR(data.link);
    await copyWithFeedback(data.link, successKey);
  } catch (error) {
    if (id === state.selectedUserId) toast(error.message, 'error');
  }
}

function qrImageSource(text) {
  if (typeof qrcode !== 'function') throw new Error(t('config.qrUnavailable'));
  qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];
  const code = qrcode(0, 'M');
  code.addData(text);
  code.make();
  return code.createDataURL(6, 24);
}

function generateQR(text) {
  const container = el('qr-container');
  const image = el('protocol-qr-image');
  container.classList.add('hidden');
  image.removeAttribute('src');
  try {
    image.src = qrImageSource(text);
    container.classList.remove('hidden');
  } catch { /* The protocol link remains available as text. */ }
}

async function downloadMieruConfig(native = false) {
  try {
    const q = native ? '?format=native' : mieruPortQuery();
    if (q === null) return;              // invalid port — abort (toast already shown)
    const res = await fetch(
      apiUrl(`/api/users/${state.selectedUserId}/config/mieru${q}`),
      { credentials: 'include' });
    if (res.status === 401) { redirectToLogin(); return; }
    if (!res.ok) throw new Error(await res.text());
    const blob = await res.blob();
    const cd   = res.headers.get('Content-Disposition') || '';
    const fn   = cd.match(/filename="(.+)"/)?.[1] || 'mieru-config.json';
    downloadBlob(blob, fn);
    toast(t('config.mieruDownloaded'), 'success');
  } catch (err) { toast(err.message, 'error'); }
}

async function downloadUniversalConfig() {
  try {
    const q = mieruPortQuery();
    if (q === null) return;              // invalid port — abort (toast already shown)
    const res = await fetch(
      apiUrl(`/api/users/${state.selectedUserId}/config/universal${q}`),
      { credentials: 'include' });
    if (res.status === 401) { redirectToLogin(); return; }
    if (!res.ok) throw new Error(await res.text());
    const blob = await res.blob();
    const cd   = res.headers.get('Content-Disposition') || '';
    const fn   = cd.match(/filename="(.+)"/)?.[1] || 'universal-config.json';
    downloadBlob(blob, fn);
    toast(t('config.universalDownloaded'), 'success');
  } catch (err) { toast(err.message, 'error'); }
}

let activeSubscriptionRequest;

function clearSubscriptionDisplay() {
  activeSubscriptionRequest = null;
  document.querySelectorAll('#subscription-actions button, #btn-karing-mieru-ports, [data-action="rotate-sub-link"]').forEach(button => { button.disabled = false; });
  el('sub-link-box').textContent = '';
  el('sub-link-box').classList.add('hidden');
  el('sub-qr-image').removeAttribute('src');
  el('sub-qr-container').classList.add('hidden');
}

async function downloadSubLink(action = 'copy') {
  const userId = state.selectedUserId;
  const rotate = action === 'rotate';
  if (!userId || activeSubscriptionRequest || (rotate && !confirm(t('config.subLinkRotateConfirm')))) return;
  const request = {};
  activeSubscriptionRequest = request;
  const buttons = document.querySelectorAll('#subscription-actions button, #btn-karing-mieru-ports, [data-action="rotate-sub-link"]');
  buttons.forEach(button => { button.disabled = true; });
  try {
    const url = '/api/users/' + encodeURIComponent(userId) + '/sub-link';
    let { link } = rotate ? await api('POST', url + '/rotate', null, { silent: true }) : await api('GET', url);
    if (activeSubscriptionRequest !== request || state.selectedUserId !== userId) return;
    if (action === 'karing') {
      const profile = new URL(link);
      profile.searchParams.set('client', 'karing');
      profile.searchParams.set('mieruPorts', 'all');
      link = profile.href;
    }

    el('sub-qr-container').classList.add('hidden');
    el('sub-qr-image').removeAttribute('src');
    el('sub-link-box').textContent = link;
    el('sub-link-box').classList.remove('hidden');
    if (action !== 'qr') {
      const copied = await copyWithFeedback(link, rotate ? 'config.subLinkRotated' : 'config.subLinkCopied');
      if (rotate && !copied) toast(t('config.subLinkRotatedManual'), 'info');
      if (activeSubscriptionRequest !== request || state.selectedUserId !== userId) return;
    }
    el('sub-qr-image').src = qrImageSource(link);
    el('sub-qr-container').classList.remove('hidden');
    el('sub-qr-container').scrollIntoView?.({ block: 'nearest' });
  } catch (error) {
    if (activeSubscriptionRequest === request) toast(error.message || t('config.qrUnavailable'), 'error');
  } finally {
    if (activeSubscriptionRequest === request) {
      activeSubscriptionRequest = null;
      buttons.forEach(button => { button.disabled = false; });
    }
  }
}

// ══════════════════════════════════════════════════════════════
// SERVER SETTINGS
// ══════════════════════════════════════════════════════════════

async function loadSettings() {
  try {
    const cfg = await api('GET', '/api/config');
    state.config = cfg;
    renderMaintenance(cfg.maintenanceMode === true);
    el('s-naive-port').value  = cfg.naivePort     || 443;
    renderCaddyTuning(cfg.caddyTuning || {});
    loadTuningHistory();
    renderMieruPortSettings(cfg);
    el('s-mtu').value         = cfg.mtu || 1400;
    renderMieruTuning({ ...(cfg.mieruTuning || {}), mtu: cfg.mtu || 1400,
      transport: cfg.udpEnabled ? 'TCP_UDP' : 'TCP', trafficPattern: cfg.trafficPattern || 'NOOP' });
    const subBaseEl = el('s-sub-base-url');
    if (subBaseEl) subBaseEl.value = cfg.subBaseUrl || '';
    el('s-vpn-domain').value = cfg.domain || '';
    el('s-acme-email').value = cfg.adminEmail === 'internal' ? '' : (cfg.adminEmail || '');
    renderSubscriptionTlsForm(cfg);
    const flagEl = el('s-server-flag');
    if (flagEl) flagEl.value = cfg.serverFlag || '';   // v1.9.4
    const fakeSiteEl = el('s-fake-site-url');
    if (fakeSiteEl) {
      // v1.9.3: show the configured fake site. The built-in placeholder
      // default (example.com) is treated as "empty" so the field reads blank
      // = "use the default fake site", matching the backend's semantics.
      const fu = cfg.fakeSiteUrl || '';
      fakeSiteEl.value = /^https?:\/\/(www\.)?example\.com\/?$/i.test(fu) ? '' : fu;
    }
    const pattern = cfg.trafficPattern || 'NOOP';
    const radio = document.querySelector(`input[name="traffic-pattern"][value="${pattern}"]`);
    if (radio) radio.checked = true;
    const langSel = el('s-language-select');
    if (langSel) langSel.value = cfg.language || currentLang || 'ru';
    // v1.2.5: probe secret (masked)
    const probeEl = el('s-probe-secret');
    if (probeEl) probeEl.placeholder = cfg.probeSecret ? '••••••••' : (t('settings.probeSecretPlaceholder') || 'Enter probe secret');
    // Bug 81: probe_resistance mode selector + secret-input visibility
    const probeModeSel = el('s-probe-mode');
    if (probeModeSel) {
      const mode = cfg.probeMode || (cfg.probeSecret ? 'secret' : 'bare');
      probeModeSel.value = mode;
      probeModeSel.onchange = toggleProbeSecretVisibility;
      toggleProbeSecretVisibility();
    }
    // v1.2.6: cascade settings (Variant B — cfg.cascadeMieru)
    const casc = cfg.cascadeMieru || {};
    const cascadeEnabledEl = el('s-cascade-enabled');
    if (cascadeEnabledEl) cascadeEnabledEl.checked = cfg.cascadeEnabled === true;
    // WARP egress (mutually exclusive with cascade)
    const warpEl = el('s-warp-enabled');
    if (warpEl) warpEl.checked = cfg.warpEnabled === true;
    const warpPersistEl = el('s-warp-persist');
    if (warpPersistEl) warpPersistEl.checked = cfg.warpPersist === true;
    refreshWarpUiState(cfg.cascadeEnabled === true);
    try {
      const w = await api('GET', '/api/settings/warp');
      const lr = el('warp-lowram');
      if (lr) {
        if (w && w.lowRam && w.lowRamWarning) { lr.textContent = '⚠ ' + w.lowRamWarning; lr.classList.remove('hidden'); }
        else lr.classList.add('hidden');
      }
      // BUG-162: reflect the real persist (autostart) state from the server.
      if (warpPersistEl && w && typeof w.warpPersist === 'boolean') warpPersistEl.checked = w.warpPersist;
      refreshWarpUiState(!!(w && w.cascadeEnabled));
    } catch {}
    // Hy2 (Hysteria2) settings card
    try {
      const h = await api('GET', '/api/settings/hy2');
      state.hy2Installed = !!(h && h.installed);
      renderHy2Card(h || {});
    } catch {}
    try {
      const v = await api('GET', '/api/settings/vless');
      state.vlessInstalled = !!(v && v.installed);
      renderVlessCard(v || {});
      applyVlessGate();
    } catch {}
    const cascadeNaiveEl = el('s-cascade-naive-upstream');
    if (cascadeNaiveEl) cascadeNaiveEl.value = cfg.cascadeNaiveUpstream || '';
    const cascadeMieruHostEl = el('s-cascade-mieru-host');
    if (cascadeMieruHostEl) cascadeMieruHostEl.value = casc.host || '';
    const cascadePortStartEl = el('s-cascade-mieru-port-start');
    if (cascadePortStartEl) cascadePortStartEl.value = casc.portStart || 2012;
    const cascadePortEndEl = el('s-cascade-mieru-port-end');
    if (cascadePortEndEl) cascadePortEndEl.value = casc.portEnd || 2022;
    const cascadeMieruUserEl = el('s-cascade-mieru-user');
    if (cascadeMieruUserEl) cascadeMieruUserEl.value = casc.user || '';
    // Password is never sent back by the API; show a placeholder if one is set.
    const cascadeMieruPassEl = el('s-cascade-mieru-pass');
    if (cascadeMieruPassEl) {
      cascadeMieruPassEl.value = '';
      cascadeMieruPassEl.placeholder = casc.pass
        ? '••••••• (set — leave blank to keep)'
        : (cascadeMieruPassEl.placeholder || 'password');
    }
    // v1.4.0: external panel access fields
    const exposeBox = el('s-expose-enabled');
    if (exposeBox) exposeBox.checked = cfg.exposePanel === true;
    const basicAuthBox = el('s-panel-basic-auth');
    if (basicAuthBox) basicAuthBox.checked = cfg.panelBasicAuthDisabled !== true;
    const pdEl = el('s-panel-domain');
    if (pdEl) pdEl.value = cfg.panelDomain || '';
    const wbpEl = el('s-web-base-path');
    if (wbpEl) wbpEl.value = cfg.webBasePath || '';
    const baUserEl = el('s-ba-user');
    if (baUserEl) baUserEl.value = cfg.panelBasicAuthUser || 'admin';
    // BUG-144: label + placeholder + validation depend on whether a basic-auth
    // hash already exists. First enable → password REQUIRED; existing → optional.
    state.panelBasicAuthSet = cfg.panelBasicAuthSet === true;
    const baPassEl = el('s-ba-pass');
    if (baPassEl) {
      baPassEl.value = '';
      baPassEl.placeholder = state.panelBasicAuthSet
        ? '••••••• (set — leave blank to keep)'
        : (t('settings.externalBaPassPlaceholder') || 'Set a basic-auth password');
    }
    const baLabel = el('s-ba-pass-label');
    if (baLabel) {
      baLabel.textContent = state.panelBasicAuthSet
        ? (t('settings.externalBaPassKeep') || 'Basic-auth password (leave blank to keep current)')
        : (t('settings.externalBaPassNew')  || 'Basic-auth password (required on first enable)');
    }
    toggleExternalFields();
    // BUG-141: prefill the stub editor with the current stub HTML (best-effort).
    loadPanelStub().catch(() => {});

    // Доработка 2: gate the cascade/restart buttons whenever the settings page
    // is opened (the user may land here before visiting the keys page).
    applyFoolproofGates();
    renderTotpStatus(cfg.totpEnabled === true);
  } catch {}
}

function renderMaintenance(enabled) {
  state.config.maintenanceMode = enabled;
  const banner = el('maintenance-banner');
  if (banner) banner.classList.toggle('hidden', !enabled);
  const status = el('maintenance-status');
  if (status) {
    status.textContent = t(enabled ? 'settings.maintenanceEnabled' : 'settings.maintenanceDisabled');
    status.className = `msg-inline ${enabled ? 'warning' : 'success'}`;
  }
  const button = el('maintenance-toggle');
  if (button) button.textContent = t(enabled ? 'settings.maintenanceDisable' : 'settings.maintenanceEnable');
}

async function toggleMaintenance() {
  const password = el('maintenance-password')?.value || '';
  if (!password) return toast(t('settings.currentPassword'), 'error');
  try {
    const result = await api('POST', '/api/maintenance', {
      enabled: state.config.maintenanceMode !== true, password,
    });
    if (el('maintenance-password')) el('maintenance-password').value = '';
    renderMaintenance(result.enabled === true);
    toast(t(result.enabled ? 'settings.maintenanceEnabled' : 'settings.maintenanceDisabled'), 'success');
  } catch (error) { toast(error.message, 'error'); }
}

// ── v1.4.0: external panel access UI ──────────────────────────────────────────
function toggleExternalFields() {
  const on = el('s-expose-enabled') && el('s-expose-enabled').checked;
  const box = el('external-fields');
  if (box) box.style.opacity = on ? '1' : '0.5';
  ['s-panel-domain', 's-web-base-path', 's-panel-basic-auth'].forEach(id => {
    const e = el(id); if (e) e.disabled = !on;
  });
  const basicAuthOn = el('s-panel-basic-auth')?.checked !== false;
  ['s-ba-user', 's-ba-pass'].forEach(id => {
    const e = el(id); if (e) e.disabled = !on || !basicAuthOn;
  });
}

async function generateWebBasePath() {
  try {
    const r = await api('GET', '/api/panel/webbasepath/generate');
    if (el('s-web-base-path')) el('s-web-base-path').value = r.webBasePath || '';
    toast(t('settings.externalGenerated') || 'New webBasePath generated — click Apply to save', 'info');
  } catch (err) { toast(err.message, 'error'); }
}

async function saveExternalAccess() {
  const enabled = !!(el('s-expose-enabled') && el('s-expose-enabled').checked);
  const body = { enabled };
  if (enabled) {
    body.basicAuthEnabled = el('s-panel-basic-auth')?.checked !== false;
    body.panelDomain   = (el('s-panel-domain') ? el('s-panel-domain').value : '').trim();
    body.webBasePath   = (el('s-web-base-path') ? el('s-web-base-path').value : '').trim();
    const pass = el('s-ba-pass') ? el('s-ba-pass').value : '';
    if (body.basicAuthEnabled) {
      body.basicAuthUser = (el('s-ba-user') ? el('s-ba-user').value : '').trim();
      if (pass) body.basicAuthPass = pass;
    }
    if (!body.panelDomain) return showMsg('external-access-msg', t('settings.externalNeedDomain') || 'Panel subdomain is required', false);
    // BUG-144: on first enable (no stored hash) a password is mandatory.
    if (body.basicAuthEnabled && !state.panelBasicAuthSet && !pass)
      return showMsg('external-access-msg', t('settings.externalBaPassNew') || 'Basic-auth password is required on first enable', false);
  } else {
    if (!confirm(t('settings.externalDisableConfirm') || 'Disable external access? The panel will be reachable only via SSH tunnel.')) return;
  }
  const btn = document.querySelector('[data-action="save-external-access"]');
  if (btn) btn.disabled = true;
  try {
    const res = await api('POST', '/api/panel/external-access', body);
    if (res.exposePanel && res.url) {
      showMsg('external-access-msg', t('settings.externalApplied') || 'External access applied ✓', true);
      const urlEl = el('external-access-url');
      if (urlEl) {
        urlEl.classList.remove('hidden');
        urlEl.innerHTML = `<strong>URL:</strong> <a href="${esc(res.url)}" target="_blank" rel="noopener">${esc(res.url)}</a>`
          + (res.webBasePathChanged ? `<br><span style="color:var(--yellow)">⚠ ${esc(res.warning || 'webBasePath changed — open the new URL; the old path now shows the stub.')}</span>` : '');
      }
      if (el('s-ba-pass')) el('s-ba-pass').value = '';
      toast(t('settings.externalApplied') || 'External access applied', 'success');
    } else {
      showMsg('external-access-msg', t('settings.externalDisabled') || 'External access disabled (SSH-only) ✓', true);
      const urlEl = el('external-access-url'); if (urlEl) urlEl.classList.add('hidden');
      toast(t('settings.externalDisabled') || 'External access disabled', 'info');
    }
    state.config = await api('GET', '/api/config');
  } catch (err) {
    showMsg('external-access-msg', err.message || 'Failed to apply', false);
    toast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// BUG-141: load the current panel-stub HTML into the editor.
async function loadPanelStub() {
  try {
    const r = await api('GET', '/api/panel/stub');
    if (el('s-panel-stub')) el('s-panel-stub').value = r.html || '';
    showMsg('panel-stub-msg', (t('settings.externalStubLoaded') || 'Loaded current stub') + (r.path ? ` (${esc(r.path)})` : ''), true);
  } catch (err) { showMsg('panel-stub-msg', err.message, false); }
}

// BUG-141: save custom panel-stub HTML (atomic write server-side, no restart).
async function savePanelStub() {
  let html = el('s-panel-stub') ? el('s-panel-stub').value : '';
  // Strip a stray leading "Copy" clipboard artifact before sending.
  html = html.replace(/^\uFEFF/, '').replace(/^Copy(?=\s*<)/, '');
  if (!html.trim()) return showMsg('panel-stub-msg', t('settings.externalStubEmpty') || 'Stub HTML must not be empty', false);
  const btn = document.querySelector('[data-action="save-panel-stub"]');
  if (btn) btn.disabled = true;
  try {
    const r = await api('POST', '/api/panel/stub', { html });
    showMsg('panel-stub-msg', (t('settings.externalStubSaved') || 'Stub saved ✓') + ` (${r.bytes} B)`, true);
    toast(t('settings.externalStubSaved') || 'Stub saved', 'success');
  } catch (err) {
    showMsg('panel-stub-msg', err.message, false);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ── v1.6.0: Backup export / import ───────────────────────────────────────────
// Export: encrypt the full backup server-side after explicit administrator
// re-authentication. The encryption passphrase is never retained by the panel.
async function backupExport() {
  const btn = document.querySelector('[data-action="backup-export"]');
  const adminPassword = el('backup-admin-password')?.value || '';
  const passphrase = el('backup-passphrase')?.value || '';
  const confirmation = el('backup-passphrase-confirm')?.value || '';
  if (!adminPassword) {
    toast(t('settings.backupAdminPasswordRequired') || 'Enter the current administrator password', 'error');
    return;
  }
  if (passphrase.length < 12) {
    toast(t('settings.backupPassphraseShort') || 'Backup passphrase must contain at least 12 characters', 'error');
    return;
  }
  if (confirmation !== passphrase) {
    toast(t('settings.backupPassphraseMismatch') || 'Backup passphrases do not match', 'error');
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await fetch(apiUrl('/api/backup/export/encrypted'), {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrfToken },
      body: JSON.stringify({ adminPassword, passphrase }),
    });
    if (res.status === 401) { redirectToLogin(); return; }
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(error.error || res.statusText);
    }
    const blob = await res.blob();
    const cd   = res.headers.get('Content-Disposition') || '';
    const fn   = cd.match(/filename="(.+)"/)?.[1] || 'vertaflux-backup.enc.json';
    downloadBlob(blob, fn);
    toast(t('settings.backupExported') || 'Backup downloaded', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
    for (const id of ['backup-admin-password', 'backup-passphrase', 'backup-passphrase-confirm']) {
      if (el(id)) el(id).value = '';
    }
  }
}

// Import: triggered when the hidden file input receives a file. Reads + parses
// the JSON locally, previews a summary, then asks for the domain mode + a final
// confirm before POSTing to the server (which restores + rebuilds + restarts).
let backupRestore;

async function backupImportFile(file) {
  if (!file || backupRestore?.busy) return;
  const selection = {};
  backupRestore = selection;
  el('backup-restore-controls').classList.add('hidden');
  el('backup-import-msg').classList.add('hidden');
  el('backup-unlock-passphrase').value = '';
  el('backup-file-input').value = '';
  try {
    const backup = JSON.parse(await file.text());
    if (backupRestore !== selection) return;
    if (!backup || !['vertaflux-backup', 'vertaflux-backup-encrypted',
      'rixxx-panel-backup', 'rixxx-panel-backup-encrypted'].includes(backup.format))
      throw new Error(t('settings.backupBadFile'));
    selection.backup = backup;
    selection.encrypted = backup.format.endsWith('-encrypted');
    el('backup-selected-file').textContent = file.name;
    el('backup-unlock-group').classList.toggle('hidden', !selection.encrypted);
    el('backup-restore-controls').classList.remove('hidden');
    renderBackupRestorePreview();
    if (selection.encrypted) el('backup-unlock-passphrase').focus();
    else await previewBackupRestore();
  } catch {
    if (backupRestore !== selection) return;
    backupRestore = null;
    showMsg('backup-import-msg', t('settings.backupBadFile'), false);
  }
}

function renderBackupRestorePreview() {
  const preview = backupRestore?.preview;
  const mode = el('backup-restore-mode');
  el('backup-restore-preview').textContent = preview ? t('settings.backupRestoreSummary', {
    count: preview.users,
    domain: preview.domain || '—',
    mode: mode.selectedOptions[0].textContent,
  }) : '';
  document.querySelector('[data-action="backup-restore-commit"]').classList.toggle('hidden', !preview);
}

function setBackupRestoreBusy(selection, busy) {
  selection.busy = busy;
  for (const selector of ['[data-action="backup-import-pick"]', '[data-action="backup-restore-preview"]',
    '[data-action="backup-restore-commit"]', '#backup-unlock-passphrase', '#backup-restore-mode'])
    document.querySelector(selector).disabled = busy;
}

async function previewBackupRestore() {
  const selection = backupRestore;
  if (!selection?.backup || selection.busy) return;
  selection.preview = null;
  renderBackupRestorePreview();
  const passphrase = selection.encrypted ? el('backup-unlock-passphrase').value : undefined;
  if (selection.encrypted && !passphrase)
    return showMsg('backup-import-msg', t('settings.backupUnlockRequired'), false);

  setBackupRestoreBusy(selection, true);
  try {
    selection.preview = await api('POST', '/api/backup/inspect', { backup: selection.backup, passphrase }, { silent: true });
    el('backup-import-msg').classList.add('hidden');
    renderBackupRestorePreview();
  } catch (error) {
    el('backup-unlock-passphrase').value = '';
    showMsg('backup-import-msg', error.message, false);
  } finally { setBackupRestoreBusy(selection, false); }
}

async function restoreSelectedBackup() {
  const selection = backupRestore;
  if (!selection?.preview || selection.busy) return;
  const domainMode = el('backup-restore-mode').value;
  const warning = domainMode === 'move' ? '\n\n' + t('settings.backupMoveLocalOnly') : '';
  if (!confirm(el('backup-restore-preview').textContent + warning + '\n\n' + t('settings.backupImportConfirm'))) return;

  const passphrase = selection.encrypted ? el('backup-unlock-passphrase').value : undefined;
  setBackupRestoreBusy(selection, true);
  showMsg('backup-import-msg', t('settings.backupImporting'), true);
  try {
    const r = await api('POST', '/api/backup/import', { backup: selection.backup, domainMode, passphrase }, { silent: true });
    const message = domainMode === 'move' ? t('settings.backupMoveComplete', { ip: r.serverIp }) :
      t('settings.backupRestored', { count: r.restoredUsers });
    showMsg('backup-import-msg', r.servicesReloaded ? message : `${message} ${t('settings.backupCheckServices')}`, true);
    el('backup-restore-controls').classList.add('hidden');
    backupRestore = null;
    setTimeout(() => location.reload(), 1500);
  } catch (error) {
    showMsg('backup-import-msg', error.message, false);
  } finally {
    setBackupRestoreBusy(selection, false);
    el('backup-unlock-passphrase').value = '';
    selection.preview = null;
    renderBackupRestorePreview();
  }
}

async function changeNaivePort() {
  const port = parseInt(el('s-naive-port').value, 10);
  if (!port || port < 1 || port > 65535) {
    showMsg('naive-port-msg', t('settings.invalidPort'), false); return;
  }
  const btn = document.querySelector('[data-action="change-naive-port"]');
  setBtnBusy(btn, true);
  try {
    const res = await api('POST', '/api/settings/naive-port', { port });
    showMsg('naive-port-msg', res.message || 'Порт обновлён', true);
    state.config.naivePort = port;
    toast(t('toast.naivePortUpdated') || `Порт NaiveProxy → ${port}`, 'info');
  } catch (err) {
    showMsg('naive-port-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

function renderCaddyTuning(value = {}) {
  const v = { profile: 'balanced', dialTimeout: 30, maxIdleConns: 100,
    maxIdleConnsPerHost: 4, ...value };
  if (el('s-caddy-profile')) el('s-caddy-profile').value = v.profile;
  if (el('s-caddy-dial-timeout')) el('s-caddy-dial-timeout').value = v.dialTimeout;
  if (el('s-caddy-max-idle')) el('s-caddy-max-idle').value = v.maxIdleConns;
  if (el('s-caddy-max-idle-host')) el('s-caddy-max-idle-host').value = v.maxIdleConnsPerHost;
}

function readCaddyTuning() {
  return { profile: el('s-caddy-profile')?.value,
    dialTimeout: Number(el('s-caddy-dial-timeout')?.value),
    maxIdleConns: Number(el('s-caddy-max-idle')?.value),
    maxIdleConnsPerHost: Number(el('s-caddy-max-idle-host')?.value) };
}

async function confirmTuningApply(component, settings, serviceName) {
  const preview = await api('POST', '/api/settings/tuning/preview', { component, settings });
  const lines = (preview.diff || []).map(item =>
    `${item.key}: ${JSON.stringify(item.before)} → ${JSON.stringify(item.after)}`);
  return confirm(`${serviceName}\n\n${lines.length ? lines.join('\n') : 'Изменений значений нет.'}\n\nПроверить и применить?`);
}

async function loadTuningHistory() {
  const box = el('tuning-history');
  if (!box) return;
  try {
    const result = await api('GET', '/api/settings/tuning/history?limit=30');
    const names = { xray: 'Xray/VLESS', hy2: 'Hysteria2', mieru: 'Mieru', naive: 'NaiveProxy/Caddy' };
    box.textContent = (result.history || []).map(row => {
      const changes = (row.diff || []).map(x => `${x.key}: ${JSON.stringify(x.before)} → ${JSON.stringify(x.after)}`).join('; ');
      return `${new Date(row.ts).toLocaleString()} · ${names[row.component] || row.component} · ${row.event}\n${changes || 'без изменения значений'}`;
    }).join('\n\n') || 'История пока пуста.';
  } catch (error) { box.textContent = error.message; }
}

async function analyzeCaddyTuning() {
  const btn = el('btn-analyze-caddy-tuning'); setBtnBusy(btn, true);
  try {
    const result = await api('GET', '/api/settings/naive/tuning/recommendation');
    renderCaddyTuning(result.settings);
    const report = el('caddy-tuning-report');
    if (report) { report.textContent = (result.reasons || []).map(x => `• ${x}`).join('\n'); report.classList.remove('hidden'); }
    showMsg('caddy-tuning-msg', t('settings.tuningMeasured'), true);
  } catch (error) { showMsg('caddy-tuning-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

async function applyCaddyTuning() {
  const settings = readCaddyTuning();
  try { if (!await confirmTuningApply('naive', settings, 'NaiveProxy / Caddy')) return; }
  catch (error) { return showMsg('caddy-tuning-msg', error.message, false); }
  const btn = el('btn-apply-caddy-tuning'); setBtnBusy(btn, true);
  try {
    const result = await api('POST', '/api/settings/naive/tuning', settings);
    renderCaddyTuning(result.tuning);
    showMsg('caddy-tuning-msg', t('settings.tuningApplied'), true);
  } catch (error) { showMsg('caddy-tuning-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

// v1.8.7: save the optional subscription base URL. Empty clears it (sub-links
// then use the panel domain). On change the server rebuilds the Caddyfile so
// Caddy provisions the sub-domain TLS cert + reverse_proxies /sub/* to the panel.
function syncSubscriptionTlsForm() {
  const vpnContact = el('s-vpn-tls-mode').value === 'public';
  el('s-vpn-tls-email-group').classList.toggle('hidden', !vpnContact);
  el('s-vpn-tls-email').disabled = !vpnContact;
  const sub = el('s-sub-base-url').value.trim().toLowerCase().replace(/^https:\/\//, '').replace(/(?::443)?\/*$/, '');
  const main = el('s-vpn-domain').value.trim().toLowerCase().replace(/\.$/, '');
  const mode = el('s-sub-tls-mode');
  mode.disabled = !sub || sub.replace(/\.$/, '') === main;
  const showContact = !mode.disabled && mode.value === 'public';
  el('s-sub-tls-email-group').classList.toggle('hidden', !showContact);
  el('s-sub-tls-email').disabled = !showContact;
}

function renderSubscriptionTlsForm(config) {
  el('s-vpn-tls-mode').value = config.vpnTlsMode || 'inherit';
  el('s-vpn-tls-email').value = config.vpnTlsEmail || '';
  el('s-sub-tls-mode').value = config.subTlsMode || 'inherit';
  el('s-sub-tls-email').value = config.subTlsEmail || '';
  syncSubscriptionTlsForm();
}

async function saveSubBaseUrl() {
  const raw = (el('s-sub-base-url').value || '').trim();
  const domain = el('s-vpn-domain').value.trim();
  const adminEmail = el('s-acme-email').value.trim();
  const subChanged = raw !== (state.config?.subBaseUrl || '');
  const domainChanged = domain !== (state.config?.domain || '');
  const modeControl = el('s-sub-tls-mode');
  const emailControl = el('s-sub-tls-email');
  const vpnMode = el('s-vpn-tls-mode').value;
  const body = { subBaseUrl: raw, domain, vpnTlsMode: vpnMode };
  if (adminEmail) body.adminEmail = adminEmail;
  if (vpnMode === 'public') {
    const email = el('s-vpn-tls-email');
    if (!email.value.trim() || !email.validity.valid)
      return showMsg('sub-base-url-msg', t('settings.vpnTlsInvalidEmail'), false);
    body.vpnTlsEmail = email.value.trim();
  }
  if (!modeControl.disabled) {
    body.subTlsMode = modeControl.value;
    if (modeControl.value === 'public') {
      if (!emailControl.value.trim() || !emailControl.validity.valid)
        return showMsg('sub-base-url-msg', t('settings.subTlsInvalidEmail'), false);
      body.subTlsEmail = emailControl.value.trim();
    }
  }
  const tlsChanged = ['vpnTlsMode', 'subTlsMode', 'vpnTlsEmail', 'subTlsEmail', 'adminEmail']
    .some(field => Object.hasOwn(body, field) && body[field] !==
      (state.config?.[field] ?? (field.endsWith('Mode') ? 'inherit' : '')));
  if (subChanged || domainChanged || tlsChanged) {
    const warnings = [
      t('settings.domainReloadWarning'),
      subChanged && t('settings.subDomainChangeConfirm'),
      domainChanged && state.config?.stack?.hy2 && t('settings.hy2DomainRestartConfirm'),
    ].filter(Boolean);
    if (!confirm([...warnings, t('settings.confirmDomainSave')].join('\n\n'))) return;
  }
  const btn = document.querySelector('[data-action="save-sub-base-url"]');
  setBtnBusy(btn, true);
  try {
    await api('POST', '/api/config', body, { silent: true });
    const config = await api('GET', '/api/config');
    state.config = config;
    el('s-vpn-domain').value = config.domain || '';
    el('s-acme-email').value = config.adminEmail === 'internal' ? '' : (config.adminEmail || '');
    el('s-sub-base-url').value = config.subBaseUrl || '';
    renderSubscriptionTlsForm(config);
    el('s-certificates').textContent = '';
    showMsg('sub-base-url-msg', t('settings.subDomainSaved') || 'Sub-домен сохранён', true);
    toast(t('settings.subDomainSaved') || 'Sub-домен сохранён', 'success');
  } catch (err) {
    const message = err.code === 'HY2_TLS_DOMAIN_UNVERIFIED'
      ? t('settings.hy2DomainBlocked') + ' ' + t('diagnostics.hy2Tls_' + err.tlsState)
      : err.message;
    showMsg('sub-base-url-msg', message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

// v1.9.3: change the fake (masquerade) site straight from the panel. Empty
// clears it → the server falls back to the built-in default fake site. A
// non-empty value must be a full http(s):// URL (the server reverse-proxies
// it). On change the server rebuilds the Caddyfile + reloads Caddy, so the new
// camouflage is live without touching the box over SSH.
async function saveFakeSiteUrl() {
  const raw = (el('s-fake-site-url').value || '').trim();
  // Light client-side validation: allow empty, else must be a full http(s) URL.
  if (raw && !/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(raw)) {
    showMsg('fake-site-url-msg', t('settings.fakeSiteInvalid') || 'Введите полный https:// URL или оставьте пустым', false);
    return;
  }
  const btn = document.querySelector('[data-action="save-fake-site-url"]');
  setBtnBusy(btn, true);
  try {
    const res = await api('POST', '/api/config', { fakeSiteUrl: raw });
    state.config = { ...state.config, fakeSiteUrl: raw };
    showMsg('fake-site-url-msg', t('settings.fakeSiteSaved') || 'Фейк-сайт сохранён', true);
    toast(t('settings.fakeSiteSaved') || 'Фейк-сайт сохранён', 'success');
    void res;
  } catch (err) {
    showMsg('fake-site-url-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

// v1.9.4: save the per-server display flag/prefix. Purely cosmetic — applied
// live by the sub builders, no service restart. Empty clears it. Clients pick
// up the new label the next time they refresh their subscription.
async function saveServerFlag() {
  const raw = (el('s-server-flag').value || '').trim().slice(0, 32);
  const btn = document.querySelector('[data-action="save-server-flag"]');
  setBtnBusy(btn, true);
  try {
    await api('POST', '/api/config', { serverFlag: raw });
    state.config = { ...state.config, serverFlag: raw };
    showMsg('server-flag-msg', t('settings.serverFlagSaved') || 'Флаг сохранён', true);
    toast(t('settings.serverFlagSaved') || 'Флаг сохранён', 'success');
  } catch (err) {
    showMsg('server-flag-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

// ══════════════════════════════════════════════════════════════
// FEDERATION (v1.9.5) — multi-panel link
// ══════════════════════════════════════════════════════════════

// Load the federation page: this server's node-token state + the peer node list.
// GET /api/config never returns raw tokens (only *Set booleans), so the token
// input starts blank and shows a hint whether a token is already configured.
async function loadFederation() {
  try {
    const cfg = await api('GET', '/api/config');
    state.config = cfg;
    const tokenEl = el('s-federation-token');
    if (tokenEl) {
      tokenEl.value = '';
      tokenEl.placeholder = cfg.federationTokenSet
        ? (t('federation.tokenSetPh') || '•••••••• (token is set — leave blank to keep)')
        : (t('federation.nodeTokenPlaceholder') || 'not set');
    }
    const hint = el('federation-token-hint');
    if (hint) {
      hint.textContent = cfg.federationTokenSet
        ? (t('federation.nodeTokenHintSet') || 'A token is set. Generate + Save to replace it (old peers stop working).')
        : (t('federation.nodeTokenHintUnset') || 'No token yet. Generate one and give it to your main panel.');
    }
    renderFederationNodes(Array.isArray(cfg.federationNodes) ? cfg.federationNodes : []);
  } catch (err) {
    showMsg('federation-nodes-msg', err.message, false);
  }
}

// Render the peer-node list (each row: name, url, tokenSet badge, enable toggle,
// remove). Tokens are never shown — GET only reports `tokenSet`.
function renderFederationNodes(nodes) {
  const box = el('federation-nodes-list');
  if (!box) return;
  if (!nodes.length) {
    box.innerHTML = `<p class="hint" data-i18n="federation.noNodes">${t('federation.noNodes') || 'No peer servers yet.'}</p>`;
    return;
  }
  box.innerHTML = nodes.map(n => {
    const enabled = n.enabled !== false;
    const tokenBadge = n.tokenSet
      ? `<span class="badge badge-blue">${t('federation.tokenOk') || 'token ✓'}</span>`
      : `<span class="badge badge-red">${t('federation.tokenMissing') || 'no token'}</span>`;
    const stateBadge = enabled
      ? `<span class="badge badge-blue">${t('federation.enabled') || 'enabled'}</span>`
      : `<span class="badge badge-gray">${t('federation.disabled') || 'disabled'}</span>`;
    const toggleLbl = enabled
      ? (t('federation.disable') || 'Disable')
      : (t('federation.enable')  || 'Enable');
    return `<div class="fed-node-row" style="display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--border);flex-wrap:wrap">
      <div style="flex:1;min-width:160px">
        <div><strong>${esc(n.name || '—')}</strong> ${stateBadge} ${tokenBadge}</div>
        <div class="hint" style="word-break:break-all">${esc(n.url || '')}</div>
      </div>
      <button class="btn btn-xs btn-secondary" data-action="toggle-federation-node" data-node-id="${esc(n.id)}">${toggleLbl}</button>
      <button class="btn btn-xs btn-danger" data-action="remove-federation-node" data-node-id="${esc(n.id)}">${t('federation.remove') || 'Remove'}</button>
    </div>`;
  }).join('');
}

// Fill the node-token input with a freshly generated token (not yet persisted).
async function genFederationToken() {
  const btn = document.querySelector('[data-action="gen-federation-token"]');
  setBtnBusy(btn, true);
  try {
    const res = await api('GET', '/api/federation/token/generate');
    const inp = el('s-federation-token');
    if (inp && res.federationToken) inp.value = res.federationToken;
    showMsg('federation-token-msg', t('federation.tokenGenerated') || 'Token generated — click Save to apply.', true);
  } catch (err) {
    showMsg('federation-token-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

// Copy the node-token input to clipboard (whatever is currently shown/typed).
async function copyFederationToken() {
  const inp = el('s-federation-token');
  const val = (inp && inp.value || '').trim();
  if (!val) {
    showMsg('federation-token-msg', t('federation.nothingToCopy') || 'Nothing to copy — generate a token first.', false);
    return;
  }
  const copied = await copyWithFeedback(val, 'federation.copied');
  if (!copied) { inp.type = 'text'; inp.select(); }
}

// Persist the node token. Empty input = keep the existing token (so re-saving
// the page never wipes it accidentally — matches the placeholder hint).
async function saveFederationToken() {
  const raw = (el('s-federation-token').value || '').trim();
  const btn = document.querySelector('[data-action="save-federation-token"]');
  if (!raw) {
    showMsg('federation-token-msg', t('federation.tokenKept') || 'No change — existing token kept.', true);
    return;
  }
  setBtnBusy(btn, true);
  try {
    await api('POST', '/api/config', { federationToken: raw });
    await loadFederation();
    showMsg('federation-token-msg', t('federation.tokenSaved') || 'Node token saved.', true);
    toast(t('federation.tokenSaved') || 'Node token saved.', 'success');
  } catch (err) {
    showMsg('federation-token-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

// Add a peer node. We re-send the WHOLE list (existing nodes with blank tokens,
// which the backend preserves by id) plus the new one, then reload.
async function addFederationNode() {
  const name  = (el('fed-new-name').value  || '').trim();
  const url   = (el('fed-new-url').value   || '').trim();
  const token = (el('fed-new-token').value || '').trim();
  if (!/^https?:\/\/.+/i.test(url)) {
    showMsg('federation-nodes-msg', t('federation.badUrl') || 'Enter a valid http(s):// URL.', false);
    return;
  }
  if (!token) {
    showMsg('federation-nodes-msg', t('federation.needToken') || "Enter that panel's node token.", false);
    return;
  }
  const btn = document.querySelector('[data-action="add-federation-node"]');
  setBtnBusy(btn, true);
  try {
    const existing = (state.config.federationNodes || []).map(n => ({
      id: n.id, name: n.name, url: n.url, enabled: n.enabled !== false, token: '' // '' = keep
    }));
    existing.push({ name, url, token, enabled: true });
    await api('POST', '/api/config', { federationNodes: existing });
    el('fed-new-name').value = '';
    el('fed-new-url').value = '';
    el('fed-new-token').value = '';
    await loadFederation();
    showMsg('federation-nodes-msg', t('federation.nodeAdded') || 'Peer server added.', true);
    toast(t('federation.nodeAdded') || 'Peer server added.', 'success');
  } catch (err) {
    showMsg('federation-nodes-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

// v1.10.2: probe each peer node and show a per-node diagnostic (DNS / TLS /
// token / not-updated) so a "fetch failed" during «Довыпуск» is actionable.
// Read-only: the backend just POSTs a probe to each node's /fetch — nothing is
// created or changed.
async function testFederationNodes() {
  const btn = document.querySelector('[data-action="test-federation-nodes"]');
  const box = el('federation-test-results');
  setBtnBusy(btn, true);
  if (box) box.innerHTML = `<div class="msg-inline">${t('federation.testConnsRunning') || 'Testing…'}</div>`;
  try {
    const res     = await api('POST', '/api/federation/nodes/test');
    const results = Array.isArray(res.results) ? res.results : [];
    if (!results.length) {
      if (box) box.innerHTML = `<div class="msg-inline">${t('federation.noNodes') || 'No peer servers yet.'}</div>`;
      return;
    }
    if (box) {
      box.innerHTML = results.map(r => {
        // v1.10.3: three states — OK (green ✓), probe_resistance (blue ✓ = node
        // is up & hardened, self-test can't fully verify but federation works),
        // and error (red ✗).
        const good  = r.ok === true;
        const probe = r.probeResistance === true;
        const color = probe ? 'var(--info, #2563eb)'
                    : good  ? 'var(--ok, #16a34a)'
                            : 'var(--danger, #dc2626)';
        const icon  = good ? '✓' : '✗';
        const label = probe
          ? (t('federation.testProbeResistance') || 'node reachable — probe_resistance active (this is normal for a NaiveProxy node; real federation still works)')
          : good
          ? (t('federation.testOk') || 'reachable, token OK')
          : (r.error || 'error');
        const dis   = r.enabled === false ? ` <span class="badge badge-gray">${t('federation.disabled') || 'disabled'}</span>` : '';
        return `<div style="display:flex;gap:8px;align-items:flex-start;padding:4px 0;border-bottom:1px solid var(--border)">
          <span style="color:${color};font-weight:700">${icon}</span>
          <div><strong>${esc(r.name || r.url || '')}</strong>${dis}
            <div style="color:var(--muted);font-size:12px;word-break:break-all">${esc(r.url || '')}</div>
            <div style="color:${color};font-size:13px">${esc(label)}</div>
          </div>
        </div>`;
      }).join('');
    }
  } catch (err) {
    if (box) box.innerHTML = `<div class="msg-inline msg-error">${esc(err.message)}</div>`;
    toast(err.message, 'error');
  } finally {
    setBtnBusy(btn, false);
  }
}

// Enable/disable a peer node in place (token preserved by id on the backend).
async function toggleFederationNode(id) {
  try {
    const nodes = (state.config.federationNodes || []).map(n => ({
      id: n.id, name: n.name, url: n.url, token: '',
      enabled: n.id === id ? !(n.enabled !== false) : (n.enabled !== false)
    }));
    await api('POST', '/api/config', { federationNodes: nodes });
    await loadFederation();
  } catch (err) {
    showMsg('federation-nodes-msg', err.message, false);
  }
}

// Remove a peer node (with confirmation).
async function removeFederationNode(id) {
  if (!confirm(t('federation.confirmRemove') || 'Remove this peer server?')) return;
  try {
    const nodes = (state.config.federationNodes || [])
      .filter(n => n.id !== id)
      .map(n => ({ id: n.id, name: n.name, url: n.url, token: '', enabled: n.enabled !== false }));
    await api('POST', '/api/config', { federationNodes: nodes });
    await loadFederation();
    toast(t('federation.nodeRemoved') || 'Peer server removed.', 'info');
  } catch (err) {
    showMsg('federation-nodes-msg', err.message, false);
  }
}

function describeMieruBindings(cfg) {
  if (cfg?.mieruPortBindings) return cfg.mieruPortBindings.map(item => `${item.protocol} ${item.portRange ?? item.port}`).join(', ');
  return `${cfg?.mieruPortStart || 2012}–${cfg?.mieruPortEnd || 2022}`;
}

function renderMieruPortSettings(cfg) {
  const exact = el('s-mieru-exact');
  const simple = el('s-mieru-simple');
  const advanced = el('s-mieru-bindings');
  exact.checked = Array.isArray(cfg.mieruPortBindings);
  el('s-udp-enabled').checked = exact.checked
    ? cfg.mieruPortBindings.some(item => item.protocol === 'UDP')
    : cfg.udpEnabled === true;
  el('s-mieru-start').value = cfg.mieruPortStart || 2012;
  el('s-mieru-end').value = cfg.mieruPortEnd || 2022;
  const range = `${cfg.mieruPortStart || 2012}-${cfg.mieruPortEnd || 2022}`;
  for (const protocol of ['TCP', 'UDP']) {
    el(`s-mieru-${protocol.toLowerCase()}`).value = exact.checked
      ? cfg.mieruPortBindings.filter(item => item.protocol === protocol).map(item => item.portRange ?? item.port).join('\n')
      : (protocol === 'TCP' || cfg.udpEnabled) ? range : '';
  }
  exact.onchange = () => {
    simple.classList.toggle('hidden', exact.checked);
    advanced.classList.toggle('hidden', !exact.checked);
    el('s-udp-enabled').disabled = exact.checked;
    el('s-mieru-transport').disabled = exact.checked;
  };
  exact.onchange();
}

async function changeMieruPorts() {
  const data = el('s-mieru-exact').checked ? { bindings: ['TCP', 'UDP'].flatMap(protocol =>
    el(`s-mieru-${protocol.toLowerCase()}`).value.split(/[\r\n,]+/).map(entry => entry.trim()).filter(Boolean)
      .map(entry => /^\d+$/.test(entry) ? { protocol, port: Number(entry) } : { protocol, portRange: entry })) } :
    { portStart: Number(el('s-mieru-start').value), portEnd: Number(el('s-mieru-end').value),
      useRange: true, udpEnabled: el('s-udp-enabled').checked };
  const btn = document.querySelector('[data-action="change-mieru-ports"]');
  setBtnBusy(btn, true);
  try {
    const preview = await api('POST', '/api/settings/mieru-ports', { ...data, preview: true }, { silent: true });
    if (preview.changed && !confirm(`${t('settings.mieruPortConfirm')}\n\n${describeMieruBindings({ mieruPortBindings: preview.bindings })}`)) return;
    await api('POST', '/api/settings/mieru-ports', data, { silent: true });
    state.config = await api('GET', '/api/config');
    renderMieruPortSettings(state.config);
    showMsg('mieru-port-msg', t('toast.mieruPortsUpdated'), true);
  } catch (err) {
    showMsg('mieru-port-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

// ── VLESS REALITY (Xray) ─────────────────────────────────────────────────────
function renderVlessCard(v) {
  const installed = !!v.installed;
  el('vless-not-installed')?.classList.toggle('hidden', installed);
  el('vless-installed')?.classList.toggle('hidden', !installed);
  if (el('s-vless-server-name')) el('s-vless-server-name').value = state.config?.domain || '';
  if (installed) {
    const status = t('monitoring.state.' + (v.state || (v.active ? 'active' : 'unknown')));
    const target = v.serverName || '—';
    if (el('vless-status-txt'))
      el('vless-status-txt').textContent = [v.version || t('settings.xrayVersionUnknown'), status,
        v.port + '/tcp', 'SNI ' + target, t('settings.xrayUsers', { count: v.users ?? 0 }),
        v.applyFailed ? t('monitoring.applyFailed') : ''].filter(Boolean).join(' · ');
    const xhttp = v.xhttp || {};
    state.vlessRealityEnabled = v.realityEnabled !== false;
    state.vlessXhttpEnabled = !!xhttp.enabled;
    const realityButton = el('btn-toggle-vless-reality');
    realityButton.dataset.i18n = state.vlessRealityEnabled ? 'settings.realityPause' : 'settings.realityResume';
    realityButton.textContent = t(realityButton.dataset.i18n);
    if (el('s-vless-xhttp-enabled')) el('s-vless-xhttp-enabled').checked = !!xhttp.enabled;
    if (el('s-vless-xhttp-host')) el('s-vless-xhttp-host').value = xhttp.host || state.config?.domain || '';
    if (el('s-vless-xhttp-port')) el('s-vless-xhttp-port').value = xhttp.port || 10443;
    if (el('s-vless-xhttp-path')) el('s-vless-xhttp-path').value = xhttp.path || '';
    el('named-vless-fields').disabled = v.enabled === false;
    renderNamedVlessProfiles(v.namedProfiles || []);
    const logLevel = el('s-xray-log-level');
    logLevel.value = v.logLevel || 'warning';
    logLevel.dataset.saved = logLevel.value;
    el('btn-save-xray-log-level').disabled = v.enabled === false;
    renderXrayTuning(v.tuning || {});
  }
}

async function saveXrayLogLevel() {
  const select = el('s-xray-log-level');
  const button = el('btn-save-xray-log-level');
  const logLevel = select.value;
  if (logLevel !== select.dataset.saved && !confirm(t('settings.xrayLogConfirm'))) return;
  setBtnBusy(button, true);
  select.disabled = true;
  try {
    const result = await api('POST', '/api/settings/vless/log-level', { logLevel });
    select.value = result.logLevel;
    select.dataset.saved = result.logLevel;
    showMsg('xray-log-msg', t(result.xrayRestarted ? 'settings.xrayRestarted' : 'settings.xrayAlreadyApplied'), true);
  } catch (error) { showMsg('xray-log-msg', error.message, false); }
  finally {
    select.disabled = false;
    setBtnBusy(button, false);
  }
}

function renderXrayTuning(tuning) {
  const values = { profile: 'balanced', tcpKeepAliveIdle: 300, tcpKeepAliveInterval: 0,
    tcpUserTimeout: 10000, tcpCongestion: '', domainStrategy: 'AsIs', sniffing: true,
    tcpFastOpen: false, ...tuning };
  if (el('s-xray-profile')) el('s-xray-profile').value = values.profile;
  if (el('s-xray-congestion')) el('s-xray-congestion').value = values.tcpCongestion;
  if (el('s-xray-keepalive-idle')) el('s-xray-keepalive-idle').value = values.tcpKeepAliveIdle;
  if (el('s-xray-keepalive-interval')) el('s-xray-keepalive-interval').value = values.tcpKeepAliveInterval;
  if (el('s-xray-user-timeout')) el('s-xray-user-timeout').value = values.tcpUserTimeout;
  if (el('s-xray-domain-strategy')) el('s-xray-domain-strategy').value = values.domainStrategy;
  if (el('s-xray-sniffing')) el('s-xray-sniffing').checked = values.sniffing !== false;
  if (el('s-xray-tfo')) el('s-xray-tfo').checked = values.tcpFastOpen === true;
}

function readXrayTuningForm() {
  return {
    profile: el('s-xray-profile')?.value,
    tcpCongestion: el('s-xray-congestion')?.value,
    tcpKeepAliveIdle: Number(el('s-xray-keepalive-idle')?.value),
    tcpKeepAliveInterval: Number(el('s-xray-keepalive-interval')?.value),
    tcpUserTimeout: Number(el('s-xray-user-timeout')?.value),
    domainStrategy: el('s-xray-domain-strategy')?.value,
    sniffing: !!el('s-xray-sniffing')?.checked,
    tcpFastOpen: !!el('s-xray-tfo')?.checked,
  };
}

async function analyzeXrayTuning() {
  const btn = el('btn-analyze-xray-tuning');
  setBtnBusy(btn, true);
  showMsg('xray-tuning-msg', t('settings.tuningMeasuring'), true);
  try {
    const result = await api('GET', '/api/settings/vless/tuning/recommendation');
    renderXrayTuning(result.settings);
    const report = el('xray-tuning-report');
    if (report) {
      const f = result.facts || {};
      report.textContent = [`CPU: ${f.cpuCores} cores · load ${f.cpuLoadPercent}%`,
        `RAM: ${f.memoryMB} MB · route ${f.routeDevice || '—'} MTU ${f.routeMtu || '—'}`,
        `TCP: TFO=${f.tcpFastOpen} · congestion=${(f.congestionControls || []).join(', ') || '—'}`,
        `IPv6 default: ${f.ipv6Default ? 'yes' : 'no'} · established TCP: ${f.establishedTcpConnections}`,
        '', ...(result.reasons || []).map(reason => `• ${reason}`)].join('\n');
      report.classList.remove('hidden');
    }
    showMsg('xray-tuning-msg', t('settings.tuningMeasured'), true);
  } catch (error) { showMsg('xray-tuning-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

async function applyXrayTuning() {
  const settings = readXrayTuningForm();
  try { if (!await confirmTuningApply('xray', settings, 'Xray / VLESS')) return; }
  catch (error) { return showMsg('xray-tuning-msg', error.message, false); }
  const btn = el('btn-apply-xray-tuning');
  setBtnBusy(btn, true);
  showMsg('xray-tuning-msg', t('settings.tuningApplying'), true);
  try {
    const result = await api('POST', '/api/settings/vless/tuning', settings);
    renderXrayTuning(result.tuning);
    showMsg('xray-tuning-msg', t(result.xrayRestarted ? 'settings.xrayRestarted' : 'settings.xrayAlreadyApplied'), true);
  } catch (error) { showMsg('xray-tuning-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

async function installVless() {
  const port = parseInt(el('s-vless-port')?.value, 10);
  const serverName = el('s-vless-server-name')?.value.trim();
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    return showMsg('vless-install-msg', t('settings.invalidVlessPort'), false);
  if (!serverName) return showMsg('vless-install-msg', t('settings.realityNameMissing'), false);
  if (!confirm(t('settings.realityInstallConfirm'))) return;
  const btn = el('btn-install-vless');
  setBtnBusy(btn, true);
  showMsg('vless-install-msg', t('settings.xrayInstalling'), true);
  try {
    await api('POST', '/api/settings/vless/install', { port, serverName });
    const v = await api('GET', '/api/settings/vless');
    state.vlessInstalled = !!v.installed;
    renderVlessCard(v);
    applyVlessGate();
    toast(t('settings.realityInstalled'), 'success');
  } catch (error) { showMsg('vless-install-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

async function rebuildVless() {
  showMsg('vless-rebuild-msg', t('settings.xrayChecking'), true);
  try {
    await api('POST', '/api/settings/vless/rebuild', {});
    const v = await api('GET', '/api/settings/vless');
    renderVlessCard(v);
    showMsg('vless-rebuild-msg', t('settings.xrayConfigurationApplied'), true);
  } catch (error) { showMsg('vless-rebuild-msg', error.message, false); }
}

async function changeVlessTarget() {
  const serverName = state.config?.domain || '';
  if (!serverName) return showMsg('vless-target-msg', t('settings.mainDomainMissing'), false);
  if (!confirm(`Сменить REALITY target на ${serverName}:443? Xray кратко перезапустится; NaiveProxy затронут не будет. Клиентам VLESS понадобятся обновлённые ссылки.`)) return;
  const btn = el('btn-change-vless-target');
  setBtnBusy(btn, true);
  showMsg('vless-target-msg', t('settings.realityApplying'), true);
  try {
    const result = await api('POST', '/api/settings/vless/reality-target', { serverName });
    const v = await api('GET', '/api/settings/vless');
    renderVlessCard(v);
    showMsg('vless-target-msg', `REALITY target: ${result.target}. Ключи сохранены, NaiveProxy не перезапускался.`, true);
  } catch (error) { showMsg('vless-target-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

async function toggleVlessReality() {
  const enabled = state.vlessRealityEnabled === false;
  const message = 'vless-reality-profile-msg';
  if (!enabled && !state.vlessXhttpEnabled) return showMsg(message, t('settings.realityNeedsXhttp'), false);
  if (!confirm(t(enabled ? 'settings.realityResumeConfirm' : 'settings.realityPauseConfirm'))) return;
  const button = el('btn-toggle-vless-reality');
  setBtnBusy(button, true);
  try {
    await api('POST', '/api/settings/vless/reality', { enabled });
    renderVlessCard(await api('GET', '/api/settings/vless'));
    showMsg(message, t(enabled ? 'settings.realityResumed' : 'settings.realityPaused'), true);
  } catch (error) { showMsg(message, error.message, false); }
  finally { setBtnBusy(button, false); }
}

async function saveVlessXhttp() {
  const enabled = !!el('s-vless-xhttp-enabled')?.checked;
  const host = el('s-vless-xhttp-host')?.value.trim();
  const path = el('s-vless-xhttp-path')?.value.trim();
  const port = Number(el('s-vless-xhttp-port')?.value);
  if (!enabled && state.vlessRealityEnabled === false)
    return showMsg('vless-xhttp-msg', t('settings.xhttpNeedsReality'), false);
  if (enabled && (!host || !Number.isInteger(port) || port < 1024 || port > 65535))
    return showMsg('vless-xhttp-msg', t('settings.xhttpInvalid'), false);
  if (!confirm(enabled ? t('settings.xhttpEnableConfirm')
    : t('settings.xhttpDisableConfirm'))) return;
  const btn = el('btn-save-vless-xhttp');
  setBtnBusy(btn, true);
  showMsg('vless-xhttp-msg', t('settings.tuningApplying'), true);
  try {
    const result = await api('POST', '/api/settings/vless/xhttp', { enabled, host, path, port });
    const v = await api('GET', '/api/settings/vless');
    renderVlessCard(v);
    showMsg('vless-xhttp-msg', t(result.enabled ? 'settings.xhttpEnabled' : 'settings.xhttpDisabled'), true);
  } catch (error) { showMsg('vless-xhttp-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

function renderNamedVlessProfiles(profiles, selectedId = el('named-vless-id').value) {
  state.namedVlessProfiles = profiles;
  state.namedVlessOptions = profiles;
  const select = el('named-vless-id');
  select.replaceChildren(new Option(t('settings.namedVlessNew'), ''));
  for (const profile of profiles) {
    const status = t(profile.enabled ? 'monitoring.state.active' : 'monitoring.state.inactive');
    select.add(new Option(`${profile.name} · ${profile.type.toUpperCase()} · ${status}`, profile.id));
  }
  select.value = profiles.some(profile => profile.id === selectedId) ? selectedId : '';
  select.onchange = showNamedVlessProfile;
  el('named-vless-type').onchange = showNamedVlessPath;
  showNamedVlessProfile();
}

function showNamedVlessPath() {
  el('named-vless-path-field').classList.toggle('hidden', el('named-vless-type').value !== 'xhttp');
}

function showNamedVlessProfile() {
  const profile = state.namedVlessProfiles.find(item => item.id === el('named-vless-id').value);
  el('named-vless-name').value = profile?.name || '';
  el('named-vless-type').value = profile?.type || 'reality';
  el('named-vless-type').disabled = !!profile;
  el('named-vless-port').value = profile?.port || '';
  el('named-vless-path').value = profile?.path || '';
  el('named-vless-enabled').checked = profile?.enabled === true;
  el('named-vless-enabled-field').classList.toggle('hidden', !profile);
  el('named-vless-delete').classList.toggle('hidden', !profile);
  showNamedVlessPath();
}

async function changeNamedVlessProfile(remove) {
  const id = el('named-vless-id').value;
  const name = el('named-vless-name').value.trim();
  const type = el('named-vless-type').value;
  const port = el('named-vless-port').valueAsNumber;
  const path = el('named-vless-path').value.trim();
  const enabled = el('named-vless-enabled').checked;
  const profile = state.namedVlessProfiles.find(item => item.id === id);
  if (remove && (!profile || !confirm(t('settings.namedVlessDeleteConfirm', { name: profile.name })))) return;
  if (!remove && (!name || !Number.isInteger(port) || port < 1024 || port > 65535))
    return showMsg('named-vless-msg', t('settings.namedVlessInvalid'), false);
  if (!remove && profile && (profile.enabled !== enabled ||
      (enabled && (profile.port !== port || (type === 'xhttp' && path && profile.path !== path)))) &&
      !confirm(t('settings.namedVlessApplyConfirm'))) return;
  const fields = el('named-vless-fields');
  fields.disabled = true;
  try {
    const result = await api('POST', '/api/settings/vless/profiles', remove
      ? { action: 'delete', id }
      : { action: id ? 'update' : 'create', id, type, name, port, path, enabled });
    const created = result.namedProfiles.find(item => item.name === name.normalize('NFC'));
    renderNamedVlessProfiles(result.namedProfiles, remove ? '' : id || created?.id);
    showMsg('named-vless-msg', t(remove ? 'settings.namedVlessDeleted' : 'settings.namedVlessSaved'), true);
  } catch (error) {
    showMsg('named-vless-msg', error.message, false);
  } finally { fields.disabled = false; }
}

// ── OpenFlux ─────────────────────────────────────────────────────────────────
async function loadOpenFlux() {
  const rows = el('openflux-profiles');
  try {
    const data = await api('GET', '/api/openflux');
    if (el('openflux-version')) el('openflux-version').textContent = t('openflux.pinnedRelease', { version: data.version || '—' });
    el('openflux-not-installed')?.classList.toggle('hidden', !!data.installed);
    el('openflux-installed')?.classList.toggle('hidden', !data.installed);
    const profiles = Array.isArray(data.profiles) ? data.profiles : [];
    if (!rows) return;
    if (!profiles.length) {
      rows.innerHTML = `<tr><td colspan="5">${t(data.installed ? 'openflux.noProfiles' : 'openflux.installFirst')}</td></tr>`;
      return;
    }
    rows.innerHTML = profiles.map(p => {
      const active = p.active === true;
      const stateLabel = active
        ? (p.listening === true ? t('openflux.listening') : t('openflux.portClosed'))
        : (p.enabled ? t('openflux.enabledStopped') : t('openflux.stopped'));
      const healthy = p.healthy === true;
      return `<tr>
        <td><strong>${esc(p.id)}</strong></td><td>${esc(p.host || '—')}</td><td>${Number(p.port)}/tcp</td>
        <td><span class="${healthy ? 'text-success' : (active ? 'text-warning' : '')}">${stateLabel}</span></td>
        <td class="actions-cell">
          <button class="btn btn-xs ${active ? 'btn-warning' : 'btn-success'}" data-action="openflux-action"
            data-id="${esc(p.id)}" data-profile-action="${active ? 'stop' : 'start'}">${t(active ? 'openflux.stop' : 'openflux.start')}</button>
          ${active ? `<button class="btn btn-xs btn-secondary" data-action="openflux-action" data-id="${esc(p.id)}" data-profile-action="restart">${t('openflux.restart')}</button>` : ''}
          <button class="btn btn-xs btn-secondary" data-action="openflux-action" data-id="${esc(p.id)}" data-profile-action="reset">${t('openflux.repair')}</button>
          <button class="btn btn-xs btn-ghost" data-action="openflux-logs" data-id="${esc(p.id)}">${t('openflux.logs')}</button>
          <button class="btn btn-xs btn-secondary" data-action="openflux-bundle" data-id="${esc(p.id)}">${t('openflux.downloadBundle')}</button>
          <button class="btn btn-xs btn-warning" data-action="openflux-rotate" data-id="${esc(p.id)}">${t('openflux.rotate')}</button>
          <button class="btn btn-xs btn-danger" data-action="openflux-remove" data-id="${esc(p.id)}">${t('openflux.remove')}</button>
        </td></tr>`;
    }).join('');
  } catch (error) {
    if (rows) rows.innerHTML = `<tr><td colspan="5">${esc(error.message)}</td></tr>`;
    toast(error.message, 'error');
  }
}

async function installOpenFlux() {
  if (!confirm(t('openflux.installConfirm'))) return;
  const btn = el('btn-openflux-install');
  setBtnBusy(btn, true);
  showMsg('openflux-msg', t('openflux.installing'), true);
  try {
    await api('POST', '/api/openflux/install', {}, { silent: true });
    showMsg('openflux-msg', t('openflux.installed'), true);
    await loadOpenFlux();
  } catch (error) { showMsg('openflux-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

function confirmOpenFluxOperation(title, impact, needsPhrase = false) {
  const dialog = el('openflux-auth-dialog');
  if (dialog.open) return Promise.resolve(null);
  const input = el('openflux-auth-password');
  const phrase = el('openflux-auth-confirm');
  el('openflux-auth-title').textContent = title;
  el('openflux-auth-impact').textContent = impact;
  el('openflux-auth-confirm-group').classList.toggle('hidden', !needsPhrase);
  phrase.disabled = !needsPhrase;
  phrase.required = needsPhrase;
  phrase.value = '';
  input.value = '';
  dialog.returnValue = '';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const confirmed = dialog.returnValue === 'confirm' && input.value &&
        (!needsPhrase || phrase.value === 'UNINSTALL OPENFLUX');
      const result = confirmed ? { password: input.value, confirm: needsPhrase ? phrase.value : undefined } : null;
      input.value = '';
      phrase.value = '';
      resolve(result);
    }, { once: true });
    dialog.showModal();
    (needsPhrase ? phrase : input).focus();
  });
}

async function uninstallOpenFlux() {
  const credentials = await confirmOpenFluxOperation(t('openflux.uninstall'), t('openflux.uninstallImpact'), true);
  if (!credentials) return;
  const btn = el('btn-openflux-uninstall');
  setBtnBusy(btn, true);
  showMsg('openflux-msg', t('openflux.uninstalling'), true);
  try {
    const result = await api('POST', '/api/openflux/uninstall', credentials, { silent: true });
    showMsg('openflux-msg', result.backup ? t('openflux.uninstalledBackup', { path: result.backup }) : t('openflux.uninstalled'), true);
    await loadOpenFlux();
  } catch (error) { showMsg('openflux-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

async function updateOpenFlux() {
  const credentials = await confirmOpenFluxOperation(t('openflux.repairComponent'), t('openflux.repairImpact'));
  if (!credentials) return;
  const btn = el('btn-openflux-update');
  setBtnBusy(btn, true);
  showMsg('openflux-msg', t('openflux.repairing'), true);
  try {
    const result = await api('POST', '/api/openflux/update', credentials, { silent: true });
    showMsg('openflux-msg', t(result.changed ? 'openflux.repaired' : 'openflux.matches'), true);
    await loadOpenFlux();
  } catch (error) { showMsg('openflux-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

async function createOpenFluxProfile() {
  const id = (el('openflux-id')?.value || '').trim();
  const port = Number(el('openflux-port')?.value);
  const host = (el('openflux-host')?.value || '').trim();
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(id))
    return showMsg('openflux-msg', t('openflux.invalidId'), false);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    return showMsg('openflux-msg', t('openflux.invalidPort'), false);
  if (!host) return showMsg('openflux-msg', t('openflux.invalidHost'), false);
  const btn = el('btn-openflux-create');
  setBtnBusy(btn, true);
  try {
    const result = await api('POST', '/api/openflux/profiles', { id, port, host }, { silent: true });
    showMsg('openflux-msg', t('openflux.created', { path: result.clientBundle }), true);
    await loadOpenFlux();
  } catch (error) { showMsg('openflux-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

async function openFluxProfileAction(id, action) {
  if (!['start', 'stop', 'restart', 'reset'].includes(action)) return;
  if (action === 'start' && !confirm(t('openflux.startConfirm', { id }))) return;
  try {
    await api('POST', `/api/openflux/profiles/${encodeURIComponent(id)}/${action}`, {});
    toast(t('openflux.actionDone', { id, action: t('openflux.' + (action === 'reset' ? 'repair' : action)) }), 'success');
    await loadOpenFlux();
  } catch (error) { toast(error.message, 'error'); }
}

async function removeOpenFluxProfile(id) {
  if (!confirm(t('openflux.removeConfirm', { id }))) return;
  try {
    await api('DELETE', `/api/openflux/profiles/${encodeURIComponent(id)}`);
    toast(t('openflux.removed', { id }), 'success');
    await loadOpenFlux();
  } catch (error) { toast(error.message, 'error'); }
}

async function loadOpenFluxLogs(id) {
  if (el('openflux-log-title')) el('openflux-log-title').textContent = `— ${id}`;
  if (el('openflux-logs')) el('openflux-logs').textContent = t('openflux.loading');
  try {
    const result = await api('GET', `/api/openflux/profiles/${encodeURIComponent(id)}/logs?lines=100`);
    if (el('openflux-logs')) el('openflux-logs').textContent = result.logs || t('openflux.emptyLog');
  } catch (error) {
    if (el('openflux-logs')) el('openflux-logs').textContent = error.message;
  }
}

async function downloadOpenFluxBundle(id) {
  const credentials = await confirmOpenFluxOperation(t('openflux.downloadBundle'), t('openflux.bundleImpact', { id }));
  if (!credentials) return;
  try {
    const response = await fetch(apiUrl(`/api/openflux/profiles/${encodeURIComponent(id)}/bundle`), {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        'X-CSRF-Token': state.csrfToken },
      body: JSON.stringify(credentials),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      throw new Error(detail.error || `HTTP ${response.status}`);
    }
    const blob = await response.blob();
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href; link.download = `openflux-${id}-client.tar.gz`;
    document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(href);
    toast(t('openflux.bundleDownloaded', { id }), 'success');
  } catch (error) { toast(error.message, 'error'); }
}

async function rotateOpenFluxKey(id) {
  const credentials = await confirmOpenFluxOperation(t('openflux.rotate'), t('openflux.rotateImpact', { id }));
  if (!credentials) return;
  try {
    await api('POST', `/api/openflux/profiles/${encodeURIComponent(id)}/rotate`, credentials);
    toast(t('openflux.rotated', { id }), 'success');
    await loadOpenFlux();
  } catch (error) { toast(error.message, 'error'); }
}

// ── Hy2 (Hysteria2) ──────────────────────────────────────────────────────────

// Render the Hy2 settings card from GET /api/settings/hy2.
function renderHy2Card(h) {
  const notInstalled = el('hy2-not-installed');
  const installed    = el('hy2-installed');
  const port         = h.port || 443;
  if (h.installed) {
    if (notInstalled) notInstalled.classList.add('hidden');
    if (installed)    installed.classList.remove('hidden');
    el('btn-hy2-live-auth')?.classList.toggle('hidden', h.authMode !== 'userpass');
    el('hy2-live-auth-active')?.classList.toggle('hidden', h.authMode !== 'live');
    const pInput = el('s-hy2-port-installed');
    if (pInput) pInput.value = port;
    const statusTxt = el('hy2-status-txt');
    if (statusTxt) {
      statusTxt.textContent = ` ${t('settings.hy2Port') || 'Порт'}: ${port}/udp · ` +
        (h.active ? (t('dashboard.active') || 'активен') : (t('dashboard.inactive') || 'остановлен')) +
        ` · ${h.hy2UserCount || 0} ${t('settings.hy2Users') || 'польз.'}`;
    }
    renderHy2Tuning(h.tuning || {});
  } else {
    if (notInstalled) notInstalled.classList.remove('hidden');
    if (installed)    installed.classList.add('hidden');
    const pInput = el('s-hy2-port');
    if (pInput) pInput.value = port;
  }
}

async function enableHy2LiveAuth() {
  if (!confirm(t('settings.hy2LiveAuthConfirm'))) return;
  const button = el('btn-hy2-live-auth');
  setBtnBusy(button, true);
  try {
    await api('POST', '/api/settings/hy2/live-auth', {});
    renderHy2Card(await api('GET', '/api/settings/hy2'));
    toast(t('settings.hy2LiveAuthActive'), 'success');
  } catch { /* api reports the reason. */ }
  finally { setBtnBusy(button, false); }
}

function renderHy2Tuning(value = {}) {
  const v = { profile: 'balanced', congestion: 'bbr', maxIdleTimeout: 30,
    udpIdleTimeout: 60, maxIncomingStreams: 1024, disablePathMTUDiscovery: false, ...value };
  for (const [id, key] of [['s-hy2-profile','profile'], ['s-hy2-congestion','congestion'],
    ['s-hy2-quic-idle','maxIdleTimeout'], ['s-hy2-udp-idle','udpIdleTimeout'],
    ['s-hy2-streams','maxIncomingStreams']]) if (el(id)) el(id).value = v[key];
  if (el('s-hy2-disable-pmtud')) el('s-hy2-disable-pmtud').checked = v.disablePathMTUDiscovery === true;
}

function readHy2Tuning() { return { profile: el('s-hy2-profile')?.value,
  congestion: el('s-hy2-congestion')?.value, bbrProfile: 'standard',
  maxIdleTimeout: Number(el('s-hy2-quic-idle')?.value), udpIdleTimeout: Number(el('s-hy2-udp-idle')?.value),
  maxIncomingStreams: Number(el('s-hy2-streams')?.value),
  disablePathMTUDiscovery: !!el('s-hy2-disable-pmtud')?.checked,
  ignoreClientBandwidth: false, bandwidthUp: '0 mbps', bandwidthDown: '0 mbps' }; }

async function analyzeHy2Tuning() {
  const btn = el('btn-analyze-hy2-tuning'); setBtnBusy(btn, true);
  try { const r = await api('GET', '/api/settings/hy2/tuning/recommendation'); renderHy2Tuning(r.settings);
    const report = el('hy2-tuning-report'); if (report) { report.textContent = (r.reasons || []).map(x => `• ${x}`).join('\n'); report.classList.remove('hidden'); }
    showMsg('hy2-tuning-msg', t('settings.tuningMeasured'), true);
  } catch (e) { showMsg('hy2-tuning-msg', e.message, false); } finally { setBtnBusy(btn, false); }
}

async function applyHy2Tuning() {
  const settings = readHy2Tuning();
  try { if (!await confirmTuningApply('hy2', settings, 'Hysteria2')) return; }
  catch (error) { return showMsg('hy2-tuning-msg', error.message, false); }
  const btn = el('btn-apply-hy2-tuning'); setBtnBusy(btn, true);
  try { const r = await api('POST', '/api/settings/hy2/tuning', settings); renderHy2Tuning(r.tuning);
    showMsg('hy2-tuning-msg', t('settings.tuningApplied'), true);
  } catch (e) { showMsg('hy2-tuning-msg', e.message, false); } finally { setBtnBusy(btn, false); }
}

async function installHy2(reinstall) {
  const portEl = reinstall ? el('s-hy2-port-installed') : el('s-hy2-port');
  const port = Number(portEl?.value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    showMsg('hy2-install-msg', t('settings.invalidPort'), false); return;
  }
  const confirmMsg = reinstall
    ? (t('settings.hy2ReinstallConfirm') || 'Переустановить Hysteria2? Сервис будет перезапущен.')
    : (t('settings.hy2InstallConfirm')   || 'Установить Hysteria2 на этот сервер? Может занять до 1–2 минут.');
  if (!confirm(confirmMsg)) return;

  const btn = document.querySelector(reinstall ? '[data-action="reinstall-hy2"]' : '[data-action="install-hy2"]');
  const msgId = reinstall ? 'hy2-port-msg' : 'hy2-install-msg';
  setBtnBusy(btn, true);
  showMsg(msgId, t('settings.hy2Installing') || 'Установка Hy2… (до 2 минут)', true);
  try {
    const res = await api('POST', '/api/settings/hy2/install', { port });
    showMsg(msgId, res.message || 'Hy2 установлен', true);
    toast(t('settings.hy2Installed') || 'Hysteria2 установлен', 'success');
    state.hy2Installed = true;
    // Refresh the card + dashboard so the new service/state appears immediately.
    try { const h = await api('GET', '/api/settings/hy2'); renderHy2Card(h); } catch {}
    if (typeof loadDashboard === 'function') { try { await loadDashboard(); } catch {} }
    // Auto-enroll lit up Hy2 on existing keys — refresh the user list so the
    // Hy2 checkboxes/column reflect it without a manual F5.
    if (res.enrolled) {
      toast((t('settings.hy2Enrolled') || 'Hy2 включён на существующих ключах') + `: ${res.enrolled}`, 'info');
      if (typeof loadUsers === 'function') { try { await loadUsers(); } catch {} }
    }
  } catch (err) {
    showMsg(msgId, err.message, false);
    toast(err.message, 'error');
  } finally {
    setBtnBusy(btn, false);
  }
}

async function changeHy2Port() {
  const port = Number(el('s-hy2-port-installed').value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    showMsg('hy2-port-msg', t('settings.invalidPort'), false); return;
  }
  if (!confirm(t('settings.hy2PortConfirm') || 'Сменить порт Hy2? Сервис будет перезапущен, клиентам нужны новые ссылки.')) return;
  const btn = document.querySelector('[data-action="change-hy2-port"]');
  setBtnBusy(btn, true);
  try {
    const res = await api('POST', '/api/settings/hy2-port', { port });
    showMsg('hy2-port-msg', res.message || `Порт Hy2 → ${port}`, true);
    toast(t('settings.hy2PortUpdated') || `Порт Hy2 → ${port}/udp`, 'info');
    try { const h = await api('GET', '/api/settings/hy2'); renderHy2Card(h); } catch {}
  } catch (err) {
    showMsg('hy2-port-msg', err.message, false);
    toast(err.message, 'error');
  } finally {
    setBtnBusy(btn, false);
  }
}

function renderMieruTuning(value = {}) {
  const v = { profile: 'balanced', mtu: 1400, multiplexing: 'MULTIPLEXING_MIDDLE',
    transport: 'TCP', trafficPattern: 'NOOP', ...value };
  if (el('s-mieru-profile')) el('s-mieru-profile').value = v.profile;
  if (el('s-mieru-multiplexing')) el('s-mieru-multiplexing').value = v.multiplexing;
  if (el('s-mieru-transport')) el('s-mieru-transport').value = v.transport;
  if (el('s-mtu')) el('s-mtu').value = v.mtu;
  const pattern = document.querySelector(`input[name="traffic-pattern"][value="${v.trafficPattern}"]`);
  if (pattern) pattern.checked = true;
}

function readMieruTuning() {
  return { profile: el('s-mieru-profile')?.value,
    mtu: Number(el('s-mtu')?.value), multiplexing: el('s-mieru-multiplexing')?.value,
    transport: el('s-mieru-transport')?.value,
    trafficPattern: document.querySelector('input[name="traffic-pattern"]:checked')?.value || 'NOOP' };
}

async function analyzeMieruTuning() {
  const btn = el('btn-analyze-mieru-tuning'); setBtnBusy(btn, true);
  try {
    const result = await api('GET', '/api/settings/mieru/tuning/recommendation');
    renderMieruTuning(result.settings);
    const report = el('mieru-tuning-report');
    if (report) { report.textContent = (result.reasons || []).map(x => `• ${x}`).join('\n'); report.classList.remove('hidden'); }
    showMsg('mieru-tuning-msg', t('settings.tuningMeasured'), true);
  } catch (error) { showMsg('mieru-tuning-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

async function applyMieruTuning() {
  const settings = readMieruTuning();
  if (el('mieru-apply-scope').value === 'pattern') {
    await changeTrafficPattern(settings);
    return;
  }
  try { if (!await confirmTuningApply('mieru', settings, 'Mieru')) return; }
  catch (error) { return showMsg('mieru-tuning-msg', error.message, false); }
  const btn = el('btn-apply-mieru-tuning'); setBtnBusy(btn, true);
  try {
    const result = await api('POST', '/api/settings/mieru/tuning', settings);
    renderMieruTuning(result.tuning);
    showMsg('mieru-tuning-msg', t('settings.tuningApplied'), true);
  } catch (error) { showMsg('mieru-tuning-msg', error.message, false); }
  finally { setBtnBusy(btn, false); }
}

async function changeTrafficPattern({ trafficPattern, mtu }) {
  if (!confirm(t('settings.mieruPatternConfirm', { pattern: trafficPattern, mtu }))) return;
  const btn = el('btn-apply-mieru-tuning');
  setBtnBusy(btn, true);
  try {
    const res = await api('POST', '/api/settings/traffic-pattern', { pattern: trafficPattern, mtu }, { silent: true });
    showMsg('mieru-tuning-msg', `${t('settings.trafficPatternLabel')}: ${res.pattern}, MTU: ${res.mtu}`, true);
    state.config = await api('GET', '/api/config', null, { silent: true });
    renderMieruTuning({ ...(state.config.mieruTuning || {}), mtu: state.config.mtu || 1400,
      transport: state.config.udpEnabled ? 'TCP_UDP' : 'TCP', trafficPattern: state.config.trafficPattern || 'NOOP' });
  } catch (err) {
    showMsg('mieru-tuning-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

async function changePassword() {
  const current  = el('s-cur-pass').value;
  const newPass  = el('s-new-pass').value;
  const confirm2 = el('s-new-pass2').value;
  if (!current || !newPass || !confirm2)
    return showMsg('pw-msg', t('settings.allFieldsRequired'), false);
  if (newPass !== confirm2)
    return showMsg('pw-msg', t('settings.passwordMismatch'), false);
  if (newPass.length < 8)
    return showMsg('pw-msg', t('settings.passwordTooShort'), false);
  const btn = document.querySelector('[data-action="change-password"]');
  setBtnBusy(btn, true);
  try {
    await api('POST', '/api/config/password', { current, newPass });
    showMsg('pw-msg', t('settings.passwordChanged'), true);
    el('s-cur-pass').value  = '';
    el('s-new-pass').value  = '';
    el('s-new-pass2').value = '';
    toast(t('settings.passwordChanged'), 'success');
  } catch (err) {
    showMsg('pw-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

function renderTotpStatus(enabled) {
  state.config.totpEnabled = enabled;
  const status = el('totp-status');
  if (status) status.textContent = enabled ? t('settings.totpEnabled') : t('settings.totpDisabled');
  el('totp-setup-btn')?.classList.toggle('hidden', enabled);
  el('totp-disable-box')?.classList.toggle('hidden', !enabled);
  if (enabled) el('totp-setup-box')?.classList.add('hidden');
}

async function setupTotp() {
  const password = el('totp-password').value;
  if (!password) return showMsg('totp-msg', t('settings.allFieldsRequired'), false);
  try {
    const data = await api('POST', '/api/totp/setup', { password });
    el('totp-secret').textContent = data.secret;
    el('totp-setup-box').classList.remove('hidden');
    el('totp-qr').removeAttribute('src');
    try { el('totp-qr').src = qrImageSource(data.otpauthUrl); }
    catch { /* The manual setup secret remains visible. */ }
    showMsg('totp-msg', t('settings.totpScan'), true);
  } catch (error) { showMsg('totp-msg', error.message, false); }
}

async function enableTotp() {
  const code = el('totp-confirm-code').value.trim();
  if (!/^\d{6}$/.test(code)) return showMsg('totp-msg', t('settings.totpInvalid'), false);
  try {
    await api('POST', '/api/totp/enable', { code });
    el('totp-password').value = '';
    el('totp-confirm-code').value = '';
    renderTotpStatus(true);
    showMsg('totp-msg', t('settings.totpEnabled'), true);
  } catch (error) { showMsg('totp-msg', error.message, false); }
}

async function disableTotp() {
  const password = el('totp-password').value;
  const code = el('totp-disable-code').value.trim();
  if (!password || !/^\d{6}$/.test(code))
    return showMsg('totp-msg', t('settings.totpInvalid'), false);
  try {
    await api('POST', '/api/totp/disable', { password, code });
    el('totp-password').value = '';
    el('totp-disable-code').value = '';
    renderTotpStatus(false);
    showMsg('totp-msg', t('settings.totpDisabled'), true);
  } catch (error) { showMsg('totp-msg', error.message, false); }
}

// Bug 81: show/hide the secret input depending on the selected probe mode.
function toggleProbeSecretVisibility() {
  const sel = el('s-probe-mode');
  const grp = el('probe-secret-group');
  if (!sel || !grp) return;
  grp.style.display = (sel.value === 'secret') ? '' : 'none';
}

// v1.2.5 / Bug 81: legacy entry point — delegate to applyProbeMode.
// Bug 81: probe_resistance mode toggle ('off' | 'bare' | 'secret').
async function applyProbeMode() {
  const mode = el('s-probe-mode')?.value || 'bare';
  const secret = el('s-probe-secret')?.value?.trim() || '';

  // For 'secret' mode require a valid secret unless one is already stored.
  if (mode === 'secret' && !state.config?.probeSecret && (!secret || secret.length < 8)) {
    showMsg('probe-secret-msg', t('settings.probeSecretTooShort') || 'Probe secret должен быть не менее 8 символов', false);
    return;
  }

  const btn = document.querySelector('[data-action="apply-probe-mode"]');
  setBtnBusy(btn, true);
  try {
    const body = { probeMode: mode };
    if (mode === 'secret' && secret) body.probeSecret = secret;
    const res = await api('POST', '/api/settings/probe-mode', body);
    showMsg('probe-secret-msg', res.message || t('settings.probeModeUpdated') || 'Probe mode обновлён', true);
    state.config = state.config || {};
    state.config.probeMode = mode;
    if (mode === 'secret' && secret) {
      state.config.probeSecret = secret;
      el('s-probe-secret').value = '';
      el('s-probe-secret').placeholder = '••••••••';
    }
    toast(res.message || t('settings.probeModeUpdated') || 'Probe mode обновлён — Caddy перезагружен', 'success');
  } catch (err) {
    showMsg('probe-secret-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

async function changeCascade() {
  const enabled   = el('s-cascade-enabled')?.checked || false;
  const upstream  = el('s-cascade-naive-upstream')?.value?.trim() || '';
  const mieruHost = el('s-cascade-mieru-host')?.value?.trim() || '';
  const portStart = parseInt(el('s-cascade-mieru-port-start')?.value, 10) || 2012;
  const portEnd   = parseInt(el('s-cascade-mieru-port-end')?.value, 10) || 2022;
  const mieruUser = el('s-cascade-mieru-user')?.value?.trim() || '';
  const mieruPass = el('s-cascade-mieru-pass')?.value || '';   // blank = keep existing

  if (enabled) {
    // At least one leg (Naive upstream OR a Mieru exit host) must be configured.
    if (!upstream && !mieruHost) {
      showMsg('cascade-msg', t('settings.cascadeNeedOne')
        || 'Укажите Naive upstream URL и/или Mieru exit host', false);
      return;
    }
    // If a Mieru exit host is given, it needs port range + user.
    if (mieruHost) {
      if (portEnd < portStart) {
        showMsg('cascade-msg', t('settings.cascadePortRangeInvalid')
          || 'Конечный порт должен быть ≥ начального', false);
        return;
      }
      if (!mieruUser) {
        showMsg('cascade-msg', t('settings.cascadeMieruUserRequired')
          || 'Укажите Mieru exit username', false);
        return;
      }
      // Password required only when none is stored yet.
      const hasStoredPass = !!(state.config && state.config.cascadeMieru && state.config.cascadeMieru.pass);
      if (!mieruPass && !hasStoredPass) {
        showMsg('cascade-msg', t('settings.cascadeMieruPassRequired')
          || 'Укажите Mieru exit password', false);
        return;
      }
    }
  }

  const cascadeMieru = {
    host: mieruHost,
    portStart,
    portEnd,
    user: mieruUser,
    pass: mieruPass   // empty string → server keeps the existing password
  };

  const btn = document.querySelector('[data-action="change-cascade"]');
  setBtnBusy(btn, true);
  try {
    const res = await api('POST', '/api/settings/cascade', {
      cascadeEnabled: enabled,
      cascadeNaiveUpstream: enabled ? upstream : '',
      cascadeMieru
    });
    showMsg('cascade-msg', res.message || t('settings.cascadeUpdated') || 'Каскад обновлён', true);
    // Reflect new state locally (mask password as boolean, mirroring the API).
    state.config.cascadeEnabled = enabled;
    state.config.cascadeNaiveUpstream = enabled ? upstream : '';
    state.config.cascadeMieru = {
      host: mieruHost, portStart, portEnd, user: mieruUser,
      pass: !!(mieruPass || (state.config.cascadeMieru && state.config.cascadeMieru.pass))
    };
    // Clear the password input and reflect "stored" placeholder.
    const passEl = el('s-cascade-mieru-pass');
    if (passEl) { passEl.value = ''; if (state.config.cascadeMieru.pass) passEl.placeholder = '••••••• (set — leave blank to keep)'; }
    toast(t('settings.cascadeUpdated') || 'Каскад обновлён', 'success');
  } catch (err) {
    showMsg('cascade-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

// Render text into the cascade status <pre> block.
function cascadeShowStatus(text) {
  const pre = el('cascade-status');
  if (!pre) return;
  pre.textContent = text || '';
  el('cascade-details')?.classList.remove('hidden');
}

// "Проверить статус" button → GET /api/settings/cascade/status.
async function checkCascadeStatus() {
  const btn = document.querySelector('[data-action="cascade-status"]');
  setBtnBusy(btn, true);
  try {
    const res = await api('GET', '/api/settings/cascade/status');
    const mode = !res.enabled ? t('settings.cascadeStateOff')
      : (res.mieruConfigured ? t('settings.cascadeStateFull') : t('settings.cascadeStateNaive'));
    showMsg('cascade-msg', res.ok ? mode : t('settings.cascadeStateAttention'), res.ok);
    cascadeShowStatus(res.output || t('diagnostics.noOutput') || '—');
  } catch (err) {
    showMsg('cascade-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

let redsocksResources;
let redsocksRequest = false;
document.addEventListener('toggle', event => {
  if (event.target.id === 'redsocks-resources' && event.target.open) updateRedsocksResources('refresh');
}, true);

function renderRedsocksResources(result) {
  redsocksResources = result;
  const { activeCascade, generated, live, profile, needsReload, legacy, lowMemory, recovery, pending } = result;
  const value = input => input ?? '—';
  const format = item => item ? `${value(item.connections)} · ${value(item.rlimit)} · ${value(item.soft)}/${value(item.hard)}` : '—';
  const lines = activeCascade ? [t('settings.redsocksColumns'),
    `${t('settings.redsocksSaved')}: ${format(profile)}`,
    `${t('settings.redsocksDisk')}: ${format(generated)}`,
    `${t('settings.redsocksRunning')}: ${format(live)}`] : [t('settings.redsocksInactive')];
  if (legacy) lines.push(t('settings.redsocksLegacy'));
  if (needsReload) lines.push(t('settings.redsocksReload'));
  if (pending) lines.push(t('settings.redsocksPending'));
  if (lowMemory && activeCascade) lines.push(t('settings.redsocksLowMemory'));
  if (recovery) lines.push(t('settings.redsocksRecoveryPending'));
  el('redsocks-status').textContent = lines.join('\n');
  const connections = el('redsocks-connections');
  const descriptors = el('redsocks-descriptors');
  const canEdit = !!generated && !needsReload && !recovery;
  connections.disabled = descriptors.disabled = !canEdit;
  connections.value = (profile?.connections ?? generated?.connections ?? 1024);
  descriptors.value = (profile?.rlimit ?? profile?.soft ?? generated?.rlimit ?? 16384);
  if (result.descriptorCeiling) descriptors.max = result.descriptorCeiling;
  document.querySelector('[data-action="redsocks-save"]').disabled = !canEdit;
  document.querySelector('[data-action="redsocks-import"]').disabled = !canEdit || !generated?.connections;
  document.querySelector('[data-action="redsocks-apply"]').disabled = !canEdit || !pending || !live?.connections;
  document.querySelector('[data-action="redsocks-recover"]').classList.toggle('hidden', !recovery);
}

async function updateRedsocksResources(action) {
  if (redsocksRequest) return;
  const status = redsocksResources;
  const payload = { revision: status?.revision };
  if (action === 'apply') {
    const { generated, profile } = status;
    if (!confirm(t('settings.redsocksApplyConfirm', {
      from: `${generated.connections ?? '—'} / ${generated.rlimit ?? generated.soft} (${generated.soft}/${generated.hard})`,
      to: `${profile.connections} / ${profile.rlimit ?? profile.soft} (${profile.soft}/${profile.hard})`,
    }))) return;
    payload.confirm = true;
  }
  if (action === 'recover') {
    if (!confirm(t('settings.redsocksRecoverConfirm'))) return;
    payload.confirm = true;
  }
  if (action === 'save') {
    payload.connections = el('redsocks-connections').valueAsNumber;
    payload.descriptors = el('redsocks-descriptors').valueAsNumber;
  }
  const route = '/api/settings/cascade/redsocks';
  const button = document.querySelector(`[data-action="redsocks-${action}"]`);
  redsocksRequest = true;
  setBtnBusy(button, true);
  try {
    const result = await (action === 'refresh' ? api('GET', route) : api('POST', `${route}/${action}`, payload));
    if (action !== 'refresh') showMsg('redsocks-msg', t('settings.redsocksDone'), true);
    else el('redsocks-msg').classList.add('hidden');
    setBtnBusy(button, false);
    renderRedsocksResources(result);
  } catch (error) {
    setBtnBusy(button, false);
    if (['stale', 'rolledBack', 'rollbackFailed'].includes(error.code)) {
      try { renderRedsocksResources(await api('GET', route)); } catch {}
    }
    const prefix = error.code === 'rolledBack' ? t('settings.redsocksRolledBack')
      : error.code === 'rollbackFailed' ? t('settings.redsocksRollbackFailed') : '';
    showMsg('redsocks-msg', [prefix, error.message].filter(Boolean).join(' '), false);
  } finally { redsocksRequest = false; }
}

// Доработка 1: explicit "Сбросить каскад" — full atomic teardown of every layer
// (config, Caddyfile/upstream, iptables/redsocks/mieru-client/watchdog, mita
// rebuilt with native users). Idempotent: pressing it twice is safe.
async function resetCascade() {
  if (!confirm(t('settings.resetCascadeConfirm')
      || 'Полностью сбросить каскад и вернуть сервер в исходное состояние? Egress станет родным IP.'))
    return;
  const btn = document.querySelector('[data-action="reset-cascade"]');
  setBtnBusy(btn, true);
  try {
    const res = await api('POST', '/api/settings/cascade/reset', {});
    // Reflect the cleared state locally so the form + checkbox update at once.
    if (state.config) {
      state.config.cascadeEnabled = false;
      state.config.cascadeNaiveUpstream = '';
      state.config.cascadeMieru = { ...(state.config.cascadeMieru || {}), host: '', user: '', pass: false };
    }
    const enabledEl = el('s-cascade-enabled'); if (enabledEl) enabledEl.checked = false;
    const naiveEl   = el('s-cascade-naive-upstream'); if (naiveEl) naiveEl.value = '';
    const hostEl    = el('s-cascade-mieru-host'); if (hostEl) hostEl.value = '';
    const userEl    = el('s-cascade-mieru-user'); if (userEl) userEl.value = '';
    const passEl    = el('s-cascade-mieru-pass'); if (passEl) { passEl.value = ''; passEl.placeholder = 'password'; }
    const egress = res.nativeEgress ? ` (egress: ${res.nativeEgress})` : '';
    showMsg('cascade-msg', (res.message || t('settings.cascadeReset') || 'Каскад сброшен') + egress, true);
    toast(t('settings.cascadeReset') || 'Каскад сброшен', 'success');
    // Refresh dashboard service state so mita/naive status reflects the reset.
    if (typeof loadDashboard === 'function') { try { await loadDashboard(); } catch {} }
  } catch (err) {
    showMsg('cascade-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

// ── WARP egress (mutually exclusive with cascade) ────────────────────────────
function refreshWarpUiState(cascadeOn) {
  const lock = el('warp-cascade-lock');
  const warpEl = el('s-warp-enabled');
  const applyBtn = el('btn-apply-warp');
  if (cascadeOn) {
    if (lock) lock.classList.remove('hidden');
    if (warpEl) { warpEl.checked = false; warpEl.disabled = true; }
    if (applyBtn) applyBtn.disabled = true;
  } else {
    if (lock) lock.classList.add('hidden');
    if (warpEl) warpEl.disabled = false;
    if (applyBtn) applyBtn.disabled = false;
  }
}

async function applyWarp() {
  const enabled = el('s-warp-enabled')?.checked || false;
  const btn = el('btn-apply-warp');

  // BUG-162: autostart is opt-in. When enabling WARP, explicitly ask whether to
  //   persist across reboots — and warn that a bad tunnel could otherwise lock
  //   the box on every boot. Default answer = NO (do not persist).
  let persist = false;
  if (enabled) {
    const persistEl = el('s-warp-persist');
    if (persistEl) {
      persist = !!persistEl.checked;
    } else {
      persist = window.confirm(
        'Добавить WARP в автозагрузку (поднимать после перезагрузки)?\n\n' +
        'ОК — да, прописать в автозапуск.\n' +
        'Отмена — нет (безопаснее: после ребута WARP не поднимется автоматически, ' +
        'доступ к серверу гарантированно сохранится).'
      );
    }
  }

  setBtnBusy(btn, true);
  try {
    const res = await api('POST', '/api/settings/warp', { warpEnabled: enabled, persist });
    if (state.config) {
      // BUG-168: trust the server's (possibly rolled-back) state, not the toggle.
      state.config.warpEnabled = res.warpEnabled === true;
      if (res.cascadeDisabled) state.config.cascadeEnabled = false;
    }
    // If WARP rolled back (provider block), reflect it in the toggle so the UI
    //   doesn't pretend WARP is on.
    if (res.rolledBack) {
      const we = el('s-warp-enabled'); if (we) we.checked = false;
    }
    if (res.cascadeDisabled) {
      const ce = el('s-cascade-enabled'); if (ce) ce.checked = false;
    }
    // BUG-168: prefer the classified result {severity, message}. severity maps
    //   to green (success) / yellow (warning — provider block, NOT a panel error).
    const wr = res.warpResult || {};
    const severity = wr.severity || (res.ok !== false ? 'success' : 'error');
    const message  = wr.message || res.message || 'WARP применён';
    showMsg('warp-msg', message, severity);
    // Toast: success = green; provider-block warnings are informational, not errors.
    if (severity === 'success') toast('WARP применён', 'success');
    else if (severity === 'warning') toast('WARP: ограничение хостинга (всё откачено, доступ сохранён)', 'info');
    else toast('WARP: ошибка', 'error');
    if (typeof loadDashboard === 'function') { try { await loadDashboard(); } catch {} }
  } catch (err) {
    showMsg('warp-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

async function checkWarpStatus() {
  const btn = document.querySelector('[data-action="warp-status"]');
  setBtnBusy(btn, true);
  try {
    const res = await api('GET', '/api/settings/warp/status');
    const pre = el('warp-status');
    showMsg('warp-msg', res.ok
      ? (res.enabled ? t('settings.warpStateOn') : t('settings.warpStateOff'))
      : t('settings.warpStateAttention'), res.ok);
    if (pre) {
      pre.textContent = res.output || t('diagnostics.noOutput') || '—';
      el('warp-details')?.classList.remove('hidden');
    }
  } catch (err) {
    showMsg('warp-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

async function resetWarp() {
  if (!confirm('Полностью снять WARP и вернуть родной IP сервера?')) return;
  const btn = el('btn-reset-warp');
  setBtnBusy(btn, true);
  try {
    const res = await api('POST', '/api/settings/warp/reset', {});
    if (state.config) state.config.warpEnabled = false;
    const warpEl = el('s-warp-enabled'); if (warpEl) warpEl.checked = false;
    const egress = res.nativeEgress ? ` (egress: ${res.nativeEgress})` : '';
    showMsg('warp-msg', (res.message || 'WARP снят') + egress, true);
    toast('WARP снят', 'success');
    if (typeof loadDashboard === 'function') { try { await loadDashboard(); } catch {} }
  } catch (err) {
    showMsg('warp-msg', err.message, false);
  } finally {
    setBtnBusy(btn, false);
  }
}

async function changeLanguage() {
  const sel = el('s-language-select');
  if (!sel) return;
  const lang = sel.value;
  try {
    await api('POST', '/api/settings/language', { language: lang });
    state.config.language = lang;
    if (!savedBrowserLanguage()) await setLang(lang, false);
    toast(t('settings.languageSaved', { language: lang.toUpperCase() }), 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ══════════════════════════════════════════════════════════════
// MONITORING
// ══════════════════════════════════════════════════════════════

let monitoringTimer;
let monitoringRequest;
let monitoringCheckedAt;
let cascadeMonitorRequest;
let cascadeHistory;

const cascadeMonitorUrl = '/api/settings/cascade/monitor';

function renderCascadeMonitor(sample) {
  const badge = el('cascade-monitor-state');
  const color = { ok: 'green', degraded: 'yellow', down: 'red' }[sample.state] || 'gray';
  badge.className = `badge badge-${color}`;
  badge.textContent = t(`cascadeMonitor.state.${sample.state}`);
  const checkedAt = sample.at ? new Date(sample.at).toLocaleString() : '';
  el('cascade-monitor-summary').textContent = [checkedAt, sample.component && sample.component !== 'cascade'
    ? t(`cascadeMonitor.part.${sample.component}`) : '', t(`cascadeMonitor.reason.${sample.reason || 'notSampled'}`)].filter(Boolean).join(' · ');
  el('cascade-monitor-checks').hidden = !sample.checks;
  if (!sample.checks) return;
  const display = value => value == null ? '—' : value;
  const stamp = time => time ? new Date(time).toLocaleTimeString() : '—';
  const status = check => check ? [t(`cascadeMonitor.state.${check.state}`),
    check.reason ? t(`cascadeMonitor.reason.${check.reason}`) : '',
    check.totalMs != null ? `HTTP ${display(check.http)} · TLS ${display(check.tlsMs)} ms · TTFB ${display(check.ttfbMs)} ms · ${check.totalMs} ms` : '',
    check.tcpMs != null ? `TCP ${check.tcpMs} ms · :${check.port}` : '',
    check.expectedIpVerified ? t('cascadeMonitor.egressVerified') : '',
    check.packets != null ? t('cascadeMonitor.packets', { value: check.packets }) : '',
    check.ports ? check.ports.map(port => `${port.protocol} ${port.port ?? port.portRange}`).join(', ') : ''].filter(Boolean).join(' · ') : '—';
  const rows = [
    ...['mita', 'firewall', 'redsocks', 'socks'].map(key => [key, status(sample.checks[key])]),
    ...['exit', 'socksHttps', 'transparent'].map(key => [key, [status(sample.probes?.[key]), stamp(sample.probes?.at)].join(' · ')]),
    ['user', status(sample.checks.user)],
  ];
  const proc = sample.proc || {};
  const fdPercent = proc.soft && proc.fd != null ? ` (${(100 * proc.fd / proc.soft).toFixed(1)}%)` : '';
  rows.push(['process', `PID ${display(proc.pid)} · CPU ${display(proc.cpu)}% · RSS ${proc.rssKiB == null ? '—' : (proc.rssKiB / 1024).toFixed(1)} MiB · ${t('cascadeMonitor.uptime')} ${proc.uptime == null ? '—' : fmtUptime(proc.uptime)} · NRestarts ${display(proc.restarts)}`]);
  rows.push(['capacity', `conn_max ${display(proc.connMax)} (${t('cascadeMonitor.configured')} ${display(proc.connMaxConfigured)}) · FD ${display(proc.fd)}/${display(proc.soft)}${fdPercent} · ${t('cascadeMonitor.hard')} ${display(proc.hard)}`]);
  rows.push(['connections', [sample.tcp ? Object.entries(sample.tcp).map(([key, value]) => `${key} ${value}`).join(' · ') : '—',
    `Recv-Q ${display(sample.queue?.pending)} / Send-Q ${display(sample.queue?.backlog)}`].join(' · ')]);
  rows.push(['node', `RAM ${display(sample.ramMiB)} MiB · Load ${sample.load?.join(' / ') ?? '—'}`]);
  if (sample.events) {
    const eventTypes = Object.keys(sample.events.counts).map(key => `${t(`cascadeMonitor.event.${key}`)} ${display(sample.events.counts[key])}`);
    rows.push(['events', [...eventTypes, `${t('cascadeMonitor.latest')} ${stamp(sample.events.latest)}`,
      `max backoff ${display(sample.events.maxBackoffMs)} ms`, `${stamp(sample.events.since)}–${stamp(sample.events.until)}`].join(' · ')]);
  }
  el('cascade-monitor-rows').replaceChildren(...rows.map(([key, text]) => {
    const row = document.createElement('tr');
    const name = document.createElement('th');
    const cell = document.createElement('td');
    name.scope = 'row';
    name.textContent = t(`cascadeMonitor.part.${key}`);
    cell.textContent = text;
    row.append(name, cell);
    return row;
  }));
}

function drawCascadeHistory() {
  const canvas = el('cascade-monitor-chart');
  const context = canvas.getContext('2d');
  const metric = el('cascade-monitor-metric').value;
  const points = cascadeHistory?.points || [];
  const measured = points.filter(point => point[metric] != null);
  context.clearRect(0, 0, canvas.width, canvas.height);
  canvas.setAttribute('aria-label', t(`cascadeMonitor.${metric}`));
  if (!measured.length) {
    el('cascade-monitor-peak').textContent = t('cascadeMonitor.noHistory');
    return;
  }
  const peak = Math.max(...measured.map(point => point[metric]));
  const scale = peak || 1;
  const from = points[0].at;
  const span = Math.max(cascadeHistory.bucket, points.at(-1).at - from);
  context.strokeStyle = context.fillStyle = '#16aecc';
  context.lineWidth = 2;
  let last;
  for (const point of measured) {
    const x = 5 + (canvas.width - 10) * (point.at - from) / span;
    const y = canvas.height - 5 - (canvas.height - 10) * point[metric] / scale;
    if (last && point.at - last.at === cascadeHistory.bucket) {
      context.beginPath(); context.moveTo(last.x, last.y); context.lineTo(x, y); context.stroke();
    }
    context.fillRect(x - 1, y - 1, 3, 3);
    last = { at: point.at, x, y };
  }
  el('cascade-monitor-peak').textContent = t('cascadeMonitor.peak', { value: Number(peak.toFixed(1)), samples: measured.length }) +
    (cascadeHistory.persisted ? '' : ` · ${t('cascadeMonitor.memoryOnly')}`);
}

async function loadCascadeHistory() {
  try {
    const range = el('cascade-monitor-range').value;
    const result = await api('GET', `${cascadeMonitorUrl}?range=${encodeURIComponent(range)}`);
    if (range !== el('cascade-monitor-range').value) return;
    cascadeHistory = result.history;
  } catch { cascadeHistory = null; }
  drawCascadeHistory();
}

function refreshCascadeMonitor() {
  if (cascadeMonitorRequest) return cascadeMonitorRequest;
  cascadeMonitorRequest = api('GET', cascadeMonitorUrl, undefined, { silent: true, signal: AbortSignal.timeout(6000) })
    .then(({ sample }) => { if (state.currentPage === 'monitoring') renderCascadeMonitor(sample); })
    .catch(() => { if (state.currentPage === 'monitoring') renderCascadeMonitor({ state: 'unchecked', reason: 'stale' }); })
    .finally(() => { cascadeMonitorRequest = null; });
  return cascadeMonitorRequest;
}

const cascadeMonitorInputs = { endpoint: 'url', expectedIp: 'ip', timeoutMs: 'timeout', interval: 'interval', fd: 'fd', ramMiB: 'ram' };
function showCascadeSettings(settings) {
  for (const [key, input] of Object.entries(cascadeMonitorInputs))
    el(`cascade-probe-${input}`).value = key === 'timeoutMs' ? settings[key] / 1000 : key === 'fd' ? settings[key].join(', ') : settings[key];
}

async function saveCascadeMonitoring() {
  const button = document.querySelector('[data-action="save-cascade-monitor"]');
  const values = Object.fromEntries(Object.entries(cascadeMonitorInputs).map(([key, input]) => [key, el(`cascade-probe-${input}`).value.trim()]));
  setBtnBusy(button, true);
  try {
    const { settings } = await api('POST', `${cascadeMonitorUrl}/config`, { ...values,
      timeoutMs: Number(values.timeoutMs) * 1000, interval: Number(values.interval),
      ramMiB: Number(values.ramMiB), fd: values.fd.split(',').map(value => Number(value.trim())) });
    showCascadeSettings(settings);
    showMsg('cascade-monitor-message', t('cascadeMonitor.saved'), true);
  } catch (error) { showMsg('cascade-monitor-message', error.message, false); }
  finally { setBtnBusy(button, false); }
}

document.addEventListener('toggle', event => {
  if (!event.target.open) return;
  if (event.target.id === 'cascade-monitor-history') void loadCascadeHistory();
  if (event.target.id === 'cascade-monitor-config') api('GET', `${cascadeMonitorUrl}/config`).then(showCascadeSettings)
    .catch(error => showMsg('cascade-monitor-message', error.message, false));
}, true);
document.addEventListener('change', event => {
  if (event.target.id === 'cascade-monitor-range') void loadCascadeHistory();
  if (event.target.id === 'cascade-monitor-metric') drawCascadeHistory();
});

async function loadMonitoring() {
  clearInterval(monitoringTimer);
  monitoringTimer = setInterval(() => {
    if (state.authenticated && state.currentPage === 'monitoring' && !document.hidden) {
      refreshMonitoringStatus();
      refreshCascadeMonitor();
    }
  }, 10000);
  await refreshStats();
}

async function refreshStats() {
  await Promise.all([
    refreshMonitoringStatus(true),
    refreshCascadeMonitor(),
    el('cascade-monitor-history').open ? loadCascadeHistory() : Promise.resolve(),
    api('GET', '/api/stats/users').then(renderTrafficTable).catch(err => console.error('Traffic error:', err)),
  ]);
}

function renderMonitoringServices(status) {
  const colors = { active: 'green', error: 'red', starting: 'yellow', stopping: 'yellow' };
  for (const key of ['naive', 'mieru', 'hy2', 'vless']) {
    const service = status?.services?.[key];
    const current = service?.state || 'unknown';
    el(`m-${key}`).innerHTML = `<span class="badge badge-${colors[current] || 'gray'}">${t(`monitoring.state.${current}`)}</span>`;
    const warning = el(`m-${key}-apply`);
    warning.hidden = !service?.applyFailed;
  }
}

function refreshMonitoringStatus(full = false) {
  if (monitoringRequest) return monitoringRequest;
  monitoringRequest = (async () => {
    try {
      const status = await api('GET', full ? '/api/status' : '/api/status?servicesOnly=1', undefined,
        { silent: true, signal: AbortSignal.timeout(6000) });
      if (state.currentPage !== 'monitoring') return;
      if (status.serviceCheckedAt || !monitoringCheckedAt) renderMonitoringServices(status);
      if (status.serviceCheckedAt) monitoringCheckedAt = status.serviceCheckedAt;
      el('m-checked').textContent = monitoringCheckedAt ? new Date(monitoringCheckedAt).toLocaleString() : '—';
      el('m-stale').hidden = Boolean(status.serviceCheckedAt);
      if (status.system) {
        el('m-cpu').textContent = `${status.system.cpuPercent}%`;
        el('m-ram').textContent = `${fmtMB(status.system.ramUsedMB)}/${fmtMB(status.system.ramTotalMB)}`;
        el('m-uptime').textContent = fmtUptime(status.system.uptime);
      }
    } catch {
      if (state.currentPage !== 'monitoring') return;
      if (!monitoringCheckedAt) renderMonitoringServices(null);
      el('m-stale').hidden = false;
    } finally {
      monitoringRequest = null;
    }
  })();
  return monitoringRequest;
}

function renderTrafficTable(stats) {
  const tbody = el('traffic-tbody');
  // BUG-163: /api/stats/users now returns { users, naiveServerTotalMB }. Accept
  //   both the new object shape and the legacy bare array.
  if (!Array.isArray(stats)) stats = (stats && stats.users) || [];
  if (!stats.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="table-empty">${t('monitoring.noUsers')}</td></tr>`;
    return;
  }
  tbody.innerHTML = stats.map(u => {
    const quotaMB = u.quotaMB || 0;
    const usedMB  = u.usedMB;
    const pct     = quotaMB > 0 && Number.isFinite(usedMB) ? Math.min(100, Math.round((usedMB / quotaMB) * 100)) : 0;
    const warn    = pct > 80;
    const danger  = pct > 95;
    const quotaCell = quotaMB > 0
      ? `<div style="display:flex;align-items:center;gap:8px">
          <div class="quota-bar"><div class="quota-fill${danger?' danger':warn?' warn':''}" style="width:${pct}%"></div></div>
          <span style="font-size:11px;color:${danger?'var(--red)':warn?'var(--yellow)':'var(--text-muted)'}">${pct}%</span>
         </div>`
      : `<span class="badge badge-gray">${t('monitoring.unlimited')}</span>`;

    return `<tr>
      <td><strong>${esc(u.username)}</strong></td>
      <td>${fmtNum(u.uploadMB)}</td>
      <td>${fmtNum(u.downloadMB)}</td>
      <td>${fmtNum(usedMB)}</td>
      <td>${quotaMB > 0 ? fmtNum(quotaMB) : '∞'}</td>
      <td>${quotaCell}</td>
      <td>${u.expiry ? fmtDate(u.expiry) : '—'}</td>
      <td>${fmtLastSeen(u.lastSeen)}</td>
    </tr>`;
  }).join('');
}

// ══════════════════════════════════════════════════════════════
// LOGS
// ══════════════════════════════════════════════════════════════

async function loadLogs(service) {
  currentLogService = service || currentLogService;
  ['caddy', 'mieru', 'hy2', 'vless', 'panel', 'audit'].forEach(s => {
    el(`log-btn-${s}`)?.classList.toggle('active', s === currentLogService);
  });
  const lines = el('log-lines')?.value || 100;
  el('log-content').textContent = t('logs.loading') || 'Loading…';
  try {
    const data = await api('GET', `/api/logs/${currentLogService}?lines=${lines}`);
    el('log-content').textContent = data.logs || '(empty)';
    el('log-content').scrollTop = el('log-content').scrollHeight;
  } catch (err) {
    el('log-content').textContent = `Error: ${err.message}`;
  }
}

// ══════════════════════════════════════════════════════════════
// DIAGNOSTICS
// ══════════════════════════════════════════════════════════════

async function loadDiagnosticUsers() {
  try {
    const users = await api('GET', '/api/users');
    const select = el('diag-user');
    select.innerHTML = `<option value="">${t('diagnostics.selectUser')}</option>` + users
      .map(user => `<option value="${esc(user.id)}">${esc(user.username)}</option>`).join('');
  } catch (error) { toast(error.message, 'error'); }
}

async function diagnoseUserConnection() {
  const id = el('diag-user')?.value;
  if (!id) return toast(t('diagnostics.selectUser'), 'error');
  const box = el('diag-user-result');
  box.innerHTML = `<p class="text-muted">${t('diagnostics.checking')}</p>`;
  try {
    const result = await api('GET', `/api/users/${encodeURIComponent(id)}/connection-diagnostics`);
    const access = result.access?.active
      ? healthRowForConnection(t('diagnostics.accessPolicy'), true, t('diagnostics.accessActive'))
      : healthRowForConnection(t('diagnostics.accessPolicy'), false,
        t(`diagnostics.access_${result.access?.reason || 'blocked'}`));
    const protocols = (result.protocols || []).map(protocol => {
      const failed = ['installed', 'service', 'listening', 'identity', 'network']
        .filter(key => !protocol[key]).map(key => t(`diagnostics.check_${key}`)).join(', ');
      const detail = protocol.ready ? t('diagnostics.connectionReady') : t('diagnostics.failedChecks') + ': ' + failed;
      const clients = protocol.name !== 'hy2' ? '' : ' · ' + (Number.isSafeInteger(protocol.onlineClients)
        ? t('diagnostics.hy2OnlineClients', { count: protocol.onlineClients })
        : t('diagnostics.hy2OnlineUnavailable'));
      return healthRowForConnection(protocol.label || protocol.name.toUpperCase(), protocol.ready,
        protocol.disabled ? t('monitoring.state.disabled') : detail + clients);
    }).join('');
    box.innerHTML = access + (protocols || `<p class="text-muted">${t('diagnostics.noProtocols')}</p>`);
  } catch (error) { box.innerHTML = `<p class="msg-inline error">${esc(error.message)}</p>`; }
}

function healthRowForConnection(name, ok, detail) {
  return `<div class="info-row"><span><strong>${esc(name)}</strong><small style="display:block;color:var(--text-muted)">${esc(detail)}</small></span><span class="badge ${ok ? 'badge-green' : 'badge-red'}">${esc(t(ok ? 'diagnostics.healthy' : 'diagnostics.attention'))}</span></div>`;
}

async function runDiagnostics() {
  el('diag-health').innerHTML = `<p class="text-muted">${t('diagnostics.checking') || '…'}</p>`;
  el('diag-network').innerHTML = `<p class="text-muted">${t('diagnostics.checking') || '…'}</p>`;
  el('diag-acme').textContent = t('diagnostics.checking');
  el('diag-ports').innerHTML  = `<p class="text-muted">${t('diagnostics.checking') || '…'}</p>`;
  el('diag-config').innerHTML = `<p class="text-muted">${t('diagnostics.checking') || '…'}</p>`;
  el('diag-mita-status').textContent = t('logs.loading') || '…';
  el('diag-mita-config').textContent = t('logs.loading') || '…';

  try {
    const data = await api('GET', '/api/diagnostics');

    const healthRow = (name, state, detail = '') => {
      const labels = {
        ok: [t('diagnostics.healthy'), 'badge-green'],
        warn: [t('diagnostics.attention'), 'badge-red'],
        optional: [t('diagnostics.notInstalled'), 'badge-gray'],
      };
      const [label, badgeClass] = labels[state] || labels.warn;
      return `<div class="info-row"><span><strong>${esc(name)}</strong>${detail ? `<small style="display:block;color:var(--text-muted)">${esc(detail)}</small>` : ''}</span><span class="badge ${badgeClass}">${esc(label)}</span></div>`;
    };
    const serviceOk = name => data.services?.[name] === 'active';
    const mieruPorts = data.ports?.mieruPortStatus;
    const mieruPortsOpen = mieruPorts ? mieruPorts.state === 'open' : data.ports?.mieru;
    const openflux = data.openflux || {};
    const openfluxOk = openflux.installed && openflux.activeProfiles === openflux.healthyProfiles;
    el('diag-health').innerHTML = [
      healthRow(t('diagnostics.panel'), serviceOk('panel') ? 'ok' : 'warn'),
      healthRow('NaiveProxy / Caddy', serviceOk('caddy') && data.ports?.naive && data.naiveVersionOk && data.naiveConfigExists ? 'ok' : 'warn'),
      healthRow('Mieru', serviceOk('mieru') && mieruPortsOpen && data.mitaConfig?.validJson ? 'ok' : 'warn'),
      healthRow('Hysteria2', data.services?.hysteria2 === 'not-installed' ? 'optional' : (serviceOk('hysteria2') && data.ports?.hy2 ? 'ok' : 'warn')),
      healthRow('VLESS / Xray', data.services?.xray === 'not-installed' ? 'optional' : (serviceOk('xray') && data.xrayConfig?.validJson ? 'ok' : 'warn')),
      healthRow('OpenFlux', !openflux.installed ? 'optional' : (openfluxOk ? 'ok' : 'warn'), openflux.installed ? t('diagnostics.openfluxProfiles', { healthy: openflux.healthyProfiles || 0, active: openflux.activeProfiles || 0, total: openflux.profiles || 0 }) : ''),
      healthRow(t('diagnostics.timeSync'), data.timeSynced ? 'ok' : 'warn'),
    ].join('');

    el('diag-network').innerHTML = (data.network || []).map(item => {
      const ok = item.dnsOk && item.certificate?.ok;
      const describe = cert => [
        cert.ok ? t('diagnostics.certificateDays', { days: cert.daysRemaining }) : cert.error,
        cert.issuer, cert.validTo ? fmtDate(cert.validTo) : '',
      ].filter(Boolean).join(' · ');
      const roles = (item.roles || [item.role]).map(role => t('diagnostics.endpoint_' + role)).join(' / ');
      if (item.dnsError === 'public-address-unset')
        return healthRow(roles, 'warn', t('diagnostics.publicAddressUnset'));
      const details = [
        `A: ${item.ipv4?.join(', ') || '—'} · AAAA: ${item.ipv6?.join(', ') || '—'}`,
        item.dnsError,
        !item.dnsOk && item.expectedIp && t('diagnostics.expectedEndpointIp', { ip: item.expectedIp }),
        item.certificate && `${t('diagnostics.tlsViaDns')}${item.probeAddress ? ' (' + item.probeAddress + ')' : ''}: ${describe(item.certificate)}`,
        item.localCertificate && `${t('diagnostics.tlsLoopback')}: ${describe(item.localCertificate)}`,
        item.sameCertificate === false && t('diagnostics.certificatesDiffer'),
      ].filter(Boolean).join(' · ');
      return healthRow(`${roles}: ${item.host}:${item.port}`, ok ? 'ok' : 'warn', details);
    }).join('') || `<p class="text-muted">${t('diagnostics.noDomains')}</p>`;
    if (data.hy2Tls) {
      const { state: tlsState, validTo } = data.hy2Tls;
      const detail = [t('diagnostics.hy2Tls_' + tlsState), validTo && fmtDate(validTo)].filter(Boolean).join(' · ');
      el('diag-network').insertAdjacentHTML('beforeend', healthRow('Hysteria2 TLS',
        tlsState === 'matches' ? 'ok' : 'warn', detail));
    }

    const acme = data.acme;
    el('diag-acme').innerHTML = (acme?.events || []).map(event => {
      const state = ['issued', 'renewed'].includes(event.type) ? 'green' :
        ['failed', 'retrying'].includes(event.type) ? 'yellow' : 'gray';
      const detail = [new Date(event.at).toLocaleString(currentLang === 'ru' ? 'ru-RU' : 'en-GB'),
        event.reason && t('diagnostics.acmeReason_' + event.reason)].filter(Boolean).join(' · ');
      return `<div class="info-row"><span><strong>${esc(event.host)}</strong>
        <small style="display:block;color:var(--text-muted)">${esc(detail)}</small></span>
        <span class="badge badge-${state}">${esc(t('diagnostics.acme_' + event.type))}</span></div>`;
    }).join('') + `<p class="text-muted">${esc(t(acme?.state === 'unavailable'
      ? 'diagnostics.acmeUnavailable'
      : 'diagnostics.acmeCoverage', { hours: acme?.windowHours || 48 }))}</p>`;

    el('diag-ports').innerHTML = `
      <div class="info-list">
        <div class="info-row">
          <span>${t('diagnostics.naivePort', { port: state.config.naivePort || 443 })}</span>
          <span>${data.ports?.naive
            ? `<span class="badge badge-green">${t('diagnostics.open')}</span>`
            : `<span class="badge badge-red">${t('diagnostics.closed')}</span>`}</span>
        </div>
        ${healthRow(t('diagnostics.mieruPortsTitle'), mieruPortsOpen ? 'ok' : 'warn', [
          mieruPorts ? t(`diagnostics.mieruPorts_${mieruPorts.state}`) : '',
          mieruPorts?.configured.length ? describeMieruBindings({ mieruPortBindings: mieruPorts.configured }) : '',
          mieruPorts?.missing?.length ? t('diagnostics.mieruPortsMissing', {
            ports: describeMieruBindings({ mieruPortBindings: mieruPorts.missing }),
          }) : '',
        ].filter(Boolean).join(' · '))}
      </div>`;

    // v1.2.5: caddy-forwardproxy-naive — show Caddyfile + probe_secret status
    const naiveOk = data.naiveVersionOk && data.naiveConfigExists;
    const caddyfileUsers = data.caddyfileUsers ?? data.htpasswdUsers ?? 0;
    const probeSet = data.probeSecretSet ? '✓ set' : '✗ not set';
    el('diag-config').innerHTML = naiveOk
      ? `<span class="badge badge-green">${t('diagnostics.caddyValid') || 'Caddyfile valid ✓'}</span>
         <small style="display:block;margin-top:4px;color:var(--text-muted)">${esc(data.naiveVersion || '')}</small>
         <small style="color:var(--text-muted)">Caddyfile users: ${caddyfileUsers} &nbsp;|&nbsp; probe_secret: ${probeSet}</small>`
      : `<span class="badge badge-red">${t('diagnostics.naiveInvalid') || 'caddy-naive WARN'}</span>
         <pre class="mini-log mt-2">${esc(data.naiveVersion || 'binary not found or version empty')}</pre>`;

    el('diag-mita-status').textContent = data.mitaStatus || t('diagnostics.noOutput') || '—';
    const mita = data.mitaConfig || {};
    el('diag-mita-config').textContent = mita.exists
      ? `${mita.validJson ? 'valid JSON' : 'invalid JSON'} · users=${mita.users ?? 0} · port bindings=${mita.portBindings ?? 0}`
      : (t('diagnostics.noOutput') || '—');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function exportDiagnostics() {
  const btn = document.querySelector('[data-action="export-diagnostics"]');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch(apiUrl('/api/diagnostics/export'), { credentials: 'include' });
    if (res.status === 401) { redirectToLogin(); return; }
    if (!res.ok) throw new Error(await res.text());
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const filename = cd.match(/filename="(.+)"/)?.[1] || 'vertaflux-diagnostics.json';
    downloadBlob(blob, filename);
    toast(t('diagnostics.exported') || 'Diagnostic report downloaded', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ══════════════════════════════════════════════════════════════
// SERVICE CONTROL
// ══════════════════════════════════════════════════════════════

function renderServiceActions(service, active) {
  const start = document.querySelector(`[data-svc="${service}"][data-svc-action="start"]`);
  if (!start) return;
  const menu = start.parentElement.querySelector('.service-actions');
  if (typeof active !== 'boolean') return;
  start.hidden = active;
  menu.hidden = !active;
  if (!active) menu.open = false;
}

async function svcAction(service, action) {
  if (action !== 'start' && !confirm(t('service.disconnectConfirm', { service }))) return;
  try {
    await api('POST', `/api/service/${service}/${action}`, null, { silent: true });
    toast(t('service.actionOk', { service, action }) || `${service} ${action} OK`, 'success');
    setTimeout(loadDashboard, 1500);
  } catch (err) {
    toast(t('service.actionFail', { service, action, msg: err.message }) || err.message, 'error');
  }
}

// ══════════════════════════════════════════════════════════════
// WEBSOCKET — live metrics
// ══════════════════════════════════════════════════════════════

let panelAvailability = 'checking';
let panelFailures = 0;
let panelProbeTimer;
let panelProbePending = false;
let panelConnectionGeneration = 0;
let metricsLastSeen = 0;
let metricsAttemptedAt = 0;

function renderPanelConnection() {
  const status = panelAvailability === 'online' && !metricsLastSeen ? 'metricsReconnecting' : panelAvailability;
  const indicator = el('ws-dot');
  const label = t(`topbar.connection.${status}`);
  const color = status === 'online' ? 'connected' : ['unreachable', 'serverError', 'accessDenied'].includes(status) ? 'error' : 'pending';
  indicator.className = `status-dot ${color}`;
  indicator.parentElement.title = label;
  const text = el('panel-connection-label');
  if (text.textContent !== label) text.textContent = label;
}

async function probePanelConnection() {
  if (!state.authenticated || panelProbePending || document.hidden) return;
  const generation = panelConnectionGeneration;
  panelProbePending = true;
  try {
    const response = await fetch(apiUrl('/api/me'), { credentials: 'include', cache: 'no-store',
      signal: AbortSignal.timeout(4000) });
    if (generation !== panelConnectionGeneration) return;
    if (response.status === 401) { redirectToLogin(); return; }
    const session = response.ok ? await response.json().catch(() => null) : null;
    if (generation !== panelConnectionGeneration) return;
    panelFailures = 0;
    panelAvailability = response.status === 403 ? 'accessDenied'
      : session?.authenticated === true ? 'online' : 'serverError';
  } catch {
    if (generation !== panelConnectionGeneration) return;
    panelAvailability = ++panelFailures >= 2 ? 'unreachable' : 'checking';
  } finally {
    if (generation === panelConnectionGeneration) {
      panelProbePending = false;
      renderPanelConnection();
    }
  }
}

function startPanelConnection() {
  stopPanelConnection();
  renderPanelConnection();
  probePanelConnection();
  connectWebSocket();
  panelProbeTimer = setInterval(() => {
    if (document.hidden) return;
    if (state.ws && Date.now() - (metricsLastSeen || metricsAttemptedAt) > 20000) state.ws.close();
    probePanelConnection();
  }, 8000);
  document.addEventListener('visibilitychange', probePanelConnection);
}

function stopPanelConnection() {
  panelConnectionGeneration++;
  clearInterval(panelProbeTimer);
  clearTimeout(state.wsReconnectTimer);
  state.wsReconnectTimer = null;
  document.removeEventListener('visibilitychange', probePanelConnection);
  const ws = state.ws;
  state.ws = null;
  if (ws) ws.close();
  metricsLastSeen = 0;
  panelAvailability = 'checking';
  panelFailures = 0;
  panelProbePending = false;
}

function connectWebSocket() {
  if (!state.authenticated || state.ws) return;
  if (state.wsReconnectTimer) clearTimeout(state.wsReconnectTimer);
  state.wsReconnectTimer = null;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  // BUG-140: carry webBasePath so Caddy's handle_path matches and strips it.
  const wsUrl = `${proto}//${location.host}${BASE_PATH}/ws`;

  try {
    const ws = new WebSocket(wsUrl);
    state.ws = ws;
    metricsAttemptedAt = Date.now();

    ws.onmessage = e => {
      if (state.ws !== ws) return;
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === 'metrics') {
          metricsLastSeen = Date.now();
          renderPanelConnection();
          if (state.currentPage === 'monitoring') {
            el('m-cpu').textContent  = `${msg.cpu}%`;
            el('m-ram').textContent  = `${fmtMB(msg.ramUsedMB)}/${fmtMB(msg.ramTotalMB)}`;
          }
          if (state.currentPage === 'dashboard') {
            el('d-naive-status').innerHTML = badge(msg.naive, t('dashboard.active'), t('dashboard.inactive'));
            el('d-mieru-status').innerHTML = badge(msg.mieru, t('dashboard.active'), t('dashboard.inactive'));
            renderServiceActions('naive', msg.naive);
            renderServiceActions('mita', msg.mieru);
            const cpuEl = el('d-cpu');
            if (cpuEl) { cpuEl.textContent = `${msg.cpu}%`; setProgress('d-cpu-bar', msg.cpu); }
          }
        }
      } catch {}
    };

    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.ws = null;
      metricsLastSeen = 0;
      renderPanelConnection();
      probePanelConnection();
      state.wsReconnectTimer = setTimeout(connectWebSocket, 5000);
    };
    ws.onerror = () => ws.close();
  } catch {
    state.wsReconnectTimer = setTimeout(connectWebSocket, 5000);
  }
}

// ══════════════════════════════════════════════════════════════
// HTTP HELPER (Bug 10: 401 auto-redirect; toast on all errors)
// ══════════════════════════════════════════════════════════════

async function api(method, path, body, apiOpts = {}) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    signal: apiOpts.signal,
  };
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && state.csrfToken)
    opts.headers['X-CSRF-Token'] = state.csrfToken;
  if (body) opts.body = JSON.stringify(body);

  // v1.9.7 (BUG user-edit race): after a user CRUD the server reloads Caddy in
  // the background (BUG-176). Caddy reverse-proxies the panel, so a follow-up
  // GET (e.g. loadUsers() refresh) can briefly hit a connection drop and fetch()
  // rejects with a TypeError ("Failed to fetch") — even though the write already
  // succeeded. That surfaced as a scary "failed" on an edit that actually saved.
  //
  // Fix: allow a SILENT retry for idempotent GETs on a *transport* error only
  // (never on an HTTP status — a real 4xx/5xx is still reported immediately, and
  // mutations are never retried so we can't double-write). Opt-in via
  // apiOpts.retry so normal calls are unchanged.
  const retries = (method === 'GET' && apiOpts.retry) ? apiOpts.retry : 0;
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(apiUrl(path), opts);
      break;                                   // got an HTTP response (any status)
    } catch (netErr) {
      // Transport-level failure (server briefly unreachable during a reload).
      if (attempt < retries) {
        await new Promise(r => setTimeout(r, apiOpts.retryDelay || 1200));
        continue;
      }
      throw netErr;                            // out of retries → let caller decide
    }
  }

  const ct   = res.headers.get('Content-Type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (data && typeof data === 'object' && data.csrfToken) state.csrfToken = data.csrfToken;

  // Bug 10: auto-redirect authenticated sessions on 401, while preserving the
  // structured login error needed for the optional second-factor prompt.
  if (res.status === 401) {
    if (path !== '/api/login') redirectToLogin();
    const authError = new Error((data && data.error) || t('login.invalidCreds') || 'Session expired');
    if (data && typeof data === 'object' && data.code) authError.code = data.code;
    throw authError;
  }

  if (!res.ok) {
    const msg = (typeof data === 'object' && data.error) ? data.error : String(data);
    const errMsg = msg || `HTTP ${res.status}`;
    if (!apiOpts.silent) toast(errMsg, 'error');   // Bug 10: always show toast on error
    const error = new Error(errMsg);
    error.status = res.status;
    if (typeof data?.code === 'string') error.code = data.code;
    if (error.code === 'HY2_TLS_DOMAIN_UNVERIFIED') error.tlsState = data.tlsState;
    throw error;
  }
  return data;
}

// Redirect back to login screen (Bug 10)
function redirectToLogin() {
  if (!state.authenticated) return;
  state.authenticated = false;
  stopPanelConnection();
  document.getElementById('app').classList.add('hidden');
  document.getElementById('page-login').classList.add('active');
  toast(t('login.sessionExpired') || 'Session expired — please log in again', 'error');
}

// ══════════════════════════════════════════════════════════════
// UI HELPERS
// ══════════════════════════════════════════════════════════════

function el(id) { return document.getElementById(id); }

/**
 * v1.2.5: disabled-button + spinner pattern for all submit handlers.
 * Prevents double-submit and gives visual feedback during async ops.
 */
function setBtnBusy(btn, busy) {
  if (!btn) return;
  if (busy) {
    btn.dataset.origText = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner" aria-hidden="true"></span>${btn.dataset.origText}`;
  } else {
    btn.disabled = false;
    if (btn.dataset.origText) {
      btn.innerHTML = btn.dataset.origText;
      delete btn.dataset.origText;
    }
  }
}

function esc(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Safe JSON.parse with fallback */
function safeParseJSON(str, fallback) {
  try { return JSON.parse(str); } catch { return fallback; }
}

function badge(active, trueLabel, falseLabel) {
  return active
    ? `<span class="badge badge-green">● ${trueLabel}</span>`
    : `<span class="badge badge-red">● ${falseLabel}</span>`;
}

function infoList(rows) {
  return rows.map(([k, v]) =>
    `<div class="info-row"><span>${esc(k)}</span><span>${esc(String(v ?? '—'))}</span></div>`
  ).join('');
}

function setProgress(id, pct) {
  const el2 = document.getElementById(id);
  if (!el2) return;
  const p = Math.max(0, Math.min(100, pct));
  el2.style.width = `${p}%`;
  el2.classList.toggle('warn',   p > 70 && p <= 85);
  el2.classList.toggle('danger', p > 85);
}

// BUG-168: `ok` may be a boolean (legacy ok/err) OR a severity string
//   ('success' | 'warning' | 'error'). A 'warning' renders yellow and stays
//   longer (the WARP provider-block explanation is long and important).
function showMsg(id, text, ok) {
  const el2 = document.getElementById(id);
  if (!el2) return;
  let cls, ttl = 6000;
  if (ok === 'warning' || ok === 'warn') { cls = 'warn'; ttl = 16000; }
  else if (ok === 'success' || ok === true) { cls = 'ok'; }
  else if (ok === 'error' || ok === false) { cls = 'err'; }
  else { cls = ok ? 'ok' : 'err'; }
  el2.textContent = text;
  el2.className = `msg-inline ${cls}`;
  el2.classList.remove('hidden');
  // Allow long, persistent warnings to be dismissed manually; auto-hide others.
  if (el2._hideTimer) clearTimeout(el2._hideTimer);
  el2._hideTimer = setTimeout(() => el2.classList.add('hidden'), ttl);
}

function fmtDate(iso) {
  if (!iso) return '—';
  try {
    const opts = { day: '2-digit', month: 'short', year: 'numeric' };
    return new Date(iso).toLocaleDateString(currentLang === 'ru' ? 'ru-RU' : 'en-GB', opts);
  } catch { return iso; }
}

/** Blocker 14: "Last seen N min/h/d ago" */
function fmtLastSeen(iso) {
  if (!iso) return '—';
  try {
    const diffMs  = Date.now() - new Date(iso).getTime();
    if (diffMs < 0) return fmtDate(iso);
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1)  return currentLang === 'ru' ? 'только что' : 'just now';
    if (diffMin < 60) return currentLang === 'ru' ? `${diffMin} мин. назад` : `${diffMin} min ago`;
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24)   return currentLang === 'ru' ? `${diffH} ч. назад`   : `${diffH}h ago`;
    const diffD = Math.floor(diffH / 24);
    return currentLang === 'ru' ? `${diffD} д. назад` : `${diffD}d ago`;
  } catch { return iso; }
}

function fmtMB(mb) {
  if (!mb) return '0 MB';
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function fmtNum(n) {
  return Number.isFinite(n) ? n.toFixed(1) : '—';
}

function fmtUptime(seconds) {
  if (!seconds) return '—';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function togglePw(inputId) {
  const input = document.getElementById(inputId);
  if (!input) return;
  input.type = input.type === 'password' ? 'text' : 'password';
}

// Bug 35 / feature: fetch a safe random password and fill the user form field.
async function generatePassword() {
  const input = document.getElementById('u-password');
  if (!input) return;
  try {
    const data = await api('GET', '/api/password/generate?length=16');
    if (data && data.password) {
      input.value = data.password;
      input.type = 'text';            // reveal so the admin can see/copy it
      await copyWithFeedback(data.password, 'users.passwordGenerated');
    }
  } catch (err) { toast(err.message, 'error'); }
}

// Copy the current value of the user-password field to the clipboard.
async function copyPasswordField() {
  const input = document.getElementById('u-password');
  if (!input || !input.value) {
    toast(t('users.passwordEmpty') || 'Password field is empty', 'error');
    return;
  }
  const copied = await copyWithFeedback(input.value, 'users.passwordCopied');
  if (!copied) { input.type = 'text'; input.select(); }
}

async function copyWithFeedback(text, successKey) {
  const copied = await copyToClipboard(text);
  toast(t(copied ? successKey : 'config.copyFailed'), copied ? 'success' : 'error');
  return copied;
}

async function copyToClipboard(text) {
  if (navigator.clipboard) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch { /* Try the local selection fallback. */ }
  }
  const focused = document.activeElement;
  const input = document.createElement('textarea');
  input.value = text;
  input.style.cssText = 'position:fixed;opacity:0';
  (focused?.closest('dialog[open]') || document.body).appendChild(input);
  try {
    input.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    input.remove();
    focused?.focus();
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function toast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const t_el = document.createElement('div');
  t_el.className = `toast ${type}`;
  const icons = { success: '✓', error: '✗', info: 'ℹ' };
  t_el.innerHTML = `<span style="font-weight:700;font-size:14px">${icons[type] || 'ℹ'}</span><span>${esc(message)}</span>`;
  container.appendChild(t_el);
  setTimeout(() => {
    t_el.style.opacity = '0';
    t_el.style.transform = 'translateX(20px)';
    t_el.style.transition = 'all 0.3s';
    setTimeout(() => t_el.remove(), 300);
  }, 4000);
}
