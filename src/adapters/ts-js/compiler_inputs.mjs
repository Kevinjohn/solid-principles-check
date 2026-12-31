import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';

const MANIFEST_OR_LOCKFILE = /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/i;

export function isDependencyInput(file) {
  return !file.split('/').includes('node_modules') && MANIFEST_OR_LOCKFILE.test(file);
}

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_PRESET_BYTES = 1024 * 1024;
const MAX_PRESET_FILES = 256;
const CONFIG_NAME = /^(?:ts|js)config(?:\.[^/]+)?\.json$/i;
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function isPackageJsonPath(file) {
  if (!file.endsWith('.json')) return false;
  const parts = file.split('/');
  if (!parts.every(part => part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part))) return false;
  const nmIndex = parts.indexOf('node_modules');
  if (nmIndex === -1) return false;
  const rest = parts.slice(nmIndex + 1);
  return rest.length >= (rest[0]?.startsWith('@') ? 3 : 2);
}

function hasNodeModulesSegment(relPath) {
  return relPath.split('/').includes('node_modules');
}

function isInsideDir(base, candidate) {
  const rel = path.relative(base, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function readSafeJsonFile(realRoot, fullPath) {
  let realFile;
  try {
    realFile = await realpath(fullPath);
  } catch {
    return null;
  }
  if (!realFile.endsWith('.json') || !isInsideDir(realRoot, realFile)) return null;
  const relReal = path.relative(realRoot, realFile).split(path.sep).join('/');
  if (!hasNodeModulesSegment(relReal)) return null;
  let handle;
  try {
    handle = await open(realFile, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_PRESET_BYTES) return null;
    const chunks = [];
    for await (const chunk of handle.createReadStream({ end: MAX_PRESET_BYTES, autoClose: false })) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== stat.size || bytes.includes(0)) return null;
    return { realFile, text: bytes.toString('utf8') };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

function parsePackageSpecifier(specifier) {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#')) return null;
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) {
    if (parts.length < 2 || !parts[0] || !parts[1]) return null;
    return { packageName: `${parts[0]}/${parts[1]}`, subpath: parts.slice(2).join('/') };
  }
  return { packageName: parts[0], subpath: parts.slice(1).join('/') };
}

function unwrapExportValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const hit = unwrapExportValue(entry);
      if (hit) return hit;
    }
    return null;
  }
  if (!object(value)) return null;
  for (const key of ['types', 'default', 'import', 'require', 'node']) {
    if (Object.hasOwn(value, key)) {
      const hit = unwrapExportValue(value[key]);
      if (hit) return hit;
    }
  }
  return null;
}

function resolveExportTarget(exportsField, subpath) {
  if (!exportsField) return null;
  const key = subpath ? `./${subpath}` : '.';
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    return key === '.' ? unwrapExportValue(exportsField) : null;
  }
  if (!object(exportsField)) return null;
  if (Object.hasOwn(exportsField, key)) return unwrapExportValue(exportsField[key]);
  for (const [pattern, target] of Object.entries(exportsField)) {
    if (!pattern.includes('*')) continue;
    const [prefix, suffix] = pattern.split('*');
    if (key.startsWith(prefix) && key.endsWith(suffix) && key.length >= prefix.length + suffix.length) {
      const matched = key.slice(prefix.length, key.length - suffix.length);
      const resolved = unwrapExportValue(target);
      if (resolved) return resolved.replace('*', matched);
    }
  }
  return null;
}

