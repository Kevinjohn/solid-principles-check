import { checkCitation } from './review.mjs';
import { assessments, digest, record, requireThat, words } from './scope.mjs';

// A source anchor survives line shifts and wording changes in a review. Duplicate
// anchors are deliberately not matched across runs.
const anchorOf = text => digest(text.trim());
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const validPath = value => typeof value === 'string' && value.length > 0 &&
  !value.startsWith('/') && !value.split('/').some(part => !part || part === '.' || part === '..');
const location = item => {
  const citation = item.citations?.[0];
  requireThat(assessments.includes(item.ruleId) && validPath(citation?.file) &&
    Number.isSafeInteger(citation.line) && citation.line > 0 &&
    typeof citation.text === 'string' && citation.text.trim() &&
    ['verified', 'pending'].includes(item.verdict), 'Invalid previous finding');
  words(item.harm, 'previous harm');
  words(item.correction, 'previous correction');
  return { ruleId: item.ruleId, file: citation.file, line: citation.line,
    harm: item.harm, correction: item.correction,
    anchor: anchorOf(citation.text), verdict: item.verdict };
};
const fingerprint = item => digest([item.ruleId, item.file, item.anchor]);
const makeKey = (item, projectId, disambiguator = null) =>
  item.ruleId + '-' + digest([projectId, fingerprint(item), disambiguator]).slice(0, 24);

function originOf(report) {
  return { projectId: report.projectId ?? null, targetPrefix: report.targetPrefix,
    snapshotId: report.snapshotId, mode: report.diff ? 'diff' : 'all',
    headCommit: report.diff?.headCommit ?? null, baseCommit: report.diff?.baseCommit ?? null };
}

function checkOrigin(origin) {
  record(origin, ['projectId', 'targetPrefix', 'snapshotId', 'mode', 'headCommit', 'baseCommit'], 'history origin');
  requireThat((origin.projectId === null || hex(origin.projectId)) &&
    typeof origin.targetPrefix === 'string' && hex(origin.snapshotId) &&
    ['diff', 'all'].includes(origin.mode) &&
    (origin.headCommit === null || commit(origin.headCommit)) &&
    (origin.baseCommit === null || commit(origin.baseCommit)), 'Invalid history origin');
}

export function previousEntries(previous) {
  if (previous === null || previous === undefined) return [];
  requireThat(previous && previous.schemaVersion === '1.0' && previous.reportType === 'external-review' &&
    commit(previous.checkerCommit) && hex(previous.generation) && hex(previous.snapshotId) &&
    typeof previous.targetPrefix === 'string' && Array.isArray(previous.findings),
  'Expected a compatible previous external review report');
  const current = previous.findings.map(location);
  const oldOrigin = originOf(previous);
  checkOrigin(oldOrigin);
  if (previous.history === undefined) {
    // Older reports have no history. Preserve every finding, even ambiguous ones.
    return current.map((item, index) => ({ ...item, key: makeKey(item, oldOrigin.projectId, index),
      evidenceHash: null, state: 'unassessed', reason: 'Migrated from a report without history.', origin: oldOrigin }));
  }
  const history = previous.history;
  requireThat(history && history.version === '1.0' && Array.isArray(history.records),
    'Invalid previous history');
  const keys = new Set();
  for (const entry of history.records) {
    record(entry, ['key', 'ruleId', 'file', 'line', 'anchor', 'verdict', 'state', 'reason', 'origin', 'resolution', 'harm', 'correction', 'evidenceHash'], 'history entry');
    requireThat(typeof entry.key === 'string' && entry.key.startsWith(entry.ruleId + '-') && /^SOLID-[A-Z]\d{2}-[a-f0-9]{24}$/.test(entry.key) &&
      !keys.has(entry.key) && (entry.evidenceHash === null || hex(entry.evidenceHash)) && assessments.includes(entry.ruleId) && validPath(entry.file) &&
      Number.isSafeInteger(entry.line) && entry.line > 0 && hex(entry.anchor) &&
      ['verified', 'pending'].includes(entry.verdict) &&
      ['new', 'persisting', 'resolved', 'unassessed'].includes(entry.state), 'Invalid previous history entry');
    words(entry.reason, 'history reason');
    words(entry.harm, 'history harm');
    words(entry.correction, 'history correction');
    checkOrigin(entry.origin);
    if (entry.state === 'resolved') {
      record(entry.resolution, ['reviewer', 'reason', 'citations'], 'resolution evidence');
      words(entry.resolution.reviewer, 'resolution reviewer');
      words(entry.resolution.reason, 'resolution reason');
      requireThat(Array.isArray(entry.resolution.citations) && entry.resolution.citations.length &&
        entry.resolution.citations.every(c => validPath(c.file) && Number.isSafeInteger(c.line) && c.line > 0 &&
          typeof c.text === 'string' && c.text.trim()), 'Invalid resolution evidence');
    } else requireThat(entry.resolution === undefined, 'Unexpected resolution evidence');
    keys.add(entry.key);
  }
  // The current findings must be represented in the history.
  const active = history.records.filter(entry => ['new', 'persisting'].includes(entry.state));
  requireThat(active.length === current.length &&
    new Set(previous.findings.map(item => item.key)).size === current.length && current.every((item, index) =>
    active.filter(entry => entry.key === previous.findings[index].key &&
      digest(entry.origin) === digest(oldOrigin) && fingerprint(entry) === fingerprint(item) && entry.line === item.line &&
      entry.harm === item.harm && entry.correction === item.correction && entry.verdict === item.verdict).length === 1), 'Previous history does not match findings');
  return history.records.filter(entry => entry.state !== 'resolved');
}

