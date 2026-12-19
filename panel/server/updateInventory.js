'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream, constants } = require('node:fs');
const fs = require('node:fs/promises');
const { promisify } = require('node:util');
const { parseBinaryVersion } = require('./componentRegistry');
const { REPOSITORY, REPOSITORY_API, compareVersions, requestGitHubJson, decodeGitHubFile } = require('./updateCheck');

const exec = promisify(execFile);
const PROJECT_URL = `https://github.com/${REPOSITORY}`;
const REGISTRY = '/etc/vertaflux/components.json';
const SUPPORTED_SYSTEMS = { debian: ['11', '12', '13'], ubuntu: ['20.04', '22.04', '24.04'] };
const COMPONENTS = [
  { id: 'panel' },
  { id: 'caddyNaive', pin: 'caddy-forwardproxy-naive', binary: '/usr/local/bin/caddy-naive', versionCommand: 'version' },
  { id: 'mieru', pin: 'mita', binary: '/usr/bin/mita', versionCommand: 'version' },
  { id: 'mieruClient', pin: 'mieru-client', binary: '/usr/bin/mieru', versionCommand: 'version' },
  { id: 'hysteria2', pin: 'hysteria2', binary: '/usr/local/bin/hysteria', versionCommand: 'version', rawBinary: true },
  { id: 'vless', pin: 'xray-core', binary: '/usr/local/bin/xray', versionCommand: 'version' },
  { id: 'openflux', pin: 'openflux', binary: '/usr/local/bin/openflux', rawBinary: true },
  { id: 'wgcf', pin: 'wgcf', binary: '/usr/local/bin/wgcf', rawBinary: true },
];

const COMPONENT_VERSION = /^(?:app\/)?v?\d{1,8}\.\d{1,8}\.\d{1,8}(?:-[a-z0-9][a-z0-9.-]{0,31})?$/i;
const STABLE_VERSION = /^(?:app\/)?v?(\d+\.\d+\.\d+)(?:(-naive)(\d{1,8})?)?$/;
const CADDY_VERSION = /^v\d{1,8}\.\d{1,8}\.\d{1,8}-naive(?:[1-9]\d{0,7})?$/;
const SHA256 = /^[a-f0-9]{64}$/;
const GITHUB_PROJECT = /^https:\/\/github\.com\/[a-z\d_.-]+\/[a-z\d_.-]+$/i;
const ADDITIONAL_UPDATES = {
  mita: ['mieru', 'enfein/mieru', v => `v${v}/mita_${v}_amd64.deb`],
  mieruClient: ['mieruClient', 'enfein/mieru', v => `v${v}/mieru_${v}_amd64.deb`],
  hysteria2: ['hysteria2', 'HyNetworks/hysteria', v => `app/v${v}/hysteria-linux-amd64`],
  openflux: ['openflux', 'p1neappleXpress/OpenFlux', v => `v${v}/openflux-linux-amd64`],
  wgcf: ['wgcf', 'ViRb3/wgcf', v => `v${v}/wgcf_${v}_linux_amd64`],
};
const STABLE_NUMBER = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;
const additionalUpdateKinds = Object.keys(ADDITIONAL_UPDATES);

function stableNumber(version) {
  const number = versionOrNull(version)?.replace(/^(?:app\/)?v?/, '');
  return STABLE_NUMBER.test(number) ? number : null;
}

function additionalUpdateTarget(catalog, kind) {
  if (!Object.hasOwn(ADDITIONAL_UPDATES, kind)) return null;
  const [id, source, release] = ADDITIONAL_UPDATES[kind];
  const definition = COMPONENTS.find(component => component.id === id);
  const pin = catalog?.components?.find(component => component?.name === definition.pin);
  const version = stableNumber(pin?.version);
  if (!version || pin.source !== `https://github.com/${source}`) return null;
  const file = release(version);
  const url = `${pin.source}/releases/download/${file}`;
  const artifact = pin.artifacts?.find(item => item?.arch === 'linux-amd64' && item.url === url);
  if (!isSha256(artifact?.sha256)) return null;
  return { version, sha256: artifact.sha256,
    knownBinaries: Array.isArray(pin.knownBinaries) ? pin.knownBinaries : [] };
}

