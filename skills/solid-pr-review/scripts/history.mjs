import { checkContinuity } from './continuity.mjs';
import { limitsCoverage } from './diagnostics.mjs';
import { checkCitation } from './review.mjs';
import { assessments, digest, isCommit, primaryAnchor, record, requireThat, words } from './scope.mjs';

// A source anchor survives line shifts and wording changes in a review. Duplicate
// anchors need the same snapshot and location for disambiguation.
const anchorOf = text => digest(text.trim());
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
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
// A unique source line can move between unrelated operations. Stable finding
// keys may follow text, but an approval still belongs to one exact site.
const moved = (entry, site) => entry.moved === true || entry.file !== site.file || entry.line !== site.line;
const fingerprint = item => digest([item.ruleId, item.file, item.anchor]);
const makeKey = (item, projectId, disambiguator = null) =>
  item.ruleId + '-' + digest([projectId, fingerprint(item), disambiguator]).slice(0, 24);

function originOf(report) {
  return { ...(report.reviewIdentity && { reviewIdentity: report.reviewIdentity }),
    projectId: report.projectId ?? null, targetPrefix: report.targetPrefix,
    snapshotId: report.snapshotId, mode: report.diff ? 'diff' : 'all',
    headCommit: report.diff?.headCommit ?? null, baseCommit: report.diff?.baseCommit ?? null };
}

function originOfScope(scope) {
  const { bundle, context } = scope;
  return { ...(bundle.reviewIdentity && { reviewIdentity: bundle.reviewIdentity }),
    projectId: bundle.repoRoot ? digest(bundle.repoRoot) : null, targetPrefix: bundle.targetPrefix,
    snapshotId: context.snapshotId, mode: bundle.diff ? 'diff' : 'all',
    headCommit: bundle.diff?.headCommit ?? null, baseCommit: bundle.diff?.baseCommit ?? null };
}

function checkOrigin(origin) {
  record(origin, ['reviewIdentity', 'projectId', 'targetPrefix', 'snapshotId', 'mode', 'headCommit', 'baseCommit'], 'history origin');
  requireThat((origin.reviewIdentity === undefined || hex(origin.reviewIdentity)) &&
    (origin.projectId === null || hex(origin.projectId)) &&
    typeof origin.targetPrefix === 'string' && hex(origin.snapshotId) &&
    ['diff', 'all'].includes(origin.mode) &&
    (origin.headCommit === null || isCommit(origin.headCommit)) &&
    (origin.baseCommit === null || isCommit(origin.baseCommit)), 'Invalid history origin');
}

