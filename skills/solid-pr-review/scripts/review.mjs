import { assessments, digest, primaryAnchor, record, requireThat, words } from './scope.mjs';

export function checkCitation(context, citation) {
  record(citation, ['file', 'line', 'text'], 'citation');
  const { file, line, text } = citation;
  words(file, 'citation path');
  requireThat(Number.isSafeInteger(line) && line > 0 && typeof text === 'string' && text.trim() &&
    [context.changedContext, context.additionalContext].some(entries =>
      entries && Object.hasOwn(entries, file) && entries[file].sourceLines.some(row =>
        row.line === line && row.text === text)), 'Citation must match a supplied source line exactly');
}

function checkCandidate(scope, group, item, candidate) {
  record(candidate, ['citations', 'harm', 'correction', 'departureId'], 'candidate');
  const { citations, harm, correction, departureId } = candidate;
  words(harm, 'practical harm');
  words(correction, 'minimal correction');
  requireThat(Array.isArray(citations) && citations.length, 'A candidate needs citations');
  for (const citation of citations) checkCitation(scope.context, citation);
  const { file, line } = citations[0];
  const anchorKind = group.files.includes(file) && primaryAnchor(scope.context.changedContext[file], line);
  requireThat(anchorKind, 'Primary citation must be a supplied change, deletion boundary, affected finding or inventory line in this group');
  const exception = scope.departures.find(d => d.ruleId === item.id && d.file === file && d.line === line);
  requireThat(exception ? departureId === exception.id : departureId === undefined,
    'Departure must match the approved assessment and location');
  const id = item.id + '-' + digest([file, line, harm]).slice(0, 16);
  return { id, ruleId: item.id, group: group.name, reviewer: group.reviewer, anchorKind, ...candidate };
}

function checkItem(scope, group, item) {
  record(item, ['id', 'status', 'reason', 'candidates', 'question'], 'assessment');
  const { status, candidates } = item;
  words(item.reason, item.id + ' reason');
  requireThat(['pass', 'fail', 'n/a', 'departure', 'unclear'].includes(status) &&
    Array.isArray(candidates) && Boolean(candidates.length) === ['fail', 'departure'].includes(status),
  'Invalid assessment status or candidate count for ' + item.id);
  if (status === 'unclear') words(item.question, 'unclear question');
  else requireThat(item.question === undefined, 'Only unclear assessments have a question');
  const checked = candidates.map(candidate => checkCandidate(scope, group, item, candidate));
  if (checked.length) {
    const allCovered = checked.every(candidate => candidate.departureId !== undefined);
    requireThat(allCovered === (status === 'departure'), 'Incorrect departure status');
  }
  return checked;
}

function checkGroup(scope, group, expected) {
  record(group, ['name', 'files', 'reviewer', 'items'], 'review group');
  requireThat(group.name === expected.name && digest(group.files) === digest(expected.files),
    'Missing or changed group scope');
  words(group.reviewer, 'reviewer identity');
  requireThat(Array.isArray(group.items) &&
    digest(group.items.map(item => item.id).sort()) === digest([...assessments].sort()),
  'Each group needs all twelve assessments exactly once');
  return group.items.flatMap(item => checkItem(scope, group, item));
}

export function checkReview(scope, review) {
  record(review, ['generation', 'groups'], 'review');
  requireThat(review.generation === scope.generation, 'Stale review generation');
  requireThat(Array.isArray(review.groups) && review.groups.length === scope.groups.length, 'Missing or extra review group');
  const candidates = review.groups.flatMap((group, i) => checkGroup(scope, group, scope.groups[i]));
  requireThat(new Set(candidates.map(candidate => candidate.id)).size === candidates.length, 'Duplicate candidate');
  const referenced = new Set(candidates.map(candidate => candidate.departureId));
  const unused = scope.departures.filter(entry => !referenced.has(entry.id));
  requireThat(!unused.length, 'Unused advisory departures: ' + unused.map(entry => entry.id).join(', ') +
    '. Check the scope and start a fresh run with applicable approvals only.');
  const decisions = candidates.map(candidate => ({ id: candidate.id, candidate, verifier: '', verdict: '', note: '' }));
  return { candidates, queue: { generation: scope.generation, reviewHash: digest(review), decisions } };
}

const identity = name => name.trim().normalize('NFKC').toLowerCase();

export function verifyDecisions({ queue, candidates }, verification, groups) {
  record(verification, ['generation', 'reviewHash', 'decisions'], 'verification');
  requireThat(verification.generation === queue.generation && verification.reviewHash === queue.reviewHash,
    'Stale verification, review changed');
  const decisions = verification.decisions;
  requireThat(Array.isArray(decisions) && decisions.length === candidates.length,
    'Each candidate needs one independent decision');
  const reviewers = new Set(groups.map(group => identity(group.reviewer)));
  return candidates.map((candidate, index) => {
    const decision = decisions[index];
    record(decision, ['id', 'candidate', 'verifier', 'verdict', 'note'], 'decision');
    requireThat(digest(decision.candidate) === digest(candidate), 'Verification evidence was changed');
    words(decision.verifier, 'verifier identity');
    words(decision.note, 'verification evidence note');
    requireThat(!reviewers.has(identity(decision.verifier)), 'Verifier must be independent of reviewers');
    requireThat(decision.id === candidate.id && ['verified', 'disproved', 'pending'].includes(decision.verdict),
      'Invalid decision or missing candidate');
    return { ...candidate, verifier: decision.verifier, verdict: decision.verdict, note: decision.note };
  });
}
