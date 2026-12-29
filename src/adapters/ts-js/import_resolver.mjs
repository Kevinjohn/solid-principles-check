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

export function probeCandidate(rawTarget, repoFileSet) {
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

function packageRelativePath(pkgDir, rawTarget) {
  if (typeof rawTarget !== 'string' || rawTarget.includes('\\') || rawTarget.includes('\0')) return null;
  const target = rawTarget.startsWith('./') ? rawTarget.slice(2) : rawTarget;
  if (!target || target.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    return null;
  }
  const segments = decoded.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment === 'node_modules')) return null;
  const root = normalizePath(pkgDir);
  const joined = normalizePath(path.posix.join(root, target));
  if (!joined.startsWith(`${root}/`)) return null;
  return { target, joined };
}

function declaredSourceEntry(pkgDir, sourceEntry, repoFileSet) {
  const resolved = packageRelativePath(pkgDir, sourceEntry);
  if (!resolved || !CANDIDATE_EXTENSIONS.includes(path.posix.extname(resolved.target).toLowerCase()) || /\.d\.[cm]?ts$/i.test(resolved.target)) return null;
  return repoFileSet.has(resolved.joined) ? resolved.joined : null;
}

function uniqueSourceCandidate(rawTarget, repoFileSet) {
  const cleaned = normalizePath(rawTarget).replace(/\/+$/, '');
  const candidates = new Set([cleaned]);
  for (const [ext, replacements] of JS_TO_TS_SWAPS) {
    if (!cleaned.endsWith(ext)) continue;
    const stem = cleaned.slice(0, -ext.length);
    for (const candidateExt of replacements) candidates.add(`${stem}${candidateExt}`);
  }
  for (const ext of CANDIDATE_EXTENSIONS) {
    candidates.add(`${cleaned}${ext}`);
    candidates.add(`${cleaned}/index${ext}`);
  }
  const matches = [...candidates].filter(candidate => repoFileSet.has(candidate));
  return matches.length === 1 ? matches[0] : null;
}

function probeWorkspaceSourceTarget(pkg, rawTarget, repoFileSet, rootExport = false) {
  const resolved = packageRelativePath(pkg.pkgDir, rawTarget);
  if (!resolved) return null;
  const direct = probeCandidate(resolved.joined, repoFileSet);
  if (direct) return direct;

  // A package source entry describes its root export only. For a generated
  // subpath the corresponding sibling must exist and be unambiguous.
  const generated = resolved.target.match(/^(?:dist|build)\/(.+)$/);
  if (!generated || /\.json$/i.test(resolved.target) || /\.d\.[cm]?ts$/i.test(resolved.target)) return null;
  let sourceDirectory = 'src';
  if (pkg.sourceDeclared) {
    const source = declaredSourceEntry(pkg.pkgDir, pkg.sourceEntry, repoFileSet);
    if (!source) return null;
    if (rootExport && /\.(?:[cm]?js|jsx)$/i.test(resolved.target)) return source;
    sourceDirectory = path.posix.dirname(pkg.sourceEntry);
  }
  const candidate = packageRelativePath(pkg.pkgDir, path.posix.join(sourceDirectory, generated[1]));
  if (!candidate) return null;
  if (/\.(?:css|scss|sass|less)$/i.test(candidate.target)) {
    return repoFileSet.has(candidate.joined) ? candidate.joined : null;
  }
  return uniqueSourceCandidate(candidate.joined, repoFileSet);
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
      const legacyEntries = pkg.exports == null
        ? [pkg.source, pkg.module, pkg.main, 'src/index.ts', 'src/index.js', 'index.ts', 'index.js'].filter(Boolean)
        : [];
      workspacePackages.push({
        name: pkg.name.trim(),
        pkgDir,
        exportsMap: buildWorkspaceExportsMap(pkg),
        sourceDeclared: Object.hasOwn(pkg, 'source'),
        sourceEntry: typeof pkg.source === 'string' ? pkg.source : null,
        legacyEntries,
      });
    }
  }

  workspacePackages.sort((a, b) => b.name.length - a.name.length);
  return { packageScopes, workspacePackages };
}

function workspaceTarget(specifier, ctx, isRequire, conditions) {
  for (const pkg of ctx.workspacePackages) {
    if (specifier !== pkg.name && !specifier.startsWith(`${pkg.name}/`)) continue;
    const subKey = specifier === pkg.name ? '.' : `./${specifier.slice(pkg.name.length + 1)}`;
    const target = mappedTarget(pkg.exportsMap, subKey, isRequire, conditions);
    if (target) {
      return { resolvedPath: probeWorkspaceSourceTarget(pkg, target, ctx.repoFileSet, subKey === '.') };
    }
    if (subKey !== '.') continue;
    for (const entry of pkg.legacyEntries) {
      const resolvedPath = probeWorkspaceSourceTarget(pkg, entry, ctx.repoFileSet);
      if (resolvedPath) return { resolvedPath };
    }
  }
  return null;
}

export function resolveWorkspaceImport(specifier, ctx, isRequire, conditions) {
  return workspaceTarget(specifier, ctx, isRequire, conditions)?.resolvedPath ?? null;
}

