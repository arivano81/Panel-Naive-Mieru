'use strict';

const https = require('https');

const REPOSITORY = 'arivano81/Panel-Naive-Mieru';
const REPOSITORY_API = `https://api.github.com/repos/${REPOSITORY}`;
const VERSION_URL = `${REPOSITORY_API}/contents/VERSION?ref=main`;

function compareVersions(a, b) {
  const parse = value => String(value || '').replace(/^v/, '').split('.').map(Number);
  const left = parse(a), right = parse(b);
  if (left.length !== 3 || right.length !== 3 || [...left, ...right].some(Number.isNaN)) return 0;
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  return 0;
}

function requestGitHubJson(url, token, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'VertaFlux-update-check' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = https.get(url, { headers, signal: AbortSignal.timeout(timeoutMs) }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`GitHub HTTP ${response.statusCode}`));
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('error', reject);
      response.on('data', chunk => {
        if (body.length + chunk.length > 64 * 1024) response.destroy(new Error('GitHub response too large'));
        else body += chunk;
      });
      response.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { reject(new Error('invalid GitHub response')); }
      });
    });
    req.on('error', reject);
  });
}

function decodeGitHubFile(data) {
  if (data?.encoding !== 'base64' || typeof data.content !== 'string')
    throw new Error('invalid GitHub file');
  return Buffer.from(data.content, 'base64').toString('utf8').trim();
}

async function requestVersion(token, timeoutMs) {
  return decodeGitHubFile(await requestGitHubJson(VERSION_URL, token, timeoutMs));
}

function createUpdateChecker({ fetchVersion = requestVersion, token = process.env.PANEL_GITHUB_TOKEN || '',
  ttlMs = 6 * 60 * 60 * 1000, now = Date.now } = {}) {
  let cached = null;
  return async currentVersion => {
    if (cached && now() - cached.checkedAt < ttlMs) return cached.result;
    try {
      const latestVersion = await fetchVersion(token);
      const result = { checked: true, currentVersion, latestVersion,
        updateAvailable: compareVersions(latestVersion, currentVersion) > 0 };
      cached = { checkedAt: now(), result };
      return result;
    } catch {
      const result = { checked: false, currentVersion, updateAvailable: false,
        reason: token ? 'unavailable' : 'token-required' };
      cached = { checkedAt: now(), result };
      return result;
    }
  };
}

module.exports = {
  REPOSITORY, REPOSITORY_API, VERSION_URL, compareVersions, requestGitHubJson, decodeGitHubFile,
  requestVersion, createUpdateChecker,
};
