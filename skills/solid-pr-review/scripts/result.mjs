import { digest, mechanical } from './scope.mjs';
import { limitsCoverage, comparisonWarnings } from './diagnostics.mjs';
import { reconcile } from './history.mjs';

function observations(bundle) {
  const { findings, suppressed, resolved, disabledRuleIds, reviewPolicy, analysisStatus,
    shouldFail, exitCode, summary, policyImpacts, failOn, expiredDepartures } = bundle;
  const checks = mechanical.map(id => {
    const count = list => list.filter(entry => entry.ruleId === id).length;
    const active = count(findings);
    const departures = count(suppressed);
    const status = disabledRuleIds.includes(id) ? 'disabled'
      : active ? 'reported' : departures ? 'departure'
      : id === 'SOLID-D02' && !reviewPolicy.hasLayerPolicy ? 'n/a'
      : analysisStatus === 'complete' ? 'no reported delta or finding' : analysisStatus;
    return { id, status, active, departures, resolved: count(resolved) };
  });
  return { checks, analysisStatus, shouldFail, exitCode, failOn, summary, findings, suppressed, resolved,
    policyImpacts, expiredDepartures, reviewPolicy };
}

export function limits({ bundle, context }) {
  const omissions = [...bundle.coverage.omissions, ...context.omittedFiles];
  for (const file of bundle.coverage.unsupportedCodeFiles) omissions.push({ file, reason: 'unsupported language' });
  for (const file of Object.keys(context.changedContext).sort()) {
    const entry = context.changedContext[file];
    const { omittedLines, omittedRanges, omittedRangeCount, omittedChangeRanges, omittedDeletionRanges = 0, structuralOmissions } = entry;
    if (omittedLines || omittedChangeRanges || omittedDeletionRanges || Object.keys(structuralOmissions).length) {
      omissions.push({ file, reason: 'bounded excerpt', omittedLines, omittedRanges,
        omittedRangeCount, omittedChangeRanges, omittedDeletionRanges, structuralOmissions });
    }
  }
  if (context.omittedContextFiles) omissions.push({ reason: 'additional paths omitted', count: context.omittedContextFiles });
  if (context.omittedSupportingFiles) omissions.push({ reason: 'supporting context omitted', count: context.omittedSupportingFiles });
  return omissions;
}

function carriedPending(report) {
  return report.history.records.filter(entry =>
    entry.state === 'unassessed' && entry.verdict === 'pending' && !entry.previouslyVerified);
}

function carriedVerified(report) {
  return report.history.records.filter(entry =>
    entry.state === 'unassessed' && (entry.verdict === 'verified' || entry.previouslyVerified));
}

export function assemble(scope, review, reviewHash, allDecisions, options = {}) {
  const decisions = allDecisions.filter(item => item.ruleId !== null);
  const correctness = allDecisions.filter(item => item.ruleId === null && item.verdict === 'verified');
  const { bundle, context, checkerCommit, generation, departures } = scope;
  const questions = review.groups.flatMap(group => group.items.filter(item => item.status === 'unclear')
    .map(({ id, question, reason }) => ({ group: group.name, id, question, reason })));
  const count = value => decisions.filter(item => item.verdict === value).length;
  const summary = { verified: count('verified'), disproved: count('disproved'), pending: count('pending'),
    unclear: questions.length, groups: review.groups.length, assessments: review.groups.reduce((n, group) => n + group.items.length, 0) };
  const omissions = limits(scope);
  const mode = context.recommendedReviewMode;
  const evidenceMode = context.evidenceMode ?? 'bounded';
  const report = {
    schemaVersion: '1.0', reportType: 'external-review', checkerCommit, generation, reviewHash,
    ...(bundle.reviewIdentity !== undefined && { reviewIdentity: bundle.reviewIdentity }),
    projectId: bundle.repoRoot ? digest(bundle.repoRoot) : null,
    mode, evidenceMode, status: mode, summary, diff: bundle.diff, snapshotId: context.snapshotId, targetPrefix: bundle.targetPrefix,
    mechanical: observations(bundle), coverage: bundle.coverage, omissions, departures,
    groups: review.groups.map(({ correctness, ...group }) => group),
    ...(correctness.length && { correctness }),
    supportingRanges: Object.fromEntries(Object.entries(context.additionalContext ?? {}).map(([file, value]) => [file, value.ranges])),
    findings: decisions.filter(item => item.verdict !== 'disproved'),
    dismissed: decisions.filter(item => item.verdict === 'disproved'), questions,
  };
  report.history = reconcile(report, scope, options, omissions);
  const openCarriedPending = carriedPending(report).length;
  const openCarriedVerified = carriedVerified(report).length;
  report.summary.carriedPending = openCarriedPending;
  report.summary.carriedVerified = openCarriedVerified;
  if (review.groups.length > 0) {
    const limitingOmissions = omissions.filter(limitsCoverage);
    const cleanComplete = bundle.analysisStatus === 'complete' && !limitingOmissions.length &&
      !summary.pending && !summary.unclear && !openCarriedPending && !openCarriedVerified;
    report.status = cleanComplete
      ? (evidenceMode === 'full-local' ? 'reviewed complete local snapshot' : 'reviewed supplied excerpts')
      : 'reviewed with limits';
  }
  return report;
}

