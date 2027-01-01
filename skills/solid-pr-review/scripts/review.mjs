import { assessments, digest, primaryAnchor, record, requireThat, words } from './scope.mjs';

function matchCitation(maps, citation, label) {
  record(citation, ['file', 'line', 'text'], label);
  const { file, line, text } = citation;
  words(file, label + ' path');
  const hint = label + ' — Citation must match a supplied source line exactly. ';
  requireThat(Number.isSafeInteger(line) && line > 0 && typeof text === 'string' && text.trim(),
    hint + 'Supply a positive line number and nonblank text.');
  const entries = maps.filter(map => map && Object.hasOwn(map, file)).map(map => map[file]);
  requireThat(entries.length, hint + (maps.length === 1 ? 'Choose a changedContext path.' : 'Use a supplied file path.'));
  const rows = entries.flatMap(entry => entry.sourceLines.filter(row => row.line === line));
  requireThat(rows.length, hint + 'Line ' + line + ' is outside the supplied lines for that file.');
  requireThat(rows.some(row => row.text === text), hint + 'Copy line ' + line + ' including indentation, without markers.');
}

export function checkPrimaryCitation(context, citation, label = 'Primary citation') {
  matchCitation([context.changedContext], citation, label);
}

export function checkCitation(context, citation, label = 'Supporting citation') {
  matchCitation([context.changedContext, context.additionalContext, context.deletedContext], citation, label);
}

function checkCandidate(scope, group, ruleId, candidate, index) {
  const kind = ruleId ?? 'correctness';
  const label = kind + ' candidates[' + index + ']';
  record(candidate, ['citations', 'harm', 'correction', 'departureId'], 'candidate');
  const { citations, harm, correction, departureId } = candidate;
  words(harm, 'practical harm');
  words(correction, 'minimal correction');
  requireThat(Array.isArray(citations) && citations.length, 'A candidate needs citations');
  checkPrimaryCitation(scope.context, citations[0], label + '.citations[0]');
  citations.slice(1).forEach((citation, i) => checkCitation(scope.context, citation, label + '.citations[' + (i + 1) + ']'));
  const { file, line } = citations[0];
  const anchorKind = group.files.includes(file) && primaryAnchor(scope.context.changedContext[file], line);
  requireThat(anchorKind, label + ' — Primary citation must be a supplied change, deletion boundary, affected finding or inventory line in this group');
  const exception = scope.departures.find(d => d.ruleId === ruleId && d.file === file && d.line === line);
  requireThat(exception ? departureId === exception.id : departureId === undefined,
    'Departure must match the approved assessment and location');
  const id = kind + '-' + digest([file, line, harm]).slice(0, 16);
  return { id, ruleId, group: group.name, reviewer: group.reviewer, anchorKind, ...candidate };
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
  const checked = candidates.map((candidate, index) => checkCandidate(scope, group, item.id, candidate, index));
  if (checked.length) {
    const allCovered = checked.every(candidate => candidate.departureId !== undefined);
    requireThat(allCovered === (status === 'departure'), 'Incorrect departure status');
  }
  return checked;
}

function checkFilesRead(scope, group) {
  requireThat(Array.isArray(group.filesRead) && group.filesRead.every(file => typeof file === 'string' && file.trim()),
    'filesRead must list supplied file paths');
  const unique = new Set(group.filesRead);
  requireThat(unique.size === group.filesRead.length, 'Duplicate entry in filesRead');
  const allowed = [scope.context.changedContext, scope.context.additionalContext, scope.context.deletedContext];
  const hint = 'filesRead must cover every assigned group file and cited supporting file. ';
  const missing = group.files.findIndex(file => !unique.has(file));
  requireThat(missing < 0, hint + 'Add the path from files[' + missing + '].');
  function checkCitations(label, candidates) {
    candidates.forEach((candidate, i) => {
      const index = candidate.citations.findIndex(c => !unique.has(c.file));
      requireThat(index < 0, hint + 'Add the path from ' + label + '[' + i + '].citations[' + index + '].');
    });
  }
  for (const item of group.items) checkCitations(item.id + ' candidates', item.candidates);
  if (group.correctness) checkCitations('correctness', group.correctness);
  const unknown = group.filesRead.findIndex(file => !allowed.some(entries => entries && Object.hasOwn(entries, file)));
  requireThat(unknown < 0, hint + 'Check the supplied path at filesRead[' + unknown + '].');
}

function checkGroup(scope, group, expected) {
  record(group, ['name', 'files', 'reviewer', 'filesRead', 'items', 'correctness'], 'review group');
  requireThat(group.name === expected.name && digest(group.files) === digest(expected.files),
    'Missing or changed group scope');
  words(group.reviewer, 'reviewer identity');
  requireThat(Array.isArray(group.items) &&
    digest(group.items.map(item => item.id).sort()) === digest([...assessments].sort()),
  'Each group needs all twelve assessments exactly once');
  const candidates = group.items.flatMap(item => checkItem(scope, group, item));
  const { correctness = [] } = group;
  requireThat(Array.isArray(correctness), 'Expected an array of correctness candidates');
  correctness.forEach((candidate, i) => candidates.push(checkCandidate(scope, group, null, candidate, i)));
  checkFilesRead(scope, group);
  return candidates;
}

// Withhold Pass 1's proposed correction, reviewer identity, and group label from Pass 2
// so independent verifiers inspect the code before evaluating the claim.
export function verifyCandidate(candidate) {
  const { id, ruleId, anchorKind, citations, harm, departureId } = candidate;
  return { id, ruleId, anchorKind, citations, harm, ...(departureId !== undefined ? { departureId } : {}) };
}

export function checkReview(scope, review) {
  record(review, ['generation', 'groups'], 'review');
  requireThat(review.generation === scope.generation, 'Stale review generation. Resume with the original checker or start a fresh review.');
  requireThat(Array.isArray(review.groups) && review.groups.length === scope.groups.length, 'Missing or extra review group');
  const candidates = review.groups.flatMap((group, i) => {
    try {
      return checkGroup(scope, group, scope.groups[i]);
    } catch (error) {
      throw new Error('review.json groups[' + i + '] — ' + error.message);
    }
  });
  requireThat(new Set(candidates.map(candidate => candidate.id)).size === candidates.length, 'Duplicate candidate');
  const referenced = new Set(candidates.map(candidate => candidate.departureId));
  const unused = scope.departures.filter(entry => !referenced.has(entry.id));
  requireThat(!unused.length, 'Unused advisory departures: ' + unused.map(entry => entry.id).join(', ') +
    '. Check the scope and start a fresh run with applicable approvals only.');
  const decisions = candidates.map(candidate => ({
    id: candidate.id,
    candidate: verifyCandidate(candidate),
    verifier: '',
    observed: '',
    verdict: '',
    note: '',
  }));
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
    record(decision, ['id', 'candidate', 'verifier', 'observed', 'verdict', 'note'], 'decision');
    requireThat(digest(decision.candidate) === digest(verifyCandidate(candidate)), 'Verification evidence was changed');
    words(decision.verifier, 'verifier identity');
    words(decision.observed, 'observed code behavior');
    requireThat(!/[\r\n]/.test(decision.observed), 'Observed code behavior must be a single line');
    words(decision.note, 'verification evidence note');
    requireThat(!reviewers.has(identity(decision.verifier)), 'Verifier must be independent of reviewers');
    requireThat(decision.id === candidate.id && ['verified', 'disproved', 'pending'].includes(decision.verdict),
      'Invalid decision or missing candidate');
    return { ...candidate, verifier: decision.verifier, observed: decision.observed, verdict: decision.verdict, note: decision.note };
  });
}
