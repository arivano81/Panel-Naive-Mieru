'use strict';

const { execFileSync } = require('node:child_process');
const { redactLogText } = require('./logRedaction');

function commandLogError(error) {
  const stdout = String(error?.stdout || '').trim();
  const stderr = String(error?.stderr || '').trim();
  return redactLogText([stdout, stderr].filter(Boolean).join('\n') || error?.message || '');
}

function readUnitLog(unit, lines, runFile = execFileSync) {
  const output = runFile('journalctl', ['-u', unit, '-n', String(lines), '--no-pager',
    '--utc', '--output=short-iso-precise'], {
    timeout: 6000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  return redactLogText(output).replace(/^(\d{4}-\d{2}-\d{2}T[\d:.]+)\+00:?00(?=\s)/gm, '$1Z').trimEnd();
}

function unitLogError(error, unit) {
  const reason = commandLogError(error);
  try { return [reason, readUnitLog(unit, 8)].filter(Boolean).join('\n'); }
  catch { return reason; }
}

function formatCaddyAccessLog(text) {
  return text.split(/\r?\n/).filter(Boolean).map(line => {
    try {
      const event = JSON.parse(line);
      const timestamp = new Date(Number(event.ts) * 1000).toISOString();
      return `${timestamp} [HTTP] ${event.request?.method || ''} ${event.status ?? ''} ${event.duration ?? ''}s`;
    } catch { return redactLogText(line); }
  }).join('\n');
}

module.exports = { commandLogError, unitLogError, readUnitLog, formatCaddyAccessLog };
