import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, mergeConfig, parseConfigJson } from './config.mjs';
import { listFilesAtRef, readFilesAtRefBatch, resolveScope } from './diff.mjs';
import { getGitRoot } from './git.mjs';
import { matchesAnyGlob, normalizePath } from './glob.mjs';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const META_FILE = /^(?:solid\.config\.json|package\.json|(?:ts|js)config(?:\.[^/]+)?\.json)$/i;

function eligible(file, registry) {
  return META_FILE.test(path.posix.basename(file)) || registry.canAnalyzeFile(file);
}

function prefixedConfig(config, root) {
  const prefix = root ? `${root.replace(/\/$/, '')}/` : '';
  const prefixGlob = (pattern) => pattern.startsWith('!') ? `!${prefix}${pattern.slice(1)}` : `${prefix}${pattern}`;
  return {
    ...config,
    ignore: config.ignore.map(prefixGlob),
    departures: config.departures.map((dep) => ({ ...dep, path: `${prefix}${dep.path}` })),
    layers: config.layers.map((layer) => ({
      ...layer,
      scopeRoot: root || layer.scopeRoot || '',
    })),
  };
}

async function configForSnapshot({ root, files, rawSources, configPath, failOnOverride }) {
  if (configPath) return loadConfig(root, configPath, failOnOverride === undefined ? {} : { failOn: failOnOverride });
  const rootRaw = rawSources.get('solid.config.json') ?? null;
  const rootParsed = rootRaw === null ? {} : parseConfigJson(rootRaw, 'solid.config.json');
  const rootPreliminary = mergeConfig({ ...rootParsed, layers: [] }, failOnOverride === undefined ? {} : { failOn: failOnOverride });
  const nestedPolicies = [];
  for (const file of files) {
    if (path.posix.basename(file) !== 'solid.config.json' || file === 'solid.config.json' || matchesAnyGlob(file, rootPreliminary.ignore)) continue;
    const raw = rawSources.get(file);
    if (raw === undefined) continue;
    const parsed = parseConfigJson(raw, file);
    const unsupported = ['failOn', 'rules', 'thresholds'].filter((key) => Object.hasOwn(parsed, key));
    if (unsupported.length) throw new Error(`${file}: nested policy does not support ${unsupported.join(', ')}. Move these settings to the repository config.`);
    nestedPolicies.push({ file, dir: path.posix.dirname(file), parsed });
  }
  const allLayerNames = [
    ...(Array.isArray(rootParsed.layers) ? rootParsed.layers.map((layer) => layer?.name).filter((name) => typeof name === 'string') : []),
    ...nestedPolicies.flatMap(({ parsed }) => Array.isArray(parsed.layers) ? parsed.layers.map((layer) => layer?.name).filter((name) => typeof name === 'string') : []),
  ];
  const config = mergeConfig(rootParsed, failOnOverride === undefined ? {} : { failOn: failOnOverride }, allLayerNames);
  config.ignore = [...config.ignore];
  config.layers = [...config.layers];
  config.departures = [...config.departures];
  for (const { dir, parsed, file } of nestedPolicies) {
    const nested = mergeConfig(parsed, {}, allLayerNames);
    const scoped = prefixedConfig(nested, dir);
    const rawDepartures = Array.isArray(parsed.departures) ? parsed.departures : [];
    scoped.departures = scoped.departures.map((dep, index) => rawDepartures[index]?.id
      ? dep
      : { ...dep, id: `${dir}:${dep.id}` });
    config.layers.push(...scoped.layers);
    config.departures.push(...scoped.departures);
    config.ignore.push(...scoped.ignore);
  }
  const departureIds = new Set();
  for (const dep of config.departures) {
    if (departureIds.has(dep.id)) throw new Error(`Duplicate departure policy id "${dep.id}" across repository and nested configs.`);
    departureIds.add(dep.id);
  }
  return { config, configPath: rootRaw === null ? null : 'solid.config.json' };
}

async function readWorktreeSources(root, files) {
  const sources = new Map();
  const omissions = [];
  let cursor = 0;
  async function worker() {
    while (cursor < files.length) {
      const file = files[cursor++];
      try {
        const full = path.join(root, file);
        const stat = await fs.stat(full);
        if (stat.size > MAX_FILE_BYTES) {
          omissions.push({ file, reason: 'large-file', stage: 'read' });
          continue;
        }
        const buf = await fs.readFile(full);
        if (buf.includes(0)) {
          omissions.push({ file, reason: 'binary-file', stage: 'read' });
          continue;
        }
        sources.set(file, buf.toString('utf8'));
      } catch (error) {
        omissions.push({ file, reason: `unreadable: ${error.message}`, stage: 'read', required: true });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(32, files.length) }, worker));
  return { sources, omissions };
}

