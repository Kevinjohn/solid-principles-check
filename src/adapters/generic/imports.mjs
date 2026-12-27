import path from 'node:path';
import { isTestFilePath } from '../../core/ir.mjs';
import { classifyConcernBucket } from '../../core/taxonomy.mjs';

function parseGoModuleName(sourceMap) {
  for (const [relPath, text] of sourceMap.entries()) {
    if (path.posix.basename(relPath) !== 'go.mod') continue;
    const match = /^\s*module\s+(\S+)/m.exec(text);
    if (match) {
      const dir = path.posix.dirname(relPath);
      return { moduleName: match[1].replace(/\/$/, ''), rootDir: dir === '.' ? '' : dir };
    }
  }
  return null;
}

function parsePhpPsr4(sourceMap) {
  const mappings = [];
  for (const [relPath, text] of sourceMap.entries()) {
    if (path.posix.basename(relPath) !== 'composer.json') continue;
    try {
      const parsed = JSON.parse(text);
      const psr4 = parsed?.autoload?.['psr-4'] ?? {};
      const baseDir = path.posix.dirname(relPath);
      for (const [ns, dirs] of Object.entries(psr4)) {
        const list = Array.isArray(dirs) ? dirs : [dirs];
        for (const dir of list) {
          const joined = baseDir === '.' ? dir : path.posix.join(baseDir, dir);
          mappings.push({
            namespace: ns.replace(/\\+$/, '') + '\\',
            dir: joined.replace(/^\.\//, '').replace(/\/+$/, ''),
          });
        }
      }
    } catch {
      // Ignore malformed composer.json
    }
  }
  return mappings;
}

export function buildGenericRepoIndex(allRepoFiles, sourceMap) {
  const fileSet = new Set(allRepoFiles);
  const goDirFirstFile = new Map();
  const byStem = new Map();

  for (const f of allRepoFiles) {
    const ext = path.posix.extname(f).toLowerCase();
    if (ext === '.go' && !isTestFilePath(f)) {
      const dir = path.posix.dirname(f);
      if (!goDirFirstFile.has(dir)) goDirFirstFile.set(dir, f);
    }
    const lower = f.toLowerCase();
    if (!byStem.has(lower)) byStem.set(lower, f);
  }

  return {
    fileSet,
    goMod: parseGoModuleName(sourceMap),
    goDirFirstFile,
    phpPsr4: parsePhpPsr4(sourceMap),
    byStem,
  };
}

function makeImport(specifier, resolvedPath, relPath, line) {
  const safeResolved = resolvedPath && resolvedPath !== relPath ? resolvedPath : null;
  return {
    specifier,
    resolvedPath: safeResolved,
    isExternal: !safeResolved,
    isTypeOnly: false,
    concernBucket: safeResolved ? null : classifyConcernBucket(specifier),
    line,
  };
}

function resolvePythonTarget(relPath, dotPrefix, moduleParts, fileSet) {
  const cleanParts = moduleParts.filter(Boolean);
  let baseDir = path.posix.dirname(relPath);
  if (dotPrefix.length > 0) {
    for (let i = 1; i < dotPrefix.length; i += 1) {
      baseDir = path.posix.dirname(baseDir);
    }
    const joined = baseDir === '.' ? cleanParts.join('/') : path.posix.join(baseDir, ...cleanParts);
    for (const candidate of [`${joined}.py`, `${joined}/__init__.py`]) {
      if (fileSet.has(candidate)) return candidate;
    }
    return null;
  }

  const relCandidate = cleanParts.join('/');
  for (const prefix of ['', 'src/', 'app/']) {
    for (const suffix of ['.py', '/__init__.py']) {
      const candidate = `${prefix}${relCandidate}${suffix}`;
      if (fileSet.has(candidate)) return candidate;
    }
  }
  return null;
}

function extractPythonImports(relPath, lines, repoIndex) {
  const imports = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const fromMatch = /^from\s+(\.*)([A-Za-z0-9_.]*)\s+import\s+(.+)$/.exec(trimmed);
    if (fromMatch) {
      const dots = fromMatch[1] ?? '';
      const mod = fromMatch[2] ?? '';
      const spec = `${dots}${mod}`;
      let resolved = resolvePythonTarget(relPath, dots, mod ? mod.split('.') : [], repoIndex.fileSet);
      if (!resolved && dots && !mod) {
        const firstImported = fromMatch[3].split(',')[0].trim().split(/\s+as\s+/)[0].trim();
        resolved = resolvePythonTarget(relPath, dots, [firstImported], repoIndex.fileSet);
      }
      imports.push(makeImport(spec || fromMatch[3].trim(), resolved, relPath, i + 1));
      continue;
    }

    const impMatch = /^import\s+(.+)$/.exec(trimmed);
    if (impMatch) {
      for (const rawPart of impMatch[1].split(',')) {
        const mod = rawPart.trim().split(/\s+as\s+/)[0].trim();
        if (!mod) continue;
        const resolved = resolvePythonTarget(relPath, '', mod.split('.'), repoIndex.fileSet);
        imports.push(makeImport(mod, resolved, relPath, i + 1));
      }
    }
  }
  return imports;
}

