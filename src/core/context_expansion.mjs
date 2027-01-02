import { createHash } from 'node:crypto';

const MAX_AVAILABLE_FILES = 100;
const MAX_RANGES = 6;
const MAX_RANGE_LINES = 40;
const MAX_TOTAL_LINES = 120;
const MAX_TOTAL_BYTES = 12_000;
const MAX_REASON_LENGTH = 300;
const MAX_LOCAL_SUPPORTING_FILES = 200;
const MAX_LOCAL_SUPPORTING_BYTES = 2_000_000;

// Include the analyzed source bytes and effective policy for worktree snapshots,
// where a commit identifier alone cannot identify the input.
function snapshotId({ scope, headSources, policy, compilerInputs }) {
  const hash = createHash('sha256');
  const add = value => {
    const bytes = Buffer.from(JSON.stringify(value));
    hash.update(String(bytes.length)).update(':').update(bytes);
  };
  add({ mode: scope.mode, targetPrefix: scope.targetPrefix, baseRef: scope.baseRef,
    headRef: scope.headRef, baseCommit: scope.baseCommit, headCommit: scope.headCommit,
    changedFiles: [...scope.changedFiles].sort(), deletedFiles: [...scope.deletedFiles].sort(),
    renameMap: [...scope.renameMap].sort(),
    changedLines: [...scope.changedLinesByFile].sort(([a], [b]) => a.localeCompare(b)),
    deletionBoundaries: [...(scope.deletionBoundariesByFile ?? [])].sort(([a], [b]) => a.localeCompare(b)),
    untrackedFiles: [...(scope.untrackedFiles ?? [])].sort(),
    policy, compilerInputs });
  for (const [file, source] of [...headSources].sort(([a], [b]) => a.localeCompare(b))) add([file, source]);
  return hash.digest('hex');
}

function splitSourceLines(text) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function changeTouches(entry, start, end) {
  const overlaps = range => range.start <= end && range.end >= start;
  // Deleting a sibling leaves anchors in both neighbours. Only a gap
  // inside the declaration is evidence that its own body changed.
  const inside = range => range.start < range.end && range.start >= start && range.end <= end;
  return entry.changeRanges.some(overlaps) || entry.deletionRanges.some(inside);
}

function changedDependencies(entry, references = []) {
  const files = new Set();
  if (entry?.sourceKind === 'changed') {
    for (const { file, start, end } of references) {
      if (changeTouches(entry, start, end)) files.add(file);
    }
  }
  return files;
}