function lineage(from, to) {
  if (from.targetPrefix !== to.targetPrefix || from.mode !== to.mode) return false;
  if (from.projectId && to.projectId && from.projectId !== to.projectId) return false;
  if (from.snapshotId === to.snapshotId) return true;
  if (from.headCommit && from.headCommit === to.baseCommit) return true;
  return Boolean(from.projectId && from.projectId === to.projectId &&
    (from.mode === 'all' || (from.baseCommit && from.baseCommit === to.baseCommit)));
}

// A diff intentionally omits the structural index of unchanged declarations.
// Missing source lines or change ranges, in contrast, can hide a correction.
function limited(omissions, file) {
  return omissions.some(item => {
    if (!item.file) return item.reason !== 'additional paths omitted';
    if (item.file !== file) return false;
    return item.reason !== 'bounded excerpt' || item.omittedLines !== 0 || item.omittedChangeRanges !== 0;
  });
}

function confirmations(value, previous, scope, entries, omissions) {
  if (value === null || value === undefined) return new Map();
  record(value, ['generation', 'previousReportHash', 'resolutions'], 'resolutions');
  requireThat(previous && value.generation === scope.generation && value.previousReportHash === digest(previous) &&
    Array.isArray(value.resolutions), 'Stale or invalid resolutions');
  const result = new Map();
  for (const row of value.resolutions) {
    record(row, ['key', 'reviewer', 'reason', 'citations'], 'resolution');
    const entry = entries.find(item => item.key === row.key);
    requireThat(entry && !result.has(row.key), 'Unknown or duplicate resolution key');
    words(row.reviewer, 'resolution reviewer');
    words(row.reason, 'resolution reason');
    const origin = originOf(scope.report);
    const renamed = entry.origin.headCommit && entry.origin.headCommit === origin.baseCommit
      ? Object.entries(scope.context.renamedFiles ?? {}).filter(([, from]) => from === entry.file) : [];
    const file = renamed.length === 1 ? renamed[0][0] : entry.file;
    const group = scope.groups.find(g => g.files.includes(file));
    const reviewGroup = scope.review.groups.find(g => g.name === group?.name);
    const assessment = reviewGroup?.items.find(i => i.id === entry.ruleId);
    const source = scope.context.changedContext[file];
    const covered = source && !limited(omissions, file);
    requireThat(Array.isArray(row.citations) && row.citations.length, 'Resolution needs citations');
    for (const citation of row.citations.slice(1)) checkCitation(scope.context, citation);
    const primary = row.citations[0];
    record(primary, ['file', 'line', 'text'], 'resolution citation');
    const changed = primary && (source?.sourceKind === 'snapshot' || (source?.sourceKind === 'changed' &&
      source.changeRanges.some(range => range.start <= primary.line && primary.line <= range.end)));
    requireThat(entry.verdict === 'verified' && lineage(entry.origin, origin) &&
      entry.origin.snapshotId !== origin.snapshotId && typeof primary.text === 'string' &&
      anchorOf(primary.text) !== entry.anchor && scope.bundle.analysisStatus === 'complete' && covered && changed &&
      entry.evidenceHash && digest(source.sourceLines) !== entry.evidenceHash &&
      group && reviewGroup.reviewer === row.reviewer && assessment?.status === 'pass' &&
      primary.file === file && primary.text.trim() &&
      source.sourceLines.some(line => line.line === primary.line && line.text === primary.text),
    'Resolution needs complete in-scope review, a passing assessment and exact same-file evidence on a changed line');
    result.set(row.key, row);
  }
  return result;
}

