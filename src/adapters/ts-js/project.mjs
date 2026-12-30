import path from 'node:path';
import ts from 'typescript';
import { getScriptKind } from './ast_utils.mjs';
import { buildResolverContext, resolveProjectPathAlias, resolveWorkspaceImport } from './import_resolver.mjs';

const INPUT_OR_EMIT_DIAGNOSTICS = new Set([18002, 18003, 5055]);
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

function normalizedRelative(fileName, currentDirectory) {
  const absolute = path.resolve(currentDirectory, fileName);
  const relative = path.relative(currentDirectory, absolute).split(path.sep).join('/');
  return relative === '' ? '.' : relative;
}

// TypeScript normalizes backslashes as separators even on POSIX. Use a marker
// absent from the paths in this snapshot for each literal backslash.
function createSnapshotPathCodec(relativePaths) {
  if (process.platform === 'win32') return { marker: null, toHost: (value) => value, toSpecifier: (value) => value, fromHost: (value) => value };
  let markerCodePoint = 0xe000;
  while (relativePaths.some((fileName) => fileName.includes(String.fromCodePoint(markerCodePoint)))) markerCodePoint += 1;
  const marker = String.fromCodePoint(markerCodePoint);
  return {
    marker,
    toHost: (value) => value.replaceAll('\\', marker),
    toSpecifier: (value) => value.replaceAll('\\', marker),
    fromHost: (value) => value.replaceAll(marker, '\\'),
  };
}

function sourceRelativePath(fileName, currentDirectory, pathCodec) {
  const relative = normalizedRelative(fileName, currentDirectory);
  return pathCodec.fromHost(relative);
}

function sanitizeCompilerPaths(options) {
  const paths = options.paths;
  if (paths === undefined) return { options, diagnostics: [] };

  const diagnostics = [];
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)) {
    return {
      options: { ...options, paths: {} },
      diagnostics: [{ code: 5024, messageText: "Compiler option 'paths' requires a value of type object." }],
    };
  }

  const sanitized = [];
  for (const [pattern, targets] of Object.entries(paths)) {
    const invalid = (code, message) => diagnostics.push({
      code, messageText: `Compiler option 'paths.${pattern}' ${message}`,
    });
    if (pattern.indexOf('*') !== pattern.lastIndexOf('*')) {
      invalid(5061, 'cannot have more than one wildcard in the pattern.');
      continue;
    }
    if (!Array.isArray(targets)) {
      invalid(5024, 'requires a value of type string[].');
      continue;
    }
    if (!targets.length) {
      invalid(5066, 'requires at least one substitution.');
      continue;
    }
    const valid = targets.filter(target => {
      if (typeof target !== 'string') invalid(5024, 'requires a value of type string[].');
      else if (target.indexOf('*') !== target.lastIndexOf('*')) invalid(5062, 'cannot have more than one wildcard in a substitution.');
      else return true;
      return false;
    });
    if (valid.length) sanitized.push([pattern, valid]);
  }

  return { options: { ...options, paths: Object.fromEntries(sanitized) }, diagnostics };
}

const parsedProjectCache = new WeakMap();

function parseCachedConfig(sources, configPath) {
  let cache = parsedProjectCache.get(sources);
  if (!cache) {
    cache = new Map();
    parsedProjectCache.set(sources, cache);
  }
  if (cache.has(configPath)) return cache.get(configPath);
  const text = sources.get(configPath);
  const parsed = typeof text === 'string' ? ts.parseConfigFileTextToJson(configPath, text)?.config ?? null : null;
  const result = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  cache.set(configPath, result);
  return result;
}

function isSolutionConfig(config) {
  return Boolean(
    config && Array.isArray(config.references) && config.references.length > 0 &&
    Array.isArray(config.files) && config.files.length === 0 &&
    (!Array.isArray(config.include) || config.include.length === 0),
  );
}

function matchesConfigPattern(relToConfig, pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) return false;
  const cleaned = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned) return true;
  const hasWildcard = /[*?]/.test(cleaned);
  if (!hasWildcard) {
    return relToConfig === cleaned || relToConfig.startsWith(`${cleaned}/`);
  }
  const escaped = cleaned
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '§/')
    .replace(/\*\*/g, '§')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/§\//g, '(?:.*/)?')
    .replace(/§/g, '.*');
  return new RegExp(`^${escaped}(?:/.*)?$`).test(relToConfig);
}

