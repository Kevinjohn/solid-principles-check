import path from 'node:path';
import ts from 'typescript';
import { normalizePath } from '../../core/glob.mjs';

const CANDIDATE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

const JS_TO_TS_SWAPS = [
  ['.js', ['.ts', '.tsx', '.js', '.jsx']],
  ['.mjs', ['.mts', '.mjs']],
  ['.cjs', ['.cts', '.cjs']],
  ['.jsx', ['.tsx', '.jsx']],
];

function probeCandidate(rawTarget, repoFileSet) {
  const normalized = normalizePath(rawTarget);
  if (repoFileSet.has(normalized)) {
    return normalized;
  }

  for (const [ext, replacements] of JS_TO_TS_SWAPS) {
    if (normalized.endsWith(ext)) {
      const stem = normalized.slice(0, -ext.length);
      for (const candidateExt of replacements) {
        const candidate = `${stem}${candidateExt}`;
        if (repoFileSet.has(candidate)) {
          return candidate;
        }
      }
    }
  }

  for (const ext of CANDIDATE_EXTENSIONS) {
    const direct = `${normalized}${ext}`;
    if (repoFileSet.has(direct)) return direct;
  }

  for (const ext of CANDIDATE_EXTENSIONS) {
    const indexFile = `${normalized}/index${ext}`;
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

function parseTsConfigPaths(sourceMap) {
  const entries = [];
  for (const [relPath, text] of sourceMap.entries()) {
    const base = path.posix.basename(relPath);
    if (base !== 'tsconfig.json' && base !== 'jsconfig.json') continue;
    const parsed = ts.parseConfigFileTextToJson(relPath, text);
    const compilerOptions = parsed?.config?.compilerOptions;
    if (!compilerOptions) continue;

    const configDir = path.posix.dirname(relPath);
    const baseUrlRaw = typeof compilerOptions.baseUrl === 'string' ? compilerOptions.baseUrl : '.';
    const baseDir = configDir === '.' ? normalizePath(baseUrlRaw) : normalizePath(path.posix.join(configDir, baseUrlRaw));
    const pathsObj = compilerOptions.paths && typeof compilerOptions.paths === 'object' ? compilerOptions.paths : {};

    for (const [pattern, targets] of Object.entries(pathsObj)) {
      if (!Array.isArray(targets)) continue;
      entries.push({
        configDir: configDir === '.' ? '' : `${configDir}/`,
        baseDir: baseDir === '.' ? '' : baseDir,
        pattern,
        targets: targets.filter((t) => typeof t === 'string'),
      });
    }
  }
  // Prefer deeper/more specific configs first.
  entries.sort((a, b) => b.configDir.length - a.configDir.length);
  return entries;
}

function extractPackageImportTarget(val) {
  if (typeof val === 'string') return [val];
  if (val && typeof val === 'object') {
    const out = [];
    for (const key of ['types', 'import', 'node', 'default', 'require']) {
      if (key in val) {
        out.push(...extractPackageImportTarget(val[key]));
      }
    }
    return out;
  }
  return [];
}

function parsePackageSubpathImports(sourceMap) {
  const entries = [];
  for (const [relPath, text] of sourceMap.entries()) {
    if (path.posix.basename(relPath) !== 'package.json') continue;
    let pkg;
    try {
      pkg = JSON.parse(text);
    } catch {
      continue;
    }
    if (!pkg || typeof pkg.imports !== 'object' || !pkg.imports) continue;

    const pkgDir = path.posix.dirname(relPath);
    for (const [pattern, rawTarget] of Object.entries(pkg.imports)) {
      const targets = extractPackageImportTarget(rawTarget);
      if (targets.length === 0) continue;
      entries.push({
        pkgDir: pkgDir === '.' ? '' : `${pkgDir}/`,
        baseDir: pkgDir === '.' ? '' : pkgDir,
        pattern,
        targets,
      });
    }
  }
  entries.sort((a, b) => b.pkgDir.length - a.pkgDir.length);
  return entries;
}

export function buildResolverContext(allRepoFiles, sourceMap) {
  return {
    repoFileSet: new Set(allRepoFiles.map(normalizePath)),
    tsPaths: parseTsConfigPaths(sourceMap),
    pkgImports: parsePackageSubpathImports(sourceMap),
  };
}

/**
 * Resolves relative imports, package.json #imports, and tsconfig.json paths
 * against the active in-memory snapshot (works identically for head and base commits).
 */
export function resolveImportSpecifier(fromRelPath, specifier, ctx) {
  if (!specifier) return null;
  const normalizedFrom = normalizePath(fromRelPath);

  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const fromDir = path.posix.dirname(normalizedFrom);
    const rawTarget = path.posix.join(fromDir, specifier);
    return probeCandidate(rawTarget, ctx.repoFileSet);
  }

  if (specifier.startsWith('#')) {
    for (const entry of ctx.pkgImports) {
      if (entry.pkgDir && !normalizedFrom.startsWith(entry.pkgDir)) continue;
      const wildcard = matchWildcardPattern(entry.pattern, specifier);
      if (wildcard === null) continue;
      for (const target of entry.targets) {
        const replaced = target.includes('*') ? target.replace('*', wildcard) : target;
        const joined = entry.baseDir ? path.posix.join(entry.baseDir, replaced) : replaced;
        const hit = probeCandidate(joined, ctx.repoFileSet);
        if (hit) return hit;
      }
    }
    return null;
  }

  // Try tsconfig.json / jsconfig.json path aliases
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

  return null;
}
