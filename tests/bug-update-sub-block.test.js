// ─────────────────────────────────────────────────────────────────────────────
// v1.11.2 — update.sh must emit the subscription sub-domain block.
//
// Bug (subscriber report): update.sh's rebuild_caddyfile_direct() rebuilt the
// Caddyfile via caddyTemplate.render({...}) but FORGOT to pass `subBaseUrl`. So
// on a server with subBaseUrl configured in config.json, an update / --repair
// produced a Caddyfile WITHOUT the sub-domain block (handle /sub/* + handle
// /api/federation/*). The sub host then had no TLS cert and /sub returned a
// "TLS internal error" until the panel rebuilt at runtime. index.js's
// buildCaddyfile() passed subBaseUrl correctly — only update.sh was missing it,
// in BOTH the tpl.render() path and the inline fallback.
//
// This test (1) statically asserts update.sh now passes subBaseUrl in the
// tpl.render() call AND builds a subBlock in the inline fallback, and (2)
// functionally proves the shared template emits the sub host only when
// subBaseUrl is present (guards against a future omission).
// ─────────────────────────────────────────────────────────────────────────────
'use strict';
const fs   = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  \u2713 ' + m); } else { fail++; console.log('  \u2717 ' + m); } };

const ROOT      = path.join(__dirname, '..');
const updateSrc = fs.readFileSync(path.join(ROOT, 'update.sh'), 'utf8');
const tpl       = require(path.join(ROOT, 'panel', 'server', 'caddyTemplate.js'));

// Isolate the embedded node rebuild script (between the first quoted heredoc
// `cat > "$rebuild_js" <<'NODE_EOF'` and its closing NODE_EOF) so assertions are
// scoped to the rebuild logic, not unrelated heredocs later in the file.
const hStart = updateSrc.indexOf("cat > \"$rebuild_js\" <<'NODE_EOF'");
ok(hStart >= 0, "rebuild_caddyfile_direct heredoc found in update.sh");
const hEnd = updateSrc.indexOf('\nNODE_EOF', hStart);
const rebuild = updateSrc.slice(hStart, hEnd > 0 ? hEnd : undefined);

console.log('\n[1] update.sh passes subBaseUrl in the tpl.render() path');
ok(/tpl\.render\(\{[\s\S]*subBaseUrl:\s*cfg\.subBaseUrl\s*\|\|\s*''[\s\S]*\},\s*naiveUsers\)/.test(rebuild),
   'tpl.render({...}) includes subBaseUrl: cfg.subBaseUrl || \'\'');

console.log('\n[2] update.sh inline fallback builds a sub-block');
ok(/let\s+subBlock\s*=\s*''/.test(rebuild),
   'inline fallback declares a subBlock');
ok(/cfg\.subBaseUrl/.test(rebuild.slice(rebuild.indexOf('let subBlock'))),
   'inline fallback reads cfg.subBaseUrl');
ok(/handle \/api\/federation\/\*/.test(rebuild),
   'inline fallback sub-block exposes /api/federation/*');
ok(/handle \/sub\/\*/.test(rebuild),
   'inline fallback sub-block exposes /sub/*');
ok(/\]\.join\('\\n'\)\s*\+\s*panelBlock\s*\+\s*subBlock/.test(rebuild),
   'inline fallback appends subBlock to the rendered content');

console.log('\n[3] functional: shared template emits sub host iff subBaseUrl set');
const base = {
  adminEmail: 'a@b.com', domain: 'main.example.com', naivePort: 443,
  fakeSiteDir: '/var/www/fake', fakeSiteUrl: '', probeSecret: '', probeMode: 'bare',
  logFile: '/var/log/caddy-naive/access.log', upstream: '',
  exposePanel: false, panelDomain: '', panelBasicAuthUser: '', panelBasicAuthHash: '',
  webBasePath: '', panelStubPage: '/x', panelPort: 3000,
};
const users = [{ username: 'u1', password: 'p1' }];

const withSub = tpl.render({ ...base, subBaseUrl: 'sub.example.com' }, users);
ok(withSub.includes('sub.example.com {'),
   'render() WITH subBaseUrl emits the sub host block');
ok(withSub.includes('handle /api/federation/*') && withSub.includes('handle /sub/*'),
   'render() WITH subBaseUrl exposes /sub/* and /api/federation/*');

const noSub = tpl.render({ ...base, subBaseUrl: '' }, users);
ok(tpl.render({ ...base, subBaseUrl: 'https://' + base.domain }, users) === noSub,
   'the common domain keeps the original subscription route without a duplicate site');
ok(!noSub.includes('sub.example.com {'),
   'render() WITHOUT subBaseUrl emits NO sub host (single-server unaffected)');

// The main forward_proxy block must still be present either way (no regression).
ok(withSub.includes('forward_proxy') && noSub.includes('forward_proxy'),
   'main forward_proxy block always present (Naive unaffected)');


