'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { dedicatedSubscriptionHost, subscriptionTlsSettings, normalizeAcmeEmail } = require('./publicEndpoints');

const LETS_ENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';

function renderSubscriptionTls(config) {
  const { subTlsMode, subTlsEmail } = subscriptionTlsSettings(config.subTlsMode, config.subTlsEmail);
  if (subTlsMode === 'inherit') return '  tls ' + String(config.adminEmail || '').trim();
  if (subTlsMode === 'internal') return '  tls internal';
  return [
    '  tls {',
    '    issuer acme {',
    '      dir ' + LETS_ENCRYPT,
    '      email ' + subTlsEmail,
    '    }',
    '  }',
  ].join('\\n');
}

function adapt(caddy, caddyfile) {
  return JSON.parse(execFileSync(caddy, ['adapt', '--config', caddyfile, '--adapter', 'caddyfile'], {
    cwd: path.dirname(caddyfile), encoding: 'utf8', timeout: 5000,
    maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

// Preserve a manually configured Let's Encrypt site on legacy installations
// that otherwise generate internal TLS for every host. An explicitly saved
// mode is authoritative, and custom issuer settings require an admin decision.
function adoptSubscriptionTls(config, caddy, caddyfile, readConfig = adapt) {
  if (Object.hasOwn(config, 'subTlsMode') || String(config.adminEmail || '').trim() !== 'internal') return false;
  const host = dedicatedSubscriptionHost(config);
  if (!host) return false;
  let live;
  try { live = readConfig(caddy, caddyfile); }
  catch { return false; }
  const policy = live?.apps?.tls?.automation?.policies?.find(candidate =>
    candidate.subjects?.length === 1 && candidate.subjects[0] === host);
  const issuer = policy?.issuers?.[0];
  if (live?.storage || policy?.storage || policy?.on_demand || policy?.managers?.length ||
      policy?.issuers?.length !== 1 || issuer?.module !== 'acme' ||
      (issuer.ca && issuer.ca !== LETS_ENCRYPT) ||
      Object.keys(issuer).some(key => !['module', 'ca', 'email'].includes(key))) return false;
  const email = normalizeAcmeEmail(issuer.email);
  if (!email) return false;
  Object.assign(config, { subTlsMode: 'public', subTlsEmail: email });
  return true;
}

module.exports = { LETS_ENCRYPT, renderSubscriptionTls, adoptSubscriptionTls };