export function previousEntries(previous) {
  if (previous === null || previous === undefined) return [];
  requireThat(previous && previous.schemaVersion === '1.0' && previous.reportType === 'external-review' &&
    isCommit(previous.checkerCommit) && hex(previous.generation) && hex(previous.snapshotId) &&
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
    record(entry, ['key', 'ruleId', 'file', 'line', 'anchor', 'verdict', 'state', 'reason', 'origin', 'resolution', 'harm', 'correction', 'evidenceHash', 'latestEvidenceHash', 'anchorCount', 'previouslyVerified', 'moved'], 'history entry');
    requireThat(typeof entry.key === 'string' && entry.key.startsWith(entry.ruleId + '-') && /^SOLID-[A-Z]\d{2}-[a-f0-9]{24}$/.test(entry.key) &&
      !keys.has(entry.key) && (entry.evidenceHash === null || hex(entry.evidenceHash)) &&
      (entry.moved === undefined || entry.moved === true) &&
      (entry.latestEvidenceHash === undefined || hex(entry.latestEvidenceHash)) &&
      (entry.anchorCount === undefined || (Number.isSafeInteger(entry.anchorCount) && entry.anchorCount >= 0)) &&
      (entry.previouslyVerified === undefined || entry.previouslyVerified === true) &&
      assessments.includes(entry.ruleId) && validPath(entry.file) &&
      Number.isSafeInteger(entry.line) && entry.line > 0 && hex(entry.anchor) &&
      ['verified', 'pending'].includes(entry.verdict) &&
      ['new', 'persisting', 'resolved', 'dismissed', 'unassessed'].includes(entry.state), 'Invalid previous history entry');
    words(entry.reason, 'history reason');
    words(entry.harm, 'history harm');
    words(entry.correction, 'history correction');
    checkOrigin(entry.origin);
    requireThat(entry.origin.reviewIdentity === oldOrigin.reviewIdentity, 'History belongs to a different review.');
    if (entry.state === 'resolved') {
      requireThat(entry.verdict === 'verified' || entry.previouslyVerified === true, 'Invalid previous resolution');
      record(entry.resolution, ['reviewer', 'reason', 'citations'], 'resolution evidence');
      words(entry.resolution.reviewer, 'resolution reviewer');
      words(entry.resolution.reason, 'resolution reason');
      requireThat(Array.isArray(entry.resolution.citations) && entry.resolution.citations.length &&
        entry.resolution.citations.every(c => validPath(c.file) && Number.isSafeInteger(c.line) && c.line > 0 &&
          typeof c.text === 'string' && c.text.trim()), 'Invalid resolution evidence');
    } else requireThat(entry.resolution === undefined, 'Unexpected resolution evidence');
    if (entry.state === 'dismissed') {
      requireThat(entry.verdict === 'pending' && !entry.previouslyVerified && previous.dismissed?.some(item =>
        item.key === entry.key && item.verdict === 'disproved' && item.ruleId === entry.ruleId &&
        item.harm === entry.harm), 'Invalid previous dismissal');
    }
    keys.add(entry.key);
  }
  // The current findings must be represented in the history.
  const active = history.records.filter(entry => ['new', 'persisting'].includes(entry.state));
  requireThat(active.length === current.length &&
    new Set(previous.findings.map(item => item.key)).size === current.length && current.every((item, index) =>
    active.filter(entry => entry.key === previous.findings[index].key &&
      digest(entry.origin) === digest(oldOrigin) && fingerprint(entry) === fingerprint(item) && entry.line === item.line &&
      entry.harm === item.harm && entry.correction === item.correction && entry.verdict === item.verdict).length === 1), 'Previous history does not match findings');
  return history.records.filter(entry => !['resolved', 'dismissed'].includes(entry.state));
}

function lineage(from, to) {
  if (from.targetPrefix !== to.targetPrefix || from.mode !== to.mode) return false;
  // A pinned PR may be rebased onto a different base in a different checkout.
  // This allows comparison only. Resolution still needs new correction evidence.
  if (from.reviewIdentity || to.reviewIdentity) return Boolean(from.reviewIdentity &&
    from.reviewIdentity === to.reviewIdentity && from.headCommit && to.headCommit);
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
    if (!limitsCoverage(item)) return false;
    if (!item.file) return item.reason !== 'additional paths omitted';
    if (item.file !== file) return false;
    return item.reason !== 'bounded excerpt' || item.omittedLines !== 0 || item.omittedChangeRanges !== 0 || item.omittedDeletionRanges > 0;
  });
}

// A cumulative diff still contains the original additions. Keep a single
// content index per complete excerpt, without copying private source into history.
function sourceIndex(source) {
  const lines = new Map(source.sourceLines.map(row => [row.line, anchorOf(row.text)]));
  const boundaries = (source.deletionRanges ?? []).map(({ start, end }) =>
    digest([lines.get(start), lines.get(end)]));
  return { lines: [...new Set(lines.values())], boundaries, excerpt: digest(source.sourceLines) };
}

function changedAgainstIndex(prior, expectedHash, source, primary, anchor, isDirectSuccessor) {
  if (!expectedHash || digest(source.sourceLines) === (prior?.excerpt ?? expectedHash)) return false;
  if (isDirectSuccessor) return true;
  if (!Array.isArray(prior?.lines) || !prior.lines.every(hex) ||
      !Array.isArray(prior.boundaries) || !prior.boundaries.every(hex) || digest(prior) !== expectedHash) return false;
  if (anchor !== 'deletion') return !prior.lines.includes(anchorOf(primary.text));
  const current = sourceIndex(source);
  return source.deletionRanges.some(({ start, end }, i) =>
    (start === primary.line || end === primary.line) && !prior.boundaries.includes(current.boundaries[i]));
}

