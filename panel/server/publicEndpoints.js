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

function endpointChanges(input, current) {
  const changes = {};
  if (input.domain !== undefined && input.domain !== current.domain) {
    const domain = dnsHost(input.domain);
    if (!domain) throw new Error('Enter a public DNS name for the VPN');
    changes.domain = domain;
    const oldHost = dnsHost(current.domain);
    if (oldHost && oldHost !== domain) {
      const followsVpn = profile => dnsHost(profile?.host) === oldHost;
      if (followsVpn(current.vlessXhttp)) changes.vlessXhttp = { ...current.vlessXhttp, host: domain };
      const followsVpnXhttp = profile => profile?.type === 'xhttp' && followsVpn(profile);
      if (Array.isArray(current.vlessNamedProfiles) && current.vlessNamedProfiles.some(followsVpnXhttp)) {
        changes.vlessNamedProfiles = current.vlessNamedProfiles.map(profile =>
          followsVpnXhttp(profile) ? { ...profile, host: domain } : profile);
      }
    }
  }
  if (input.adminEmail !== undefined && input.adminEmail !== current.adminEmail) {
    const email = typeof input.adminEmail === 'string' ? input.adminEmail.trim() : '';
    const [local, host, extra] = email.split('@');
    const dns = dnsHost(host);
    if (!dns || extra !== undefined || !/^[a-z0-9_+.%=-]{1,64}$/i.test(local))
      throw new Error('Enter a valid ACME email address');
    changes.adminEmail = `${local}@${dns}`;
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
  return changes;
}

module.exports = { endpointChanges, hasPublicVpnHost };
