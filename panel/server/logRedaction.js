'use strict';

const { format } = require('node:util');
const REDACTED = '[REDACTED]';
const secretKeys = 'x-vertaflux-proxy-token|auth|password|passwd|passHash|token|sub_token|secret|private[_-]?key|public[_-]?key|encryption[_-]?key|shortIds?|probeSecret|vlessUuid|uuid';
const jsonSecret = new RegExp(`("(?:${secretKeys})"\\s*:\\s*)(?:"(?:\\\\.|[^"\\\\])*"|\\[[^\\]]*\\])`, 'gi');
const plainSecret = new RegExp(`(\\b(?:${secretKeys})[ \\t]*[:=][ \\t]*)(?:"(?:\\\\.|[^"\\\\])*"|'[^']*'|[^\\s,;}]+)`, 'gi');

function redactLogText(value) {
  let text = String(value ?? '');
  text = text.replace(/\x1b\[[0-9;]*m/g, '');
  text = text.replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, REDACTED);
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, `$1${REDACTED}`);
  text = text.replace(/\b(vless:\/\/)[0-9a-f-]{36}(?=@)/gi, '$1[REDACTED_UUID]');
  text = text.replace(/\b((?:naive\+)?https?:\/\/)[^\s/@<>"']+@/gi, `$1${REDACTED}@`);
  text = text.replace(/\b(hy2|hysteria2|mierus?|trojan|ss|vmess):\/\/[^\s<>"']+/gi, `$1://${REDACTED}`);
  text = text.replace(/(\bheader_up[ \t]+X-VertaFlux-Proxy-Token[ \t]+)[a-f0-9]{64}\b/gi, '$1[REDACTED]');
  text = text.replace(/(\bbasic_auth[ \t]+)(?!bcrypt\b|scrypt\b)\S+[ \t]+(?:"(?:\\.|[^"\\])*"|\S+)/gi, `$1${REDACTED}`);
  text = text.replace(/\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}(?![./A-Za-z0-9])/g, REDACTED);
  text = text.replace(/((?:\/|%2f)(?:s|%[57]3)(?:u|%[57]5)(?:b|%[46]2)(?:\/|%2f))[^/?#\s"'<>]+/gi, '$1[REDACTED_TOKEN]');
  text = text.replace(/(\/_vertaflux\/hy2\/)[a-f0-9]{64}/gi, '$1[REDACTED_TOKEN]');
  text = text.replace(/([?&](?:password|passwd|token|secret|key|uuid|privateKey)=)[^&#\s]*/gi, `$1${REDACTED}`);
  text = text.replace(jsonSecret, `$1"${REDACTED}"`).replace(plainSecret, `$1${REDACTED}`);
  text = text.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi,
    '[REDACTED_UUID]');
  return text;
}

function redactLogArgument(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactLogText(value);
  if (value instanceof Error) return redactLogText(value.stack || value.message);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => redactLogArgument(item, seen));
  const copy = {};
  for (const [key, item] of Object.entries(value)) {
    copy[key] = /password|passwd|passHash|token|secret|(?:private|public|encryption).?key|shortId|uuid|^auth$/i.test(key)
      ? REDACTED
      : redactLogArgument(item, seen);
  }
  return copy;
}

function installConsoleRedaction(target = console, write = () => {}) {
  for (const [method, severity] of Object.entries({ log: 'INFO', warn: 'WARN', error: 'ERROR', info: 'INFO', debug: 'DEBUG' })) {
    if (typeof target[method] !== 'function') continue;
    const original = target[method].bind(target);
    target[method] = (...args) => {
      const timestamp = new Date().toISOString();
      const message = redactLogText(format(...args.map(arg => redactLogArgument(arg))));
      const line = message.split(/\r?\n/).map(part => `${timestamp} [${severity}] ${part}`).join('\n');
      original(line);
      write(`${line}\n`);
    };
  }
  return target;
}

module.exports = { redactLogText, redactLogArgument, installConsoleRedaction };
