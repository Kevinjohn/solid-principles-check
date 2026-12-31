import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
// JSON object keys have no order. Array order still binds files, citations and decisions.
function sortedObject(_key, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
}

export const digest = value => createHash('sha256').update(JSON.stringify(value, sortedObject)).digest('hex');
export const isCommit = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

const checklist = read(new URL('../checklist.json', import.meta.url));
export const assessments = checklist.filter(item => item.kind === 'assessment').map(item => item.id);
export const mechanical = checklist.filter(item => item.kind === 'mechanical').map(item => item.id);

export function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export function record(value, fields, label) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key)), 'Invalid fields in ' + label);
}

export function words(value, label) {
  requireThat(typeof value === 'string' && value.trim() && value.length <= 4000, 'Missing or invalid ' + label);
}

function partition(context) {
  const files = Object.keys(context.changedContext).sort();
  const sharded = files.length > 15;
  const groups = sharded ? context.subsystems : files.length ? { all: files } : {};
  const assigned = Object.values(groups).flat();
  requireThat(Object.values(groups).every(paths => Array.isArray(paths) && paths.length) &&
    digest(assigned.sort()) === digest(files.sort()), 'Shards must cover each supplied file exactly once');
  return Object.keys(groups).sort().map(name => ({
    name, files: groups[name], reviewer: '', filesRead: [],
    items: assessments.map(id => ({ id, status: '', reason: '', candidates: [] })),
  }));
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validSourceLines(rows, requireNonEmpty = false) {
  return Array.isArray(rows) && (!requireNonEmpty || rows.length > 0) &&
    rows.every(row => isPlainObject(row) && Number.isSafeInteger(row.line) && row.line > 0 && typeof row.text === 'string');
}

function validateContextMap(map, label, { requireNonEmpty = false, requireRanges = false } = {}) {
  if (map === undefined) return;
  requireThat(isPlainObject(map), 'Invalid ' + label + ' in preparation bundle');
  for (const [file, entry] of Object.entries(map)) {
    requireThat(typeof file === 'string' && file.length > 0 && isPlainObject(entry) &&
      validSourceLines(entry.sourceLines, requireNonEmpty) &&
      (!requireRanges || Array.isArray(entry.ranges)),
    'Invalid ' + label + ' entry for ' + file);
  }
}

// Match only supplied deletions. Omitted hunks and whitespace replacements can
// leave other boundaries in the list. Empty lines cannot serve as citations.
function deletionGapsMatch(entry, gaps) {
  if (!gaps.length) return true;
  const visible = entry.sourceLines.filter(row => row.text.trim());
  if (!visible.length) return !entry.deletionRanges.length;
  let next = 0;
  let range = 0;
  for (const gap of gaps) {
    while (visible[next]?.line <= gap) next++;
    const left = visible[next - 1]?.line;
    const right = visible[next]?.line;
    while (range < entry.deletionRanges.length) {
      const candidate = entry.deletionRanges[range];
      if (candidate?.start === (left ?? right) && candidate.end === (right ?? left)) break;
      range++;
    }
    if (range === entry.deletionRanges.length) return false;
    range++;
  }
  return true;
}

// Imported preparations must stay within the same comparison limits as local generation.
function validateBaseHunks(context) {
  const invalid = 'Invalid base hunks in preparation bundle';
  let total = 0;
  for (const entry of Object.values(context.changedContext)) {
    const value = entry.baseHunks;
    if (value === undefined) continue;
    requireThat(context.evidenceMode === 'full-local' && entry.sourceKind === 'changed' &&
      isPlainObject(value) && Number.isSafeInteger(value.omitted) && value.omitted >= 0 && Array.isArray(value.hunks) &&
      entry.sourceLines.every((row, i) => row.line === i + 1), invalid);
    let bytes = 0;
    let lastBase = -1;
    let lastHead = -1;
    requireThat(Array.isArray(entry.changeRanges) && Array.isArray(entry.deletionRanges), invalid);
    let nextChange = 0;
    const deletions = [];
    for (const h of value.hunks) {
      requireThat(isPlainObject(h) && Number.isSafeInteger(h.baseStart) && h.baseStart - 1 > lastBase &&
        Number.isSafeInteger(h.headStart) && Number.isSafeInteger(h.headCount) && h.headCount >= 0 &&
        Array.isArray(h.lines) && h.lines.length && h.lines.every(line => typeof line === 'string' && !line.includes('\n')), invalid);
      // For deletions Git gives the number of surviving lines before the gap, possibly zero.
      const before = h.headCount ? h.headStart - 1 : h.headStart;
      lastBase = h.baseStart + (h.lines.length - 1);
      // Distinct zero-context hunks have at least one surviving line between them.
      requireThat(Number.isSafeInteger(lastBase) && before > lastHead && before + h.headCount <= entry.sourceLines.length, invalid);
      lastHead = before + h.headCount;
      // A deletion gap cannot touch a replacement or addition in the same diff.
      while (entry.changeRanges[nextChange]?.end < before) nextChange++;
      const change = entry.changeRanges[nextChange];
      if (h.headCount) requireThat(change?.start === h.headStart && change.end === lastHead, invalid);
      else {
        requireThat(!change || change.start > before + 1, invalid);
        deletions.push(before);
      }
      const size = Buffer.byteLength(JSON.stringify(h));
      bytes += size;
      total += size;
      requireThat(bytes <= 50_000 && total <= 250_000, invalid + ' — comparison byte limit exceeded');
    }
    requireThat(deletionGapsMatch(entry, deletions), invalid);
  }
}

function validateBundle(bundle) {
  const context = bundle.prepareContext;
  requireThat(bundle.tool === 'solid-principles-check' && bundle.reportType === 'preparation' &&
    [bundle, context, bundle.reviewPolicy].every(part => part?.schemaVersion === '1.0') &&
    typeof bundle.reviewPolicy.hasLayerPolicy === 'boolean' && /^[a-f0-9]{64}$/.test(context.snapshotId) &&
    (context.evidenceMode === undefined || ['bounded', 'full-local'].includes(context.evidenceMode)) &&
    ['complete', 'unsupported', 'incomplete'].includes(bundle.analysisStatus) &&
    [0, 1, 2].includes(bundle.exitCode) &&
    (bundle.analysisStatus !== 'complete' || bundle.exitCode === Number(bundle.shouldFail)) &&
    typeof bundle.shouldFail === 'boolean' &&
    Array.isArray(bundle.coverage?.omissions) && Array.isArray(bundle.coverage?.unsupportedCodeFiles) &&
    Array.isArray(context.omittedFiles) && isPlainObject(context.changedContext),
  'Expected a compatible preparation bundle from the pinned checker');
  validateContextMap(context.changedContext, 'changedContext', { requireNonEmpty: true });
  validateContextMap(context.additionalContext, 'additionalContext', { requireRanges: true });
  validateContextMap(context.deletedContext, 'deletedContext');
  validateBaseHunks(context);
  const mode = context.recommendedReviewMode;
  const count = Object.keys(context.changedContext).length;
  const hasDeleted = Boolean(context.deletedContext && Object.keys(context.deletedContext).length > 0);
  const expected = bundle.analysisStatus !== 'complete' ? 'skip-' + bundle.analysisStatus
    : count > 15 ? 'sharded-by-subsystem' : count ? 'single-pass'
    : context.omittedFiles.length || hasDeleted ? 'skip-no-source' : 'skip-clean';
  requireThat(mode === expected && (mode !== 'skip-clean' ||
    (!context.changedProductionCodeCount && !bundle.findings.length && !hasDeleted)), 'Inconsistent preparation mode');
  for (const list of [bundle.findings, bundle.suppressed, bundle.resolved]) {
    requireThat(Array.isArray(list) && list.every(item => mechanical.includes(item.ruleId)), 'Invalid mechanical evidence');
  }
  const enabled = bundle.coverage.supportedRules;
  requireThat(Array.isArray(enabled) && Array.isArray(bundle.disabledRuleIds) &&
    digest([...enabled, ...bundle.disabledRuleIds].sort()) === digest([...mechanical].sort()) &&
    digest(bundle.disabledRuleIds) === digest(bundle.reviewPolicy.disabledRuleIds), 'Incomplete mechanical policy');
}

export function primaryAnchor(entry, line) {
  if (!Number.isSafeInteger(line) || line < 1 ||
      !entry?.sourceLines.some(row => row.line === line && row.text.trim())) return null;
  if (entry.sourceKind === 'snapshot') return 'snapshot';
  if (entry.sourceKind === 'changed') {
    const contains = range => range.start <= line && line <= range.end;
    if (entry.changeRanges.some(contains)) return 'changed';
    if (entry.deletionRanges?.some(range => range.start === line || range.end === line)) return 'deletion';
  }
  if (entry.bindingLines?.includes(line)) return 'affected';
  if (entry.sourceKind === 'affected' && entry.affectedLines?.includes(line)) return 'affected';
  return null;
}

function checkDepartures(list, context) {
  requireThat(Array.isArray(list), 'Expected an array of advisory departures');
  const ids = new Set();
  const locations = new Set();
  for (const entry of list) {
    record(entry, ['id', 'ruleId', 'file', 'line', 'reason'], 'advisory departure');
    const { id, ruleId, file, line } = entry;
    words(entry.reason, 'departure reason');
    words(file, 'departure file');
    const location = JSON.stringify([ruleId, file, line]);
    requireThat(Number.isSafeInteger(id) && id > 0 && !ids.has(id) && assessments.includes(ruleId) &&
      !locations.has(location) && Object.hasOwn(context.changedContext, file) &&
      primaryAnchor(context.changedContext[file], line),
    'Invalid, duplicate or out-of-scope advisory departure');
    ids.add(id);
    locations.add(location);
  }
}

export function loadScope(file, checkerCommit, departuresFile) {
  requireThat(isCommit(checkerCommit), 'Supply the full trusted checker commit');
  const bundle = read(file);
  validateBundle(bundle);
  const departures = departuresFile ? read(departuresFile) : [];
  const context = bundle.prepareContext;
  checkDepartures(departures, context);
  const generation = digest({ checkerCommit, checklist, bundle, departures });
  return { bundle, checkerCommit, generation, context, departures, groups: partition(context) };
}
