import { buildReviewExpansion } from './context_expansion.mjs';

const NON_CODE_FILE_RE =
  /\.(?:md|mdx|txt|json|jsonc|ya?ml|toml|ini|cfg|env|patch|diff|map|log|svg|png|jpe?g|gif|webp|ico|css|scss|less|html|xml|csv|lock|snap)$|(?:^|\/)(?:\.env(?:\.[^/]+)?|\.gitignore|\.prettierignore|\.eslintignore|\.gitleaksignore|\.gitattributes|\.npmrc|\.nvmrc|LICENSE|Makefile|Dockerfile)$/i;

function reviewableSource(file, registry) {
  return registry?.canAnalyzeFile(file) && !registry.resolveForFile(file).paths?.isTest?.(file);
}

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

const MAX_STRUCTURAL_ITEMS = 60;
const MAX_MEMBER_ITEMS = 32;

function buildFileContextEntry(relPath, fileIR, scope, excerpt, bindingLines = [], fullSource = false) {
  const structuralOmissions = {};
  const visible = new Set(excerpt.sourceLines.map(({ line }) => line));
  const visibleText = excerpt.sourceLines.map(({ text }) => text).join('\n');
  const structLimit = fullSource ? Infinity : MAX_STRUCTURAL_ITEMS;
  const memberLimit = fullSource ? Infinity : MAX_MEMBER_ITEMS;
  const identifier = value => typeof value === 'string' &&
    (['<default>', '<module>'].includes(value) ||
      (/^(?:#?[A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*$/.test(value) && value.split('.').every(part => visibleText.includes(part)))) ? value : null;
  const bounded = (items, limit, key, project) => {
    const values = Array.isArray(items) ? items : [];
    if (values.length > limit) structuralOmissions[key] = (structuralOmissions[key] ?? 0) + values.length - limit;
    return values.slice(0, limit).map(project);
  };
  const selected = (items, predicate, key) => {
    const values = Array.isArray(items) ? items : [];
    const kept = values.filter(predicate);
    if (kept.length < values.length) structuralOmissions[key] = (structuralOmissions[key] ?? 0) + values.length - kept.length;
    return kept;
  };
  const names = (items, key) => bounded(selected(items, value => identifier(value) && visibleText.includes(value), key),
    memberLimit, key, value => value);
  const imports = bounded(selected(fileIR.imports, imp => visible.has(imp.line) &&
    typeof imp.specifier === 'string' && imp.specifier.length <= 512 && visibleText.includes(imp.specifier), 'imports'),
  structLimit, 'imports', imp => ({
    specifier: imp.specifier,
    line: imp.line,
    resolvedPath: imp.resolvedPath?.startsWith(scope.targetPrefix) ? imp.resolvedPath : null,
    outsideTarget: Boolean(imp.resolvedPath && !imp.resolvedPath.startsWith(scope.targetPrefix)),
    isTypeOnly: imp.isTypeOnly,
    isExternal: imp.isExternal,
    externalPackage: imp.externalPackage,
    hasRuntimeUse: imp.hasRuntimeUse,
  }));
  const constructions = [];
  const constructionKeys = new Set();
  const addConstruction = (owner, instance) => {
    if (!visible.has(instance.line)) {
      structuralOmissions.constructions = (structuralOmissions.constructions ?? 0) + 1;
      return;
    }
    const key = `${instance.line}:${instance.targetName}`;
    if (constructionKeys.has(key)) return;
    constructionKeys.add(key);
    constructions.push({ owner: identifier(owner), line: instance.line, targetName: identifier(instance.targetName) });
  };
  for (const fn of fileIR.functions ?? []) {
    for (const instance of fn.instantiations ?? []) addConstruction(fn.name, instance);
  }
  for (const cls of fileIR.classes ?? []) {
    for (const instance of cls.instantiations ?? []) addConstruction(`${cls.name}.${instance.inMethod}`, instance);
  }
  const classes = bounded(selected(fileIR.classes, c => visible.has(c.line), 'classes'), structLimit, 'classes', c => ({
    name: identifier(c.name), line: c.line, endLine: c.endLine, extendsName: identifier(c.extendsName),
    implementsNames: names(c.implementsNames, 'classImplements'),
    fields: names(c.fields, 'classFields'),
    methods: bounded(selected(c.methods, m => visible.has(m.line), 'classMethods'), memberLimit, 'classMethods',
      m => ({ name: identifier(m.name), line: m.line, endLine: m.endLine })),
    contracts: bounded(c.contractEvidence?.targets, memberLimit, 'classContracts', target => ({
      name: identifier(target.name), resolved: target.resolved,
      file: (fullSource || target.file?.startsWith(scope.targetPrefix)) ? (target.file ?? null) : null, line: target.line ?? null,
      members: bounded(
        selected(target.members, member => fullSource
          ? (member.file === relPath ? visible.has(member.line) : Boolean(member.file))
          : (member.file === relPath && visible.has(member.line)), 'contractMembers'),
        memberLimit, 'contractMembers', member => ({
          name: fullSource && member.file !== relPath
            ? (typeof member.name === 'string' && /^(?:#?[A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*$/.test(member.name) ? member.name : null)
            : identifier(member.name),
          optional: member.optional, callable: member.callable,
          file: (fullSource || member.file?.startsWith(scope.targetPrefix)) ? (member.file ?? null) : null,
          line: member.line ?? null,
        }),
      ),
    })),
  }));
  const interfaces = bounded(selected(fileIR.interfaces, i => visible.has(i.line), 'interfaces'), structLimit, 'interfaces', i => ({
    name: identifier(i.name), line: i.line, endLine: i.endLine,
    extendsNames: names(i.extendsNames, 'interfaceExtends'),
    methods: names(i.methods, 'interfaceMethods'), properties: names(i.properties, 'interfaceProperties'),
  }));
  const functions = bounded(selected(fileIR.functions, fn => visible.has(fn.line), 'functions'), structLimit, 'functions', fn => ({
    name: identifier(fn.name), line: fn.line, endLine: fn.endLine, isExported: fn.isExported,
    isMethod: fn.isMethod, isConstructor: fn.isConstructor,
    params: bounded(fn.params, memberLimit, 'functionParams', p => ({ name: identifier(p.name), typeName: identifier(p.typeName) })),
    importedUsed: names(fn.importedUsed, 'functionImports'),
  }));

  return {
    language: fileIR?.language ?? 'unsupported',
    adapter: fileIR?.adapter ?? 'none',
    renamedFrom: scope.renameMap.get(relPath) ?? null,
    codeLines: fileIR?.codeLines ?? 0,
    classes, interfaces, functions,
    imports,
    constructions: bounded(constructions, structLimit, 'constructions', value => value),
    structuralOmissions,
    ...(fullSource && fileIR.reviewLeads?.length && { reviewLeads: fileIR.reviewLeads }),
    ...(bindingLines.length && { bindingLines: [...new Set(bindingLines)].sort((a, b) => a - b) }),
    ...excerpt,
  };
}

// A zero-addition hunk lies between two head lines. Walk the ordered
// boundaries once, skipping whitespace that a reviewer cannot cite.
function survivingBoundaries(lines, boundaries) {
  const ranges = [];
  let previous = 0;
  let next = 1;
  for (const boundary of boundaries) {
    while (next <= lines.length) {
      if (lines[next - 1].trim()) {
        if (next > boundary) break;
        previous = next;
      }
      next++;
    }
    const after = next <= lines.length ? next : 0;
    if (previous || after) ranges.push({ start: previous || after, end: after || previous });
  }
  return ranges;
}

function whitespaceReplacementBoundaries(lines, hunks) {
  return hunks.filter(hunk => lines.slice(hunk.start - 1, hunk.start - 1 + hunk.count).every(line => !line.trim()))
    .map(hunk => hunk.start - 1);
}

// The diff is head-only by default. Context lines retain their coordinates and only actual
// added lines receive a plus sign. Local reviews can supply full snapshot-consistent files.
function excerptFor(text, sourceKind, hunks, deletionBoundaries, replacements, findings, bindingLines, fileIR, isUntracked, fullSource = false) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (sourceKind === 'changed' && isUntracked && lines.length) hunks = [{ start: 1, end: lines.length }];
  const boundaries = [...deletionBoundaries, ...whitespaceReplacementBoundaries(lines, replacements)].sort((a, b) => a - b);
  const deletionRanges = sourceKind === 'changed' ? survivingBoundaries(lines, boundaries) : [];
  const wanted = new Set();
  const include = (start, end) => {
    for (let n = Math.max(1, start); n <= Math.min(lines.length, end); n++) wanted.add(n);
  };
  const isChanged = line => sourceKind === 'changed' && hunks.some(({ start, end }) => line >= start && line <= end);
  // Reserve finding anchors, binding lines, deletion endpoints, and immediate context before spending the budget.
  for (const item of findings) include(item.line, item.line);
  for (const line of bindingLines) include(line - 3, line + 3);
  for (const { start, end } of deletionRanges) {
    wanted.add(start);
    wanted.add(end);
  }
  const editedRanges = sourceKind === 'changed' ? [...hunks, ...deletionRanges] : [];
  if (fullSource) {
    include(1, lines.length);
  } else {
    if (sourceKind === 'changed') for (const { start, end } of hunks) include(start, end);
    const overlaps = item => {
      const end = item.endLine ?? item.line;
      return editedRanges.some(range => range.start <= end && range.end >= item.line) ||
        findings.some(finding => finding.line >= item.line && finding.line <= end);
    };
    const functions = (fileIR.functions ?? []).filter(overlaps);
    for (const item of [...(fileIR.classes ?? []), ...(fileIR.interfaces ?? []), ...functions].filter(overlaps)) {
      include(item.line, item.line);
    }
    const bindings = new Set(functions.flatMap(fn => fn.importedUsed ?? []));
    for (const imp of fileIR.imports ?? []) {
      if ((imp.bindings ?? []).some(binding => bindings.has(binding))) include(imp.line, imp.line);
    }
    for (const { start, end } of editedRanges) include(start - 3, end + 3);
    for (const item of findings) include(item.line - 3, item.line + 3);
    if (sourceKind === 'snapshot' || (sourceKind === 'changed' && !hunks.length)) {
      include(1, lines.length);
    }
  }

  let available = 3500;
  const sourceLines = [];
  for (const line of wanted) {
    const value = lines[line - 1];
    if (!fullSource) {
      if (sourceLines.length >= 120) break;
      if (value.length + 2 > available) continue;
      available -= value.length + 2;
    }
    sourceLines.push({line, text: value});
  }
  sourceLines.sort((a,b) => a.line - b.line);
  const excerpt = [];
  let previous = -1;
  for (const {line, text} of sourceLines) {
    if (previous !== line - 1) excerpt.push('@@ +' + line + ' @@');
    excerpt.push((isChanged(line) ? '+' : ' ') + text);
    previous = line;
  }
  const supplied = new Set(sourceLines.map(entry => entry.line));
  const omittedRanges = [];
  for (const line of [...wanted].filter(n => !supplied.has(n)).sort((a,b) => a - b)) {
    const previousRange = omittedRanges.at(-1);
    if (previousRange?.end === line - 1) previousRange.end = line;
    else omittedRanges.push({ start: line, end: line });
  }
  const rangeLimit = fullSource ? Infinity : MAX_STRUCTURAL_ITEMS;
  const visibleChangeRanges = sourceKind === 'changed'
    ? hunks.slice(0, rangeLimit).map(({ start, end }) => ({ start, end })) : [];
  const visibleDeletionRanges = deletionRanges.slice(0, rangeLimit);
  return {
    sourceKind, side: 'head', sourceLines, omittedRanges: omittedRanges.slice(0, 120),
    ...(fullSource && sourceKind === 'snapshot' ? {} : { diffExcerpt: excerpt.join('\n') }),
    omittedRangeCount: Math.max(0, omittedRanges.length - 120),
    changeRanges: visibleChangeRanges,
    deletionRanges: visibleDeletionRanges,
    omittedDeletionRanges: Math.max(0, deletionRanges.length - visibleDeletionRanges.length),
    ...(sourceKind === 'affected' && { affectedLines: [...new Set(findings.map(item => item.line))]
      .filter(line => Number.isSafeInteger(line) && line >= 1 && line <= lines.length).sort((a, b) => a - b) }),
    omittedChangeRanges: sourceKind === 'changed' ? Math.max(0, hunks.length - visibleChangeRanges.length) : 0,
    omittedLines: wanted.size - sourceLines.length,
  };
}

const MAX_GROUP_FILES = 15;

function splitBucketByDepth(prefix, bucketFiles, depth, maxGroupSize) {
  if (bucketFiles.length <= maxGroupSize) return [[prefix, bucketFiles, false]];
  let nextDepth = depth;
  while (bucketFiles.some(relPath => relPath.split('/').length > nextDepth + 1)) {
    const deeper = new Map();
    for (const relPath of bucketFiles) {
      const parts = relPath.split('/');
      const key = parts.length > nextDepth + 1 ? parts.slice(0, nextDepth + 1).join('/') : prefix;
      if (!deeper.has(key)) deeper.set(key, []);
      deeper.get(key).push(relPath);
    }
    if (deeper.size > 1) {
      const out = [];
      for (const [subKey, subFiles] of [...deeper.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        out.push(...splitBucketByDepth(subKey, subFiles, nextDepth + 1, maxGroupSize));
      }
      return out;
    }
    nextDepth++;
  }
  const totalParts = Math.ceil(bucketFiles.length / maxGroupSize);
  const baseSize = Math.floor(bucketFiles.length / totalParts);
  const remainder = bucketFiles.length % totalParts;
  const chunks = [];
  let offset = 0;
  for (let i = 0; i < totalParts; i++) {
    const size = baseSize + (i < remainder ? 1 : 0);
    chunks.push([prefix, bucketFiles.slice(offset, offset + size), true]);
    offset += size;
  }
  return chunks;
}

export function groupSubsystems(files, maxGroupSize = MAX_GROUP_FILES) {
  const sortedFiles = [...files].sort();
  const initial = new Map();
  for (const relPath of sortedFiles) {
    const parts = relPath.split('/');
    const bucket = parts.length >= 3 ? parts.slice(0, 2).join('/') : parts.length === 2 ? parts[0] : '.';
    if (!initial.has(bucket)) initial.set(bucket, []);
    initial.get(bucket).push(relPath);
  }
  const raw = [];
  for (const [bucket, bucketFiles] of [...initial.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    raw.push(...splitBucketByDepth(bucket, bucketFiles, 2, maxGroupSize));
  }
  const subsystems = Object.create(null);
  // Reserve non-chunked directory names first so synthetic #N suffixes can never collide with real directories.
  const reserved = new Set(raw.filter(([, , chunked]) => !chunked).map(([name]) => name));
  const chunkCounter = new Map();
  for (const [baseName, groupFiles, chunked] of raw) {
    if (!chunked) {
      subsystems[baseName] = groupFiles;
      continue;
    }
    let nextNum = (chunkCounter.get(baseName) ?? 0) + 1;
    while (reserved.has(`${baseName}#${nextNum}`) || Object.hasOwn(subsystems, `${baseName}#${nextNum}`)) nextNum++;
    chunkCounter.set(baseName, nextNum);
    subsystems[`${baseName}#${nextNum}`] = groupFiles;
  }
  return subsystems;
}

function buildDeletedContext(deletedFiles, targetPrefix, baseSources, registry) {
  if (!baseSources?.size) return { deletedContext: undefined, skippedEmptyOrGenerated: new Set() };
  const deletedContext = Object.create(null);
  const skippedEmptyOrGenerated = new Set();
  let count = 0;
  let bytes = 0;
  for (const file of deletedFiles) {
    if (!file.startsWith(targetPrefix) || !reviewableSource(file, registry)) continue;
    const text = baseSources.get(file);
    if (typeof text !== 'string') continue;
    if (registry.resolveForFile(file).paths?.isGenerated?.(text)) {
      skippedEmptyOrGenerated.add(file);
      continue;
    }
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    if (!lines.length || !text.trim()) {
      skippedEmptyOrGenerated.add(file);
      continue;
    }
    if (count >= 50) break;
    const size = Buffer.byteLength(text, 'utf8');
    if (bytes + size > 500_000) continue;
    deletedContext[file] = { sourceLines: lines.map((lineText, index) => ({ line: index + 1, text: lineText })) };
    count++;
    bytes += size;
  }
  return { deletedContext: count ? deletedContext : undefined, skippedEmptyOrGenerated };
}

// Base text explains what changed. Keep it out of every citable source map.
function addBaseHunks(changedContext, scope, registry, baseSources, baseFiles, baseUnderHeadPolicy) {
  let remaining = 250_000;
  for (const [file, entry] of Object.entries(changedContext)) {
    const ranges = scope.baseRangesByFile?.get(file);
    if (entry.sourceKind !== 'changed' || !ranges?.length) continue;
    const prior = entry.renamedFrom ?? file;
    const text = baseSources?.get(prior);
    const available = prior.startsWith(scope.targetPrefix) && baseFiles?.has(prior) &&
      (!baseUnderHeadPolicy || baseUnderHeadPolicy.has(prior)) && reviewableSource(prior, registry) &&
      typeof text === 'string' && !registry.resolveForFile(prior).paths?.isGenerated?.(text);
    const source = available && remaining ? text.split(/\r?\n/) : [];
    const hunks = [];
    let budget = Math.min(50_000, remaining);
    for (const { baseStart, oldCount, headStart, headCount } of ranges) {
      if (!source.length || !budget) break;
      const lines = source.slice(baseStart - 1, baseStart - 1 + oldCount);
      if (lines.length !== oldCount) continue;
      const hunk = { baseStart, headStart, headCount, lines };
      const size = Buffer.byteLength(JSON.stringify(hunk));
      if (size > budget) continue;
      hunks.push(hunk);
      budget -= size;
      remaining -= size;
    }
    entry.baseHunks = { hunks, omitted: ranges.length - hunks.length };
  }
}

export function buildPrepareContext({ registry, scope, headIR, headSources, baseSources, baseFiles, baseUnderHeadPolicy, unsupportedChangedFiles, findings = [], analysisStatus,
  policy, compilerInputs, contextRequest, runtimeBindingChanges = [], fullSource = false }) {
  const { nonCodeChangedFiles, unsupportedCodeFiles } = partitionUnsupportedFiles(unsupportedChangedFiles);
  const changed = new Set(scope.mode === 'all' ? scope.allFiles : scope.changedFiles);
  const untracked = new Set(scope.untrackedFiles);
  const byFile = new Map();
  const bindingsByFile = new Map();
  const visibleBindingChanges = runtimeBindingChanges.filter(item => item.file.startsWith(scope.targetPrefix));
  for (const item of visibleBindingChanges) {
    if (!bindingsByFile.has(item.file)) bindingsByFile.set(item.file, []);
    bindingsByFile.get(item.file).push(item.line);
  }
  for (const item of findings) {
    if (!item.file.startsWith(scope.targetPrefix)) continue;
    if (!byFile.has(item.file)) byFile.set(item.file, []);
    byFile.get(item.file).push(item);
  }
  const changedContext = Object.create(null);
  const omittedFiles = findings.filter(item => !item.file.startsWith(scope.targetPrefix))
    .map(item => ({file: item.file, reason: 'outside-target'}));
  const { deletedContext, skippedEmptyOrGenerated } = fullSource
    ? buildDeletedContext(scope.deletedFiles, scope.targetPrefix, baseSources, registry)
    : { deletedContext: undefined, skippedEmptyOrGenerated: new Set() };
  for (const file of scope.deletedFiles) {
    if (file.startsWith(scope.targetPrefix) && reviewableSource(file, registry) &&
        !deletedContext?.[file] && !skippedEmptyOrGenerated.has(file)) {
      omittedFiles.push({ file, reason: 'deleted-source-unavailable' });
    }
  }
  const production = [];
  for (const file of new Set([...byFile.keys(), ...bindingsByFile.keys(), ...changed])) {
    if (!file.startsWith(scope.targetPrefix)) continue;
    const ir = headIR.byPath.get(file);
    if (!ir || ir.isTest || ir.isGenerated || !headSources.has(file)) {
      if (byFile.has(file) || (changed.has(file) && !ir && reviewableSource(file, registry))) {
        omittedFiles.push({file, reason: 'source-unavailable'});
      }
      continue;
    }
    if (changed.has(file)) production.push(file);
    const hunks = scope.changedLinesByFile.get(file) ?? [];
    const sourceKind = !changed.has(file) ? 'affected' : scope.mode === 'all' ? 'snapshot' : 'changed';
    const excerpt = excerptFor(headSources.get(file), sourceKind, hunks,
      scope.deletionBoundariesByFile?.get(file) ?? [], scope.replacementsByFile?.get(file) ?? [], byFile.get(file) ?? [],
      bindingsByFile.get(file) ?? [], ir, untracked.has(file), fullSource);
    if (!excerpt.sourceLines.length) {
      omittedFiles.push({file, reason: excerpt.omittedLines ? 'line-budget' : 'empty-source'});
      continue;
    }
    const suppliedLines = new Set(excerpt.sourceLines.map(item => item.line));
    const bindingLines = (bindingsByFile.get(file) ?? []).filter(line => suppliedLines.has(line));
    changedContext[file] = buildFileContextEntry(file, ir, scope, excerpt, bindingLines, fullSource);
  }
  if (fullSource && scope.baseRangesByFile?.size) {
    addBaseHunks(changedContext, scope, registry, baseSources, baseFiles, baseUnderHeadPolicy);
  }
  const contextPaths = Object.keys(changedContext);
  const affected = contextPaths.filter(file => changedContext[file].sourceKind === 'affected');
  const suppliedRuntimeBindingChanges = visibleBindingChanges.flatMap(item => {
    const entry = changedContext[item.file];
    const source = entry?.sourceLines.find(row => row.line === item.line)?.text;
    if (!source || !entry.bindingLines?.includes(item.line)) return [];
    return [{
      file: item.file, line: item.line, specifier: source.includes(item.specifier) ? item.specifier : null,
      specifierOmitted: !source.includes(item.specifier),
      before: item.before?.startsWith(scope.targetPrefix) ? item.before : null,
      after: item.after?.startsWith(scope.targetPrefix) ? item.after : null,
      beforeOutsideTarget: Boolean(item.before && !item.before.startsWith(scope.targetPrefix)),
      afterOutsideTarget: Boolean(item.after && !item.after.startsWith(scope.targetPrefix)),
      ...(item.beforeExternal && { beforeExternal: item.beforeExternal }),
      ...(item.afterExternal && { afterExternal: item.afterExternal }),
    }];
  });
  const hasDeletedProduction = Boolean(deletedContext && Object.keys(deletedContext).length > 0);
  const recommendedReviewMode = analysisStatus === 'incomplete' ? 'skip-incomplete'
    : analysisStatus === 'unsupported' ? 'skip-unsupported'
    : !contextPaths.length && (omittedFiles.length || hasDeletedProduction) ? 'skip-no-source'
    : !contextPaths.length ? 'skip-clean'
    : contextPaths.length > 15 ? 'sharded-by-subsystem' : 'single-pass';
  const { navigation, ...expansion } = buildReviewExpansion({
    registry, scope, headIR, headSources, production, affected, changedContext, policy, compilerInputs,
    request: contextRequest, analysisStatus, fullSource,
  });
  for (const [file, details] of navigation ?? []) Object.assign(changedContext[file], details);
  return {
    schemaVersion: '1.0',
    evidenceMode: fullSource ? 'full-local' : 'bounded',
    ...expansion,
    recommendedReviewMode,
    changedProductionCodeCount: production.length,
    runtimeBindingChanges: suppliedRuntimeBindingChanges,
    unsupportedCodeFiles, nonCodeChangedFiles, omittedFiles,
    deletedFiles: scope.deletedFiles,
    ...(deletedContext && { deletedContext }),
    renamedFiles: Object.fromEntries(scope.renameMap.entries()),
    ...(contextPaths.length > 15 ? {subsystems: groupSubsystems(contextPaths)} : {}),
    changedContext,
  };
}