const additionalKind = id => id === 'mieru' ? 'mita' : id;

function versionOrNull(value) {
  const version = typeof value === 'string' ? value.trim() : '';
  return COMPONENT_VERSION.test(version) ? version : null;
}

async function fetchCatalog(token, request = requestGitHubJson) {
  const ref = await request(`${REPOSITORY_API}/git/ref/heads/main`, token);
  const commit = ref?.object?.sha;
  if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) throw new Error('invalid main ref');
  const files = await Promise.all(['VERSION', 'supply-chain/components.json']
    .map(file => request(`${REPOSITORY_API}/contents/${file}?ref=${commit}`, token)));
  const panelVersion = decodeGitHubFile(files[0]);
  const manifest = JSON.parse(decodeGitHubFile(files[1]));
  if (!/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(panelVersion) || manifest?.schema !== 1 || !Array.isArray(manifest.components))
    throw new Error('invalid update catalog');
  return { commit, panelVersion, components: manifest.components };
}

function readServerPlatform(raw, platform = process.platform, arch = process.arch) {
  const fields = Object.fromEntries([...raw.matchAll(/^(ID|VERSION_ID)=(?:"([^"\r\n]+)"|([^\s"']+))\s*$/gm)]
    .map(([, key, quoted, value]) => [key, quoted || value]));
  return {
    platform,
    arch: ({ x64: 'amd64', arm64: 'arm64', arm: 'arm' })[arch] ?? arch,
    distribution: /^[a-z0-9_-]{1,32}$/.test(fields.ID || '') ? fields.ID : null,
    release: /^[a-z0-9.-]{1,24}$/i.test(fields.VERSION_ID || '') ? fields.VERSION_ID : null,
  };
}

function supportStatus(environment, available, needsArtifact) {
  if (environment.platform !== 'linux' || environment.arch !== 'amd64') return 'unsupported';
  if (!environment.distribution || !environment.release) return 'unknown';
  if (!Object.hasOwn(SUPPORTED_SYSTEMS, environment.distribution) ||
      !SUPPORTED_SYSTEMS[environment.distribution].includes(environment.release)) return 'unsupported';
  if (!available) return 'unknown';
  return needsArtifact && !available.sha256 ? 'unsupported' : 'supported';
}

function componentPin(catalog, definition, environment) {
  if (!catalog) return null;
  if (!definition.pin) {
    return { version: catalog.panelVersion, commit: catalog.commit, sourceUrl: PROJECT_URL,
      changesUrl: `${PROJECT_URL}/blob/${catalog.commit}/CHANGELOG.md` };
  }
  const pin = catalog.components.find(item => item?.name === definition.pin);
  const version = versionOrNull(pin?.version);
  if (!version || typeof pin.source !== 'string' || !GITHUB_PROJECT.test(pin.source) ||
      pin.source.trim() !== pin.source) return null;
  const artifact = Array.isArray(pin.artifacts) && pin.artifacts.find(item =>
    item?.arch === `${environment.platform}-${environment.arch}` &&
    typeof item.sha256 === 'string' && item.sha256.length === 64 && SHA256.test(item.sha256));
  const tag = versionOrNull(pin.sourceRef);
  return { version, commit: catalog.commit, sourceUrl: pin.source, sha256: artifact?.sha256 || null,
    managed: (definition.id === 'vless' && Boolean(xrayUpdateTarget(catalog))) ||
      (definition.id === 'caddyNaive' && Boolean(caddyUpdateTarget(catalog))) ||
      Boolean(additionalUpdateTarget(catalog, additionalKind(definition.id))),
    changesUrl: tag ? `${pin.source}/releases/tag/${tag.split('/').map(encodeURIComponent).join('/')}` : null };
}

function compareComponentVersions(installed, available) {
  const left = installed?.match(STABLE_VERSION), right = available?.match(STABLE_VERSION);
  if (!left || !right || Boolean(left[2]) !== Boolean(right[2])) return null;
  return compareVersions(left[1], right[1]) || Number(left[3] || 1) - Number(right[3] || 1);
}

function updateStatus(installed, available, compatibility) {
  if (installed.state === 'absent') return 'notInstalled';
  if (!installed.version || !available) return 'unknown';
  if (installed.version.replace(/^(?:app\/)?v?/, '') === available.version.replace(/^(?:app\/)?v?/, '') &&
      !installed.coreVersion) return 'current';
  if (installed.coreVersion) return 'unknown';
  const relation = compareComponentVersions(installed.version, available.version);
  if (relation > 0) return 'ahead';
  if (relation < 0 && compatibility === 'supported') return 'updateAvailable';
  return relation === 0 ? 'current' : 'unknown';
}

async function readRegistry(file = REGISTRY) {
  try {
    const registry = JSON.parse(await fs.readFile(file, 'utf8'));
    return registry?.schema === 1 ? registry.components || {} : {};
  } catch { return {}; }
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function inspectInstalled(definition, recorded, available, catalog) {
  try {
    const stat = await fs.stat(definition.binary);
    if (!stat.isFile()) return { state: 'absent', version: null };
    await fs.access(definition.binary, constants.X_OK);
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'absent' : 'unknown', version: null };
  }

  let version = recorded?.installed === true ? versionOrNull(recorded.version) : null;
  if (definition.id === 'caddyNaive') {
    try {
      const binarySha256 = await digest(definition.binary);
      const target = caddyUpdateTarget(catalog);
      const identified = [target, ...(target?.knownBinaries || [])].find(item => item?.binarySha256 === binarySha256);
      if (identified) return { state: 'installed', version: identified.version, binarySha256, coreVersion: false };
      if (recorded?.releaseVerified === true && recorded.binarySha256 === binarySha256 && isCaddyVersion(version))
        return { state: 'installed', version, binarySha256, coreVersion: false };
    } catch { /* An unreadable binary cannot be identified as a bundle. */ }
    version = versionOrNull(recorded?.binaryVersion);
  } else if (['openflux', 'wgcf'].includes(definition.id) && catalog) {
    try {
      const actual = await digest(definition.binary);
      const target = additionalUpdateTarget(catalog, definition.id);
      if (target?.sha256 === actual) version = target.version;
      else if (recorded?.binarySha256 !== actual || !recorded.releaseVerified) {
        version = versionOrNull(target?.knownBinaries.find(item => item?.binarySha256 === actual)?.version);
      }
    } catch { version = null; }
  }
  if (!version) {
    try {
      if (definition.rawBinary && available?.sha256 && await digest(definition.binary) === available.sha256)
        version = available.version;
      else if (definition.versionCommand) {
        const { stdout, stderr } = await exec(definition.binary, [definition.versionCommand],
          { timeout: 1500, maxBuffer: 8 * 1024 });
        version = versionOrNull(parseBinaryVersion(stdout + '\n' + stderr));
      }
    } catch { /* An installed binary can have an unknown version. */ }
  }
  const coreVersion = definition.id === 'caddyNaive' && !!version;
  return { state: 'installed', version, coreVersion };
}

function createUpdateInventory({
  token = process.env.PANEL_GITHUB_TOKEN || '',
  loadCatalog = fetchCatalog,
  loadRegistry = readRegistry,
  loadEnvironment = async () => readServerPlatform(await fs.readFile('/etc/os-release', 'utf8').catch(() => '')),
  inspect = inspectInstalled,
  now = Date.now,
} = {}) {
  let cached;
  let pending;
  function refreshCatalog(refresh) {
    if (cached && now() - cached.checkedAt < (refresh ? 30_000 : cached.catalog ? 6 * 60 * 60_000 : 60_000))
      return cached;
    if (!pending) pending = Promise.resolve().then(() => loadCatalog(token))
      .catch(() => null)
      .then(catalog => (cached = { catalog, checkedAt: now() }))
      .finally(() => { pending = null; });
    return pending;
  }

  return async (panelVersion, { refresh = false } = {}) => {
    const [{ catalog, checkedAt }, registry, environment] =
      await Promise.all([refreshCatalog(refresh), loadRegistry(), loadEnvironment()]);
    const components = await Promise.all(COMPONENTS.map(async definition => {
      const available = componentPin(catalog, definition, environment);
      const installed = definition.id === 'panel' ? { state: 'installed', version: versionOrNull(panelVersion) } :
        await inspect(definition, registry[definition.id], available, catalog);
      const compatibility = supportStatus(environment, available, Boolean(definition.pin));
      return { id: definition.id, installed, available, compatibility,
        status: updateStatus(installed, available, compatibility) };
    }));
    return { environment, checkedAt, catalogAvailable: Boolean(catalog), components };
  };
}

function xrayUpdateTarget(catalog) {
  const project = 'https://github.com/XTLS/Xray-core';
  const pin = catalog?.components.find(item => item?.name === 'xray-core');
  if (!pin || pin.source !== project || typeof pin.version !== 'string' || !/^v\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(pin.version) ||
      pin.version.trim() !== pin.version || pin.sourceRef !== pin.version) return null;
  const url = `${project}/releases/download/${pin.version}/Xray-linux-64.zip`;
  const asset = Array.isArray(pin.artifacts) && pin.artifacts.find(item => item?.arch === 'linux-amd64' && item.url === url);
  if (!asset || typeof asset.sha256 !== 'string' || asset.sha256.length !== 64 || !SHA256.test(asset.sha256)) return null;
  return { version: pin.version.slice(1), sha256: asset.sha256 };
}

async function readInstalledXray() {
  const result = await inspectInstalled(COMPONENTS.find(component => component.id === 'vless'));
  return result.version?.replace(/^v/, '');
}

function isCaddyVersion(value) {
  return typeof value === 'string' && value.trim() === value && CADDY_VERSION.test(value);
}

function isSha256(value) {
  return typeof value === 'string' && value.length === 64 && SHA256.test(value);
}

function caddyUpdateTarget(catalog) {
  const project = 'https://github.com/klzgrad/forwardproxy';
  const pin = catalog?.components.find(item => item?.name === 'caddy-forwardproxy-naive');
  if (!pin || pin.source !== project || !isCaddyVersion(pin.version) || pin.sourceRef !== pin.version) return null;
  const url = `${project}/releases/download/${pin.version}/caddy-forwardproxy-naive.tar.xz`;
  const asset = Array.isArray(pin.artifacts) && pin.artifacts.find(item => item?.arch === 'linux-amd64' && item.url === url);
  if (!asset || !isSha256(asset.sha256) || !isSha256(asset.binarySha256)) return null;
  const knownBinaries = Array.isArray(pin.knownBinaries) ? pin.knownBinaries.filter(item =>
    isCaddyVersion(item?.version) && isSha256(item.binarySha256)) : [];
  return { version: pin.version, sha256: asset.sha256, binarySha256: asset.binarySha256, knownBinaries };
}

async function readInstalledCaddy(catalog) {
  const definition = COMPONENTS.find(component => component.id === 'caddyNaive');
  const registry = await readRegistry();
  return inspectInstalled(definition, registry.caddyNaive, null, catalog);
}

async function readAdditionalInstalled(kind, catalog) {
  const definition = COMPONENTS.find(component => component.id === ADDITIONAL_UPDATES[kind][0]);
  const registry = await readRegistry();
  const checksum = await digest(definition.binary).catch(() => null);
  if (!checksum) return null;
  // The executable takes precedence whenever it reports a live version.
  const recorded = definition.versionCommand ? null : registry[definition.id];
  const installed = await inspectInstalled(definition, recorded, null, catalog);
  if (installed.state !== 'installed' || !stableNumber(installed.version) ||
      checksum !== await digest(definition.binary).catch(() => null)) return null;
  return { version: stableNumber(installed.version), binarySha256: checksum };
}

module.exports = {
  createUpdateInventory, fetchCatalog, readServerPlatform, inspectInstalled, xrayUpdateTarget, readInstalledXray,
  caddyUpdateTarget, readInstalledCaddy, isCaddyVersion, isSha256, compareComponentVersions,
  additionalUpdateKinds, additionalUpdateTarget, readAdditionalInstalled,
};
