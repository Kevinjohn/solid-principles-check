import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getGitRoot, runGit, verifyCommitRef } from '../src/core/git.mjs';
import { comparisonDetails, limitsCoverage } from '../skills/solid-pr-review/scripts/diagnostics.mjs';
import { run } from '../skills/solid-pr-review/scripts/report.mjs';
import { digest, isCommit, requireThat } from '../skills/solid-pr-review/scripts/scope.mjs';

// Reuse the launcher's validation. A detached summary cannot establish that
// the assessments, approved departures and independent decisions are complete.
function completedReview(path) {
  requireThat(path, 'Supply --review <run/result/findings.json>.');
  const directory = dirname(dirname(resolve(path)));
  const file = name => join(directory, name);
  requireThat(resolve(path) === file('result/findings.json'), 'Expected the launcher result/findings.json.');
  const read = name => JSON.parse(readFileSync(file(name), 'utf8'));
  const session = read('session.json');
  const args = ['build', file('bundle.json'), session.pin, directory];
  if (session.departures) args.push(file('departures.json'));
  if (session.previousReportHash) {
    requireThat(digest(read('previous.json')) === session.previousReportHash, 'Previous report changed.');
    args.push('--previous', file('previous.json'));
  }
  const report = run(args, { validateOnly: true, requireResolutions: Boolean(session.previousReportHash) });
  requireThat(report.generation === session.generation, 'Review inputs changed.');
  return report;
}

function revisionIssue(report, target) {
  const root = getGitRoot(target);
  const { diff } = report;
  if (!root) return 'not-a-git-repo';
  if (report.projectId !== digest(root)) return 'checkout-mismatch';
  if (report.targetPrefix !== '') return 'narrower-target';
  if (!isCommit(diff?.headCommit) || !isCommit(diff?.baseCommit) ||
      !['direct', 'merge-base'].includes(diff.comparison)) return 'non-branch-review';
  const head = verifyCommitRef(root, 'HEAD');
  if (head !== diff.headCommit) return 'head-moved';
  const base = verifyCommitRef(root, diff.baseRef);
  const effectiveBase = diff.comparison === 'merge-base'
    ? runGit(root, ['merge-base', base, head]).trim() : base;
  return effectiveBase === diff.baseCommit ? null : 'base-changed';
}

export function readiness(report, currentRevision) {
  const { mechanical, findings, summary, omissions } = report;
  const coverageComplete = mechanical.analysisStatus === 'complete' &&
    report.mode !== 'skip-no-source' && !omissions.some(limitsCoverage);
  const verifiedViolations = findings.filter(f => f.verdict === 'verified' && f.departureId === undefined).length;
  const pending = summary.pending + summary.carriedPending;
  const reasons = [];
  if (!currentRevision) reasons.push('stale-or-out-of-scope');
  if (!coverageComplete) reasons.push('incomplete-coverage');
  if (mechanical.shouldFail || mechanical.exitCode === 1) reasons.push('mechanical-threshold');
  if (verifiedViolations) reasons.push('verified-violations');
  if (summary.carriedVerified) reasons.push('unassessed-violations');
  if (pending) reasons.push('pending');
  if (summary.unclear) reasons.push('unclear');
  const ready = reasons.length === 0;
  return {
    gate: 'solid', status: ready ? 'ready' : 'blocked', ready, exitCode: ready ? 0 : 1, reasons,
    reviewedHead: report.diff?.headCommit ?? null, currentRevision, reviewComplete: true, coverageComplete,
    verifiedViolations, carriedVerified: summary.carriedVerified, pending, unclear: summary.unclear,
    approvedDepartures: report.departures.length,
  };
}

export function gate(path, target) {
  try {
    const report = completedReview(path);
    const issue = revisionIssue(report, target);
    return { ...readiness(report, !issue), revisionIssue: issue,
      ...comparisonDetails(report.diff, report.mode),
      previousReportSupplied: Boolean(report.history.previousReportHash) };
  } catch (error) {
    // Keep private source and reviewer input out of the machine-readable output.
    process.stderr.write((error instanceof SyntaxError ? 'Invalid review JSON.' : error.message) + '\n');
    return { gate: 'solid', status: 'error', ready: false, exitCode: 2, reasons: ['invalid-review-or-revision'] };
  }
}
