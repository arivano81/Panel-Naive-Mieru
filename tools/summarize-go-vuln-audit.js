#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const reportDir = path.resolve(process.argv[2] || path.join(root, 'dist/go-vulnerability-audit'));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'supply-chain/components.json'), 'utf8'));

function metadata(text, key) {
  return text.match(new RegExp(`^${key}: (.+)$`, 'm'))?.[1]?.trim() || '';
}

function advisories(text) {
  return [...new Set([...text.matchAll(/Vulnerability #\d+: (GO-\d+-\d+)/g)].map(match => match[1]))].sort();
}

function completed(status) {
  return status === 'clean' || status === 'findings';
}

function unique(ids) {
  return [...new Set(ids)].sort();
}

const binary = new Map();
for (const file of fs.readdirSync(reportDir).filter(name => name.endsWith('.txt'))) {
  const text = fs.readFileSync(path.join(reportDir, file), 'utf8');
  const component = metadata(text, 'component');
  const arch = metadata(text, 'arch');
  if (!component || !arch) continue;
  const status = metadata(text, 'scan_status') || 'error';
  binary.set(`${component}/${arch}`, {
    version: metadata(text, 'version'),
    sha256: metadata(text, 'artifact_sha256'),
    goVersion: text.match(/:\s+(go\d+\.\d+(?:\.\d+)?)/)?.[1] || 'unknown',
    status,
    advisories: completed(status) ? advisories(text) : []
  });
}

const sourceByComponent = new Map();
const sourceDir = path.join(reportDir, 'source');
if (fs.existsSync(sourceDir)) {
  for (const file of fs.readdirSync(sourceDir).filter(name => name.endsWith('.txt'))) {
    const text = fs.readFileSync(path.join(sourceDir, file), 'utf8');
    const component = metadata(text, 'component');
    if (!component) continue;
    const key = `${component}/${metadata(text, 'source_commit')}/${metadata(text, 'source_go')}`;
    const modules = sourceByComponent.get(key) || [];
    const status = metadata(text, 'scan_status') || 'error';
    modules.push({
      module: metadata(text, 'module'),
      expected: Number(metadata(text, 'module_count')),
      status,
      advisories: completed(status) ? advisories(text) : []
    });
    sourceByComponent.set(key, modules);
  }
}

const rows = manifest.components.map(item => {
  const binaryArtifacts = item.artifacts.map(artifact => {
    const bin = binary.get(`${item.name}/${artifact.arch}`);
    if (bin?.version === item.version && bin.sha256 === artifact.sha256) {
      return { arch: artifact.arch, goVersion: bin.goVersion, status: bin.status, advisories: bin.advisories };
    }
    return { arch: artifact.arch, goVersion: 'unknown', status: 'missing', advisories: [] };
  });
  const sourceKey = component => `${component.name}/${item.sourceCommit}/${item.sourceGo}`;
  const sourceOwner = manifest.components.find(other =>
    other.sourceCommit === item.sourceCommit && other.sourceGo === item.sourceGo &&
    sourceByComponent.has(sourceKey(other)));
  const source = sourceOwner ? sourceByComponent.get(sourceKey(sourceOwner)) : [];
  const finished = source.filter(module => completed(module.status));
  const expected = Math.max(source.length, ...source.map(module => module.expected || 0));
  const sourceAdvisories = unique(finished.flatMap(module => module.advisories));
  let sourceStatus = 'missing';
  if (source.length) {
    if (!finished.length) sourceStatus = 'error';
    else if (finished.length < expected) sourceStatus = 'partial';
    else sourceStatus = sourceAdvisories.length ? 'findings' : 'clean';
  }
  return {
    component: item.name,
    version: item.version,
    goVersion: binaryArtifacts.find(artifact => artifact.arch === 'linux-amd64')?.goVersion || 'unknown',
    binaryArtifacts,
    binaryAdvisories: unique(binaryArtifacts.flatMap(artifact => artifact.advisories)),
    sourceGo: item.sourceGo,
    sourceStatus,
    sourceAdvisories,
    sourceModules: expected,
    sourceCompletedModules: finished.length,
    sourceReports: source,
    sourceSharedWith: sourceOwner && sourceOwner.name !== item.name ? sourceOwner.name : null
  };
});

const generatedAt = new Date().toISOString();
const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null;
const result = { schema: 2, generatedAt, commit: process.env.GITHUB_SHA || null, runUrl, components: rows };
fs.writeFileSync(path.join(reportDir, 'summary.json'), `${JSON.stringify(result, null, 2)}\n`);

const lines = [
  '# Pinned Go vulnerability audit summary', '',
  `Generated: ${generatedAt}`, runUrl ? `Run: ${runUrl}` : '', '',
  '| Component | Version | Binary advisories by architecture | Source Go | Source-reachable advisories |',
  '|---|---|---|---|---|',
  ...rows.map(row => {
    const shared = row.sourceSharedWith ? ` (shared scan: ${row.sourceSharedWith})` : '';
    const artifacts = row.binaryArtifacts.map(artifact => `${artifact.arch}: ${
      completed(artifact.status) ? artifact.advisories.length : artifact.status
    } (${artifact.goVersion})`).join('<br>');
    let source = row.sourceStatus;
    if (completed(row.sourceStatus)) source = String(row.sourceAdvisories.length);
    if (row.sourceStatus === 'partial') source = `partial (${row.sourceAdvisories.length} findings in completed modules)`;
    return `| ${row.component} | ${row.version} | ${artifacts} | ${row.sourceGo} | ${source} [${row.sourceCompletedModules}/${row.sourceModules}]${shared} |`;
  }), '',
  'Counts are unique GO advisory IDs. Source counts cover completed Linux amd64 call graphs.',
  'A shared upstream source and Go toolchain are scanned once and identified explicitly.', '',
  'A non-zero count remains a release blocker until the upstream artifact is updated or a',
  'finding receives a narrow, documented VEX decision. This summary does not suppress findings.', ''
].filter((line, index, all) => line || all[index - 1] !== '');
fs.writeFileSync(path.join(reportDir, 'summary.md'), `${lines.join('\n')}\n`);
console.log(lines.slice(0, -4).join('\n'));
if (rows.some(row => !completed(row.sourceStatus) || row.binaryArtifacts.some(artifact => !completed(artifact.status)))) {
  process.exitCode = 1;
}