function resolveGoImport(spec, repoIndex) {
  if (!repoIndex.goMod) return null;
  const { moduleName, rootDir } = repoIndex.goMod;
  if (spec !== moduleName && !spec.startsWith(`${moduleName}/`)) return null;
  const sub = spec === moduleName ? '' : spec.slice(moduleName.length + 1);
  const pkgDir = rootDir ? (sub ? `${rootDir}/${sub}` : rootDir) : sub || '.';
  return repoIndex.goDirFirstFile.get(pkgDir) ?? null;
}

function extractGoImports(relPath, lines, repoIndex) {
  const imports = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (inBlock) {
      if (trimmed.startsWith(')')) {
        inBlock = false;
        continue;
      }
      const m = /"([^"]+)"/.exec(trimmed);
      if (m) imports.push(makeImport(m[1], resolveGoImport(m[1], repoIndex), relPath, i + 1));
      continue;
    }
    if (/^import\s*\($/.test(trimmed)) {
      inBlock = true;
      continue;
    }
    const single = /^import\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/.exec(trimmed);
    if (single) {
      imports.push(makeImport(single[1], resolveGoImport(single[1], repoIndex), relPath, i + 1));
    }
  }
  return imports;
}

function resolveRustTarget(relPath, kind, segs, fileSet) {
  const dir = path.posix.dirname(relPath);
  const base = kind === 'crate' ? 'src' : kind === 'super' ? path.posix.dirname(dir) : dir;
  const clean = segs.filter((s) => s && s !== 'self' && s !== '*');
  for (let len = clean.length; len >= 1; len -= 1) {
    const joined = base === '.' ? clean.slice(0, len).join('/') : path.posix.join(base, ...clean.slice(0, len));
    for (const cand of [`${joined}.rs`, `${joined}/mod.rs`]) {
      if (fileSet.has(cand)) return cand;
    }
  }
  return null;
}

function extractRustImports(relPath, lines, repoIndex) {
  const imports = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const useMatch = /^(?:pub\s+)?use\s+([A-Za-z0-9_:]+)/.exec(trimmed);
    if (useMatch) {
      const spec = useMatch[1];
      const parts = spec.split('::');
      const head = parts[0];
      const resolved =
        head === 'crate' || head === 'super' || head === 'self'
          ? resolveRustTarget(relPath, head, parts.slice(1), repoIndex.fileSet)
          : null;
      imports.push(makeImport(spec, resolved, relPath, i + 1));
      continue;
    }
    const modMatch = /^(?:pub\s+)?mod\s+([A-Za-z0-9_]+)\s*;/.exec(trimmed);
    if (modMatch) {
      const resolved = resolveRustTarget(relPath, 'self', [modMatch[1]], repoIndex.fileSet);
      imports.push(makeImport(modMatch[1], resolved, relPath, i + 1));
    }
  }
  return imports;
}

