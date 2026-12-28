import { getDiffExcerpt } from './diff.mjs';

const NON_CODE_FILE_RE =
  /\.(?:md|mdx|txt|json|jsonc|ya?ml|toml|ini|cfg|env|patch|diff|map|log|svg|png|jpe?g|gif|webp|ico|css|scss|less|html|xml|csv|lock|snap)$|(?:^|\/)(?:\.env(?:\.[^/]+)?|\.gitignore|\.prettierignore|\.eslintignore|\.gitleaksignore|\.gitattributes|\.npmrc|\.nvmrc|LICENSE|Makefile|Dockerfile)$/i;

function partitionUnsupportedFiles(unsupportedChangedFiles) {
  const nonCodeChangedFiles = [];
  const unsupportedCodeFiles = [];
  for (const relPath of unsupportedChangedFiles) {
    if (NON_CODE_FILE_RE.test(relPath)) {
      nonCodeChangedFiles.push(relPath);
    } else {
      unsupportedCodeFiles.push(relPath);
    }
  }
  return { nonCodeChangedFiles, unsupportedCodeFiles };
}

function buildFileContextEntry(relPath, fileIR, scope) {
  const seenImports = new Set();
  const uniqueImports = [];
  for (const imp of fileIR?.imports ?? []) {
    const key = `${imp.specifier}::${imp.isTypeOnly ? 'type' : 'val'}`;
    if (seenImports.has(key)) continue;
    seenImports.add(key);
    uniqueImports.push({
      specifier: imp.specifier,
      resolvedPath: imp.resolvedPath,
      isTypeOnly: imp.isTypeOnly,
      concernBucket: imp.concernBucket,
    });
  }

  return {
    language: fileIR?.language ?? 'unsupported',
    adapter: fileIR?.adapter ?? 'none',
    renamedFrom: scope.renameMap.get(relPath) ?? null,
    codeLines: fileIR?.codeLines ?? 0,
    classes: (fileIR?.classes ?? []).map((c) => ({
      name: c.name,
      line: c.line,
      extendsName: c.extendsName,
      implementsNames: c.implementsNames,
      methodCount: c.methods.length,
      fieldCount: c.fields.length,
    })),
    interfaces: (fileIR?.interfaces ?? []).map((i) => ({
      name: i.name,
      line: i.line,
      methodCount: i.methods.length,
      propertyCount: i.properties.length,
    })),
    functions: (fileIR?.functions ?? [])
      .filter((fn) => !fn.name.includes('.'))
      .map((fn) => ({ name: fn.name, line: fn.line })),
    imports: uniqueImports,
    diffExcerpt: getDiffExcerpt(scope, relPath),
  };
}

function groupSubsystems(files) {
  const subsystems = {};
  for (const relPath of files) {
    const parts = relPath.split('/');
    const bucket = parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0] || 'root';
    if (!subsystems[bucket]) subsystems[bucket] = [];
    subsystems[bucket].push(relPath);
  }
  return subsystems;
}

export function buildPrepareContext({ scope, headIR, unsupportedChangedFiles, summary }) {
  const { nonCodeChangedFiles, unsupportedCodeFiles } = partitionUnsupportedFiles(unsupportedChangedFiles);
  const nonCodeSet = new Set(nonCodeChangedFiles);

  const changedContext = {};
  for (const relPath of scope.changedFiles) {
    if (nonCodeSet.has(relPath)) continue;
    changedContext[relPath] = buildFileContextEntry(relPath, headIR.byPath.get(relPath), scope);
  }

  const changedProductionCodeFiles = scope.changedFiles.filter((relPath) => {
    if (nonCodeSet.has(relPath)) return false;
    const ir = headIR.byPath.get(relPath);
    return ir ? !ir.isTest && !ir.isGenerated : true;
  });

  const hasFindingsOrSignals = summary.signals > 0 || summary.laws > 0 || summary.rules > 0;
  const prodCodeCount = changedProductionCodeFiles.length;

  let recommendedReviewMode = 'single-pass';
  if (!hasFindingsOrSignals && prodCodeCount <= 5 && unsupportedCodeFiles.length === 0) {
    recommendedReviewMode = 'skip-clean';
  } else if (prodCodeCount > 15) {
    recommendedReviewMode = 'sharded-by-subsystem';
  }

  return {
    recommendedReviewMode,
    changedProductionCodeCount: prodCodeCount,
    unsupportedCodeFiles,
    nonCodeChangedFiles,
    deletedFiles: scope.deletedFiles,
    renamedFiles: Object.fromEntries(scope.renameMap.entries()),
    ...(recommendedReviewMode === 'sharded-by-subsystem'
      ? { subsystems: groupSubsystems(changedProductionCodeFiles) }
      : {}),
    changedContext,
  };
}
