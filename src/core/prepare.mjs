import { isTestFilePath } from './ir.mjs';

const NON_CODE_FILE_RE =
  /\.(?:md|mdx|txt|json|jsonc|ya?ml|toml|ini|cfg|env|patch|diff|map|log|svg|png|jpe?g|gif|webp|ico|css|scss|less|html|xml|csv|lock|snap)$|(?:^|\/)(?:\.env(?:\.[^/]+)?|\.gitignore|\.prettierignore|\.eslintignore|\.gitleaksignore|\.gitattributes|\.npmrc|\.nvmrc|LICENSE|Makefile|Dockerfile)$/i;
const SOURCE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

export function partitionUnsupportedFiles(unsupportedChangedFiles = []) {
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

function buildFileContextEntry(relPath, fileIR, scope, excerpt) {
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
    ...excerpt,
  };
}

// Keep only complete head lines. Hunk headers preserve original coordinates for
// consumers of diffExcerpt. No diff command may read a different checkout.
function excerptFor(text, sourceKind, hunks, findings) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const wanted = new Set();
  const include = (start, end) => {
    for (let n = Math.max(1, start); n <= Math.min(lines.length, end); n++) wanted.add(n);
  };
  // Give the cited line priority over surrounding context in a large edit.
  for (const item of findings) include(item.line, item.line);
  for (const item of findings) include(item.line - 3, item.line + 3);
  if (sourceKind === 'snapshot') include(1, lines.length);
  else for (const {start, end} of hunks) include(start - 3, end + 3);

  let available = 3500;
  const sourceLines = [];
  for (const line of wanted) {
    const value = lines[line - 1];
    if (sourceLines.length >= 120) break;
    if (value.length + 2 > available) continue;
    available -= value.length + 2;
    sourceLines.push({line, text: value});
  }
  sourceLines.sort((a,b) => a.line - b.line);
  const excerpt = [];
  let previous = -1;
  for (const {line, text} of sourceLines) {
    if (previous !== line - 1) excerpt.push('@@ -0,0 +' + line + ' @@');
    excerpt.push('+' + text);
    previous = line;
  }
  const supplied = new Set(sourceLines.map(entry => entry.line));
  const omittedRanges = [];
  for (const line of [...wanted].filter(n => !supplied.has(n)).sort((a,b) => a - b)) {
    const previousRange = omittedRanges.at(-1);
    if (previousRange?.end === line - 1) previousRange.end = line;
    else omittedRanges.push({ start: line, end: line });
  }
  return {
    sourceKind, side: 'head', sourceLines, omittedRanges, diffExcerpt: excerpt.join('\n'),
    omittedLines: wanted.size - sourceLines.length,
  };
}

export function groupSubsystems(files) {
  const subsystems = Object.create(null);
  for (const relPath of files) {
    const parts = relPath.split('/');
    const bucket = parts.length >= 3 ? parts.slice(0, 2).join('/') : parts.length === 2 ? parts[0] : '.';
    (subsystems[bucket] ??= []).push(relPath);
  }
  return subsystems;
}

export function buildPrepareContext({ scope, headIR, headSources, unsupportedChangedFiles, summary, findings, analysisStatus }) {
  const { nonCodeChangedFiles, unsupportedCodeFiles } = partitionUnsupportedFiles(unsupportedChangedFiles);
  const changed = new Set(scope.mode === 'all' ? scope.allFiles : scope.changedFiles);
  const byFile = new Map();
  for (const item of findings) {
    if (!item.file.startsWith(scope.targetPrefix)) continue;
    if (!byFile.has(item.file)) byFile.set(item.file, []);
    byFile.get(item.file).push(item);
  }
  const changedContext = Object.create(null);
  const omittedFiles = findings.filter(item => !item.file.startsWith(scope.targetPrefix))
    .map(item => ({file: item.file, reason: 'outside-target'}));
  for (const file of scope.deletedFiles) {
    if (file.startsWith(scope.targetPrefix) && SOURCE_FILE_RE.test(file) && !isTestFilePath(file)) {
      omittedFiles.push({ file, reason: 'deleted-source-unavailable' });
    }
  }
  const production = [];
  for (const file of new Set([...byFile.keys(), ...changed])) {
    const ir = headIR.byPath.get(file);
    if (!ir || ir.isTest || ir.isGenerated || !headSources.has(file)) {
      if (byFile.has(file)) omittedFiles.push({file, reason: 'source-unavailable'});
      continue;
    }
    if (changed.has(file)) production.push(file);
    const hunks = scope.changedLinesByFile.get(file) ?? [];
    const sourceKind = !changed.has(file) ? 'affected' : hunks.length ? 'changed' : 'snapshot';
    const excerpt = excerptFor(headSources.get(file), sourceKind, hunks, byFile.get(file) ?? []);
    if (!excerpt.sourceLines.length) {
      omittedFiles.push({file, reason: excerpt.omittedLines ? 'line-budget' : 'empty-source'});
      continue;
    }
    changedContext[file] = buildFileContextEntry(file, ir, scope, excerpt);
  }
  const contextPaths = Object.keys(changedContext);
  const recommendedReviewMode = analysisStatus === 'incomplete' ? 'skip-incomplete'
    : analysisStatus === 'unsupported' ? 'skip-unsupported'
    : !summary.totalActive ? 'skip-clean'
    : contextPaths.length > 15 ? 'sharded-by-subsystem' : 'single-pass';
  return {
    schemaVersion: '1.0',
    recommendedReviewMode,
    changedProductionCodeCount: production.length,
    unsupportedCodeFiles, nonCodeChangedFiles, omittedFiles,
    deletedFiles: scope.deletedFiles,
    renamedFiles: Object.fromEntries(scope.renameMap.entries()),
    ...(recommendedReviewMode === 'sharded-by-subsystem' ? {subsystems: groupSubsystems(contextPaths)} : {}),
    changedContext,
  };
}
