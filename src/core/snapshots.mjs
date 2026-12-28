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
  return {
    ...config,
    ignore: config.ignore.map((pattern) => `${prefix}${pattern}`),
    departures: config.departures.map((dep) => ({ ...dep, path: `${prefix}${dep.path}` })),
    layers: config.layers.map((layer) => ({
      ...layer,
      scopeRoot: root || layer.scopeRoot || '',
    })),
  };
}

function configForSnapshot({ root, files, rawSources, configPath, failOnOverride }) {
  if (configPath) return loadConfig(root, configPath, failOnOverride === undefined ? {} : { failOn: failOnOverride });
  const rootRaw = rawSources.get('solid.config.json') ?? null;
  const rootLoaded = rootRaw === null
    ? { config: mergeConfig({}, failOnOverride === undefined ? {} : { failOn: failOnOverride }), configPath: null }
    : null;
  const rootPromise = rootRaw === null
    ? Promise.resolve(rootLoaded)
    : loadConfig(root, null, failOnOverride === undefined ? {} : { failOn: failOnOverride }, rootRaw);
  return rootPromise.then(async (loaded) => {
    const config = { ...loaded.config, ignore: [...loaded.config.ignore], layers: [...loaded.config.layers], departures: [...loaded.config.departures] };
    for (const file of files) {
      if (path.posix.basename(file) !== 'solid.config.json' || file === 'solid.config.json') continue;
      if (matchesAnyGlob(file, config.ignore)) continue;
      const raw = rawSources.get(file);
      if (raw === undefined) continue;
      const nestedParsed = parseConfigJson(raw, file);
      const rootLayerNames = config.layers.map((layer) => layer.name);
      const nested = { config: mergeConfig(nestedParsed, {}, rootLayerNames) };
      const dir = path.posix.dirname(file);
      const scoped = prefixedConfig(nested.config, dir);
      config.layers.push(...scoped.layers);
      config.departures.push(...scoped.departures);
      config.ignore.push(...scoped.ignore);
    }
    return { config, configPath: rootRaw === null ? loaded.configPath : 'solid.config.json' };
  });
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

async function loadOne({ scope, side, registry, configPath, failOnOverride }) {
  const commit = side === 'head' ? scope.headCommit : scope.baseCommit;
  const files = commit ? listFilesAtRef(scope.gitRoot, commit) : scope.allFiles;
  let rawSources;
  let omissions = [];
  rawSources = new Map();
  const rootConfigFile = files.includes('solid.config.json') ? ['solid.config.json'] : [];
  if (commit && rootConfigFile.length) {
    rawSources = readFilesAtRefBatch(scope.gitRoot, commit, rootConfigFile, MAX_FILE_BYTES).sources;
  } else if (!commit && rootConfigFile.length) {
    rawSources = (await readWorktreeSources(scope.rootForFiles, rootConfigFile)).sources;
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
    for (const file of metadataFiles) if (!rawSources.has(file) && !omissions.some((item) => item.file === file)) omissions.push({ file, reason: 'snapshot-metadata-unavailable', stage: 'read', required: true });
  } else if (!commit && metadataFiles.length) {
    const loaded = await readWorktreeSources(scope.rootForFiles, metadataFiles);
    for (const [file, source] of loaded.sources) rawSources.set(file, source);
    omissions.push(...loaded.omissions.map((item) => ({ ...item, required: true })));
  }
  const loadedConfig = await configForSnapshot({ root: scope.rootForFiles, files, rawSources, configPath, failOnOverride });
  const { scope: ownScope, ignoredFiles } = filteredScope({ ...scope, allFiles: files }, loadedConfig.config, files);
  omissions.push(...ignoredFiles.map((file) => ({ file, reason: 'ignored-by-policy', stage: 'selection' })));
  const sourceCandidates = ownScope.allFiles.filter((file) => eligible(file, registry));
  let sources;
  if (commit) {
    const loaded = readFilesAtRefBatch(scope.gitRoot, commit, sourceCandidates, MAX_FILE_BYTES);
    sources = loaded.sources;
    for (const file of loaded.skippedLargeFiles ?? []) omissions.push({ file, reason: 'large-file', stage: 'read', required: true });
    for (const file of loaded.skippedBinaryFiles ?? []) omissions.push({ file, reason: 'binary-file', stage: 'read', required: true });
    for (const file of sourceCandidates) {
      if (!sources.has(file) && !omissions.some((item) => item.file === file)) omissions.push({ file, reason: 'snapshot-source-missing', stage: 'read', required: true });
    }
  } else {
    const loaded = await readWorktreeSources(scope.rootForFiles, sourceCandidates);
    sources = loaded.sources;
    omissions.push(...loaded.omissions.map((item) => ({ ...item, required: true })));
  }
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
  const targetRoot = await fs.realpath(resolvedRoot);
  const gitRoot = getGitRoot(targetRoot);
  const analysisRoot = gitRoot ?? targetRoot;
  const scope = await resolveScope({ repoRoot: analysisRoot, diffSpec, scanAll, ignorePatterns: [] });
  if (gitRoot) {
    const target = normalizePath(path.relative(gitRoot, targetRoot));
    scope.targetPrefix = target && target !== '.' ? `${target.replace(/\/$/, '')}/` : '';
  }
  const headResult = await loadOne({ scope, side: 'head', registry, configPath, failOnOverride });
  const baseResult = scope.mode === 'diff' && scope.baseCommit
    ? await loadOne({ scope, side: 'base', registry, configPath, failOnOverride })
    : null;
  return { scope: headResult.scope, head: headResult.snapshot, base: baseResult?.snapshot ?? null };
}
