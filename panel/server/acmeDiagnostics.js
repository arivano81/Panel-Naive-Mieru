'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { hasPublicVpnHost } = require('./publicEndpoints');
const execFileAsync = promisify(execFile);
const WINDOW_HOURS = 48;
const MAX_ENTRIES = 400;

const eventTypes = new Map([
  ['obtaining certificate', 'requesting'],
  ['renewing certificate', 'renewing'],
  ['certificate obtained successfully', 'issued'],
  ['certificate renewed successfully', 'renewed'],
  ['could not get certificate from issuer', 'failed'],
  ['will retry', 'retrying'],
]);

function failureKind(error) {
  const reason = typeof error === 'string' ? error : '';
  if (/context canceled|context cancelled/i.test(reason)) return 'interrupted';
  if (/ratelimited|rate.limit|too many certificates|\bHTTP 429\b/i.test(reason)) return 'rate_limit';
  if (/\bNXDOMAIN\b|\bSERVFAIL\b|DNS problem|no such host/i.test(reason)) return 'dns';
  if (/invalidContact|invalid_email/i.test(reason)) return 'contact';
  if (/\bchallenge\b|urn:[^\s]+:unauthorized/i.test(reason)) return 'challenge';
  return 'unknown';
}

function parseAcmeEvents(output, hosts) {
  const allowed = new Set(hosts.filter(hasPublicVpnHost));
  const latest = new Map();
  for (const line of output.split('\n')) {
    try {
      const { MESSAGE: message, __REALTIME_TIMESTAMP: micros } = JSON.parse(line);
      if (typeof message !== 'string') continue;
      const consoleLine = message.match(/^[^\t]+\t(?:INFO|WARN|ERROR)\t(tls\.(?:obtain|renew))\t([^\t]+)\t(\{.*\})$/);
      const event = consoleLine
        ? { ...JSON.parse(consoleLine[3]), logger: consoleLine[1], msg: consoleLine[2] }
        : JSON.parse(message);
      if (!['tls.obtain', 'tls.renew'].includes(event.logger) || typeof event.identifier !== 'string') continue;
      const host = event.identifier.toLowerCase().replace(/\.$/, '');
      const type = eventTypes.get(event.msg);
      const timestamp = new Date(Number(micros) / 1000);
      if (!allowed.has(host) || !type || !Number.isFinite(timestamp.valueOf())) continue;
      const at = timestamp.toISOString();
      if (at < (latest.get(host)?.at || '')) continue;
      const reason = ['failed', 'retrying'].includes(type) ? failureKind(event.error) : null;
      latest.set(host, { host, at, type, reason });
    } catch { /* Skip malformed or unstructured journal records. */ }
  }
  return [...latest.values()];
}

async function readAcmeDiagnostics(hosts, run = execFileAsync) {
  const result = { windowHours: WINDOW_HOURS, state: 'empty', events: [] };
  if (!hosts.some(hasPublicVpnHost)) return result;
  try {
    const { stdout } = await run('journalctl', [
      '--unit=caddy-naive.service', `--since=${WINDOW_HOURS} hours ago`, `--lines=${MAX_ENTRIES}`,
      '--no-pager', '--output=json', '--output-fields=MESSAGE',
    ], { timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8' });
    result.events = parseAcmeEvents(stdout, hosts);
    if (result.events.length) result.state = 'observed';
  } catch { result.state = 'unavailable'; }
  return result;
}

module.exports = { readAcmeDiagnostics, parseAcmeEvents, failureKind };