function changedSinceReview(previous, entry, origin, source, primary, anchor, evidenceMode) {
  if (origin.reviewIdentity && entry.origin.headCommit === origin.headCommit) return false;
  const isDirectSuccessor = Boolean(entry.origin.headCommit && entry.origin.headCommit === origin.baseCommit);
  // A rebase can create a deletion boundary solely because upstream changed.
  // The surviving adjacent lines need not have changed between reviewed heads.
  const prior = previous.history?.sources?.[entry.evidenceHash];
  const rebased = origin.reviewIdentity && !isDirectSuccessor && entry.origin.baseCommit !== origin.baseCommit;
  // Bounded excerpts can omit unchanged lines even with no truncated hunks.
  if (rebased && (anchor !== 'changed' || evidenceMode !== 'full-local' ||
      !prior?.fullFile || entry.latestEvidenceHash)) return false;
  if (!changedAgainstIndex(prior, entry.evidenceHash, source, primary, anchor, isDirectSuccessor)) return false;
  if (entry.latestEvidenceHash) {
    const latest = previous.history?.sources?.[entry.latestEvidenceHash];
    if (!changedAgainstIndex(latest, entry.latestEvidenceHash, source, primary, anchor, false)) return false;
  }
  return true;
}

function currentFileFor(entry, origin, context) {
  if (entry.origin.headCommit && entry.origin.headCommit === origin.baseCommit) {
    const renamed = Object.entries(context.renamedFiles ?? {}).filter(([, from]) => from === entry.file);
    if (renamed.length === 1) return renamed[0][0];
  }
  return entry.file;
}

function passesFile(assessment, file) {
  if (assessment?.status === 'pass') return true;
  // An explicit resolution is a pass for this file. Another file may still fail
  // the group's assessment, including when its finding has a departure.
  return ['fail', 'departure'].includes(assessment?.status) && assessment.candidates?.length > 0 &&
    assessment.candidates.every(item => item.citations[0].file !== file);
}

function confirmations(value, previous, scope, review, origin, entries, omissions) {
  if (value === null || value === undefined) return new Map();
  record(value, ['generation', 'previousReportHash', 'resolutions'], 'resolutions');
  requireThat(previous && value.generation === scope.generation && value.previousReportHash === digest(previous) &&
    Array.isArray(value.resolutions), 'Stale or invalid resolutions');
  const result = new Map();
  for (const [index, row] of value.resolutions.entries()) {
    const label = 'resolutions[' + index + '] — ';
    record(row, ['key', 'reviewer', 'reason', 'citations'], 'resolution');
    const entry = entries.find(item => item.key === row.key);
    requireThat(entry && !result.has(row.key), label + 'Unknown or duplicate resolution key');
    words(row.reviewer, 'resolution reviewer');
    words(row.reason, 'resolution reason');
    const file = currentFileFor(entry, origin, scope.context);
    const group = scope.groups.find(g => g.files.includes(file));
    const reviewGroup = review.groups.find(g => g.name === group?.name);
    const assessment = reviewGroup?.items.find(i => i.id === entry.ruleId);
    const source = scope.context.changedContext[file];
    const covered = source && !limited(omissions, file);
    const needs = label + 'Resolution needs ';
    requireThat(entry.verdict === 'verified' || entry.previouslyVerified, needs + 'a previously verified finding.');
    requireThat(lineage(entry.origin, origin) && entry.origin.snapshotId !== origin.snapshotId,
      needs + 'a different snapshot in the same review history.');
    requireThat(scope.bundle.analysisStatus === 'complete' && covered && group && reviewGroup,
      needs + 'complete coverage of the original or renamed file.');
    requireThat(reviewGroup.reviewer === row.reviewer, needs + 'the current group reviewer.');
    requireThat(passesFile(assessment, file), needs + 'a passing assessment for this file.');
    requireThat(Array.isArray(row.citations) && row.citations.length, needs + 'citations.');
    for (const [i, citation] of row.citations.entries()) {
      if (!i) continue;
      checkCitation(scope.context, citation, label + 'citations[' + i + ']');
      requireThat(reviewGroup.filesRead?.includes(citation.file), label + 'filesRead must include cited resolution evidence');
    }
    const primary = row.citations[0];
    record(primary, ['file', 'line', 'text'], label + 'resolution citation');
    requireThat(primary.file === file && typeof primary.text === 'string' && primary.text.trim() &&
      source.sourceLines.some(line => line.line === primary.line && line.text === primary.text),
    needs + 'an exact first citation from the same file, including indentation.');
    const anchor = primaryAnchor(source, primary.line);
    requireThat(anchor && anchor !== 'affected', needs + 'a changed line, deletion boundary or inventory line.');
    requireThat(anchorOf(primary.text) !== entry.anchor &&
      changedSinceReview(previous, entry, origin, source, primary, anchor, scope.context.evidenceMode),
    needs + 'new correction evidence since the prior review. Leave it open if the change cannot be shown.');
    result.set(row.key, row);
  }
  return result;
}

