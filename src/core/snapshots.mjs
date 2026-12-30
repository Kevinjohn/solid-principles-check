import { collectWorktreeCompilerPresets, compilerInputMetadata, readCompilerInputs } from './compiler_inputs.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CONFIG, loadConfig, mergeConfig, parseConfigJson } from './config.mjs';
import { listFilesAtRef, readFilesAtRefBatch, resolveScope } from './diff.mjs';
import { getGitRoot, getTreeBlobsAtRef } from './git.mjs';
import { matchesAnyGlob, normalizePath } from './glob.mjs';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const META_FILE = /^(?:solid\.config\.json|package\.json|(?:ts|js)config(?:\.[^/]+)?\.json)$/i;
const MANIFEST_OR_LOCKFILE = /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/i;

function canReuseWorktreePresetsForBase(scope, inputs) {
  if (inputs || scope.mode !== 'diff' || scope.headCommit || !scope.baseCommit) return false;
  return ![...scope.changedFiles, ...scope.deletedFiles].some((file) =>
    !file.split('/').includes('node_modules') && MANIFEST_OR_LOCKFILE.test(file));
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
      scopeRoot: path.posix.join(root || '.', layer.scopeRoot || '.').replace(/^\.$/, ''),
      origin: prefix + 'solid.config.json',
    })),
  };
}

