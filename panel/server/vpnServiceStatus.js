'use strict';

const { execFile } = require('node:child_process');

const UNITS = { naive: 'caddy-naive.service', mieru: 'mita.service', hy2: 'hysteria-server.service', vless: 'xray.service' };
const UNIT_STATES = { active: 'active', reloading: 'active', activating: 'starting',
  deactivating: 'stopping', inactive: 'stopped', failed: 'error' };

function parseUnitStates(output) {
  const states = {};
  for (const block of output.trim().split(/\r?\n\s*\r?\n/)) {
    const fields = Object.fromEntries(block.split(/\r?\n/).filter(line => line.includes('='))
      .map(line => line.split('=')));
    if (!Object.values(UNITS).includes(fields.Id)) continue;
    if (fields.LoadState === 'not-found') states[fields.Id] = 'not-installed';
    else if (['error', 'bad-setting', 'masked'].includes(fields.LoadState)) states[fields.Id] = 'error';
    else if (UNIT_STATES[fields.ActiveState]) states[fields.Id] = UNIT_STATES[fields.ActiveState];
  }
  return states;
}

let scheduled;
let nextCheck = 0;
function readVpnUnitStates() {
  if (scheduled && Date.now() < nextCheck) return scheduled;
  nextCheck = Date.now() + 5000;
  scheduled = new Promise(resolve => {
    execFile('systemctl', ['show', '--no-pager', '--property=Id,LoadState,ActiveState', ...Object.values(UNITS)],
      { timeout: 2500, encoding: 'utf8' }, (error, stdout) => {
        // A missing unit can make systemctl exit non-zero with valid records for the other units.
        const states = error?.killed ? {} : parseUnitStates(stdout || '');
        resolve({ states, checkedAt: Object.keys(states).length ? new Date().toISOString() : null });
      });
  });
  return scheduled;
}

function buildVpnServiceStatus(states, settings, lastApply) {
  const applyKeys = { naive: 'caddyOk', mieru: 'mitaOk', hy2: 'hy2Ok', vless: 'xrayOk' };
  return Object.fromEntries(Object.entries(UNITS).map(([name, unit]) => {
    const runtime = states[unit] || 'unknown';
    const option = settings[name];
    const installed = option ? option.installed : runtime !== 'not-installed';
    let state = runtime;
    if (!installed) state = 'not-installed';
    else if (option && !option.enabled) state = 'disabled';
    else if (runtime === 'not-installed') state = 'error';
    return [name, { active: installed && runtime === 'active', installed, state,
      applyFailed: Boolean(lastApply.at && lastApply[applyKeys[name]] === false) }];
  }));
}

module.exports = { readVpnUnitStates, buildVpnServiceStatus, parseUnitStates };