export function validateResolutions(resolutions, previous, scope, review, omissions) {
  const entries = previousEntries(previous);
  const origin = originOfScope(scope);
  const confirmed = confirmations(resolutions, previous, scope, review, origin, entries, omissions);
  if (!confirmed.size) return confirmed;
  const draftCandidates = review.groups.flatMap(group => group.items.flatMap(item =>
    (item.candidates ?? []).map(candidate => location({ ruleId: item.id, verdict: 'pending', ...candidate }))));
  const possible = draftCandidates.map(candidate => matchesFor(candidate, entries, origin, scope.context));
  for (const [index, candidate] of draftCandidates.entries()) {
    const matches = possible[index];
    const prior = uniquePriorMatch(matches, possible, candidate, origin, scope.context);
    if (prior) requireThat(!confirmed.has(prior.key), 'A persisting finding cannot be resolved');
  }
  for (const entry of entries) {
    if (confirmed.has(entry.key) && possible.some(list => list.includes(entry))) {
      requireThat(false, 'An ambiguous finding cannot be resolved');
    }
  }
  return confirmed;
}

function sameClaim(entry, item, origin, context) {
  const citation = item.citations[0];
  if (item.departureId !== undefined && moved(entry, citation)) return false;
  return entry.ruleId === item.ruleId && entry.harm === item.harm &&
    currentFileFor(entry, origin, context) === citation.file &&
    entry.anchor === anchorOf(citation.text) && entry.line === citation.line;
}

function matchesFor(candidate, entries, origin, context, departureId) {
  const matches = entries.filter(entry => {
    if (departureId !== undefined && moved(entry, candidate)) return false;
    if (!lineage(entry.origin, origin) || entry.ruleId !== candidate.ruleId || entry.anchor !== candidate.anchor) return false;
    if (entry.origin.snapshotId === origin.snapshotId && entry.line !== candidate.line) return false;
    return currentFileFor(entry, origin, context) === candidate.file;
  });
  const exact = matches.filter(entry => entry.origin.snapshotId === origin.snapshotId && entry.line === candidate.line);
  if (!exact.length) return matches;
  const sameHarm = exact.filter(entry => entry.harm === candidate.harm);
  const located = sameHarm.length ? sameHarm : exact;
  // Older reports could accumulate unassessed copies of an active finding.
  const active = located.filter(entry => entry.state !== 'unassessed');
  return active.length ? active : located;
}

function anchorOccurrences(context, file, anchor) {
  const entry = context.changedContext[file];
  if (!entry) return 0;
  if (entry.omittedLines > 0) return 0;
  return entry.sourceLines.filter(row => anchorOf(row.text) === anchor).length;
}

function uniquePriorMatch(matches, possible, candidate, origin, context) {
  const uniqueMatch = matches.length === 1 && possible.filter(list => list.includes(matches[0])).length === 1
    ? matches[0] : null;
  if (!uniqueMatch) return null;
  if (uniqueMatch.origin.snapshotId === origin.snapshotId) return uniqueMatch;
  const priorUnique = uniqueMatch.anchorCount === undefined || uniqueMatch.anchorCount === 1;
  return priorUnique && anchorOccurrences(context, candidate.file, candidate.anchor) === 1 ? uniqueMatch : null;
}

function fileEvidenceFor(scope, file, omissions, sources) {
  const source = scope.context.changedContext[file];
  const idx = sourceIndex(source);
  const complete = !limited(omissions, file) && scope.bundle.analysisStatus === 'complete' &&
    source.sourceKind !== 'affected';
  if (scope.bundle.reviewIdentity && complete && scope.context.evidenceMode === 'full-local') idx.fullFile = true;
  const idxHash = digest(idx);
  if (complete) sources[idxHash] = idx;
  return { hash: complete ? idxHash : idx.excerpt, idxHash, idx, complete };
}

