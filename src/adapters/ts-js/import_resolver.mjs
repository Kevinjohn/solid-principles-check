import path from 'node:path';
import ts from 'typescript';
import { normalizePath } from '../../core/glob.mjs';

const CANDIDATE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

const JS_TO_TS_SWAPS = [
  ['.js', ['.ts', '.tsx', '.js', '.jsx']],
  ['.mjs', ['.mts', '.ts', '.tsx', '.mjs']],
  ['.cjs', ['.cts', '.ts', '.tsx', '.cjs']],
  ['.jsx', ['.tsx', '.jsx']],
];

function probeCandidate(rawTarget, repoFileSet) {
  const normalized = normalizePath(rawTarget);
  const cleaned = normalized.replace(/\/+$/, '');
  if (cleaned === '.' || cleaned === '') {
    for (const ext of CANDIDATE_EXTENSIONS) {
      const rootIndex = `index${ext}`;
      if (repoFileSet.has(rootIndex)) return rootIndex;
    }
    return null;
  }

  if (repoFileSet.has(cleaned)) {
    return cleaned;
  }

  for (const [ext, replacements] of JS_TO_TS_SWAPS) {
    if (cleaned.endsWith(ext)) {
      const stem = cleaned.slice(0, -ext.length);
      for (const candidateExt of replacements) {
        const candidate = `${stem}${candidateExt}`;
        if (repoFileSet.has(candidate)) {
          return candidate;
        }
      }
    }
  }

  for (const ext of CANDIDATE_EXTENSIONS) {
    const direct = `${cleaned}${ext}`;
    if (repoFileSet.has(direct)) return direct;
  }

  for (const ext of CANDIDATE_EXTENSIONS) {
    const indexFile = `${cleaned}/index${ext}`;
    if (repoFileSet.has(indexFile)) return indexFile;
  }

  return null;
}

function matchWildcardPattern(pattern, specifier) {
  const starIdx = pattern.indexOf('*');
  if (starIdx === -1) {
    return specifier === pattern ? '' : null;
  }
  const prefix = pattern.slice(0, starIdx);
  const suffix = pattern.slice(starIdx + 1);
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return null;
  if (specifier.length < prefix.length + suffix.length) return null;
  return specifier.slice(prefix.length, specifier.length - suffix.length);
}

function resolveExtendsConfigPath(fromConfigRel, extendsSpec, sourceMap) {
  if (typeof extendsSpec !== 'string' || !extendsSpec.startsWith('.')) return null;
  const fromDir = path.posix.dirname(fromConfigRel);
  const joined = normalizePath(path.posix.join(fromDir, extendsSpec));
  if (sourceMap.has(joined)) return joined;
  if (!joined.endsWith('.json') && sourceMap.has(`${joined}.json`)) return `${joined}.json`;
  return null;
}

function mergeTsConfigWithExtends(relPath, sourceMap, depth = 0, visited = new Set()) {
  if (depth > 5 || visited.has(relPath)) return null;
  visited.add(relPath);
  const text = sourceMap.get(relPath);
  if (typeof text !== 'string') return null;

  const parsed = ts.parseConfigFileTextToJson(relPath, text);
  const cfg = parsed?.config;
  if (!cfg || typeof cfg !== 'object') return null;

  const ownOptions = cfg.compilerOptions && typeof cfg.compilerOptions === 'object' ? cfg.compilerOptions : {};
  const ownDir = path.posix.dirname(relPath);
  const ownBaseDir =
    typeof ownOptions.baseUrl === 'string'
      ? normalizePath(ownDir === '.' ? ownOptions.baseUrl : path.posix.join(ownDir, ownOptions.baseUrl))
      : null;

  const parentEntries = [];
  const extendsList = Array.isArray(cfg.extends) ? cfg.extends : cfg.extends ? [cfg.extends] : [];
  for (const extSpec of extendsList) {
    const parentRel = resolveExtendsConfigPath(relPath, extSpec, sourceMap);
    if (!parentRel) continue;
    const parentMerged = mergeTsConfigWithExtends(parentRel, sourceMap, depth + 1, visited);
    if (parentMerged) parentEntries.push(...parentMerged.pathEntries);
  }

  const effectiveBaseDir = ownBaseDir ?? (ownDir === '.' ? '' : ownDir);
  const ownEntries = [];
  const pathsObj = ownOptions.paths && typeof ownOptions.paths === 'object' ? ownOptions.paths : {};
  for (const [pattern, targets] of Object.entries(pathsObj)) {
    if (!Array.isArray(targets)) continue;
    ownEntries.push({
      baseDir: effectiveBaseDir === '.' ? '' : effectiveBaseDir,
      pattern,
      targets: targets.filter((t) => typeof t === 'string'),
    });
  }

  return { pathEntries: [...ownEntries, ...parentEntries] };
}

