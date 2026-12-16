'use strict';

const { allowsVlessProfile } = require('./vlessProfiles');
const { readNamedVlessProfiles } = require('./xrayConfig');

function selectedProtocols(user) {
  try {
    const value = typeof user.protocols === 'string' ? JSON.parse(user.protocols) : user.protocols;
    return Array.isArray(value) ? value.filter(name => ['naive', 'mieru', 'hy2', 'vless'].includes(name)) : [];
  } catch { return []; }
}

function buildUserConnectionDiagnostics(user, config, diagnostics, access, hy2OnlineClients = null) {
  const network = (diagnostics.network || []).find(item => item.role === 'VPN') || {};
  const commonIdentity = !!(user.username && user.password);
  const definitions = {
    naive: { installed: true, service: diagnostics.services?.caddy === 'active',
      listening: !!diagnostics.ports?.naive, identity: commonIdentity,
      network: !!(network.dnsOk && network.certificate?.ok) },
    mieru: { installed: true, service: diagnostics.services?.mieru === 'active',
      listening: !!diagnostics.ports?.mieru, identity: commonIdentity, network: !!network.dnsOk },
    hy2: { installed: !!diagnostics.ports?.hy2Installed,
      service: diagnostics.services?.hysteria2 === 'active', listening: !!diagnostics.ports?.hy2,
      identity: commonIdentity, network: !!(network.dnsOk && diagnostics.hy2Tls?.state === 'matches') },
    vless: { installed: !!config.stack?.vless, service: diagnostics.services?.xray === 'active',
      listening: !!diagnostics.ports?.vless, identity: !!user.vless_uuid,
      network: !!(network.dnsOk && network.certificate?.ok) },
  };
  const protocols = selectedProtocols(user).flatMap(name => {
    const checks = definitions[name];
    const disabled = name === 'vless' && (config.stack?.vlessReality === false || !allowsVlessProfile(user, 'reality'));
    const result = { name, ...checks, disabled, ready: !disabled && access.active && Object.values(checks).every(value => value === true) };
    if (name === 'hy2') result.onlineClients = hy2OnlineClients;
    if (name !== 'vless') return [result];
    const results = [result];
    const xhttp = { installed: true,
      service: diagnostics.services?.xray === 'active' && diagnostics.services?.caddy === 'active',
      listening: !!diagnostics.ports?.vlessXhttp, identity: !!user.vless_uuid,
      network: !!(network.dnsOk && network.certificate?.ok) };
    const xhttpDisabled = !allowsVlessProfile(user, 'xhttp');
    if (config.stack?.vlessXhttp === true) results.push({ name: 'vless-xhttp', ...xhttp, disabled: xhttpDisabled,
      ready: !xhttpDisabled && access.active && Object.values(xhttp).every(value => value === true) });
    for (const profile of readNamedVlessProfiles(config)) {
      if (!profile.enabled || !allowsVlessProfile(user, profile.type, profile.id)) continue;
      const namedChecks = { ...(profile.type === 'xhttp' ? xhttp : checks),
        listening: diagnostics.ports?.vlessNamed?.[profile.id] === true };
      results.push({ name: profile.id, label: profile.name, ...namedChecks, disabled: false,
        ready: access.active && Object.values(namedChecks).every(value => value === true) });
    }
    return results;
  });
  return {
    user: { id: user.id, username: user.username },
    access: { active: !!access.active, reason: access.reason || null },
    protocols,
    ready: protocols.length > 0 && protocols.some(protocol => protocol.ready),
  };
}

module.exports = { buildUserConnectionDiagnostics, selectedProtocols };
