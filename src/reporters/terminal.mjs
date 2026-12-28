function useColor(options) {
  if (typeof options.color === 'boolean') return options.color;
  return Boolean(process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb');
}

function paint(code, text, enabled) {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function formatLocation(finding) {
  return finding.endLine && finding.endLine !== finding.line
    ? `${finding.file}:${finding.line}-${finding.endLine}`
    : `${finding.file}:${finding.line}`;
}

function tierBadge(finding, color) {
  const base =
    finding.tier === 'law'
      ? paint('1;31', '[LAW]', color)
      : finding.tier === 'rule'
        ? paint('1;33', '[RULE]', color)
        : paint('1;36', '[SIGNAL]', color);

  if (finding.source !== 'llm') return base;
  const tag = finding.verdict === 'verified' ? '[LLM:verified]' : '[LLM:low]';
  return `${base} ${paint('1;35', tag, color)}`;
}

function formatLlmLine(llmReview, color) {
  if (!llmReview) return null;
  const label = llmReview.model ? `${llmReview.provider}/${llmReview.model}` : llmReview.provider;
  if (llmReview.skipped) {
    return paint('2', `LLM review (${label}): skipped (${llmReview.reason ?? 'clean'}) — $0`, color);
  }
  const shardPart = llmReview.shards > 1 ? `, ${llmReview.shards} shards` : '';
  const truncCount = llmReview.truncatedFiles?.length ?? 0;
  const truncPart = truncCount > 0 ? ` [warning: ${truncCount} file(s) omitted due to context budget]` : '';
  const failedShardCount = llmReview.failedShards?.length ?? 0;
  const incompletePart = llmReview.incomplete || failedShardCount > 0 ? ` [incomplete review${failedShardCount ? `: ${failedShardCount} shard(s) failed` : ''}]` : '';
  return paint(
    '35',
    `LLM review (${label}): ${llmReview.passes} pass(es)${shardPart}, ${llmReview.verifiedCount} verified, ${llmReview.disprovedCount} disproved${truncPart}${incompletePart}`,
    color,
  );
}

function appendResolvedSection(lines, resolved, color) {
  if (!Array.isArray(resolved) || resolved.length === 0) return;
  lines.push('');
  lines.push(paint('1;32', `Resolved in this PR (${resolved.length}):`, color));
  for (const r of resolved) {
    const loc = paint('2', `${r.file}:${r.line}`, color);
    lines.push(`  ${paint('32', '✓', color)} ${r.ruleId} (${r.principle}) ${loc} — ${r.message}`);
  }
}

export function formatTerminalReport(result, options = {}) {
  const color = useColor(options);
  const lines = [];
  const { summary } = result;
  const timing = typeof result.durationMs === 'number' ? ` in ${result.durationMs}ms` : '';
  const scopeDesc =
    result.mode === 'diff'
      ? `diff ${result.diff?.baseRef ?? 'HEAD'}..${result.diff?.headRef ?? 'WORKTREE'}${result.targetPrefix ? ` within ${result.targetPrefix}` : ''} (${result.changedFiles.length} changed file(s)${timing})`
      : `full scan${result.targetPrefix ? ` within ${result.targetPrefix}` : ''} (${result.analyzedFiles ?? result.discoveredFiles ?? 0} analyzed file(s)${timing})`;

  const resolvedSuffix = summary.resolved > 0 ? `, ${summary.resolved} resolved` : '';
  lines.push(`${paint('1', 'solid-principles-check', color)} — ${scopeDesc}`);
  lines.push(
    `Summary: ${summary.laws} law(s), ${summary.rules} rule(s), ${summary.signals} signal(s), ${summary.suppressed} departure(s)${resolvedSuffix} | fail-on: ${result.failOn}`,
  );
  lines.push(`Threshold: ${result.shouldFail ? 'breached' : 'within policy'} | analysis: ${result.analysisStatus ?? 'unknown'} | exit: ${result.exitCode ?? (result.shouldFail ? 1 : 0)}`);

  const llmLine = formatLlmLine(result.llmReview, color);
  if (llmLine) lines.push(llmLine);

  if (result.filters) {
    const f = result.filters;
    const parts = [];
    if (f.tiers) parts.push(`tier=${f.tiers.join(',')}`);
    if (f.principles) parts.push(`principle=${f.principles.join(',')}`);
    if (f.top !== null) parts.push(`top=${f.top}`);
    lines.push(
      paint('2', `Filter active (${parts.join(' ')}): showing ${f.shownCount} of ${f.totalMatching} matching (${f.unfilteredTotal} total). ${f.hiddenBlockers ?? 0} blocking finding(s) hidden.`, color),
    );
  }

  if (result.analysisStatus && result.analysisStatus !== 'complete') {
    lines.push(`Analysis status: ${result.analysisStatus}; exit ${result.exitCode ?? 2}. Coverage is incomplete or unsupported.`);
    for (const omission of result.coverage?.omissions ?? []) {
      lines.push(`  Coverage omission: ${omission.file ?? '(project)'} — ${omission.reason ?? 'unspecified'} (${omission.stage ?? 'analysis'})`);
    }
    for (const file of result.coverage?.unsupportedCodeFiles ?? []) lines.push(`  Unsupported code: ${file}`);
  }

  if (result.findings.length === 0) {
    lines.push(result.filters
      ? 'No findings match the active display filters.'
      : paint('32', 'No active SOLID findings detected in scope.', color));
  } else {
    lines.push('');
    for (const f of result.findings) {
      const badge = tierBadge(f, color);
      const loc = paint('2', formatLocation(f), color);
      lines.push(`${badge} ${paint('1', f.ruleId, color)} (${f.principle}) ${loc}`);
      lines.push(`  ${f.message}`);
      if (f.minimalRefactor) {
        lines.push(`  ${paint('2', `Suggestion: ${f.minimalRefactor}`, color)}`);
      }
    }
  }

  appendResolvedSection(lines, result.resolved, color);

  if (result.suppressed.length > 0) {
    lines.push('');
    lines.push(`Suppressed by departures (${result.suppressed.length}):`);
    for (const s of result.suppressed) {
      lines.push(`  - ${s.ruleId} ${formatLocation(s)} — ${s.departure?.reason ?? 'documented departure'}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