console.log('\n[4] subscription TLS policy is independent of the global issuer');
const { endpointChanges } = require('../panel/server/publicEndpoints');
const { mergeBackupConfig } = require('../panel/server/backupRestore');
const { LETS_ENCRYPT } = require('../panel/server/subscriptionTls');
const inherited = { ...base, adminEmail: 'internal', subBaseUrl: 'https://sub.example.com' };
const publicRequest = { subTlsMode: 'public', subTlsEmail: 'ops@EXAMPLE.COM' };
const policy = endpointChanges(publicRequest, inherited);
ok(policy.subTlsMode === 'public' && policy.subTlsEmail === 'ops@example.com',
   'config request validates and normalizes a dedicated ACME contact');
const publicSub = { ...inherited, ...policy };
const oldSite = tpl.renderSubBlock(inherited);
const newSite = tpl.renderSubBlock(publicSub);
ok(newSite.includes('\n    issuer acme {\n      dir ' + LETS_ENCRYPT) && newSite.includes('\n      email ops@example.com\n') && !newSite.includes('tls internal'),
   'public subscription TLS uses its own ACME issuer and email');
ok(tpl.render(inherited, users).replace(oldSite, newSite) === tpl.render(publicSub, users),
   'only the dedicated subscription site changes');
ok(tpl.renderSubBlock({ ...publicSub, subTlsMode: 'internal' }).includes('tls internal'),
   'operator may explicitly use the local CA');
ok(tpl.renderSubBlock({ ...publicSub, subBaseUrl: '' }) === '',
   'stored policy is dormant without a dedicated subscription domain');
for (const [body, cfg] of [
  [{ subTlsMode: 'unknown' }, inherited],
  [{ subTlsMode: 'public' }, inherited],
  [{ ...publicRequest, subTlsEmail: 'a@example.com\nissuer internal' }, inherited],
  [publicRequest, { ...inherited, subBaseUrl: 'https://' + inherited.domain }],
]) {
  let rejected = false;
  try { endpointChanges(body, cfg); } catch { rejected = true; }
  ok(rejected, 'rejects invalid TLS mode, contact or shared subscription hostname');
}
ok(mergeBackupConfig(inherited, publicSub, 'backup').subTlsEmail === policy.subTlsEmail,
   'restoring a new backup preserves the explicit contact');
ok(mergeBackupConfig(publicSub, inherited, 'backup').subTlsMode === 'public',
   'restoring an older backup for the same host preserves the live TLS mode');
ok(!mergeBackupConfig(publicSub, { ...inherited, subBaseUrl: 'https://another.example.com' }, 'backup').subTlsMode,
   'an old backup for a different host does not inherit the TLS override');
ok(/subTlsMode:\s*cfg\.subTlsMode[\s\S]*subTlsEmail:\s*cfg\.subTlsEmail/.test(rebuild),
   'updater and repair forward the persisted settings to the renderer');

console.log('\n[5] VPN TLS policy is independent of subscription and global settings');
const vpnPolicy = endpointChanges({ vpnTlsMode: 'public', vpnTlsEmail: 'vpn-ops@EXAMPLE.COM' }, inherited);
const bothPublic = { ...publicSub, ...vpnPolicy };
ok(vpnPolicy.vpnTlsEmail === 'vpn-ops@example.com', 'VPN ACME email is normalized');
ok(tpl.render(bothPublic, []).includes('email vpn-ops@example.com'), 'main renderer uses the saved VPN contact');
ok(tpl.renderSubBlock(bothPublic) === tpl.renderSubBlock(publicSub), 'changing the VPN policy leaves the dedicated subscription policy unchanged');
ok(mergeBackupConfig(bothPublic, publicSub, 'backup').vpnTlsMode === 'public',
   'an old backup for the same VPN domain preserves its explicit policy');
ok(!mergeBackupConfig(bothPublic, { ...publicSub, domain: 'other.example.com' }, 'backup').vpnTlsMode,
   'an old backup for another VPN domain does not inherit the TLS override');
ok(/RB_LIVE_CADDY_FILE="\$CADDY_FILE"/.test(updateSrc) &&
   /adoptVpnTls\?\.\(cfg, caddy, LIVE_CADDY_FILE, undefined, true\)/.test(rebuild),
   'update reads the old live Caddyfile, not the empty candidate, before rebuild');
const { adoptVpnTls } = require('../panel/server/subscriptionTls');
const manualMain = { ...publicSub, adminEmail: 'internal' };
const custom = () => ({ apps: { tls: { automation: { policies: [{
  subjects: [manualMain.domain], issuers: [{ module: 'acme', ca: 'https://other.example.com/directory', email: 'vpn-ops@example.com' }],
}] } } } });
let customRejected = false;
try { adoptVpnTls(manualMain, '', '', custom, true); } catch { customRejected = true; }
ok(customRejected && !manualMain.vpnTlsMode,
   'the rebuild refuses an unrepresentable public issuer rather than replacing it with internal TLS');

console.log(`\n${fail === 0 ? '\u2705' : '\u274c'} bug-update-sub-block: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