export function reconcile(report, scope, { previous = null, resolutions = null }, omissions) {
  const entries = previousEntries(previous);
  const origin = originOf(report);
  const candidates = report.findings.map(location);
  const matched = new Set();
  const usedKeys = new Set(entries.map(entry => entry.key));
  const records = [];
  const previousReportHash = previous ? digest(previous) : null;
  const confirmationsByKey = confirmations(resolutions, previous, {
    ...scope, report, review: { groups: report.groups },
  }, entries, omissions);
  const possible = candidates.map(candidate => entries.filter(entry => {
    if (!lineage(entry.origin, origin) || entry.ruleId !== candidate.ruleId || entry.anchor !== candidate.anchor) return false;
    if (entry.file === candidate.file) return true;
    return Boolean(entry.origin.headCommit && entry.origin.headCommit === origin.baseCommit &&
      scope.context.renamedFiles?.[candidate.file] === entry.file);
  }));
  for (const [index, candidate] of candidates.entries()) {
    const matches = possible[index];
    const unique = matches.length === 1 && possible.filter(list => list.includes(matches[0])).length === 1 &&
      candidates.filter(other => fingerprint(other) === fingerprint(candidate)).length === 1;
    const prior = unique ? matches[0] : null;
    if (prior) matched.add(prior.key);
    let key = prior?.key ?? makeKey(candidate, origin.projectId);
    let occurrence = 0;
    while (!prior && usedKeys.has(key)) {
      key = makeKey(candidate, origin.projectId, [report.generation, candidate.line, index, occurrence++]);
    }
    usedKeys.add(key);
    records.push({ ...candidate, key, evidenceHash: digest(scope.context.changedContext[candidate.file].sourceLines),
      state: prior ? 'persisting' : 'new',
      reason: prior ? 'Matched the same source anchor.' : 'No unambiguous previous match.', origin });
    report.findings[index].key = key;
  }
  for (const entry of entries) {
    if (matched.has(entry.key)) {
      requireThat(!confirmationsByKey.has(entry.key), 'A persisting finding cannot be resolved');
      continue;
    }
    const confirmation = confirmationsByKey.get(entry.key);
    const ambiguous = possible.some(list => list.includes(entry));
    requireThat(!confirmation || !ambiguous, 'An ambiguous finding cannot be resolved');
    const reason = confirmation?.reason ?? (ambiguous ? 'Source anchor is ambiguous.'
      : !lineage(entry.origin, origin) ? 'Project, scope or revision lineage differs.'
      : !Object.hasOwn(scope.context.changedContext, entry.file) ? 'Previous file is missing or outside the supplied review.'
      : scope.bundle.analysisStatus !== 'complete' || limited(omissions, entry.file) ? 'Review coverage is incomplete or limited.'
      : entry.verdict === 'pending' ? 'Previous finding was pending.'
      : 'No explicit passing review with current same-file evidence.');
    records.push({ ...entry, state: confirmation ? 'resolved' : 'unassessed', reason,
      ...(confirmation ? { origin, resolution: { reviewer: confirmation.reviewer,
        reason: confirmation.reason, citations: confirmation.citations } } : {}) });
  }
  return { version: '1.0', previousReportHash, records };
}