function parseTsConfigPaths(sourceMap) {
  const entries = [];
  for (const relPath of sourceMap.keys()) {
    const base = path.posix.basename(relPath);
    if (base !== 'tsconfig.json' && base !== 'jsconfig.json') continue;
    const merged = mergeTsConfigWithExtends(relPath, sourceMap);
    if (!merged) continue;
    const configDir = path.posix.dirname(relPath);
    for (const item of merged.pathEntries) {
      entries.push({
        configDir: configDir === '.' ? '' : `${configDir}/`,
        baseDir: item.baseDir,
        pattern: item.pattern,
        targets: item.targets,
      });
    }
  }
  entries.sort((a, b) => b.configDir.length - a.configDir.length);
  return entries;
}

function probeWorkspaceSourceTarget(pkgDir, rawTarget, repoFileSet) {
  const cleaned = String(rawTarget).replace(/^\.\//, '');
  const joined = pkgDir ? path.posix.join(pkgDir, cleaned) : cleaned;
  const direct = probeCandidate(joined, repoFileSet);
  if (direct) return direct;

  // Map common built output paths (`dist/...`, `build/...`) back to local `src/...` sources.
  const srcSwapped = cleaned.replace(/^(?:dist|build)\//, 'src/');
  if (srcSwapped !== cleaned) {
    const srcJoined = pkgDir ? path.posix.join(pkgDir, srcSwapped) : srcSwapped;
    const hit = probeCandidate(srcJoined, repoFileSet);
    if (hit) return hit;
  }
  return null;
}

function buildWorkspaceExportsMap(pkg) {
  const exportsMap = {};
  if (typeof pkg.exports === 'string') {
    exportsMap['.'] = pkg.exports;
  } else if (pkg.exports && typeof pkg.exports === 'object') {
    const keys = Object.keys(pkg.exports);
    if (keys.length > 0 && keys.every((k) => !k.startsWith('.'))) {
      exportsMap['.'] = pkg.exports;
    } else {
      for (const [sub, val] of Object.entries(pkg.exports)) {
        if (sub.startsWith('.')) exportsMap[sub] = val;
      }
    }
  }
  if (!exportsMap['.'] && !pkg.exports) {
    exportsMap['.'] = [pkg.source, pkg.module, pkg.main, 'src/index.ts', 'src/index.js', 'index.ts', 'index.js'].filter(Boolean);
  }
  return exportsMap;
}

function parsePackageMetadata(sourceMap) {
  const packageScopes = new Map();
  const workspacePackages = [];

  for (const [relPath, text] of sourceMap.entries()) {
    if (path.posix.basename(relPath) !== 'package.json') continue;
    let pkg;
    try {
      pkg = JSON.parse(text);
    } catch {
      continue;
    }
    if (!pkg || typeof pkg !== 'object') continue;

    const rawDir = path.posix.dirname(relPath);
    const pkgDir = rawDir === '.' ? '' : rawDir;
    // A package with no imports map still ends the parent scope.
    packageScopes.set(pkgDir, pkg.imports && typeof pkg.imports === 'object' ? pkg.imports : {});

    if (pkgDir && typeof pkg.name === 'string' && pkg.name.trim()) {
      workspacePackages.push({ name: pkg.name.trim(), pkgDir, exportsMap: buildWorkspaceExportsMap(pkg) });
    }
  }

  workspacePackages.sort((a, b) => b.name.length - a.name.length);
  return { packageScopes, workspacePackages };
}

function resolveWorkspaceImport(specifier, ctx, fromRelPath) {
  const isRequire = ctx.snapshotProject?.isCommonJsFile(fromRelPath) ?? /\.(?:cjs|cts)$/i.test(fromRelPath);
  for (const pkg of ctx.workspacePackages) {
    if (specifier !== pkg.name && !specifier.startsWith(`${pkg.name}/`)) continue;
    const subKey = specifier === pkg.name ? '.' : `./${specifier.slice(pkg.name.length + 1)}`;
    const conditions = ctx.snapshotProject?.compilerOptions?.customConditions;
    for (const target of mappedTargets(pkg.exportsMap, subKey, isRequire, conditions)) {
      const hit = probeWorkspaceSourceTarget(pkg.pkgDir, target, ctx.repoFileSet);
      if (hit) return hit;
    }
  }
  return null;
}

function extractRuntimePackageTargets(value, isRequire, customConditions = []) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((item) => extractRuntimePackageTargets(item, isRequire, customConditions));
  if (!value || typeof value !== 'object') return [];
  const active = new Set([isRequire ? 'require' : 'import', 'node', ...customConditions, 'default']);
  for (const [condition, target] of Object.entries(value)) {
    if (active.has(condition)) return extractRuntimePackageTargets(target, isRequire, customConditions);
  }
  return [];
}

function mappedTargets(mapping, specifier, isRequire, conditions) {
  const pattern = Object.hasOwn(mapping, specifier) ? specifier : Object.keys(mapping)
    .filter(key => key.includes('*') && matchWildcardPattern(key, specifier) !== null)
    .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)[0];
  if (!pattern) return [];
  const wildcard = matchWildcardPattern(pattern, specifier);
  return extractRuntimePackageTargets(mapping[pattern], isRequire, conditions)
    .map(target => target.replaceAll('*', () => wildcard));
}

