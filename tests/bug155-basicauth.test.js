/**
 * BUG-155 (HIGH): a polluted panelBasicAuthHash (apt/needrestart stdout captured
 * by an old installer) must NEVER reach the Caddyfile. These tests assert that
 * renderPanelBlock() sieves the hash down to a single valid bcrypt token (or
 * emits no basic_auth line at all when none is present), so the generated
 * Caddyfile always validates and caddy-naive never enters a failed-loop.
 */
const fs   = require('node:fs');
const os   = require('node:os');
const path = require('path');
const vm   = require('node:vm');
const tpl  = require(path.join(__dirname, '..', 'panel', 'server', 'caddyTemplate.js'));
const { applyFileTransaction } = require('../panel/server/fileTransaction');

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { console.log(`  \u2713 ${name}`); pass++; }
  else      { console.log(`  \u2717 ${name}`); fail++; }
}
// Count actual `basic_auth` DIRECTIVE lines (ignore the header comment which
// contains the words "basic_auth" in prose).
function baDirectives(block) {
  return (block.split('\n').filter(l => /^\s*basic_auth\b/.test(l))).length;
}
function hasBaDirective(block) { return baDirectives(block) > 0; }

// A genuine bcrypt hash has a 53-char body (total length 60).
const CLEAN = '$2a$12$.VJ5i4YcgO816PmEG4Gju.NPxD80CLKCHgFJD94F0yGbSWgcW6w02';

const baseCfg = {
  exposePanel: true,
  panelDomain: 'panel.example.com',
  adminEmail: 'a@b.com',
  panelBasicAuthUser: 'admin',
  webBasePath: 'secret123',
  panelPort: 3000,
  panelStubPage: '/var/www/panel-stub/index.html',
};

console.log('\n[1] polluted hash (the exact field dump) → single clean basic_auth line');
{
  const polluted = [
    'Selecting previously unselected package libapr1t64...',
    '(Reading database ... 45%',
    '(Reading database ... 100%',
    'Unpacking apache2-utils ...',
    'Setting up apache2-utils ...',
    'Running kernel seems to be up-to-date.',
    'No services need to be restarted.',
    CLEAN,
  ].join('\n');
  const block = tpl.renderPanelBlock({ ...baseCfg, panelBasicAuthHash: polluted });
  check('basic_auth directive appears exactly once', baDirectives(block) === 1);
  check('clean bcrypt hash is present', block.includes(CLEAN));
  check('no apt/needrestart garbage leaked', !/Unpacking|Selecting|Reading database|kernel|services need/.test(block));
  // The block uses a unique panel realm and contains one clean credential.
  check('basic_auth block is well-formed (user + single-line hash)',
        /basic_auth bcrypt "VertaFlux Panel" \{\s*\n\s*admin \$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}\s*\n\s*\}/.test(block));
}

console.log('\n[2] clean hash passes through unchanged');
{
  const block = tpl.renderPanelBlock({ ...baseCfg, panelBasicAuthHash: CLEAN });
  check('clean hash emitted verbatim', block.includes(`admin ${CLEAN}`));
  check('exactly one basic_auth directive', baDirectives(block) === 1);
  check('panel-specific realm is emitted', block.includes('basic_auth bcrypt "VertaFlux Panel" {'));
}

console.log('\n[3] hash with no valid bcrypt → NO basic_auth line (valid Caddyfile, no auth)');
{
  const junk = 'Unpacking apache2-utils ...\nSetting up apache2-utils ...';
  const block = tpl.renderPanelBlock({ ...baseCfg, panelBasicAuthHash: junk });
  check('no basic_auth directive emitted', !hasBaDirective(block));
  check('no garbage leaked', !/Unpacking|Setting up/.test(block));
  check('panel block still rendered (reverse_proxy present)', /reverse_proxy 127\.0\.0\.1:3000/.test(block));
}

console.log('\n[4] empty hash → no basic_auth line');
{
  const block = tpl.renderPanelBlock({ ...baseCfg, panelBasicAuthHash: '' });
  check('no basic_auth directive', !hasBaDirective(block));
}

console.log('\n[5] $2a and $2b variants are accepted');
{
  const a = '$2a$12$.VJ5i4YcgO816PmEG4Gju.NPxD80CLKCHgFJD94F0yGbSWgcW6w02';
  const b = '$2b$10$.VJ5i4YcgO816PmEG4Gju.NPxD80CLKCHgFJD94F0yGbSWgcW6w02';
  check('$2a accepted', tpl.renderPanelBlock({ ...baseCfg, panelBasicAuthHash: a }).includes(`admin ${a}`));
  check('$2b accepted', tpl.renderPanelBlock({ ...baseCfg, panelBasicAuthHash: b }).includes(`admin ${b}`));
}

