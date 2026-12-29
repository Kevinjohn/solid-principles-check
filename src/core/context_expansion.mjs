import { createHash } from 'node:crypto';

const MAX_AVAILABLE_FILES = 100;
const MAX_RANGES = 6;
const MAX_RANGE_LINES = 40;
const MAX_TOTAL_LINES = 120;
const MAX_TOTAL_BYTES = 12_000;
const MAX_REASON_LENGTH = 300;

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
    policy, compilerInputs });
  for (const [file, source] of [...headSources].sort(([a], [b]) => a.localeCompare(b))) add([file, source]);
  return hash.digest('hex');
}

function availableFiles(scope, headIR, headSources, production) {
  const eligible = file => file.startsWith(scope.targetPrefix) && headSources.has(file) &&
    headIR.byPath.has(file) && !headIR.byPath.get(file).isTest && !headIR.byPath.get(file).isGenerated;
  const changed = new Set(production.filter(eligible));
  const entries = new Map([...changed].sort().map(file => [file, { file, relation: 'changed' }]));
  const candidates = [];
  for (const file of changed) {
    for (const imp of headIR.byPath.get(file).imports ?? []) {
      if (imp.resolvedPath && eligible(imp.resolvedPath)) candidates.push({ file: imp.resolvedPath, relation: 'import', via: file });
    }
  }
  for (const [file, ir] of headIR.byPath) {
    if (!eligible(file)) continue;
    for (const imp of ir.imports ?? []) {
      if (changed.has(imp.resolvedPath)) candidates.push({ file, relation: 'caller', via: imp.resolvedPath });
    }
  }
  candidates.sort((a, b) => a.file.localeCompare(b.file) || a.relation.localeCompare(b.relation) || a.via.localeCompare(b.via));
  for (const candidate of candidates) if (!entries.has(candidate.file)) entries.set(candidate.file, candidate);
  return { availableContext: [...entries.values()].slice(0, MAX_AVAILABLE_FILES),
    omittedContextFiles: Math.max(0, entries.size - MAX_AVAILABLE_FILES) };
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
    const lines = sources.get(file).split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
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

export function buildReviewExpansion({ scope, headIR, headSources, production, policy, compilerInputs, request, analysisStatus }) {
  const id = snapshotId({ scope, headSources, policy, compilerInputs });
  const { availableContext, omittedContextFiles } = availableFiles(scope, headIR, headSources, production);
  if (request !== undefined && analysisStatus !== 'complete') throw new Error('Invalid context request: preparation is incomplete or unsupported.');
  const additionalContext = request === undefined ? undefined : validateRequest(request, id,
    new Set(availableContext.map(entry => entry.file)), headSources);
  return { snapshotId: id, availableContext, omittedContextFiles,
    ...(additionalContext && { additionalContext }) };
}