export function packageImportTarget(fromRelPath, specifier, ctx) {
  let directory = path.posix.dirname(normalizePath(fromRelPath));
  while (directory !== '.' && !ctx.packageScopes.has(directory)) {
    const parent = path.posix.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  const base = directory === '.' ? '' : directory;
  const imports = ctx.packageScopes.get(base);
  if (!imports) return null;
  const isRequire = ctx.snapshotProject?.isCommonJsFile(fromRelPath) ?? /\.(?:cjs|cts)$/i.test(fromRelPath);
  const conditions = ctx.snapshotProject?.compilerOptions?.customConditions;
  for (const target of mappedTargets(imports, specifier, isRequire, conditions)) {
    if (target.startsWith('./')) {
      const resolvedPath = probeCandidate(path.posix.join(base, target), ctx.repoFileSet);
      if (resolvedPath) return { resolvedPath };
    } else if (target && !/^[./#]/.test(target)) {
      return { external: target };
    }
  }
  return null;
}

export function buildResolverContext(allRepoFiles, sourceMap) {
  const repoFileSet = new Set(allRepoFiles.map(normalizePath));
  const { packageScopes, workspacePackages } = parsePackageMetadata(sourceMap);
  return {
    repoFileSet,
    tsPaths: parseTsConfigPaths(sourceMap),
    packageScopes,
    workspacePackages,
    snapshotProject: null,
  };
}

function projectPathCandidates(specifier, compilerOptions, currentDirectory) {
  const paths = compilerOptions.paths ?? {};
  const literal = Object.hasOwn(paths, specifier) ? specifier : null;
  const wildcard = Object.keys(paths)
    .filter((pattern) => pattern.includes('*') && matchWildcardPattern(pattern, specifier) !== null)
    .sort((a, b) => b.indexOf('*') - a.indexOf('*'))[0];
  const pattern = literal ?? wildcard;
  if (!pattern) return null;
  const base = compilerOptions.baseUrl ?? compilerOptions.pathsBasePath ?? currentDirectory;
  const substitution = matchWildcardPattern(pattern, specifier);
  const candidates = paths[pattern].map((target) =>
    normalizePath(path.relative(currentDirectory, path.resolve(base, target.replace('*', substitution)))));
  return { pattern, candidates };
}

export function resolveProjectPathAlias(specifier, compilerOptions, currentDirectory, repoFileSet) {
  const paths = projectPathCandidates(specifier, compilerOptions, currentDirectory);
  for (const candidate of paths?.candidates ?? []) {
    const found = probeCandidate(candidate, repoFileSet);
    if (found) return found;
  }
  return null;
}

export function isLocalProjectAlias(specifier, project) {
  if (!project || /^(?:\.\.?($|\/)|[/#]|node:)/.test(specifier)) return false;
  const { compilerOptions, currentDirectory } = project;
  const paths = projectPathCandidates(specifier, compilerOptions, currentDirectory);
  return Boolean(paths && paths.pattern !== '*' && paths.candidates.some((candidate) =>
    candidate && !/(?:^|\/)(?:\.\.|node_modules)(?:$|\/)/.test(candidate)));
}

/**
 * Resolves relative imports (including `.` and `..`), package.json `#imports`,
 * `tsconfig.json` `paths` (following `extends`), and local monorepo workspace packages
 * against the active in-memory snapshot.
 */
export function resolveImportSpecifier(fromRelPath, specifier, ctx, usageNode = null) {
  if (!specifier) return null;
  if (ctx.snapshotProject) {
    const snapshotTarget = ctx.snapshotProject.resolveModule(fromRelPath, specifier, usageNode);
    if (snapshotTarget) return snapshotTarget;
    const isRelative = specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/');
    // Keep compiler resolution authoritative for relative paths. For package-local
    // aliases and workspace packages, retain declared snapshot mappings when the
    // package is not physically installed under node_modules.
    if (isRelative) return null;
  }
  const normalizedFrom = normalizePath(fromRelPath);

  if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
    const fromDir = path.posix.dirname(normalizedFrom);
    const rawTarget = path.posix.join(fromDir, specifier);
    return probeCandidate(rawTarget, ctx.repoFileSet);
  }

  if (specifier.startsWith('#')) return packageImportTarget(normalizedFrom, specifier, ctx)?.resolvedPath ?? null;

  if (ctx.snapshotProject) return resolveWorkspaceImport(specifier, ctx, normalizedFrom);

  for (const entry of ctx.tsPaths) {
    if (entry.configDir && !normalizedFrom.startsWith(entry.configDir)) continue;
    const wildcard = matchWildcardPattern(entry.pattern, specifier);
    if (wildcard === null) continue;
    for (const target of entry.targets) {
      const replaced = target.includes('*') ? target.replace('*', wildcard) : target;
      const joined = entry.baseDir ? path.posix.join(entry.baseDir, replaced) : replaced;
      const hit = probeCandidate(joined, ctx.repoFileSet);
      if (hit) return hit;
    }
  }

  return resolveWorkspaceImport(specifier, ctx, normalizedFrom);
}