function availableFiles(scope, headIR, headSources, production, affected, { registry, fullSource = false, changedContext } = {}) {
  const eligibleSupport = (file, importerPaths) => {
    if (!file || (!fullSource && !file.startsWith(scope.targetPrefix)) || !headSources.has(file)) return false;
    // An imported declaration may have no standalone analysis extension.
    const paths = registry?.canAnalyzeFile(file) ? registry.resolveForFile(file).paths : importerPaths;
    if (paths?.isTestSupport?.(file)) return false;
    const ir = headIR.byPath.get(file);
    if (ir) return !ir.isTest && !ir.isGenerated && !ir.isMinified;
    // Declarations excluded from standalone analysis can still be resolved
    // contracts. Only sources admitted by snapshot policy are present here.
    const source = headSources.get(file);
    return paths?.isDeclaration?.(file) && !paths.isGenerated?.(source);
  };
  const eligibleRoot = file => Boolean(file?.startsWith(scope.targetPrefix)) && eligibleSupport(file);
  const eligibleTest = file => {
    if (!fullSource || !file || !headSources.has(file)) return false;
    const ir = headIR.byPath.get(file);
    return Boolean(ir?.isTest && !ir.isGenerated && !ir.isMinified);
  };
  const changed = new Set(production.filter(eligibleRoot));
  const entries = new Map([...changed].sort().map(file => [file, { file, relation: 'changed' }]));
  for (const file of [...affected].filter(eligibleRoot).sort()) {
    if (!entries.has(file)) entries.set(file, { file, relation: 'affected' });
  }
  const roots = new Set(entries.keys());
  const candidates = [];
  const calls = [];
  for (const file of roots) {
    const importerPaths = registry?.canAnalyzeFile(file) && registry.resolveForFile(file).paths;
    const ir = headIR.byPath.get(file);
    for (const imp of ir?.imports ?? []) {
      if (imp.resolvedPath && eligibleSupport(imp.resolvedPath, importerPaths)) candidates.push({ file: imp.resolvedPath, relation: 'import', via: file });
      if (imp.declarationPath && eligibleSupport(imp.declarationPath, importerPaths)) candidates.push({ file: imp.declarationPath, relation: 'import', via: file });
    }
    if (fullSource) {
      for (const [relation, references] of [['callee', ir?.reviewCallees], ['type', ir?.reviewTypes]]) {
        for (const path of changedDependencies(changedContext[file], references)) {
          if (eligibleSupport(path, importerPaths)) candidates.push({ file: path, relation, via: file, optional: true });
        }
      }
      // A barrel or inherited interface can put the actual contract several imports away.
      const paths = new Set();
      for (const cls of ir?.classes ?? []) {
        for (const target of cls.contractEvidence?.targets ?? []) {
          if (!target.resolved) continue;
          paths.add(target.file);
          for (const member of target.members) paths.add(member.file);
        }
      }
      for (const path of paths) {
        if (eligibleSupport(path, importerPaths)) candidates.push({ file: path, relation: 'contract', via: file });
      }
    }
  }
  const importers = new Map();
  const testImporters = new Map();
  const addImporter = (map, target, value) => {
    if (!target) return;
    if (!map.has(target)) map.set(target, []);
    map.get(target).push(value);
  };
  for (const [file, ir] of headIR.byPath) {
    const productionFile = eligibleSupport(file);
    if (productionFile) {
      for (const imp of ir.imports ?? []) addImporter(importers, imp.resolvedPath, { file, isPureReExport: imp.isPureReExport });
    } else if (eligibleTest(file)) {
      for (const imp of ir.imports ?? []) addImporter(testImporters, imp.resolvedPath, file);
    } else continue;
    if (!fullSource) continue;
    const seenSites = new Set();
    let preferredCall;
    for (const call of ir.reviewCalls ?? []) {
      const entry = changedContext[call.file];
      if (!entry || !roots.has(call.file)) continue;
      const direct = entry.sourceKind === 'snapshot' || changeTouches(entry, call.declarationLine, call.endLine);
      let fieldLink;
      if (!direct && !call.viaContract) {
        for (const read of call.fieldReads ?? []) {
          const write = read.writes.find(({ start, end }) => changeTouches(entry, start, end));
          if (!write) continue;
          fieldLink = { fieldReadLine: read.line, constructorWriteLine: write.start };
          break;
        }
      }
      if (!direct && !fieldLink) continue;
      const key = JSON.stringify([call.file, call.line, call.declarationLine, Boolean(call.viaContract), direct]);
      if (seenSites.has(key)) continue;
      seenSites.add(key);
      calls.push({ file, call, test: !productionFile, fieldLink });
      if (!preferredCall || (preferredCall.optional && direct)) {
        preferredCall = { file, relation: productionFile ? 'caller' : 'test', via: call.file, directCall: direct, optional: !direct };
      }
    }
    if (preferredCall) candidates.push(preferredCall);
  }
  // Follow only modules consisting entirely of re-exports. Ordinary callers
  // are useful context but do not extend the search to their own callers.
  const visited = new Set(roots);
  for (const via of visited) {
    for (const { file, isPureReExport } of importers.get(via) ?? []) {
      candidates.push({ file, relation: 'caller', via });
      if (isPureReExport) visited.add(file);
    }
    if (fullSource) {
      for (const testFile of testImporters.get(via) ?? []) {
        candidates.push({ file: testFile, relation: 'test', via });
      }
    }
  }
  const relationOrder = { import: 0, contract: 1, caller: 2, test: 3, callee: 4, type: 5 };
  // Field links, callees and type declarations use only spare supporting capacity.
  candidates.sort((a, b) =>
    Number(Boolean(a.optional)) - Number(Boolean(b.optional)) ||
    (fullSource ? (relationOrder[a.relation] ?? 9) - (relationOrder[b.relation] ?? 9) : 0) ||
    Number(Boolean(b.directCall)) - Number(Boolean(a.directCall)) ||
    a.file.localeCompare(b.file) || a.relation.localeCompare(b.relation) || a.via.localeCompare(b.via));
  const optionalFiles = new Set();
  for (const { file, relation, via, optional } of candidates) {
    if (entries.has(file)) continue;
    entries.set(file, { file, relation, via });
    if (optional) optionalFiles.add(file);
  }
  const all = [...entries.values()];
  if (fullSource) return { availableContext: all, omittedContextFiles: 0, roots, calls, optionalFiles };
  return { availableContext: all.slice(0, MAX_AVAILABLE_FILES),
    omittedContextFiles: Math.max(0, entries.size - MAX_AVAILABLE_FILES), roots };
}