function filteredScope(scope, config, candidateFiles) {
  const ignoredFiles = candidateFiles.filter((file) => matchesAnyGlob(file, config.ignore));
  const allFiles = scope.allFiles.filter((file) => !matchesAnyGlob(file, config.ignore));
  const present = new Set(allFiles);
  const renameMap = new Map([...scope.renameMap].filter(([to]) => present.has(to)));
  return {
    scope: {
      ...scope,
      allFiles,
      changedFiles: scope.changedFiles.filter((file) => present.has(file)),
      deletedFiles: scope.deletedFiles.filter((file) => !matchesAnyGlob(file, config.ignore)),
      renameMap,
    },
    ignoredFiles,
  };
}

function referencedLocalConfigPaths(files, sources) {
  const known = new Set(files);
  const selected = new Set();
  const queue = files.filter((file) => /^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(path.posix.basename(file)));
  const visited = new Set();
  while (queue.length) {
    const configFile = queue.shift();
    if (visited.has(configFile)) continue;
    visited.add(configFile);
    const source = sources.get(configFile);
    if (source === undefined) continue;
    let parsed;
    try { parsed = JSON.parse(source); } catch { continue; }
    const values = Array.isArray(parsed.extends) ? parsed.extends : [parsed.extends];
    for (const value of values) {
      if (typeof value !== 'string' || (!value.startsWith('./') && !value.startsWith('../'))) continue;
      let candidate = normalizePath(path.posix.normalize(path.posix.join(path.posix.dirname(configFile), value)));
      if (candidate.startsWith('../') || candidate === '..' || candidate.startsWith('/')) continue;
      if (!path.posix.extname(candidate)) candidate += '.json';
      if (!known.has(candidate)) {
        selected.add(candidate);
        continue;
      }
      selected.add(candidate);
      queue.push(candidate);
    }
  }
  return [...selected];
}

async function readSelectedPaths(scope, commit, files) {
  if (commit) return readFilesAtRefBatch(scope.gitRoot, commit, files, MAX_FILE_BYTES);
  return readWorktreeSources(scope.rootForFiles, files);
}