function resolveReferenceConfigPath(baseConfigPath, refPath, sources) {
  if (typeof refPath !== 'string' || !refPath.trim()) return null;
  const baseDir = path.posix.dirname(baseConfigPath);
  const joined = path.posix.normalize(path.posix.join(baseDir === '.' ? '' : baseDir, refPath)).replace(/^\.\//, '');
  if (joined.startsWith('..')) return null;
  for (const candidate of [joined, `${joined}.json`, path.posix.join(joined, 'tsconfig.json')]) {
    if (candidate.endsWith('.json') && sources.has(candidate)) return candidate;
  }
  return null;
}

function configIncludesFile(configPath, config, relative) {
  const configDir = path.posix.dirname(configPath);
  const relToConfig = configDir === '.' ? relative : path.posix.relative(configDir, relative);
  if (!relToConfig || relToConfig.startsWith('..')) return false;
  if (Array.isArray(config.files) && config.files.some((entry) => typeof entry === 'string' &&
    path.posix.normalize(entry).replace(/^\.\//, '') === relToConfig)) {
    return true;
  }
  if (Array.isArray(config.exclude) && config.exclude.some((pat) => matchesConfigPattern(relToConfig, pat))) {
    return false;
  }
  if (Array.isArray(config.include)) {
    return config.include.some((pat) => matchesConfigPattern(relToConfig, pat));
  }
  return !Array.isArray(config.files);
}

function resolveReferencedProjectFile(candidate, relative, sources, visited = new Set()) {
  if (visited.has(candidate)) return null;
  visited.add(candidate);
  const config = parseCachedConfig(sources, candidate);
  if (!isSolutionConfig(config)) return null;
  for (const ref of config.references) {
    const refConfigPath = resolveReferenceConfigPath(candidate, ref?.path, sources);
    if (!refConfigPath) continue;
    const refConfig = parseCachedConfig(sources, refConfigPath);
    if (!refConfig) continue;
    if (isSolutionConfig(refConfig)) {
      const nested = resolveReferencedProjectFile(refConfigPath, relative, sources, visited);
      if (nested) return nested;
      continue;
    }
    if (configIncludesFile(refConfigPath, refConfig, relative)) return refConfigPath;
  }
  return null;
}

export function selectSnapshotProjectFile(fileName, sources, currentDirectory = '/snapshot') {
  const relative = normalizedRelative(fileName, currentDirectory);
  let directory = path.posix.dirname(relative);
  while (directory !== '.' && directory !== '..') {
    for (const baseName of ['tsconfig.json', 'jsconfig.json']) {
      const candidate = path.posix.join(directory, baseName);
      if (sources.has(candidate)) {
        return resolveReferencedProjectFile(candidate, relative, sources) ?? candidate;
      }
    }
    directory = path.posix.dirname(directory);
  }
  const rootCandidate = ['tsconfig.json', 'jsconfig.json'].find((name) => sources.has(name)) ?? null;
  return rootCandidate ? (resolveReferencedProjectFile(rootCandidate, relative, sources) ?? rootCandidate) : null;
}

/**
 * Creates a TypeScript project whose host can read only the supplied snapshot.
 * No compiler operation falls through to the checkout filesystem.
 */
export function createSnapshotProject({
  files = [],
  sources = new Map(),
  config,
  configPath,
  compilerOptionsOverride,
  compilerPresets,
  resolverContext,
  partitioned = false,
  currentDirectory = '/snapshot',
} = {}) {
  const root = path.resolve(currentDirectory);
  const sourceMap = sources instanceof Map ? sources : new Map(Object.entries(sources ?? {}));
  const normalizedSources = new Map();
  for (const [fileName, text] of sourceMap) {
    normalizedSources.set(normalizedRelative(fileName, root), text);
  }
  const pathCodec = createSnapshotPathCodec([...normalizedSources.keys()]);
  const requested = files.map((fileName) => normalizedRelative(fileName, root));
  const fileNames = [...new Set(partitioned ? requested : [...requested, ...normalizedSources.keys()])]
    .filter((fileName) => SOURCE_EXTENSIONS.has(path.extname(fileName).toLowerCase()) && normalizedSources.has(fileName));
  const absoluteFiles = new Map([...normalizedSources].map(([rel, text]) => [path.resolve(root, pathCodec.toHost(rel)), text]));
  if (!partitioned && !configPath && !config && requested.length) {
    configPath = selectSnapshotProjectFile(requested[0], normalizedSources, root);
  }

  const host = {
    getCurrentDirectory: () => root,
    getCanonicalFileName: (fileName) => path.resolve(fileName),
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    getDefaultLibFileName: () => path.resolve(root, '__typescript_lib__.d.ts'),
    getDefaultLibLocation: () => root,
    fileExists: (fileName) => absoluteFiles.has(path.resolve(fileName)),
    readFile: (fileName) => absoluteFiles.get(path.resolve(fileName)),
    directoryExists: (directory) => {
      const prefix = `${path.resolve(directory).replace(/\\/g, '/')}/`;
      return [...absoluteFiles.keys()].some((fileName) => fileName.replace(/\\/g, '/').startsWith(prefix));
    },
    getDirectories: (directory) => {
      const prefix = `${path.resolve(directory).replace(/\\/g, '/')}/`;
      const directories = new Set();
      for (const fileName of absoluteFiles.keys()) {
        const normalized = fileName.replace(/\\/g, '/');
        if (!normalized.startsWith(prefix)) continue;
        const remainder = normalized.slice(prefix.length);
        const slash = remainder.indexOf('/');
        if (slash >= 0) directories.add(path.resolve(directory, remainder.slice(0, slash)));
      }
      return [...directories];
    },
    readDirectory: (directory, extensions, excludes, includes) => {
      const base = path.resolve(directory);
      const acceptedExtensions = extensions?.map((extension) => extension.toLowerCase());
      const includePatterns = includes?.length ? includes : ['**/*'];
      const excludedPatterns = excludes ?? [];
      const matchesGlob = (relative, pattern) => {
        const normalized = relative.split(path.sep).join('/');
        const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '§').replace(/\*/g, '[^/]*').replace(/§/g, '.*');
        return new RegExp(`^${escaped}$`).test(normalized);
      };
      return [...absoluteFiles.keys()].filter((fileName) => {
        const relative = path.relative(base, fileName);
        if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
        if (acceptedExtensions && !acceptedExtensions.some((extension) => fileName.toLowerCase().endsWith(extension))) return false;
        if (excludedPatterns.some((pattern) => matchesGlob(relative, pattern))) return false;
        return includePatterns.some((pattern) => matchesGlob(relative, pattern));
      });
    },
    getSourceFile(fileName, languageVersion) {
      const text = absoluteFiles.get(path.resolve(fileName));
      if (text === undefined) return undefined;
      const kind = SOURCE_EXTENSIONS.has(path.extname(fileName).toLowerCase()) ? getScriptKind(fileName) : undefined;
      return ts.createSourceFile(fileName, text, languageVersion, true, kind);
    },
  };

  let compilerOptions = {
    allowJs: true,
    checkJs: true,
    noResolve: false,
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    skipLibCheck: true,
  };
  const diagnostics = [];
  const projectDiagnostics = [];
  function recordConfigDiagnostics(errors, fallbackFile) {
    diagnostics.push(...errors);
    for (const error of errors) {
      if (INPUT_OR_EMIT_DIAGNOSTICS.has(error.code)) continue;
      const file = error.file ? sourceRelativePath(error.file.fileName, root, pathCodec) : fallbackFile;
      projectDiagnostics.push({
        file,
        ...(fallbackFile && file !== fallbackFile && { projectConfig: fallbackFile }),
        code: error.code,
        message: ts.flattenDiagnosticMessageText(error.messageText, '\n'),
      });
    }
  }
  function applyCompilerOptions(options, errors, fallbackFile) {
    const sanitized = sanitizeCompilerPaths(options);
    compilerOptions = sanitized.options;
    recordConfigDiagnostics(errors, fallbackFile);
    recordConfigDiagnostics(sanitized.diagnostics, fallbackFile);
  }
  if (compilerOptionsOverride) {
    applyCompilerOptions(compilerOptionsOverride, [], configPath);
  } else if (config && typeof config === 'object') {
    const parsed = ts.convertCompilerOptionsFromJson(config.compilerOptions ?? {}, root);
    applyCompilerOptions({ ...compilerOptions, ...parsed.options, allowJs: true }, parsed.errors, configPath);
  } else if (configPath && normalizedSources.has(normalizeConfigPath(configPath, root))) {
    const realConfig = normalizeConfigPath(configPath, root);
    const hostConfig = pathCodec.toHost(realConfig);
    const parsedJson = ts.parseConfigFileTextToJson(hostConfig, normalizedSources.get(realConfig));
    if (parsedJson.error) recordConfigDiagnostics([parsedJson.error], realConfig);
    if (parsedJson.config) {
      // Presets are visible only while parsing the compiler configuration.
      // They cannot add application modules to the project or resolver.
      const configHost = compilerPresets ? presetHost(host, compilerPresets, root) : host;
      const parsed = ts.parseJsonConfigFileContent(parsedJson.config, configHost, path.dirname(path.resolve(root, hostConfig)), undefined, path.resolve(root, hostConfig));
      applyCompilerOptions({ ...compilerOptions, ...parsed.options, allowJs: true }, parsed.errors, realConfig);
    }
  }

  const absoluteRoots = fileNames.map((fileName) => path.resolve(root, pathCodec.toHost(fileName)));
  const resolver = resolverContext ?? buildResolverContext([...normalizedSources.keys()], normalizedSources);
  function resolveSnapshotModule(specifier, containingFile, usageMode, redirectedReference) {
    const pathLikeSpecifier = /^\.\.?($|\/)|^\//.test(specifier);
    if (pathCodec.marker && pathLikeSpecifier && specifier.includes(pathCodec.marker)) {
      return { resolvedModule: undefined };
    }
    const hostSpecifier = pathCodec.marker && pathLikeSpecifier && specifier.includes('\\')
      ? pathCodec.toSpecifier(specifier)
      : specifier;
    const resolved = ts.resolveModuleName(hostSpecifier, containingFile, compilerOptions, host, undefined,
      redirectedReference, usageMode);
    if (resolved.resolvedModule && absoluteFiles.has(path.resolve(resolved.resolvedModule.resolvedFileName))) return resolved;
    const target = /^\.\.?($|\/)|^[/#]/.test(specifier) ? null
      : resolveProjectPathAlias(specifier, compilerOptions, root, normalizedSources) ??
        resolveWorkspaceImport(specifier, resolver,
          usageMode === undefined ? isCommonJsFile(containingFile) : usageMode === ts.ModuleKind.CommonJS,
          compilerOptions.customConditions);
    if (!target) return { ...resolved, resolvedModule: undefined };
    return { ...resolved, resolvedModule: { resolvedFileName: path.resolve(root, pathCodec.toHost(target)), extension: path.extname(target) } };
  }
  const programHost = {
    ...host,
    resolveModuleNameLiterals(moduleLiterals, containingFile, redirectedReference, options, containingSourceFile) {
      return moduleLiterals.map((moduleLiteral) =>
        resolveSnapshotModule(moduleLiteral.text, containingFile,
          containingSourceFile && ts.getModeForUsageLocation(containingSourceFile, moduleLiteral, options),
          redirectedReference));
    },
  };
  // Ask the snapshot's program what would run, even for type-check-only
  // projects. Only JavaScript is collected and nothing is written to disk.
  const emitOptions = {
    ...compilerOptions,
    allowNonTsExtensions: true,
    noEmit: false,
    noEmitOnError: false,
    emitDeclarationOnly: false,
    declaration: false,
    composite: false,
    outFile: undefined,
    // Match TypeScript's in-memory transpiler. A .ts and a .jsx can
    // share an output name because each source has a separate callback.
    suppressOutputPathCheck: true,
  };
  const program = ts.createProgram({ rootNames: absoluteRoots, options: emitOptions, host: programHost });
  const checker = program.getTypeChecker();

  function emittedOriginsFor(relPath) {
    const fileName = path.resolve(root, pathCodec.toHost(relPath));
    const file = program.getSourceFile(fileName);
    const emitted = new Set();
    if (file?.isDeclarationFile) return emitted;
    if (!file) throw new Error(`Missing snapshot source for dependency analysis: ${relPath}`);

    // Track original positions within this file. Downleveling a template
    // literal can replace the node while preserving its source position.
    // Two references with the same spelling may load at different times,
    // and a rewritten extension need not match its original specifier.
    function recordOrigins(node) {
      if (ts.isStringLiteralLike(node)) {
        const pos = ts.getOriginalNode(node).pos;
        if (pos >= 0) emitted.add(pos);
      }
      ts.forEachChild(node, recordOrigins);
    }
    const after = () => transformed => {
      recordOrigins(transformed);
      return transformed;
    };
    const output = program.emit(file, () => {}, undefined, false, { after: [after] });
    if (output.emitSkipped) throw new Error(`Cannot determine emitted imports for ${relPath}`);
    diagnostics.push(...output.diagnostics);
    return emitted;
  }

  const sourceFiles = new Map();
  for (const sourceFile of program.getSourceFiles()) {
    const relPath = sourceRelativePath(sourceFile.fileName, root, pathCodec);
    if (normalizedSources.has(relPath)) sourceFiles.set(relPath, sourceFile);
  }

  function resolveModule(fromRelPath, specifier, usageNode = null) {
    const containingFile = path.resolve(root, pathCodec.toHost(normalizedRelative(fromRelPath, root)));
    const sourceFile = sourceFiles.get(normalizedRelative(fromRelPath, root));
    const mode = sourceFile && usageNode ? ts.getModeForUsageLocation(sourceFile, usageNode, compilerOptions) : undefined;
    const result = resolveSnapshotModule(specifier, containingFile, mode).resolvedModule;
    if (!result) return null;
    const relPath = sourceRelativePath(result.resolvedFileName, root, pathCodec);
    return normalizedSources.has(relPath) ? relPath : null;
  }

  function isCommonJsFile(fromRelPath, usageNode = null) {
    if (usageNode) {
      const mode = ts.getModeForUsageLocation(usageNode.getSourceFile(), usageNode, compilerOptions);
      if (mode !== undefined) return mode === ts.ModuleKind.CommonJS;
    }
    const relPath = normalizedRelative(fromRelPath, root);
    const extension = path.extname(relPath).toLowerCase();
    if (extension === '.cts' || extension === '.cjs') return true;
    if (extension === '.mts' || extension === '.mjs') return false;
    if (compilerOptions.module === ts.ModuleKind.CommonJS) return true;
    if (compilerOptions.module !== ts.ModuleKind.NodeNext && compilerOptions.module !== ts.ModuleKind.Node16) return false;
    let directory = path.posix.dirname(relPath);
    while (true) {
      const packageText = normalizedSources.get(path.posix.join(directory, 'package.json'));
      if (packageText) {
        try {
          return JSON.parse(packageText).type !== 'module';
        } catch {
          return true;
        }
      }
      if (directory === '.' || directory === '') return true;
      directory = path.posix.dirname(directory);
    }
  }

  return { checker, program, compilerOptions, sourceFiles, sources: normalizedSources, files: fileNames, partitioned, emittedOriginsFor, diagnostics, projectDiagnostics, resolveModule, isCommonJsFile, currentDirectory: root };
}

function presetHost(host, presets, root) {
  const files = new Map([...presets].map(([file, text]) => [path.resolve(root, file), text]));
  return {
    ...host,
    fileExists: file => host.fileExists(file) || files.has(path.resolve(file)),
    readFile: file => host.readFile(file) ?? files.get(path.resolve(file)),
    directoryExists: dir => host.directoryExists(dir) ||
      [...files.keys()].some(file => file.startsWith(path.resolve(dir) + path.sep)),
  };
}

function normalizeConfigPath(configPath, root) {
  return normalizedRelative(configPath, root);
}
