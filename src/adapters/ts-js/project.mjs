import path from 'node:path';
import ts from 'typescript';
import { buildResolverContext, resolveProjectPathAlias, resolveWorkspaceImport } from './import_resolver.mjs';

const INPUT_OR_EMIT_DIAGNOSTICS = new Set([18002, 18003, 5055]);
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

function normalizedRelative(fileName, currentDirectory) {
  const absolute = path.resolve(currentDirectory, fileName);
  const relative = path.relative(currentDirectory, absolute).split(path.sep).join('/');
  return relative === '' ? '.' : relative;
}

// TypeScript normalizes backslashes as separators even on POSIX. Escape both
// escape markers and literal backslashes before giving snapshot paths to TS.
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

export function selectSnapshotProjectFile(fileName, sources, currentDirectory = '/snapshot') {
  const relative = normalizedRelative(fileName, currentDirectory);
  let directory = path.posix.dirname(relative);
  while (directory !== '.' && directory !== '..') {
    for (const baseName of ['tsconfig.json', 'jsconfig.json']) {
      const candidate = path.posix.join(directory, baseName);
      if (sources.has(candidate)) return candidate;
    }
    directory = path.posix.dirname(directory);
  }
  return ['tsconfig.json', 'jsconfig.json'].find((name) => sources.has(name)) ?? null;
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
      return ts.createSourceFile(fileName, text, languageVersion, true);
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
      projectDiagnostics.push({
        file: error.file ? sourceRelativePath(error.file.fileName, root, pathCodec) : fallbackFile,
        code: error.code,
        message: ts.flattenDiagnosticMessageText(error.messageText, '\n'),
      });
    }
  }
  if (compilerOptionsOverride) {
    compilerOptions = { ...compilerOptionsOverride };
  } else if (config && typeof config === 'object') {
    const parsed = ts.convertCompilerOptionsFromJson(config.compilerOptions ?? {}, root);
    compilerOptions = { ...compilerOptions, ...parsed.options, allowJs: true };
    recordConfigDiagnostics(parsed.errors, configPath);
  } else if (configPath && normalizedSources.has(normalizeConfigPath(configPath, root))) {
    const realConfig = normalizeConfigPath(configPath, root);
    const hostConfig = pathCodec.toHost(realConfig);
    const parsedJson = ts.parseConfigFileTextToJson(hostConfig, normalizedSources.get(realConfig));
    if (parsedJson.error) recordConfigDiagnostics([parsedJson.error], realConfig);
    if (parsedJson.config) {
      const parsed = ts.parseJsonConfigFileContent(parsedJson.config, host, path.dirname(path.resolve(root, hostConfig)), undefined, path.resolve(root, hostConfig));
      compilerOptions = { ...compilerOptions, ...parsed.options, allowJs: true };
      recordConfigDiagnostics(parsed.errors, realConfig);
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
  const program = ts.createProgram({ rootNames: absoluteRoots, options: compilerOptions, host: programHost });
  const checker = program.getTypeChecker();
  // The parsed program covers every source. Only files with a possible runtime
  // load need a second compiler pass to distinguish retained and erased imports.
  function emittedSpecifiersFor(relPath) {
    const fileName = path.resolve(root, pathCodec.toHost(relPath));
    if (program.getSourceFile(fileName)?.isDeclarationFile) return new Map();
    const sourceText = normalizedSources.get(relPath);
    const output = ts.transpileModule(sourceText, {
      fileName,
      compilerOptions: { ...compilerOptions, noEmit: false },
      reportDiagnostics: true,
    });
    const emitted = new Map();
    const markEmitted = (specifier) => emitted.set(specifier, (emitted.get(specifier) ?? 0) + 1);
    const emittedFile = ts.createSourceFile(`${relPath}.js`, output.outputText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const visit = (node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) markEmitted(node.moduleSpecifier.text);
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(node.arguments[0])) {
        markEmitted(node.arguments[0].text);
      } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require' && ts.isStringLiteralLike(node.arguments[0])) {
        markEmitted(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(emittedFile);
    diagnostics.push(...(output.diagnostics ?? []));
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

  return { checker, program, compilerOptions, sourceFiles, sources: normalizedSources, files: fileNames, partitioned, emittedSpecifiersFor, diagnostics, projectDiagnostics, resolveModule, isCommonJsFile, currentDirectory: root };
}

function normalizeConfigPath(configPath, root) {
  return normalizedRelative(configPath, root);
}