async function configForSnapshot({ files, rawSources, failOnOverride }) {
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
    // Defaults already precede the root policy. Reapplying them here would
    // override root un-ignores and hide declaration files from the compiler.
    const scoped = prefixedConfig({ ...nested, ignore: (parsed.ignore ?? []).map(pattern => pattern.trim()) }, dir);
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

// TypeScript accepts comments, trailing commas, and arrays of base configs.
// Follow only local names present in this snapshot, one frontier per read.
async function readExtendedConfigs(scope, commit, files, sources, omissions, treeBlobs, presets) {
  let frontier = [...sources.keys()].filter(file => /^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(path.posix.basename(file)));
  if (!frontier.length) return;
  const { default: ts } = await import('typescript');
  const visited = new Set(frontier);
  while (frontier.length) {
    const next = new Set();
    for (const file of frontier) {
      if (!sources.has(file)) continue;
      const parsed = ts.parseConfigFileTextToJson(file, sources.get(file));
      if (parsed.error || !parsed.config || typeof parsed.config !== 'object') {
        omissions.push({file, stage: 'project-config', reason: 'invalid-project-config', required: true});
        continue;
      }
      for (const base of [parsed.config.extends].flat()) {
        if (typeof base !== 'string' || !/^\.\.?\//.test(base)) continue;
        const rel = path.posix.join(path.posix.dirname(file), base);
        const target = files.has(rel) || rel.endsWith('.json') ? rel : rel + '.json';
        if (visited.has(target)) continue;
        visited.add(target);
        if (!files.has(target) && presets?.has(target)) continue;
        if (!files.has(target)) {
          omissions.push({file: target, stage: 'project-config', reason: 'extended-config-missing', required: true});
        } else next.add(target);
      }
    }
    frontier = [...next];
    const missing = frontier.filter(file => !sources.has(file));
    if (!missing.length) continue;
    const loaded = await readSelectedPaths(scope, commit, missing, treeBlobs);
    for (const [file, text] of loaded.sources) sources.set(file, text);
    for (const file of missing) {
      if (!sources.has(file)) omissions.push({file, stage: 'read', reason: 'extended-config-source-missing', required: true});
    }
  }
}

async function readSelectedPaths(scope, commit, files, treeBlobs) {
  if (commit) return readFilesAtRefBatch(scope.gitRoot, commit, files, MAX_FILE_BYTES, treeBlobs);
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

async function loadOne({ scope, side, registry, configPath, failOnOverride, comparisonConfig, inputs }) {
  const commit = side === 'head' ? scope.headCommit : scope.baseCommit;
  const treeBlobs = side === 'head' && scope.headTree
    ? scope.headTree
    : commit ? getTreeBlobsAtRef(scope.gitRoot, commit) : undefined;
  const files = commit ? listFilesAtRef(scope.gitRoot, commit, [], '', treeBlobs) : scope.allFiles;
  let rawSources = new Map();
  let omissions = [];
  const rootConfigFile = !configPath && files.includes('solid.config.json') ? ['solid.config.json'] : [];
  if (commit && rootConfigFile.length) {
    const loaded = readFilesAtRefBatch(scope.gitRoot, commit, rootConfigFile, MAX_FILE_BYTES, treeBlobs);
    rawSources = loaded.sources;
    if (!rawSources.has('solid.config.json')) throw new Error(`Failed to load required snapshot config solid.config.json at ${commit}.`);
  } else if (!commit && rootConfigFile.length) {
    const loaded = await readWorktreeSources(scope.rootForFiles, rootConfigFile);
    rawSources = loaded.sources;
    if (!rawSources.has('solid.config.json')) throw new Error(`Failed to load required worktree config solid.config.json. ${loaded.omissions[0]?.reason ?? ''}`);
  }
  const rootRaw = rawSources.get('solid.config.json');
  const explicitConfig = configPath && !comparisonConfig
    ? await loadConfig(scope.rootForFiles, configPath, failOnOverride === undefined ? {} : { failOn: failOnOverride })
    : null;
  const rootConfig = comparisonConfig ?? explicitConfig?.config ?? (rootRaw === undefined
    ? mergeConfig({}, failOnOverride === undefined ? {} : { failOn: failOnOverride })
    : mergeConfig({ ...parseConfigJson(rootRaw, 'solid.config.json'), layers: [] }, failOnOverride === undefined ? {} : { failOn: failOnOverride }));
  const metadataFiles = files.filter((file) => !(configPath && path.posix.basename(file) === 'solid.config.json') && META_FILE.test(path.posix.basename(file)) && file !== 'solid.config.json' && !matchesAnyGlob(file, rootConfig.ignore));
  if (commit && metadataFiles.length) {
    const loaded = readFilesAtRefBatch(scope.gitRoot, commit, metadataFiles, MAX_FILE_BYTES, treeBlobs);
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
  const loadedConfig = comparisonConfig ? { config: comparisonConfig } : explicitConfig ?? await configForSnapshot({ files, rawSources, failOnOverride });
  const { scope: ownScope, ignoredFiles } = filteredScope({ ...scope, allFiles: files }, loadedConfig.config, files);
  omissions.push(...ignoredFiles.map((file) => ({ file, reason: 'ignored-by-policy', stage: 'selection' })));
  const includedFiles = new Set(ownScope.allFiles);
  const sources = new Map([...rawSources].filter(([file]) => includedFiles.has(file)));
  const sourceCandidates = ownScope.allFiles.filter(file => registry.canAnalyzeFile(file) && !sources.has(file));
  // Declaration files participate in the project checker even when they are
  // excluded as standalone review targets. Respect all other ignore patterns.
  const sourceIgnore = loadedConfig.config.ignore.filter((pattern, index) =>
    index >= DEFAULT_CONFIG.ignore.length || !['**/*.d.ts', '**/*.d.mts', '**/*.d.cts'].includes(pattern));
  const declarations = ignoredFiles.filter(file => /\.d\.[cm]?ts$/i.test(file) && !matchesAnyGlob(file, sourceIgnore));
  sourceCandidates.push(...declarations);
  const loadedSources = await readSelectedPaths(scope, commit, sourceCandidates, treeBlobs);
  for (const [file, source] of loadedSources.sources) sources.set(file, source);
  for (const file of loadedSources.skippedLargeFiles ?? []) omissions.push({ file, reason: 'large-file', stage: 'read', required: true });
  for (const file of loadedSources.skippedBinaryFiles ?? []) omissions.push({ file, reason: 'binary-file', stage: 'read', required: true });
  omissions.push(...(loadedSources.omissions ?? []).map((item) => ({ ...item, required: true })));
  for (const file of sourceCandidates) {
    if (!sources.has(file) && !omissions.some((item) => item.file === file)) omissions.push({ file, reason: 'snapshot-source-missing', stage: 'read', required: true });
  }
  let metadata = compilerInputMetadata(inputs?.[commit]);
  await readExtendedConfigs(scope, commit, includedFiles, sources, omissions, treeBlobs, metadata.compilerPresets);
  if (!inputs && (!commit || canReuseWorktreePresetsForBase(scope, inputs))) {
    const worktreePresets = await collectWorktreeCompilerPresets(scope.rootForFiles, sources);
    if (worktreePresets) {
      metadata = compilerInputMetadata(worktreePresets);
      omissions = omissions.filter((item) => !(
        item.reason === 'extended-config-missing' &&
        (metadata.compilerPresets?.has(item.file) || metadata.compilerPresets?.has(item.file.replace(/\.json$/, '/tsconfig.json')))
      ));
    }
  }
  omissions = uniqueOmissions(omissions);
  return {
    snapshot: {
      ...metadata,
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

export async function loadSnapshots({ resolvedRoot, diffSpec, scanAll, configPath, compilerInputsPath, failOnOverride, registry }) {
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
  if (!gitRoot && missingSegments.length) throw new Error('Target does not exist: ' + requestedRoot);
  const analysisRoot = gitRoot ?? canonicalExistingRoot;
  const scope = await resolveScope({ repoRoot: analysisRoot, diffSpec, scanAll, knownGitRoot: gitRoot });
  if (gitRoot) {
    const target = normalizePath(path.relative(gitRoot, targetRoot));
    scope.targetPrefix = target && target !== '.' ? `${target.replace(/\/$/, '')}/` : '';
    if (missingSegments.length && !diffSpec) {
      throw new Error(`Target "${targetRoot}" does not exist in the working tree. Use an explicit Git range to inspect snapshot-only targets.`);
    }
  }
  if (compilerInputsPath != null && (!scope.headCommit || !scope.baseCommit)) {
    throw new Error('Compiler inputs require a committed Git comparison with --diff.');
  }
  const inputs = compilerInputsPath == null ? null : await readCompilerInputs(compilerInputsPath);
  const shared = { scope, registry, configPath, failOnOverride, inputs };
  const headResult = await loadOne({ ...shared, side: 'head' });
  const baseResult = scope.mode === 'diff' && scope.baseCommit
    ? await loadOne({ ...shared, side: 'base' })
    : null;
  if (baseResult && JSON.stringify(baseResult.snapshot.config.ignore) !== JSON.stringify(headResult.snapshot.config.ignore)) {
    const reference = await loadOne({
      ...shared, side: 'base', comparisonConfig: headResult.snapshot.config,
    });
    baseResult.snapshot.reference = reference.snapshot;
  }
  if (scope.targetPrefix && !headResult.snapshot.files.some((file) => file.startsWith(scope.targetPrefix)) && !baseResult?.snapshot.files.some((file) => file.startsWith(scope.targetPrefix))) {
    throw new Error(`Target "${scope.targetPrefix.slice(0, -1)}" does not exist in either selected snapshot.`);
  }
  return { scope: headResult.scope, head: headResult.snapshot, base: baseResult?.snapshot ?? null };
}