// Treat repository paths, reviewer notes and source as literal text in Markdown.
const literal = value => String(value)
  .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
  .replace(/[\\&*<>[\]_`|~]/g, '\\$&')
  .replace(/^( {0,3})([#=+\-]|\d{1,9}[.)](?=\s))/, (_, spaces, marker) =>
    spaces + marker.slice(0, -1) + '\\' + marker.at(-1));

const cell = value => literal(value);

export function codeSpan(value) {
  const clean = String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ');
  const runs = clean.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(1, ...runs.map(run => run.length)) + (runs.length ? 1 : 0));
  const padded = clean.startsWith('`') || clean.endsWith('`') || clean.startsWith(' ') || clean.endsWith(' ')
    ? ` ${clean} ` : clean;
  return `${fence}${padded}${fence}`;
}

function reconciledStatus(group, item, allDecisions) {
  if (!['fail', 'departure'].includes(item.status)) return item.status;
  const related = allDecisions.filter(d => d.group === group.name && d.ruleId === item.id);
  if (!related.length) return item.status;
  const verified = related.filter(d => d.verdict === 'verified');
  const pending = related.filter(d => d.verdict === 'pending');
  const disproved = related.filter(d => d.verdict === 'disproved');
  const parts = [
    verified.length ? `${verified.length} verified` : null,
    pending.length ? `${pending.length} pending` : null,
    disproved.length ? `${disproved.length} disproved` : null,
  ].filter(Boolean).join(', ');
  if (verified.length > 0) {
    const surviving = [...verified, ...pending];
    const allDepartures = surviving.every(d => d.departureId !== undefined);
    return `${allDepartures ? 'departure' : 'fail'} (${parts})`;
  }
  if (pending.length > 0) return `pending (${parts})`;
  return 'pass (disproved in verification)';
}

export function unclear(report) {
  const lines = ['# Questions for follow-up', '', 'Generation ' + codeSpan(report.generation), ''];
  for (const item of report.questions) {
    lines.push('- ' + item.id + ' (' + codeSpan(item.group) + ') ' + literal(item.question) + ' ' + literal(item.reason));
  }
  for (const item of report.findings.filter(f => f.verdict === 'pending')) {
    lines.push('- ' + item.id + ' ' + literal(item.note));
  }
  const pending = carriedPending(report);
  for (const entry of pending) {
    lines.push('- Carried pending ' + codeSpan(entry.key) + ' ' + codeSpan(`${entry.file}:${entry.line}`) + ' ' + literal(entry.harm));
  }
  const verified = carriedVerified(report);
  for (const entry of verified) {
    lines.push('- Carried verified ' + codeSpan(entry.key) + ' ' + codeSpan(`${entry.file}:${entry.line}`) + ' ' + literal(entry.harm));
  }
  if (!report.questions.length && !report.summary.pending && !pending.length && !verified.length) {
    lines.push('No open questions recorded.');
  }
  return lines.join('\n') + '\n';
}

function renderCandidate(item) {
  const label = item.departureId ? ' (departure ' + item.departureId + ')' : '';
  const anchor = item.anchorKind === 'deletion' ? ' / deletion boundary'
    : item.anchorKind === 'affected' ? ' / affected source' : '';
  const lines = ['### ' + item.id + ' / ' + item.verdict + label + anchor, '',
    literal(item.harm), '', 'Suggested correction: ' + literal(item.correction), '',
    ...item.citations.map(row => '- ' + codeSpan(`${row.file}:${row.line}`) + ' ' + codeSpan(row.text)), ''];
  if (item.observed) lines.push('Observed by ' + literal(item.verifier) + ': ' + literal(item.observed), '');
  lines.push('Verification by ' + literal(item.verifier) + ': ' + literal(item.note), '');
  return lines;
}

function nextAction(report, open, limiting) {
  const actions = [];
  if (report.mode === 'skip-unsupported') actions.push('Use a language-specific review for the unsupported changes.');
  if (report.mode === 'skip-no-source') actions.push('No surviving source was available for assessment. Check the scope and deleted files.');
  if (report.mechanical.shouldFail) actions.push('Address the mechanical threshold breach detailed below.');
  if (open.length) {
    const [first] = open;
    const [citation] = first.citations;
    const prefix = open.length > 1 ? 'First of ' + open.length + ' verified open findings — ' : '';
    actions.push(prefix + '**' + first.ruleId + '** at ' + codeSpan(citation.file + ':' + citation.line) +
      ' — ' + literal(first.harm) + ' ' + literal(first.correction));
  }
  if (report.summary.carriedVerified) actions.push('Address ' + report.summary.carriedVerified + ' carried verified finding' + (report.summary.carriedVerified === 1 ? '' : 's') + '.');
  if (report.summary.pending || report.summary.unclear || report.summary.carriedPending) {
    actions.push('Resolve the pending or unclear questions.');
  }
  if (limiting || report.mechanical.analysisStatus !== 'complete') actions.push('Check the [coverage limits](#coverage).');
  if (actions.length) return actions.join(' ');
  if (report.diff?.headCommit && report.targetPrefix === '') return 'Check branch readiness separately with the gate.';
  return 'Confirm the reviewed scope before applying these conclusions.';
}

function outcomeLines(report, limiting) {
  const { summary, mechanical, diff } = report;
  const open = report.findings.filter(item => item.verdict === 'verified' && item.departureId === undefined);
  const active = mechanical.findings.length;
  const scope = diff?.headCommit ? 'Base ' + codeSpan(diff.baseCommit) + ' → head ' + codeSpan(diff.headCommit)
    : diff ? 'Working tree' : 'Inventory';
  const counts = [open.length + ' verified open', (summary.verified - open.length) + ' approved',
    summary.pending + ' pending', summary.unclear + ' unclear', summary.disproved + ' disproved'];
  if (summary.carriedVerified || summary.carriedPending) {
    counts.push('carried open: ' + summary.carriedVerified + ' verified, ' + summary.carriedPending + ' pending');
  }
  return [
    '## Outcome', '',
    scope + ' · ' + codeSpan(report.targetPrefix || '.') + ' · ' + report.mode, '',
    '- **Mechanical** ' + active + ' active, ' + mechanical.analysisStatus + ', exit ' + mechanical.exitCode +
      '. Threshold ' + codeSpan(mechanical.failOn) + (mechanical.shouldFail ? ' breached.' : ' untriggered.') +
      (mechanical.analysisStatus === 'complete' ? '' : ' This is the observed threshold result with incomplete analysis.'),
    '- **Advisory** ' + counts.join(', ') + '. [Follow-up questions](unclear.md)',
    ...(report.correctness ? ['- **Confirmed non-SOLID correctness findings** ' + report.correctness.length] : []),
    '- **Coverage** ' + limiting + (limiting === 1 ? ' limiting omission record. ' : ' limiting omission records. ') +
      (report.evidenceMode === 'full-local' && report.groups.length
        ? 'Full snapshot-consistent local source was supplied for assigned files.'
        : 'Evidence mode is ' + codeSpan(report.evidenceMode) + '.'), '',
    nextAction(report, open, limiting), '',
  ];
}

export function markdown(report) {
  const { summary, mechanical: result } = report;
  const allDecisions = [...report.findings, ...report.dismissed];
  const limiting = report.omissions.filter(limitsCoverage);
  const lines = ['# SOLID advisory review', '',
    ...comparisonWarnings(report.diff, report.mode).flatMap(code => [code === 'empty-commit-range'
      ? 'Warning — effective base and head are identical. Check the requested range and comparison operator.'
      : 'Warning — no production source selected for working-tree review. Use a branch comparison to review committed work.', '']),
    ...outcomeLines(report, limiting.length),
    report.status + '. Checker ' + codeSpan(report.checkerCommit) + '. Generation ' + codeSpan(report.generation) + '.', '',
    '## Mechanical result', '', result.analysisStatus + ', exit ' + result.exitCode + '. Advisory decisions cannot change this result.', '',
    '| Check | Status | Active | Departures | Resolved |', '|---|---|---:|---:|---:|',
    ...result.checks.map(c => '| ' + [c.id, c.status, c.active, c.departures, c.resolved].join(' | ') + ' |'), '',
    ...result.findings.map(item => '- ' + item.ruleId + ' ' + codeSpan(`${item.file}:${item.line}`) + ' ' + literal(item.message)),
    '', '## Advisory decisions', '', ...report.findings.flatMap(renderCandidate), ...report.dismissed.flatMap(renderCandidate)];
  if (!report.findings.length && !report.dismissed.length) lines.push('No candidates recorded.', '');
  if (report.correctness?.length) {
    lines.push('## Confirmed non-SOLID correctness findings', '', ...report.correctness.flatMap(renderCandidate));
  }
  for (const group of report.groups) {
    lines.push('## ' + codeSpan(group.name) + ' / ' + literal(group.reviewer), '',
      'Assigned files: ' + group.files.map(codeSpan).join(', '), '');
    if (Array.isArray(group.filesRead) && group.filesRead.length) {
      lines.push('Files read: ' + group.filesRead.map(codeSpan).join(', '), '');
    }
    lines.push('| Assessment | Pass 1 | Final | Reason |', '|---|---|---|---|');
    for (const item of group.items) {
      lines.push('| ' + [item.id, item.status, reconciledStatus(group, item, allDecisions), cell(item.reason)].join(' | ') + ' |');
    }
    lines.push('');
  }
  const count = state => report.history.records.filter(entry => entry.state === state).length;
  lines.push('## Review history', '',
    report.history.previousReportHash === null ? 'No earlier report supplied.' :
    `${count('new')} new, ${count('persisting')} persisting, ${count('resolved')} resolved, ${count('dismissed')} dismissed. ` +
    `Unassessed from earlier reviews: ${summary.carriedVerified} verified, ${summary.carriedPending} pending.`, '');
  for (const entry of report.history.records) {
    lines.push('- ' + entry.state + ' ' + entry.ruleId + ' ' + codeSpan(`${entry.file}:${entry.line}`) +
      ' (' + codeSpan(entry.key) + ') ' + literal(entry.reason));
    if (entry.resolution) {
      lines.push('  Reviewed by ' + literal(entry.resolution.reviewer) + '.');
      for (const citation of entry.resolution.citations) {
        lines.push('  - ' + codeSpan(`${citation.file}:${citation.line}`) + ' ' + codeSpan(citation.text));
      }
    }
  }
  if (!report.history.records.length) lines.push('No open advisory findings or new resolutions.');
  lines.push('');
  const informational = report.omissions.filter(item => !limitsCoverage(item));
  lines.push('## Coverage', '', report.omissions.length + ' omissions or limits (' + limiting.length +
    ' limiting, ' + informational.length + ' informational). See [full records](findings.json).', '');
  for (const omission of limiting) {
    const filePart = omission.file ? codeSpan(omission.file) : null;
    const ignoredHint = omission.excludedByIgnorePolicy
      ? 'excluded by ignore policy: ' + codeSpan(omission.excludedByIgnorePolicy) : null;
    const count = Number.isSafeInteger(omission.count) ? ' (' + omission.count + (omission.count === 1 ? ' file)' : ' files)') : '';
    const parts = [omission.side, filePart, omission.reason ? literal(omission.reason) + count : null,
      omission.specifier ? codeSpan(omission.specifier) : null, ignoredHint].filter(Boolean);
    lines.push('- ' + parts.join(' / '));
  }
  if (informational.length) {
    const grouped = new Map();
    for (const omission of informational) {
      const key = `${omission.side ?? 'review'} / ${omission.reason ?? 'excluded'}`;
      grouped.set(key, (grouped.get(key) ?? 0) + 1);
    }
    for (const [label, count] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`- ${label} (${count} ${count === 1 ? 'entry' : 'entries'}; see findings.json)`);
    }
  }
  return lines.join('\n') + '\n';
}