export function reconcile(report, scope, { previous = null, resolutions = null }, omissions) {
  checkContinuity(report, previous);
  const entries = previousEntries(previous);
  const origin = originOf(report);
  const candidates = report.findings.map(location);
  const matched = new Set();
  const usedKeys = new Set(entries.map(entry => entry.key));
  const keyScope = origin.reviewIdentity ?? origin.projectId;
  const records = [];
  const sources = {};
  const evidenceByFile = new Map();
  const previousReportHash = previous ? digest(previous) : null;
  const confirmationsByKey = confirmations(resolutions, previous, scope, { groups: report.groups }, origin, entries, omissions);
  const possible = candidates.map((candidate, i) => matchesFor(candidate, entries, origin, scope.context,
    report.findings[i].departureId));
  for (const [index, candidate] of candidates.entries()) {
    const matches = possible[index];
    const prior = uniquePriorMatch(matches, possible, candidate, origin, scope.context);
    if (prior) matched.add(prior.key);
    let key = prior?.key ?? makeKey(candidate, keyScope);
    let occurrence = 0;
    while (!prior && usedKeys.has(key)) {
      key = makeKey(candidate, keyScope, [report.generation, candidate.line, index, occurrence++]);
    }
    usedKeys.add(key);
    if (!evidenceByFile.has(candidate.file)) {
      evidenceByFile.set(candidate.file, fileEvidenceFor(scope, candidate.file, omissions, sources));
    }
    const fileEvidence = evidenceByFile.get(candidate.file);
    const priorSource = prior?.evidenceHash ? previous?.history?.sources?.[prior.evidenceHash] : null;
    const keepPriorEvidence = !fileEvidence.complete && Boolean(priorSource);
    const evidenceHash = keepPriorEvidence ? prior.evidenceHash : fileEvidence.hash;
    if (keepPriorEvidence) {
      sources[prior.evidenceHash] = priorSource;
      sources[fileEvidence.idxHash] = fileEvidence.idx;
    }
    const previouslyVerified = candidate.verdict !== 'verified' &&
      Boolean(prior && (prior.verdict === 'verified' || prior.previouslyVerified));
    const count = anchorOccurrences(scope.context, candidate.file, candidate.anchor);
    records.push({ ...candidate, key, evidenceHash, anchorCount: count,
      ...(prior && moved(prior, candidate) ? { moved: true } : {}),
      ...(keepPriorEvidence ? { latestEvidenceHash: fileEvidence.idxHash } : {}),
      ...(previouslyVerified ? { previouslyVerified: true } : {}),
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
    const currentFile = currentFileFor(entry, origin, scope.context);
    const dismissedMatch = lineage(entry.origin, origin) && !ambiguous
      ? report.dismissed.filter(item => sameClaim(entry, item, origin, scope.context)) : [];
    const dismissalUnique = entry.origin.snapshotId === origin.snapshotId ||
      ((entry.anchorCount === undefined || entry.anchorCount === 1) &&
        anchorOccurrences(scope.context, currentFile, entry.anchor) === 1);
    if (entry.verdict === 'pending' && !entry.previouslyVerified && dismissalUnique &&
        dismissedMatch.length === 1 && entries.filter(other => sameClaim(other, dismissedMatch[0], origin, scope.context)).length === 1) {
      dismissedMatch[0].key = entry.key;
      records.push({ ...entry, state: 'dismissed', reason: dismissedMatch[0].note });
      continue;
    }
    if (!confirmation && entry.evidenceHash && previous.history?.sources?.[entry.evidenceHash]) {
      sources[entry.evidenceHash] = previous.history.sources[entry.evidenceHash];
    }
    if (!confirmation && entry.latestEvidenceHash && previous.history?.sources?.[entry.latestEvidenceHash]) {
      sources[entry.latestEvidenceHash] = previous.history.sources[entry.latestEvidenceHash];
    }
    const reason = confirmation?.reason ?? (ambiguous ? 'Source anchor is ambiguous.'
      : !lineage(entry.origin, origin) ? 'Project, scope or revision lineage differs.'
      : !Object.hasOwn(scope.context.changedContext, currentFile) ? 'Previous file is missing or outside the supplied review.'
      : scope.bundle.analysisStatus !== 'complete' || limited(omissions, currentFile) ? 'Review coverage is incomplete or limited.'
      : entry.previouslyVerified && dismissedMatch.length ? 'Previously verified finding cannot be dismissed via a pending downgrade.'
      : entry.verdict === 'pending' && !entry.previouslyVerified ? 'Previous finding was pending.'
      : 'No explicit passing review with current same-file evidence.');
    records.push({ ...entry, state: confirmation ? 'resolved' : 'unassessed', reason,
      ...(confirmation ? { origin, resolution: { reviewer: confirmation.reviewer,
        reason: confirmation.reason, citations: confirmation.citations } } : {}) });
  }
  return { version: '1.0', previousReportHash, records, sources };
}