function buildLocalSupportingContext(availableContext, roots, headSources, optionalFiles) {
  const additional = Object.create(null);
  let filesAdded = 0;
  let totalBytes = 0;
  let omitted = 0;
  for (const entry of availableContext) {
    if (roots.has(entry.file)) continue;
    const text = headSources.get(entry.file);
    if (typeof text !== 'string') continue;
    const lines = splitSourceLines(text);
    if (!lines.length) continue;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (filesAdded >= MAX_LOCAL_SUPPORTING_FILES || totalBytes + bytes > MAX_LOCAL_SUPPORTING_BYTES) {
      if (!optionalFiles.has(entry.file)) omitted++;
      continue;
    }
    filesAdded++;
    totalBytes += bytes;
    additional[entry.file] = {
      sourceLines: lines.map((lineText, index) => ({ line: index + 1, text: lineText })),
      ranges: [{ start: 1, end: lines.length, reason: `local ${entry.relation}` }],
    };
  }
  return { additionalContext: filesAdded ? additional : undefined, omittedSupportingFiles: omitted };
}

function validateRequest(request, id, allowed, sources) {
  const invalid = message => { throw new Error(`Invalid context request: ${message}`); };
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
    Object.keys(request).some(key => !['snapshotId', 'ranges'].includes(key))) invalid('expected snapshotId and ranges.');
  if (request.snapshotId !== id) invalid('snapshotId does not match the current preparation.');
  if (!Array.isArray(request.ranges) || !request.ranges.length || request.ranges.length > MAX_RANGES) {
    invalid(`provide between 1 and ${MAX_RANGES} ranges.`);
  }
  const additional = Object.create(null);
  const seen = new Set();
  let totalLines = 0;
  let totalBytes = 0;
  for (const range of request.ranges) {
    if (!range || typeof range !== 'object' || Array.isArray(range) ||
      Object.keys(range).some(key => !['file', 'start', 'end', 'reason'].includes(key))) invalid('invalid range fields.');
    const { file, start, end, reason } = range;
    if (typeof file !== 'string' || !allowed.has(file)) invalid('file is outside availableContext.');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > MAX_REASON_LENGTH) invalid('each range needs a short nonempty reason.');
    const lines = splitSourceLines(sources.get(file));
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start ||
      end > lines.length || end - start + 1 > MAX_RANGE_LINES) invalid('range coordinates are invalid.');
    const entry = additional[file] ??= { sourceLines: [], ranges: [] };
    for (let line = start; line <= end; line++) {
      const key = `${file}\0${line}`;
      if (seen.has(key)) invalid('overlapping ranges are not allowed.');
      seen.add(key);
      totalLines++;
      totalBytes += Buffer.byteLength(lines[line - 1], 'utf8');
      if (totalLines > MAX_TOTAL_LINES || totalBytes > MAX_TOTAL_BYTES) invalid('total context budget exceeded.');
      entry.sourceLines.push({ line, text: lines[line - 1] });
    }
    entry.ranges.push({ start, end, reason });
  }
  for (const entry of Object.values(additional)) entry.sourceLines.sort((a, b) => a.line - b.line);
  return additional;
}

export function buildReviewExpansion({ registry, scope, headIR, headSources, production, affected = [], changedContext, policy, compilerInputs, request, analysisStatus, fullSource = false }) {
  const id = snapshotId({ scope, headSources, policy, compilerInputs });
  const { availableContext, omittedContextFiles, roots, calls, optionalFiles } = availableFiles(scope, headIR, headSources, production, affected, { registry, fullSource, changedContext });
  if (fullSource && request === undefined) {
    const { additionalContext, omittedSupportingFiles } = buildLocalSupportingContext(availableContext, roots, headSources, optionalFiles);
    const navigation = new Map();
    calls.sort((a, b) => Number(a.test) - Number(b.test) || Number(Boolean(a.fieldLink)) - Number(Boolean(b.fieldLink)) ||
      a.file.localeCompare(b.file) ||
      a.call.line - b.call.line || a.call.declarationLine - b.call.declarationLine);
    for (const { file, call, fieldLink } of calls) {
      if (!navigation.has(call.file)) navigation.set(call.file, {});
      const entry = navigation.get(call.file);
      if (!changedContext[file] && !additionalContext?.[file]) {
        entry.omittedCallSites = (entry.omittedCallSites ?? 0) + 1;
        continue;
      }
      (entry.callSites ??= []).push({ file, line: call.line, declarationLine: call.declarationLine,
        ...(call.viaContract && { viaContract: true }), ...fieldLink });
    }
    return { snapshotId: id, availableContext, omittedContextFiles, navigation,
      ...(omittedSupportingFiles && { omittedSupportingFiles }),
      ...(additionalContext && { additionalContext }) };
  }
  if (request !== undefined && analysisStatus !== 'complete') throw new Error('Invalid context request: preparation is incomplete or unsupported.');
  const additionalContext = request === undefined ? undefined : validateRequest(request, id,
    new Set(availableContext.map(entry => entry.file)), headSources);
  return { snapshotId: id, availableContext, omittedContextFiles,
    ...(additionalContext && { additionalContext }) };
}