function jsonCandidates(subpath, exported) {
  const raw = [];
  if (exported) raw.push(exported);
  if (subpath) raw.push(subpath, `${subpath}.json`, `${subpath}/tsconfig.json`);
  else raw.push('tsconfig.json');
  return [...new Set(raw.map(item => item.replace(/^\.\//, '')).filter(item => item.endsWith('.json')))];
}

function ancestorDirs(startDir, stopDir) {
  const dirs = [];
  let current = startDir;
  while (true) {
    dirs.push(current);
    if (current === stopDir) break;
    const parent = path.dirname(current);
    if (parent === current || !isInsideDir(stopDir, parent) && parent !== stopDir) break;
    current = parent;
  }
  return dirs;
}

async function resolvePackagePreset(realRoot, searchFromDir, logicalBaseDir, specifier, presets) {
  const parsed = parsePackageSpecifier(specifier);
  if (!parsed) return null;
  const { packageName, subpath } = parsed;
  for (const dir of ancestorDirs(searchFromDir, realRoot)) {
    const pkgDir = path.join(dir, 'node_modules', packageName);
    const relFromRoot = path.relative(realRoot, dir).split(path.sep).join('/');
    const mountDir = !relFromRoot.startsWith('..') && !hasNodeModulesSegment(relFromRoot)
      ? relFromRoot
      : logicalBaseDir;
    const logicalPkgDir = mountDir && mountDir !== '.'
      ? path.posix.join(mountDir, 'node_modules', packageName)
      : path.posix.join('node_modules', packageName);
    const manifest = await readSafeJsonFile(realRoot, path.join(pkgDir, 'package.json'));
    let exportsField = null;
    if (manifest) {
      try {
        exportsField = JSON.parse(manifest.text)?.exports ?? null;
      } catch {
        exportsField = null;
      }
    }
    const exportKey = subpath ? `./${subpath}` : '.';
    if (object(exportsField) && Object.hasOwn(exportsField, exportKey) && exportsField[exportKey] === null) continue;
    const exported = resolveExportTarget(exportsField, subpath);
    for (const relTarget of jsonCandidates(subpath, exported)) {
      const targetFull = path.resolve(pkgDir, relTarget);
      if (!isInsideDir(pkgDir, targetFull)) continue;
      const loaded = await readSafeJsonFile(realRoot, targetFull);
      if (!loaded) continue;
      if (manifest) presets.set(path.posix.join(logicalPkgDir, 'package.json'), manifest.text);
      const logicalPath = path.posix.join(logicalPkgDir, relTarget.split(path.sep).join('/'));
      presets.set(logicalPath, loaded.text);
      return { logicalPath, realDir: path.dirname(loaded.realFile), text: loaded.text };
    }
  }
  return null;
}

async function resolveRelativePreset(realRoot, item, specifier, sources, presets) {
  const baseLogical = path.posix.join(path.posix.dirname(item.logicalPath), specifier);
  if (baseLogical.startsWith('..')) return null;
  if (!hasNodeModulesSegment(baseLogical)) {
    const localTarget = [baseLogical, `${baseLogical}.json`, `${baseLogical}/tsconfig.json`]
      .find(candidate => sources.has(candidate));
    if (!localTarget) return null;
    return { logicalPath: localTarget, realDir: path.resolve(realRoot, path.dirname(localTarget)), text: sources.get(localTarget) };
  }
  const baseDisk = path.resolve(item.realDir, specifier);
  const candidates = [
    [baseLogical, baseDisk],
    [`${baseLogical}.json`, `${baseDisk}.json`],
    [`${baseLogical}/tsconfig.json`, path.join(baseDisk, 'tsconfig.json')],
  ];
  for (const [logicalPath, diskPath] of candidates) {
    if (!logicalPath.endsWith('.json')) continue;
    const loaded = await readSafeJsonFile(realRoot, diskPath);
    if (!loaded) continue;
    presets.set(logicalPath, loaded.text);
    return { logicalPath, realDir: path.dirname(loaded.realFile), text: loaded.text };
  }
  return null;
}

// Collect only JSON compiler presets under node_modules that are transitively
// referenced via `extends` in the live checkout's project configs.
export async function collectWorktreeCompilerPresets(repoRoot, sources) {
  let realRoot;
  try {
    realRoot = await realpath(repoRoot);
  } catch {
    return null;
  }
  const queue = [];
  for (const [file, text] of sources) {
    if (!CONFIG_NAME.test(path.posix.basename(file))) continue;
    queue.push({ logicalPath: file, realDir: path.resolve(realRoot, path.dirname(file)), text });
  }
  if (!queue.length) return null;
  const { default: ts } = await import('typescript');
  const presets = new Map();
  const visited = new Set(queue.map(item => item.logicalPath));
  while (queue.length && presets.size < MAX_PRESET_FILES) {
    const item = queue.shift();
    const parsed = ts.parseConfigFileTextToJson(item.logicalPath, item.text);
    if (parsed.error || !object(parsed.config)) continue;
    for (const base of [parsed.config.extends].flat()) {
      if (typeof base !== 'string' || !base.trim() || presets.size >= MAX_PRESET_FILES) continue;
      const isRel = /^\.\.?\//.test(base);
      const next = isRel
        ? await resolveRelativePreset(realRoot, item, base, sources, presets)
        : await resolvePackagePreset(realRoot, item.realDir, path.posix.dirname(item.logicalPath), base, presets);
      if (next && !visited.has(next.logicalPath)) {
        visited.add(next.logicalPath);
        queue.push(next);
      }
    }
  }
  return presets.size ? Object.fromEntries(presets) : null;
}

// The caller supplies immutable compiler presets for the exact commits in
// the comparison. Never resolve a missing version from the live checkout.
export async function readCompilerInputs(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  let data;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Compiler inputs must be a regular file of at most 16 MiB.');
    const chunks = [];
    for await (const chunk of handle.createReadStream({ end: MAX_BYTES, autoClose: false })) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== stat.size) throw new Error('Compiler inputs changed while reading.');
    try {
      data = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error('Invalid compiler inputs. Expected a JSON document.');
    }
  } finally {
    await handle.close();
  }
  if (data?.schemaVersion !== 1 || !object(data.snapshots) || Object.keys(data).length !== 2) {
    throw new Error('Invalid compiler inputs. Expected schemaVersion 1 and snapshots keyed by commit.');
  }
  for (const [commit, files] of Object.entries(data.snapshots)) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || !object(files)) {
      throw new Error('Invalid compiler inputs. Each snapshot requires a full commit ID and a file map.');
    }
    for (const [name, text] of Object.entries(files)) {
      if (!isPackageJsonPath(name) || typeof text !== 'string') {
        throw new Error('Invalid compiler inputs. Only JSON file text under node_modules is supported.');
      }
    }
  }
  return data.snapshots;
}

export function compilerInputMetadata(files) {
  if (!files) return {};
  const paths = Object.keys(files).sort();
  const entries = paths.map(name => [name, files[name]]);
  return {
    compilerPresets: new Map(entries),
    compilerInputs: {
      paths,
      sha256: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
    },
  };
}
