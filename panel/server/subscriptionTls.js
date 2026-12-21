'use strict';

const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { dedicatedSubscriptionHost, subscriptionTlsSettings, vpnTlsSettings, normalizeAcmeEmail, dnsHost } = require('./publicEndpoints');

const LETS_ENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';

function renderTls(mode, email, inherited) {
  if (mode === 'inherit') return '  tls ' + String(inherited || '').trim();
  if (mode === 'internal') return '  tls internal';
  return [
    '  tls {',
    '    issuer acme {',
    '      dir ' + LETS_ENCRYPT,
    '      email ' + email,
    '    }',
    '  }',
  ].join('\n');
}

function renderSubscriptionTls(config) {
  const { subTlsMode, subTlsEmail } = subscriptionTlsSettings(config.subTlsMode, config.subTlsEmail);
  return renderTls(subTlsMode, subTlsEmail, config.adminEmail);
}

function renderVpnTls(config) {
  const { vpnTlsMode, vpnTlsEmail } = vpnTlsSettings(config.vpnTlsMode, config.vpnTlsEmail);
  return renderTls(vpnTlsMode, vpnTlsEmail, config.adminEmail);
}

function adapt(caddy, caddyfile) {
  return JSON.parse(execFileSync(caddy, ['adapt', '--config', caddyfile, '--adapter', 'caddyfile'], {
    cwd: path.dirname(caddyfile), encoding: 'utf8', timeout: 5000,
    maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

// Adopt only policies the renderer can represent. Saved choices take precedence.
function simplePublicEmail(live, policy) {
  const issuer = policy?.issuers?.[0];
  if (live?.storage || policy?.storage || policy?.on_demand || policy?.managers?.length ||
      policy?.issuers?.length !== 1 || issuer?.module !== 'acme' ||
      (issuer.ca && issuer.ca !== LETS_ENCRYPT) ||
      Object.keys(issuer).some(key => !['module', 'ca', 'email'].includes(key))) return '';
  return normalizeAcmeEmail(issuer.email);
}

function adoptSiteTls(config, caddy, caddyfile, site, readConfig, strict = false) {
  const vpn = site === 'vpn';
  const prefix = vpn ? 'vpnTls' : 'subTls';
  const legacyInternal = String(config.adminEmail || '').trim() === 'internal';
  if (Object.hasOwn(config, prefix + 'Mode') || (!vpn && !legacyInternal)) return false;
  const host = vpn ? dnsHost(config.domain) : dedicatedSubscriptionHost(config);
  if (!host) return false;
  let live;
  try { live = readConfig(caddy, caddyfile); }
  catch {
    if (strict && vpn && existsSync(caddyfile))
      throw new Error('Could not inspect the active VPN TLS policy; the existing Caddyfile was kept');
    return false;
  }
  const policies = live?.apps?.tls?.automation?.policies || [];
  const named = policies.find(policy => policy.subjects?.includes(host));
  // The main site also listens on :443. Caddy can express its issuer as the
  // default policy in addition to the hostname policy.
  const policy = named || (vpn && live?.apps?.tls?.certificates?.automate?.includes(host)
    ? policies.find(candidate => !candidate.subjects?.length) : undefined);
  if (vpn && !legacyInternal && policy?.issuers?.[0]?.ca !== LETS_ENCRYPT) return false;
  // Caddy groups identical issuer policies for the two managed domains.
  const subjects = policy?.subjects || [];
  const sharedVpnAndSubscription = subjects.length === 2 &&
    subjects.includes(dnsHost(config.domain)) && subjects.includes(dedicatedSubscriptionHost(config));
  const email = (subjects.length <= 1 || sharedVpnAndSubscription) && simplePublicEmail(live, policy);
  if (!email) {
    if (strict && vpn && policy?.issuers?.some(issuer => issuer.module !== 'internal'))
      throw new Error('The active VPN TLS policy cannot be preserved automatically; the existing Caddyfile was kept');
    return false;
  }
  config[prefix + 'Mode'] = 'public';
  config[prefix + 'Email'] = email;
  return true;
}

function adoptVpnTls(config, caddy, caddyfile, readConfig = adapt, strict = false) {
  return adoptSiteTls(config, caddy, caddyfile, 'vpn', readConfig, strict);
}

function adoptSubscriptionTls(config, caddy, caddyfile, readConfig = adapt) {
  return adoptSiteTls(config, caddy, caddyfile, 'sub', readConfig);
}

module.exports = { LETS_ENCRYPT, renderSubscriptionTls, renderVpnTls, adoptSubscriptionTls, adoptVpnTls };
