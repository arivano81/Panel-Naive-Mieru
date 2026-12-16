'use strict';

const { Resolver } = require('node:dns').promises;
const tls = require('tls');
const { isIP } = require('node:net');
const { hasPublicVpnHost } = require('./publicEndpoints');
const dns = new Resolver({ timeout: 1500, tries: 2 });

function subscriptionTarget(config) {
  const raw = String(config.subBaseUrl || '').trim();
  try {
    const url = new URL(!raw ? `https://${config.domain || ''}` :
      /^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (url.protocol === 'https:') return { role: 'Subscription', host: url.hostname, port: Number(url.port) || 443 };
  } catch { /* Missing or invalid endpoint. */ }
  return null;
}

function diagnosticTargets(config) {
  const targets = [{ role: 'VPN', host: String(config.domain || '').trim().toLowerCase(),
    port: Number(config.naivePort) || 443 }];
  if (config.exposePanel && config.panelDomain)
    targets.push({ role: 'Panel', host: String(config.panelDomain).trim().toLowerCase(), port: 443 });
  const sub = subscriptionTarget(config);
  if (sub) targets.push(sub);
  const endpoints = new Map();
  for (const target of targets) {
    target.host = target.host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const key = `${target.host}:${target.port}`;
    const existing = endpoints.get(key);
    if (existing) existing.roles.push(target.role);
    else endpoints.set(key, { ...target, roles: [target.role] });
  }
  return [...endpoints.values()];
}

function defaultTlsProbe(host, port, timeoutMs = 5000, address = host) {
  return new Promise(resolve => {
    // Observe and label even a rejected certificate. This socket sends no application data.
    const socket = tls.connect({ host: address, port, servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false, checkServerIdentity: (_name, cert) => tls.checkServerIdentity(host, cert) });
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      const validTo = cert && cert.valid_to ? new Date(cert.valid_to) : null;
      const observed = cert?.raw?.length > 0;
      const identityError = observed ? tls.checkServerIdentity(host, cert) : null;
      const ok = observed && socket.authorized && !identityError;
      const validExpiry = validTo && Number.isFinite(validTo.valueOf());
      finish({ ok, validTo: validExpiry ? validTo.toISOString() : null,
        daysRemaining: validExpiry ? Math.floor((validTo - Date.now()) / 86400000) : null,
        issuer: cert?.issuer?.CN || cert?.issuer?.O || null,
        subjectAltName: cert?.subjectaltname || null,
        fingerprint: cert?.fingerprint256 || null,
        hostnameMatches: observed ? !identityError : null,
        error: ok ? null : String(socket.authorizationError || identityError?.code || 'certificate rejected').slice(0, 160) });
    });
    socket.once('error', error => finish({ ok: false, error: String(error.code || error.message).slice(0, 160) }));
  });
}

async function checkDnsTls(config, { resolver = dns, tlsProbe = defaultTlsProbe,
  localTlsProbe = (host, port) => defaultTlsProbe(host, port, 5000, '127.0.0.1') } = {}) {
  const expectedIp = String(config.serverIp || '').trim();
  return Promise.all(diagnosticTargets(config).map(async target => {
    if (!hasPublicVpnHost(target.host)) return {
      ...target, expectedIp: expectedIp || null, addresses: [], ipv4: [], ipv6: [], probeAddress: null,
      dnsOk: false, dnsError: 'public-address-unset',
      certificate: { ok: false, error: 'public-address-unset' }, localCertificate: null, sameCertificate: null,
    };
    const probe = async (fn, address) => {
      try { return await fn(target.host, target.port, 5000, address); }
      catch (error) { return { ok: false, error: String(error.code || error.message).slice(0, 160) }; }
    };
    const family = isIP(target.host);
    const local = probe(localTlsProbe);
    const [v4, v6] = await Promise.allSettled(family
      ? [family === 4 ? [target.host] : [], family === 6 ? [target.host] : []]
      : [resolver.resolve4(target.host), resolver.resolve6(target.host)]);
    const ipv4 = [...new Set(v4.value || [])];
    const ipv6 = [...new Set(v6.value || [])];
    const addresses = [...ipv4, ...ipv6];
    const probeAddress = addresses[0] || null;
    const dnsError = [v4, v6].map(result => result.reason)
      .filter(error => error && !['ENODATA', 'ENOTFOUND'].includes(error.code))
      .map(error => String(error.code || error.message).slice(0, 160)).join(', ') || null;
    const dnsOk = addresses.length > 0 && (!expectedIp || addresses.includes(expectedIp));
    const [certificate, localCertificate] = await Promise.all([
      probeAddress ? probe(tlsProbe, probeAddress) : { ok: false, error: 'dns-unresolved' }, local,
    ]);
    const sameCertificate = certificate.fingerprint && localCertificate.fingerprint
      ? certificate.fingerprint === localCertificate.fingerprint : null;
    return { ...target, expectedIp: expectedIp || null, addresses, ipv4, ipv6, probeAddress,
      dnsOk, dnsError, certificate, localCertificate, sameCertificate };
  }));
}

module.exports = { checkDnsTls, diagnosticTargets, defaultTlsProbe };