// A target array skips inactive or invalid alternatives. A selected path that
// happens to be missing is a load failure, not a reason to try another entry.
function selectPackageTarget(value, active, imports) {
  // Undefined means no condition matched. Null stops the current condition
  // group, but an enclosing array may still select its next alternative.
  if (typeof value === 'string') {
    if (value.startsWith('./')) {
      return /(?:^|\/)(?:\.{1,2}|node_modules)(?:\/|$)/i.test(value.slice(2).replace(/%2e/gi, '.')) ? null : value;
    }
    return imports && value && !/^[./#]/.test(value) ? value : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const selected = selectPackageTarget(item, active, imports);
      if (selected) return selected;
    }
    return undefined;
  }
  if (!value || typeof value !== 'object') return null;
  for (const [condition, target] of Object.entries(value)) {
    if (!active.has(condition)) continue;
    const selected = selectPackageTarget(target, active, imports);
    if (selected !== undefined) return selected;
  }
  return undefined;
}

function mappedTarget(mapping, specifier, isRequire, conditions = []) {
  const pattern = Object.hasOwn(mapping, specifier) ? specifier : Object.keys(mapping)
    .filter(key => key.includes('*') && matchWildcardPattern(key, specifier) !== null)
    .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)[0];
  if (!pattern) return null;
  const wildcard = matchWildcardPattern(pattern, specifier);
  const active = new Set([isRequire ? 'require' : 'import', 'node', ...conditions, 'default']);
  const target = selectPackageTarget(mapping[pattern], active, specifier.startsWith('#'));
  return target?.replaceAll('*', () => wildcard) ?? null;
}

export function packageImportTarget(fromRelPath, specifier, ctx, usageNode) {
  let directory = path.posix.dirname(normalizePath(fromRelPath));
  while (directory !== '.' && !ctx.packageScopes.has(directory)) {
    const parent = path.posix.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  const base = directory === '.' ? '' : directory;
  const imports = ctx.packageScopes.get(base);
  if (!imports) return null;
  const isRequire = ctx.snapshotProject?.isCommonJsFile(fromRelPath, usageNode) ?? /\.(?:cjs|cts)$/i.test(fromRelPath);
  const conditions = ctx.snapshotProject?.compilerOptions?.customConditions;
  const target = mappedTarget(imports, specifier, isRequire, conditions);
  if (!target) return null;
  return target.startsWith('./')
    ? { resolvedPath: probeCandidate(path.posix.join(base, target), ctx.repoFileSet) }
    : { external: target };
}

export function resolveEmittedTarget(fromRelPath, specifier, ctx, usageNode, resolvedPath) {
  // The compiler can bind a relative value import to a sibling declaration.
  // That declaration supplies types but cannot satisfy an emitted load.
  if (/^\.\.?\//.test(specifier) && /\.d\.[cm]?ts$/i.test(resolvedPath ?? '')) {
    const requested = path.posix.join(path.posix.dirname(fromRelPath), specifier);
    const runtime = resolvedPath.replace(/\.d\.([cm]?)ts$/i, '.$1js');
    if (requested === runtime || requested === runtime.slice(0, -path.posix.extname(runtime).length)) {
      return { resolvedPath: ctx.repoFileSet.has(runtime) ? runtime : null };
    }
  }
  if (/^[./]/.test(specifier)) return null;
  const project = ctx.snapshotProject;
  if (specifier.startsWith('#')) {
    if (resolvedPath && project) {
      const { compilerOptions, currentDirectory } = project;
      const alias = resolveProjectPathAlias(specifier, compilerOptions, currentDirectory, ctx.repoFileSet);
      if (alias === resolvedPath) return null;
      if (compilerOptions.baseUrl) {
        const base = path.relative(currentDirectory, compilerOptions.baseUrl);
        if (probeCandidate(path.join(base, specifier), ctx.repoFileSet) === resolvedPath) return null;
      }
    }
    return packageImportTarget(fromRelPath, specifier, ctx, usageNode);
  }
  // Existing local source resolutions include paths, baseUrl and the workspace
  // mapping. A compiler lookup inside node_modules may have skipped a missing entry.
  if (resolvedPath && !/(?:^|\/)node_modules\//.test(resolvedPath)) return null;
  const isRequire = project?.isCommonJsFile(fromRelPath, usageNode) ?? /\.(?:cjs|cts)$/i.test(fromRelPath);
  return workspaceTarget(specifier, ctx, isRequire, project?.compilerOptions?.customConditions);
}

export function buildResolverContext(allRepoFiles, sourceMap, probedPaths) {
  const paths = new Set(allRepoFiles.map(normalizePath));
  // Capture misses as well as hits. Adding a package target can change how
  // an unchanged importer resolves, even if the new path contains no code.
  const repoFileSet = probedPaths ? {
    has(file) {
      probedPaths.add(file);
      return paths.has(file);
    },
  } : paths;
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

  if (specifier.startsWith('#')) return packageImportTarget(normalizedFrom, specifier, ctx, usageNode)?.resolvedPath ?? null;

  if (ctx.snapshotProject) return null;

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

  return resolveWorkspaceImport(specifier, ctx, /\.(?:cjs|cts)$/i.test(normalizedFrom));
}