console.log('\n[6] HTTP Basic Auth can be disabled independently');
{
  const config = { ...baseCfg, panelBasicAuthHash: CLEAN };
  const enabled = tpl.renderPanelBlock(config);
  const disabled = tpl.renderPanelBlock({ ...config, panelBasicAuthDisabled: true });
  check('disabling removes just the panel authentication block',
    disabled === enabled.replace(/    basic_auth bcrypt "VertaFlux Panel" \{\n[^\n]*\n    \}\n/, ''));
  check('restoring the switch reuses existing credentials',
    tpl.renderPanelBlock({ ...config, panelBasicAuthDisabled: false }) === enabled);
  check('an invalid flag value does not disable authentication',
    tpl.renderPanelBlock({ ...config, panelBasicAuthDisabled: 'true' }) === enabled);
}

console.log('\n[7] Authenticated settings request and Caddy rollback');
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vertaflux-basic-auth-'));
  try {
    const caddyfile = path.join(directory, 'Caddyfile');
    const server = fs.readFileSync(path.join(__dirname, '../panel/server/index.js'), 'utf8');
    const original = { ...baseCfg, panelBasicAuthHash: CLEAN };
    const commands = [];
    let active = true;
    let failReload = false;
    let persisted;
    let route;
    fs.writeFileSync(caddyfile, tpl.renderPanelBlock(original));

    const sandbox = vm.createContext({
      app: { post: (_path, ...handlers) => { route = handlers; } },
      applyFileTransaction,
      caddyHandoverPending: () => false,
      buildCaddyfile: tpl.renderPanelBlock,
      collectCaddyError: () => 'injected reload failure',
      configMatches: (file, content) => fs.readFileSync(file, 'utf8') === content,
      cfg: { ...original },
      execSync: command => {
        commands.push(command);
        if (command.includes('is-active')) return Buffer.from(active ? 'active' : 'inactive');
        if (command === 'systemctl reload caddy-naive' && failReload) throw Error('reload rejected');
        return Buffer.from('');
      },
      fixCaddyPerms: () => {},
      getAllUsers: () => [],
      lastCaddyError: '',
      resolvedCaddyFile: caddyfile,
      saveConfig: () => { persisted = { ...sandbox.cfg }; return true; },
      unitIsActive: () => active,
      validateCaddyfile: () => ({ ok: true }),
      USERNAME_RE: /^[a-zA-Z0-9_.-]{1,64}$/,
    });
    vm.runInContext(server.slice(server.indexOf('function requireAuth('),
      server.indexOf("app.get('/api/maintenance'")), sandbox);
    vm.runInContext(server.slice(server.indexOf('function applyCaddyConfig('),
      server.indexOf('// Pull the real reason')), sandbox);
    vm.runInContext(server.slice(server.indexOf('function isValidBcrypt('),
      server.indexOf('// ── BUG-141: custom panel-stub')), sandbox);

    const request = (body, authenticated = true) => {
      const req = { body, session: { authenticated }, path: '/api/panel/external-access' };
      const res = { code: 200, status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
      route[0](req, res, () => route[1](req, res));
      return res;
    };
    const toggle = enabled => ({ enabled: true, basicAuthEnabled: enabled });
    check('panel sign-in is required to change the setting', request(toggle(false), false).code === 401);
    check('a non-boolean flag is rejected', request(toggle('false')).code === 400);
    const disabled = request(toggle(false));
    if (disabled.code !== 200) console.error(disabled.data);
    check('authorized disable keeps credential and removes the browser prompt',
      disabled.code === 200 && persisted.panelBasicAuthDisabled === true &&
      persisted.panelBasicAuthHash === CLEAN && !hasBaDirective(fs.readFileSync(caddyfile, 'utf8')));
    check('older clients that omit the switch preserve the setting',
      request({ enabled: true }).code === 200 && persisted.panelBasicAuthDisabled === true);
    check('re-enable uses the saved password without a restart',
      request(toggle(true)).code === 200 && hasBaDirective(fs.readFileSync(caddyfile, 'utf8')) &&
      commands.includes('systemctl reload caddy-naive') && !commands.some(cmd => /\brestart\b/.test(cmd)));
    failReload = true;
    check('a failed reload restores settings and Caddyfile without a restart',
      request(toggle(false)).code === 500 && persisted.panelBasicAuthDisabled === false &&
      hasBaDirective(fs.readFileSync(caddyfile, 'utf8')) && !commands.some(cmd => /\brestart\b/.test(cmd)));
    active = false;
    check('a toggle on an inactive service cannot start it by restarting',
      request(toggle(false)).code === 500 && persisted.panelBasicAuthDisabled === false &&
      !commands.some(cmd => /\brestart\b/.test(cmd)));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

console.log(`\nResult: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
