'use strict';

const { isIP } = require('node:net');
const { domainToASCII } = require('node:url');

function dnsHost(value) {
  if (typeof value !== 'string' || /[\s/:@?#%\\]/u.test(value.trim())) return '';
  const host = domainToASCII(value.trim()).toLowerCase().replace(/\.$/, '');
  if (isIP(host) || host.length > 253 || host.endsWith('.localhost')) return '';
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)
    ? host : '';
}

function hasPublicVpnHost(value) {
  if (typeof value !== 'string') return false;
  const host = value.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host) === 4) return !host.startsWith('127.') && host !== '0.0.0.0';
  if (isIP(host) === 6) return !['::', '::1'].includes(new URL(`http://[${host}]`).hostname.slice(1, -1)) &&
    !host.startsWith('::ffff:');
  return !!dnsHost(host);
}

function normalizeAcmeEmail(value) {
  const [local, host, extra] = (typeof value === 'string' ? value.trim() : '').split('@');
  const dns = dnsHost(host);
  return dns && extra === undefined && /^[a-z0-9_+.%=-]{1,64}$/i.test(local) ? `${local}@${dns}` : '';
}

function dedicatedSubscriptionHost(config) {
  const address = String(config.subBaseUrl || '').trim().match(/^(?:https:\/\/)?([^\/:?#@]+)(?::443)?\/*$/i);
  const host = address && dnsHost(address[1]);
  return host && host !== dnsHost(config.domain) && (!config.exposePanel || host !== dnsHost(config.panelDomain)) ? host : '';
}

function domainTlsSettings(mode, value, label) {
  if (!['inherit', 'public', 'internal'].includes(mode)) throw new Error('Invalid ' + label + ' TLS mode');
  if (typeof value !== 'string') throw new Error('Enter a valid ' + label + ' ACME email address');
  const email = normalizeAcmeEmail(value);
  if (!email && (mode === 'public' || value.trim())) throw new Error('Enter a valid ' + label + ' ACME email address');
  return { mode, email };
}

function subscriptionTlsSettings(mode = 'inherit', value = '') {
  const clean = domainTlsSettings(mode, value, 'subscription');
  return { subTlsMode: clean.mode, subTlsEmail: clean.email };
}

function vpnTlsSettings(mode = 'inherit', value = '') {
  const clean = domainTlsSettings(mode, value, 'VPN');
  return { vpnTlsMode: clean.mode, vpnTlsEmail: clean.email };
}

function endpointChanges(input, current) {
  const changes = {};
  if (input.domain !== undefined && input.domain !== current.domain) {
    const domain = dnsHost(input.domain);
    if (!domain) throw new Error('Enter a public DNS name for the VPN');
    changes.domain = domain;
    const oldHost = dnsHost(current.domain);
    // Named profiles resolve their host from config.domain when rendered.
    // The original XHTTP profile stores its public hostname explicitly.
    if (oldHost && oldHost !== domain && dnsHost(current.vlessXhttp?.host) === oldHost) {
      changes.vlessXhttp = { ...current.vlessXhttp, host: domain };
    }
  }
  if (input.adminEmail !== undefined && input.adminEmail !== current.adminEmail) {
    const email = normalizeAcmeEmail(input.adminEmail);
    if (!email) throw new Error('Enter a valid ACME email address');
    changes.adminEmail = email;
  }
  if (input.subBaseUrl !== undefined && input.subBaseUrl !== current.subBaseUrl) {
    if (typeof input.subBaseUrl !== 'string') throw new Error('Enter an HTTPS subscription domain');
    const raw = input.subBaseUrl.trim();
    const value = raw.match(/^(?:https:\/\/)?([^\/:?#@]+)(?::443)?\/*$/i);
    const host = value && dnsHost(value[1]);
    if (raw && !host) throw new Error('Enter an HTTPS subscription domain without a path');
    changes.subBaseUrl = host ? `https://${host}` : '';
  }
  const next = { ...current, ...changes };
  if (Object.keys(changes).length && next.exposePanel && next.panelDomain) {
    const admin = dnsHost(next.panelDomain);
    const sub = dnsHost(String(next.subBaseUrl || '').replace(/^https?:\/\//i, '').replace(/\/+$/, ''));
    if (admin && (admin === dnsHost(next.domain) || admin === sub))
      throw new Error('Use a separate DNS name for the public administration panel');
  }
  if (Object.hasOwn(input, 'subTlsMode') || Object.hasOwn(input, 'subTlsEmail')) {
    const mode = Object.hasOwn(input, 'subTlsMode') ? input.subTlsMode : current.subTlsMode;
    const email = Object.hasOwn(input, 'subTlsEmail') ? input.subTlsEmail : current.subTlsEmail;
    const tls = subscriptionTlsSettings(mode, email);
    if (tls.subTlsMode !== 'inherit' && !dedicatedSubscriptionHost(next))
      throw new Error('A separate HTTPS subscription domain is required for its own TLS mode');
    for (const [key, value] of Object.entries(tls))
      if (value !== (current[key] ?? (key === 'subTlsMode' ? 'inherit' : ''))) changes[key] = value;
  }
  if (Object.hasOwn(input, 'vpnTlsMode') || Object.hasOwn(input, 'vpnTlsEmail')) {
    const mode = Object.hasOwn(input, 'vpnTlsMode') ? input.vpnTlsMode : current.vpnTlsMode;
    const email = Object.hasOwn(input, 'vpnTlsEmail') ? input.vpnTlsEmail : current.vpnTlsEmail;
    const tls = vpnTlsSettings(mode, email);
    if (tls.vpnTlsMode === 'public' && !dnsHost(next.domain))
      throw new Error('A DNS name is required for public VPN TLS');
    for (const [key, value] of Object.entries(tls)) {
      if (value !== (current[key] ?? (key === 'vpnTlsMode' ? 'inherit' : ''))) changes[key] = value;
    }
  }
  return changes;
}

module.exports = { endpointChanges, hasPublicVpnHost, dedicatedSubscriptionHost, subscriptionTlsSettings, vpnTlsSettings, normalizeAcmeEmail, dnsHost };
