import { requestedRange } from './comparison.mjs';

function useColor(options) {
  if (typeof options.color === 'boolean') return options.color;
  return Boolean(process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb');
}

function paint(code, text, enabled) {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function formatLocation(finding) {
  const end = finding.endLine && finding.endLine !== finding.line ? `-${finding.endLine}` : '';
  return `${finding.file}:${finding.line}${end}`;
}

function tierBadge(finding, color) {
  const base = finding.tier === 'law'
    ? paint('1;31', '[LAW]', color)
    : finding.tier === 'rule'
      ? paint('1;33', '[RULE]', color)
      : paint('1;36', '[SIGNAL]', color);
  if (finding.source !== 'llm') return base;
  return `${base} ${paint('1;35', finding.verdict === 'verified' ? '[REVIEW:verified]' : '[REVIEW:note]', color)}`;
}

function orderedFindings(findings) {
  const rank = { law: 0, rule: 1, signal: 2 };
  return [...findings].sort((a, b) => (rank[a.tier] ?? 9) - (rank[b.tier] ?? 9) ||
    String(a.file).localeCompare(String(b.file)) || (a.line ?? 0) - (b.line ?? 0) || String(a.ruleId).localeCompare(String(b.ruleId)));
}

function appendFinding(lines, finding, color, { resolved = false } = {}) {
  const badge = resolved ? paint('1;32', '[RESOLVED]', color) : tierBadge(finding, color);
  lines.push(`${badge} ${paint('1', finding.ruleId, color)} (${finding.principle}) ${paint('2', formatLocation(finding), color)}${finding.delta === 'reactivated' ? ' [reactivated]' : ''}`);
  lines.push(`  ${resolved ? 'Previously active and no longer detected: ' : ''}${finding.message}`);
  if (finding.cause?.files?.length) lines.push(`  Triggering change (${finding.cause.kind ?? 'change'}): ${finding.cause.files.join(', ')}`);
  if (finding.previousDeparture?.reason) lines.push(`  Previous exception: ${finding.previousDeparture.reason}`);
  for (const evidence of finding.evidence ?? []) lines.push(`  Evidence: ${evidence}`);
  for (const [index, role] of (finding.metrics?.callerRoles ?? []).entries()) {
    lines.push(`  Caller role ${index + 1} (${role.callerCount ?? 0} caller(s)): ${(role.methods ?? []).join(', ')}`);
  }
  if (Number.isFinite(finding.metrics?.totalCallSites)) lines.push(`  Caller sites observed: ${finding.metrics.totalCallSites}`);
  if (finding.whyItHurts) lines.push(`  Why it matters: ${finding.whyItHurts}`);
  if (finding.minimalRefactor) lines.push(`  Suggested change: ${paint('2', finding.minimalRefactor, color)}`);
}

function appendCoverage(lines, result) {
  const coverage = result.coverage ?? {};
  const omissions = coverage.omissions ?? [];
  const unsupported = coverage.unsupportedCodeFiles ?? [];
  const nonCode = coverage.nonCodeChangedFiles ?? [];
  if (!omissions.length && !unsupported.length && !nonCode.length) return;
  lines.push('', `Coverage details (${omissions.length} omission(s), ${unsupported.length} unsupported code file(s), ${nonCode.length} non-code change(s)):`);
  for (const item of omissions) {
    const location = Number.isInteger(item.line) ? `:${item.line}` : '';
    const stage = item.stage ? ` at ${item.stage}` : '';
    const side = item.side ? ` (${item.side})` : '';
    lines.push(`  - ${item.file ?? '(project)'}${location}${side}${stage}: ${item.reason ?? 'unspecified'}`);
    for (const diagnostic of item.diagnostics ?? []) lines.push(`      Diagnostic: ${diagnostic}`);
    if (item.message) lines.push(`      ${item.message}`);
  }
  for (const file of unsupported) lines.push(`  - Unsupported code: ${file}`);
  for (const file of nonCode) lines.push(`  - Non-code change: ${file}`);
}

function appendReview(lines, llmReview, color) {
  if (!llmReview) return;
  const failed = llmReview.failedShards ?? [];
  const clipped = llmReview.truncatedFiles ?? [];
  const omissions = llmReview.omissions ?? [];
  const omitted = [...new Set([...(llmReview.omittedFiles ?? []), ...omissions.map(item => item.file)])];
  const incomplete = llmReview.incomplete || failed.length > 0 || clipped.length > 0 || omitted.length > 0;
  const status = llmReview.skipped ? `skipped (${llmReview.reason ?? 'not requested'})` : incomplete ? 'incomplete' : 'complete';
  const label = llmReview.model ? `${llmReview.provider}/${llmReview.model}` : llmReview.provider ?? 'review';
  const shardPart = llmReview.shards > 1 ? `, ${llmReview.shards} shards` : '';
  const costPart = llmReview.skipped ? ' — $0' : '';
  lines.push(paint('1', `LLM review (${label}): ${status}${costPart}`, color));
  for (const item of omissions) lines.push('  - Omitted ' + item.file + ' at ' + (item.stage ?? 'source') + ': ' + item.reason);
  if (llmReview.skipped) return;
  lines.push(`  ${llmReview.passes ?? 0} pass(es)${shardPart}, ${llmReview.verifiedCount ?? 0} verified, ${llmReview.disprovedCount ?? 0} disproved; ${failed.length} failed shard(s), ${clipped.length} clipped file(s), ${omitted.length} omitted file(s).`);
  if (clipped.length) lines.push(`  Warning: ${clipped.length} file(s) omitted due to context budget.`);
  if (failed.length) lines.push(`  Partial review: ${failed.length} shard(s) failed (${failed.map((shard) => shard?.name ?? 'unknown').join(', ')}).`);
  for (const shard of failed) lines.push(`  - Failed shard ${shard?.name ?? 'unknown'}: ${shard?.reason ?? shard?.error ?? 'review failed'}`);
  for (const file of clipped) lines.push(`  - Clipped from review context: ${file}`);
  for (const file of llmReview.omittedFiles ?? []) lines.push(`  - Omitted from review context: ${file}`);
}

function formatOutcome(result) {
  if (result.filters) return `No claim about overall cleanliness follows from the filtered view. ${result.filters.hiddenBlockers ?? 0} blocker(s) are hidden.`;
  if (result.analysisStatus === 'incomplete') return 'Analysis is incomplete; the findings shown do not establish a clean result.';
  if (result.analysisStatus === 'unsupported') return 'Changed code is unsupported or outside the analyzed language scope; no clean result is established.';
  if (result.analysisStatus && result.analysisStatus !== 'complete') return `Analysis status is ${result.analysisStatus}; no clean result is established.`;
  return 'No active SOLID findings were detected in analyzed scope.';
}

function appendPolicyImpacts(lines, impacts) {
  if (!impacts?.length) return;
  lines.push('', `Policy impacts (${impacts.length}):`);
  for (const item of impacts) lines.push(`  - ${item.ruleId} ${item.change ?? 'changed'} ${formatLocation(item)} — ${item.message ?? item.symbol ?? 'policy changed'}`);
}

function filterDescription(filters) {
  const parts = [];
  if (filters.tiers?.length) parts.push(`tier=${filters.tiers.join(',')}`);
  if (filters.principles?.length) parts.push(`principle=${filters.principles.join(',')}`);
  if (filters.top !== null && filters.top !== undefined) parts.push(`top=${filters.top}`);
  return parts.length ? ` (${parts.join(' ')})` : '';
}

export function formatTerminalReport(result, options = {}) {
  const color = useColor(options);
  const lines = [];
  const summary = result.summary ?? {};
  const timing = typeof result.durationMs === 'number' ? ` in ${result.durationMs}ms` : '';
  const scope = result.mode === 'diff'
    ? `diff ${requestedRange(result.diff)}${result.targetPrefix ? ` within ${result.targetPrefix}` : ''} (${result.changedFiles?.length ?? 0} changed file(s)${timing})`
    : `full scan${result.targetPrefix ? ` within ${result.targetPrefix}` : ''} (${result.analyzedFiles ?? result.discoveredFiles ?? 0} analyzed file(s)${timing})`;
  lines.push(`${paint('1', 'solid-principles-check', color)} — ${scope}`);
  if (result.diff) lines.push(`  Compared commits: ${result.diff.baseCommit ?? result.diff.baseRef ?? 'base'}..${result.diff.headCommit ?? result.diff.headRef ?? 'HEAD'}`);
  lines.push(`Summary: ${summary.laws ?? 0} law(s), ${summary.rules ?? 0} rule(s), ${summary.signals ?? 0} signal(s), ${summary.suppressed ?? 0} departure(s), ${summary.resolved ?? 0} resolved | fail-on: ${result.failOn ?? 'none'}`);
  const gate = result.shouldFail ? 'breached' : result.analysisStatus === 'complete' && !result.filters ? 'within policy' : 'not established';
  lines.push(`Threshold: ${gate} | analysis: ${result.analysisStatus ?? 'unknown'} | exit: ${result.exitCode ?? (result.shouldFail ? 1 : 0)}`);

  if (result.filters) lines.push(`Filter active${filterDescription(result.filters)}: showing ${result.filters.shownCount ?? result.findings?.length ?? 0} of ${result.filters.totalMatching ?? result.findings?.length ?? 0} matching, ${result.filters.hiddenBlockers ?? 0} blocking finding(s) hidden. No overall clean claim is made from this view.`);
  else if (!result.findings?.length) lines.push(formatOutcome(result));

  appendCoverage(lines, result);
  const ordered = orderedFindings(result.findings ?? []);
  if (ordered.length) {
    lines.push('');
    for (const finding of ordered) {
      appendFinding(lines, finding, color);
      lines.push('');
    }
  }
  appendPolicyImpacts(lines, result.policyImpacts);
  if (result.resolved?.length) lines.push('', `Resolved in this PR (${result.resolved.length}):`);
  for (const item of result.resolved ?? []) {
    lines.push('');
    appendFinding(lines, item, color, { resolved: true });
    if (item.baseCommit) lines.push(`  Base revision: ${item.baseCommit}`);
  }
  if (result.suppressed?.length) {
    lines.push('', `Suppressed by departures (${result.suppressed.length}):`);
    for (const item of result.suppressed) lines.push(`  - ${item.ruleId} ${formatLocation(item)} — ${item.departure?.reason ?? 'documented departure'}`);
  }
  appendReview(lines, result.llmReview, color);
  return `${lines.join('\n')}\n`;
}
