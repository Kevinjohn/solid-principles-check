import path from 'node:path';
import ts from 'typescript';
import { normalizePath } from '../../core/glob.mjs';

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function isSourcePath(filePath) {
  return SOURCE_EXTENSIONS.includes(path.posix.extname(filePath).toLowerCase()) &&
    !/\.d\.(?:ts|mts|cts)$/i.test(filePath);
}

function safeRelativeTarget(target) {
  if (typeof target !== 'string' || !target.startsWith('./') || target.includes('\\') || /%2e/i.test(target)) return null;
  const relative = target.slice(2);
  return relative.split('/').some(part => !part || part === '.' || part === '..' || part === 'node_modules')
    ? null : relative;
}

function packageJson(sources, directory) {
  const text = sources.get(path.posix.join(directory, 'package.json'));
  if (typeof text !== 'string') return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function oneExplicitSource(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value).filter(([condition]) => condition === 'default' || condition === 'source');
  if (entries.length !== 1) return null;
  return oneExplicitSource(entries[0][1]);
}

function tshySource(pkg, sources, directory, mainPath) {
  const tshy = pkg.tshy;
  if (!tshy || typeof tshy !== 'object' || !tshy.exports || typeof tshy.exports !== 'object') return null;
  const hasRootBundle = Boolean(tshy.bundle && typeof tshy.bundle['.'] === 'string');
  if (tshy.main !== true && !hasRootBundle) return null;
  let key = '.';
  const visited = new Set();
  while (tshy.bundle && typeof tshy.bundle === 'object' && typeof tshy.bundle[key] === 'string') {
    if (visited.has(key)) return null;
    visited.add(key);
    const next = tshy.bundle[key];
    if (!next.startsWith('.')) return null;
    key = next;
  }
  const rawTarget = oneExplicitSource(tshy.exports[key]);
  const target = safeRelativeTarget(rawTarget);
  if (!target) return null;
  const resolved = path.posix.join(directory, target);
  if (!isSourcePath(resolved) || !sources.has(resolved)) return null;
  const mainStem = path.posix.basename(mainPath).replace(/\.(?:js|jsx|mjs|cjs)$/i, '').replace(/\.min$/i, '');
  if (mainStem !== path.posix.parse(resolved).name) return null;
  return resolved;
}

function compilerMappedSource(mainPath, packageDirectory, sources) {
  const root = '/snapshot';
  const absolute = (rel) => path.resolve(root, rel);
  const host = {
    useCaseSensitiveFileNames: () => true,
    getCurrentDirectory: () => root,
    getCanonicalFileName: (fileName) => fileName,
    getNewLine: () => '\n',
    fileExists: (fileName) => sources.has(normalizePath(path.relative(root, fileName))),
    readFile: (fileName) => sources.get(normalizePath(path.relative(root, fileName))),
    directoryExists: (directory) => [...sources.keys()].some((file) => file.startsWith(`${normalizePath(path.relative(root, directory))}/`)),
    readDirectory: (directory, extensions, excludes, includes, depth) => {
      const entriesFor = (absoluteDirectory) => {
        const base = normalizePath(path.relative(root, absoluteDirectory));
        const prefix = base ? `${base}/` : '';
        const files = [];
        const directories = new Set();
        for (const file of sources.keys()) {
          if (!file.startsWith(prefix)) continue;
          const remainder = file.slice(prefix.length);
          const slash = remainder.indexOf('/');
          if (slash < 0) files.push(remainder);
          else directories.add(remainder.slice(0, slash));
        }
        return { files, directories: [...directories] };
      };
      return ts.matchFiles(directory, extensions, excludes, includes, true, root, depth, entriesFor, (fileName) => fileName);
    },
  };
  const matches = new Set();
  for (const configPath of sources.keys()) {
    if (!/^(?:tsconfig|jsconfig)(?:\.[^/]*)?\.json$/.test(path.posix.basename(configPath))) continue;
    if (packageDirectory && !configPath.startsWith(`${packageDirectory}/`)) continue;
    const parsed = ts.getParsedCommandLineOfConfigFile(absolute(configPath), {}, {
      ...host,
      onUnRecoverableConfigFileDiagnostic: () => {},
    });
    const options = parsed?.options;
    if (!parsed || parsed.errors.length || typeof options?.outDir !== 'string' || !parsed.fileNames.length ||
      options.noEmit || options.emitDeclarationOnly) continue;
    if (options.outFile || !absolute(mainPath).startsWith(path.resolve(options.outDir) + path.sep)) continue;
    const files = parsed.fileNames.filter(isSourcePath);
    // TypeScript 6 defaults to the config directory. Earlier non-composite
    // projects used the common source directory. Require one source across both.
    const roots = new Set([options.rootDir ?? path.dirname(absolute(configPath))]);
    if (!options.rootDir && !options.composite) roots.add(commonSourceDirectory(files));
    for (const rootDir of roots) {
      if (!rootDir || files.some(file => !path.resolve(file).startsWith(path.resolve(rootDir) + path.sep))) continue;
      const config = { ...parsed, options: { ...options, rootDir } };
      for (const file of files) {
        if (path.parse(file).name !== path.parse(mainPath).name) continue;
        const outputs = ts.getOutputFileNames(config, file, false);
        if (outputs.some(output => path.resolve(output) === absolute(mainPath))) {
          matches.add(normalizePath(path.relative(root, file)));
        }
      }
    }
  }
  return matches.size === 1 ? [...matches][0] : null;
}

function commonSourceDirectory(files) {
  if (!files.length) return null;
  let common = path.dirname(files[0]);
  for (const file of files) {
    while (!path.resolve(file).startsWith(common + path.sep)) {
      const parent = path.dirname(common);
      if (parent === common) return null;
      common = parent;
    }
  }
  return common;
}

/** Resolve a relative CommonJS directory load through its declared package entry. */
export function resolveDirectoryEntry(fromRelPath, specifier, ctx) {
  const sources = ctx?.snapshotProject?.sources;
  if (!(sources instanceof Map) || typeof specifier !== 'string' || !/^\.\.?(?:$|\/)/.test(specifier)) return null;
  const from = normalizePath(fromRelPath);
  const joined = path.posix.join(path.posix.dirname(from), specifier);
  const directory = joined === '.' ? '' : normalizePath(joined).replace(/\/$/, '');
  if (directory === '..' || directory.startsWith('../') || directory.startsWith('/')) return null;
  const pkg = packageJson(sources, directory);
  if (!pkg || typeof pkg.main !== 'string') return null;
  const declaredMain = safeRelativeTarget(pkg.main);
  if (!declaredMain) return null;
  const mainPath = normalizePath(path.posix.join(directory, declaredMain));
  if (mainPath === directory || mainPath.startsWith('../')) return null;
  if (isSourcePath(mainPath) && sources.has(mainPath)) return mainPath;
  if (!/\.(?:js|jsx|mjs|cjs)$/i.test(mainPath)) return null;
  const explicitSource = tshySource(pkg, sources, directory, mainPath);
  if (explicitSource) return explicitSource;
  return compilerMappedSource(mainPath, directory, sources);
}