function extractRubyImports(relPath, lines, repoIndex) {
  const imports = [];
  const dir = path.posix.dirname(relPath);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const relMatch = /^require_relative\s+['"]([^'"]+)['"]/.exec(trimmed);
    if (relMatch) {
      const spec = relMatch[1];
      const base = path.posix.normalize(path.posix.join(dir, spec));
      const resolved = repoIndex.fileSet.has(base)
        ? base
        : repoIndex.fileSet.has(`${base}.rb`)
          ? `${base}.rb`
          : null;
      imports.push(makeImport(spec, resolved, relPath, i + 1));
      continue;
    }
    const reqMatch = /^require\s+['"]([^'"]+)['"]/.exec(trimmed);
    if (reqMatch) {
      const spec = reqMatch[1];
      const cand = `lib/${spec}.rb`;
      const resolved = repoIndex.fileSet.has(cand) ? cand : null;
      imports.push(makeImport(spec, resolved, relPath, i + 1));
    }
  }
  return imports;
}

function extractPhpImports(relPath, lines, repoIndex) {
  const imports = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const useMatch = /^use\s+([A-Za-z0-9_\\]+)(?:\s+as\s+\w+)?\s*;/.exec(trimmed);
    if (useMatch) {
      const ns = useMatch[1].replace(/^\\/, '');
      let resolved = null;
      for (const map of repoIndex.phpPsr4) {
        if (ns.startsWith(map.namespace)) {
          const tail = ns.slice(map.namespace.length).replaceAll('\\', '/');
          const cand = `${map.dir}/${tail}.php`;
          if (repoIndex.fileSet.has(cand)) {
            resolved = cand;
            break;
          }
        }
      }
      imports.push(makeImport(ns, resolved, relPath, i + 1));
    }
  }
  return imports;
}

function extractJvmOrCsharpImports(relPath, language, lines, repoIndex) {
  const imports = [];
  const ext = language === 'java' ? '.java' : language === 'kotlin' ? '.kt' : '.cs';
  const re = language === 'csharp' ? /^using\s+(?:static\s+)?([A-Za-z0-9_.]+)\s*;/ : /^import\s+(?:static\s+)?([A-Za-z0-9_.*]+)\s*;?/;

  for (let i = 0; i < lines.length; i += 1) {
    const match = re.exec(lines[i].trim());
    if (!match) continue;
    const spec = match[1];
    const pathTail = `${spec.replaceAll('.', '/').toLowerCase()}${ext}`;
    let resolved = null;
    for (const [lower, original] of repoIndex.byStem.entries()) {
      if (lower.endsWith(`/${pathTail}`) || lower === pathTail) {
        resolved = original;
        break;
      }
    }
    imports.push(makeImport(spec, resolved, relPath, i + 1));
  }
  return imports;
}

function extractSwiftImports(relPath, lines) {
  const imports = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(?:@\w+\s+)?import\s+(?:(?:typealias|struct|class|enum|protocol|func|var|let)\s+)?([A-Za-z0-9_.]+)/.exec(
      lines[i].trim(),
    );
    if (m) imports.push(makeImport(m[1], null, relPath, i + 1));
  }
  return imports;
}

export function extractGenericImports({ relPath, language, lines, repoIndex }) {
  if (language === 'python') return extractPythonImports(relPath, lines, repoIndex);
  if (language === 'go') return extractGoImports(relPath, lines, repoIndex);
  if (language === 'rust') return extractRustImports(relPath, lines, repoIndex);
  if (language === 'ruby') return extractRubyImports(relPath, lines, repoIndex);
  if (language === 'php') return extractPhpImports(relPath, lines, repoIndex);
  if (language === 'swift') return extractSwiftImports(relPath, lines);
  if (language === 'java' || language === 'kotlin' || language === 'csharp') {
    return extractJvmOrCsharpImports(relPath, language, lines, repoIndex);
  }
  return [];
}
