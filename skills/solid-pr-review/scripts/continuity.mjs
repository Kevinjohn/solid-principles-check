import { digest, isCommit, requireThat } from './scope.mjs';

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// Only the trusted caller supplies these IDs. Bind the pair to the private
// preparation without copying the external identifiers into review records.
export function reviewIdentity(repository, review) {
  if (repository === undefined && review === undefined) return undefined;
  requireThat([repository, review].every(id => typeof id === 'string' && id.length && id.length <= 512 &&
    id.trim() === id && !/[\x00-\x1f\x7f]/.test(id)), 'Supply both --repository-id and --review-id as non-empty IDs.');
  return digest(['solid-pr-review', repository, review]);
}

export function checkContinuity(current, previous) {
  if (current.reviewIdentity === undefined && previous?.reviewIdentity === undefined) return;
  for (const record of previous ? [current, previous] : [current]) {
    requireThat(hash(record.reviewIdentity) && record.reviewIdentity === current.reviewIdentity,
      'Repository or review identity differs. Use the correct previous report.');
    requireThat(record.targetPrefix === '' && isCommit(record.diff?.headCommit) && isCommit(record.diff?.baseCommit),
      'Portable history requires a full repository commit comparison.');
  }
}

export function continuityIssue(report, expected) {
  const identity = reviewIdentity(expected.repositoryId, expected.reviewId);
  const prior = expected.previousHash;
  if (identity !== undefined || report.reviewIdentity !== undefined || prior !== undefined) {
    requireThat(identity && prior !== undefined && expected.base && expected.head,
      'Portable reviews need both IDs, the expected PR commits and --expected-previous-hash (none for the first review).');
    if (identity !== report.reviewIdentity) return 'review-identity-mismatch';
  }
  if (prior === undefined) return null;
  requireThat(prior === 'none' || hash(prior), 'Supply a lowercase report digest or none for --expected-previous-hash.');
  return report.history.previousReportHash === (prior === 'none' ? null : prior) ? null : 'unexpected-previous-report';
}