function uniqueOmissions(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = `${item.file}\0${item.reason}\0${item.stage}\0${Boolean(item.required)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function loadOne({ scope, side, registry, configPath, failOnOverride }) {
  const commit = side === 'head' ? scope.headCommit : scope.baseCommit;
  const files = commit ? listFilesAtRef(scope.gitRoot, commit) : scope.allFiles;
  let rawSources = new Map();
  let omissions = [];
  const rootConfigFile = files.includes('solid.config.json') ? ['solid.config.json'] : [];
  if (commit && rootConfigFile.length) {
    const loaded = readFilesAtRefBatch(scope.gitRoot, commit, rootConfigFile, MAX_FILE_BYTES);
    rawSources = loaded.sources;
    if (!rawSources.has('solid.config.json')) throw new Error(`Failed to load required snapshot config solid.config.json at ${commit}.`);
  } else if (!commit && rootConfigFile.length) {
    const loaded = await readWorktreeSources(scope.rootForFiles, rootConfigFile);
    rawSources = loaded.sources;
    if (!rawSources.has('solid.config.json')) throw new Error(`Failed to load required worktree config solid.config.json. ${loaded.omissions[0]?.reason ?? ''}`);
  }
  const rootRaw = rawSources.get('solid.config.json');
  const rootConfig = rootRaw === undefined
    ? mergeConfig({}, failOnOverride === undefined ? {} : { failOn: failOnOverride })
    : mergeConfig(parseConfigJson(rootRaw, 'solid.config.json'), failOnOverride === undefined ? {} : { failOn: failOnOverride });
  const metadataFiles = files.filter((file) => META_FILE.test(path.posix.basename(file)) && file !== 'solid.config.json' && !matchesAnyGlob(file, rootConfig.ignore));
  if (commit && metadataFiles.length) {
    const loaded = readFilesAtRefBatch(scope.gitRoot, commit, metadataFiles, MAX_FILE_BYTES);
    for (const [file, source] of loaded.sources) rawSources.set(file, source);
    for (const file of loaded.skippedLargeFiles ?? []) omissions.push({ file, reason: 'large-file', stage: 'read', required: true });
    for (const file of loaded.skippedBinaryFiles ?? []) omissions.push({ file, reason: 'binary-file', stage: 'read', required: true });
    for (const file of metadataFiles) {
      if (path.posix.basename(file) === 'solid.config.json' && !rawSources.has(file)) throw new Error(`Failed to load required nested config ${file} at ${commit}.`);
      if (!rawSources.has(file) && !omissions.some((item) => item.file === file)) omissions.push({ file, reason: 'snapshot-metadata-unavailable', stage: 'read', required: true });
    }
  } else if (!commit && metadataFiles.length) {
    const loaded = await readWorktreeSources(scope.rootForFiles, metadataFiles);
    for (const [file, source] of loaded.sources) rawSources.set(file, source);
    for (const file of metadataFiles) if (path.posix.basename(file) === 'solid.config.json' && !rawSources.has(file)) throw new Error(`Failed to load required nested config ${file}.`);
    omissions.push(...loaded.omissions.map((item) => ({ ...item, required: true })));
  }
  const loadedConfig = await configForSnapshot({ root: scope.rootForFiles, files, rawSources, configPath, failOnOverride });
  const { scope: ownScope, ignoredFiles } = filteredScope({ ...scope, allFiles: files }, loadedConfig.config, files);
  omissions.push(...ignoredFiles.map((file) => ({ file, reason: 'ignored-by-policy', stage: 'selection' })));
  const includedFiles = new Set(ownScope.allFiles);
  const sources = new Map([...rawSources].filter(([file]) => includedFiles.has(file)));
  const sourceCandidates = ownScope.allFiles.filter((file) => eligible(file, registry) && !sources.has(file));
  const loadedSources = await readSelectedPaths(scope, commit, sourceCandidates);
  for (const [file, source] of loadedSources.sources) sources.set(file, source);
  for (const file of loadedSources.skippedLargeFiles ?? []) omissions.push({ file, reason: 'large-file', stage: 'read', required: true });
  for (const file of loadedSources.skippedBinaryFiles ?? []) omissions.push({ file, reason: 'binary-file', stage: 'read', required: true });
  omissions.push(...(loadedSources.omissions ?? []).map((item) => ({ ...item, required: true })));
  for (const file of sourceCandidates) {
    if (!sources.has(file) && !omissions.some((item) => item.file === file)) omissions.push({ file, reason: 'snapshot-source-missing', stage: 'read', required: true });
  }
  const extendedFiles = referencedLocalConfigPaths(files, sources);
  const missingExtended = extendedFiles.filter((file) => !files.includes(file));
  const existingExtended = extendedFiles.filter((file) => files.includes(file) && !sources.has(file));
  if (existingExtended.length) {
    const extended = await readSelectedPaths(scope, commit, existingExtended);
    for (const [file, source] of extended.sources) sources.set(file, source);
    for (const file of extended.skippedLargeFiles ?? []) omissions.push({ file, reason: 'large-file', stage: 'read', required: true });
    for (const file of extended.skippedBinaryFiles ?? []) omissions.push({ file, reason: 'binary-file', stage: 'read', required: true });
    omissions.push(...(extended.omissions ?? []).map((item) => ({ ...item, required: true })));
    for (const file of existingExtended) if (!sources.has(file)) omissions.push({ file, reason: 'extended-config-source-missing', stage: 'read', required: true });
  }
  for (const file of missingExtended) omissions.push({ file, reason: 'extended-config-missing', stage: 'project-config', required: true });
  omissions = uniqueOmissions(omissions);
  return {
    snapshot: {
      files: ownScope.allFiles,
      sources,
      config: loadedConfig.config,
      configPath: loadedConfig.configPath,
      omissions,
      skippedLarge: omissions.filter((item) => item.reason === 'large-file').length,
      skippedBinary: omissions.filter((item) => item.reason === 'binary-file').length,
    },
    scope: ownScope,
  };
}

export async function loadSnapshots({ resolvedRoot, diffSpec, scanAll, configPath, failOnOverride, registry }) {
  const requestedRoot = path.resolve(resolvedRoot);
  let existingRoot = requestedRoot;
  const missingSegments = [];
  while (true) {
    try {
      await fs.access(existingRoot);
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = path.dirname(existingRoot);
      if (parent === existingRoot) throw error;
      missingSegments.unshift(path.basename(existingRoot));
      existingRoot = parent;
    }
  }
  const canonicalExistingRoot = await fs.realpath(existingRoot);
  const targetRoot = path.join(canonicalExistingRoot, ...missingSegments);
  const gitRoot = getGitRoot(canonicalExistingRoot);
  const analysisRoot = gitRoot ?? canonicalExistingRoot;
  const scope = await resolveScope({ repoRoot: analysisRoot, diffSpec, scanAll, ignorePatterns: [] });
  if (gitRoot) {
    const target = normalizePath(path.relative(gitRoot, targetRoot));
    scope.targetPrefix = target && target !== '.' ? `${target.replace(/\/$/, '')}/` : '';
    if (missingSegments.length && !diffSpec) {
      throw new Error(`Target "${targetRoot}" does not exist in the working tree. Use an explicit Git range to inspect snapshot-only targets.`);
    }
  }
  const headResult = await loadOne({ scope, side: 'head', registry, configPath, failOnOverride });
  const baseResult = scope.mode === 'diff' && scope.baseCommit
    ? await loadOne({ scope, side: 'base', registry, configPath, failOnOverride })
    : null;
  if (scope.targetPrefix && !headResult.snapshot.files.some((file) => file.startsWith(scope.targetPrefix)) && !baseResult?.snapshot.files.some((file) => file.startsWith(scope.targetPrefix))) {
    throw new Error(`Target "${scope.targetPrefix.slice(0, -1)}" does not exist in either selected snapshot.`);
  }
  return { scope: headResult.scope, head: headResult.snapshot, base: baseResult?.snapshot ?? null };
}
