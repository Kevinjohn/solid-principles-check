import { ruleDocUrl } from '../core/explain.mjs';

export const STICKY_COMMENT_MARKER = '<!-- solid-principles-check -->';
const MAX_MARKDOWN_CHARS = 60000;

function sanitizeText(value) {
  return String(value ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replaceAll('\r\n', ' ')
    .replaceAll('\n', ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('[', '\\[')
    .replaceAll(']', '\\]')
    .replaceAll('`', '\\`')
    .replaceAll('|', '\\|');
}

function formatCodeSpan(value) {
  const safe = String(value ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '&#124;');
  const delimiter = '`'.repeat(Math.max(1, ...[...safe.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  const padding = safe.startsWith('`') || safe.endsWith('`') ? ' ' : '';
  return `${delimiter}${padding}${safe}${padding}${delimiter}`;
}

function formatRuleLink(ruleId) {
  return `[${formatCodeSpan(ruleId)}](${ruleDocUrl(ruleId)})`;
}

function formatLocation(finding) {
  return formatCodeSpan(`${finding.file}:${finding.line}`);
}

function renderFindingsTable(items) {
  const rows = [
    '| Rule | Tier | Principle | Location | Finding |',
    '| :--- | :---: | :---: | :--- | :--- |',
  ];
  for (const f of items) {
    const llmTag = f.source === 'llm' ? (f.verdict === 'verified' ? ' _(AI verified)_' : ' _(AI note)_') : '';
    rows.push(
      `| ${formatRuleLink(f.ruleId)} | ${sanitizeText(f.tier ?? 'unknown')} | **${sanitizeText(f.principle)}** | ${formatLocation(f)} | ${sanitizeText(f.message)}${llmTag} |`,
    );
  }
  return rows.join('\n');
}

function appendResolvedBlock(lines, resolved) {
  if (!Array.isArray(resolved) || resolved.length === 0) return;
  lines.push(`### Resolved SOLID Debt (${resolved.length})`);
  lines.push('');
  lines.push('Nice work — this change eliminated pre-existing SOLID findings:');
  lines.push('');
  for (const r of resolved) {
    lines.push(
      `- ${formatRuleLink(r.ruleId)} (**${sanitizeText(r.principle)}**) ${formatLocation(r)} — ${sanitizeText(r.message)}`,
    );
  }
  lines.push('');
}

function appendLlmNotices(lines, llmReview) {
  if (Array.isArray(llmReview.truncatedFiles) && llmReview.truncatedFiles.length > 0) {
    const sample = llmReview.truncatedFiles.slice(0, 5).map(formatCodeSpan).join(', ');
    const more = llmReview.truncatedFiles.length > 5 ? ', …' : '';
    lines.push(
      `> **Note:** ${llmReview.truncatedFiles.length} file(s) exceeded the Layer 2 context budget and were not sent to the LLM (${sample}${more}).`,
    );
  }
  if (Array.isArray(llmReview.failedShards) && llmReview.failedShards.length > 0) {
    const names = llmReview.failedShards
      .filter((s) => s && typeof s === 'object')
      .map((s) => formatCodeSpan(s.name ?? 'unknown'))
      .join(', ');
    lines.push(
      `> **Warning:** ${llmReview.failedShards.length} Layer 2 subsystem shard(s) failed (${names || 'unknown'}); AI review results are partial.`,
    );
  }
}

function appendDismissedSignals(lines, dismissedSignals) {
  if (!Array.isArray(dismissedSignals) || dismissedSignals.length === 0) return;
  const rows = [];
  for (const d of dismissedSignals) {
    if (!d || typeof d !== 'object') continue;
    const loc = d.file ? ` ${formatCodeSpan(`${d.file}:${d.line ?? 1}`)}` : '';
    const rule = d.ruleId ? formatRuleLink(d.ruleId) : formatCodeSpan('unknown rule');
    rows.push(`- ${rule}${loc} — ${sanitizeText(d.reason)}`);
  }
  if (rows.length === 0) return;
  lines.push('<details>');
  lines.push(`<summary>Dismissed / Disproved Signals (${rows.length})</summary>`);
  lines.push('');
  lines.push(...rows);
  lines.push('</details>');
  lines.push('');
}

function appendLlmReviewBlock(lines, llmReview) {
  if (!llmReview) return;
  const label = formatCodeSpan(llmReview.model ? `${llmReview.provider}/${llmReview.model}` : llmReview.provider);
  if (llmReview.skipped) {
    lines.push(`_Layer 2 AI review (${label}): skipped (${sanitizeText(llmReview.reason ?? 'clean')})._`);
    lines.push('');
    return;
  }

  const shardPart = llmReview.shards > 1 ? ` across ${llmReview.shards} subsystem shards` : '';
  lines.push(
    `_Layer 2 AI review (${label}): ${llmReview.passes} pass(es)${shardPart} — ${llmReview.verifiedCount} verified, ${llmReview.disprovedCount} disproved by hostile verifier._`,
  );
  appendLlmNotices(lines, llmReview);
  lines.push('');
  appendDismissedSignals(lines, llmReview.dismissedSignals);
}

export function formatMarkdownReport(result) {
  const { summary } = result;
  const hardFindings = result.findings.filter((f) => f.tier === 'law' || f.tier === 'rule');
  const signals = result.findings.filter((f) => f.tier === 'signal');
  const resolved = result.resolved ?? [];

  const lines = [STICKY_COMMENT_MARKER, '## SOLID Principles Check', ''];

  const scopeLabel =
    result.mode === 'diff'
      ? `Scoped to **${result.changedFiles.length}** changed file(s)${result.targetPrefix ? ` within ${formatCodeSpan(result.targetPrefix)}` : ''} (${formatCodeSpan(`${result.diff?.baseRef ?? 'base'}..${result.diff?.headRef ?? 'HEAD'}`)}).`
      : `Full scan${result.targetPrefix ? ` within ${formatCodeSpan(result.targetPrefix)}` : ''} across **${result.analyzedFiles ?? result.discoveredFiles ?? 0}** analyzed file(s).`;

  const resolvedPart = summary.resolved > 0 ? ` · **Resolved:** ${summary.resolved}` : '';
  lines.push(scopeLabel);
  if (result.diff?.requestedBaseRef || result.diff?.effectiveBaseRef) {
    lines.push(`Comparison requested ${formatCodeSpan(result.diff.requestedBaseRef ?? result.diff.baseRef ?? 'unknown')} and used ${formatCodeSpan(result.diff.effectiveBaseRef ?? result.diff.baseRef ?? 'unknown')}.`);
  }
  if (result.analysisStatus && result.analysisStatus !== 'complete') {
    lines.push(`**Analysis status:** ${sanitizeText(result.analysisStatus)} · **Exit:** ${result.exitCode ?? 2}. Coverage is incomplete or unsupported.`);
    for (const omission of result.coverage?.omissions ?? []) lines.push(`- Coverage omission: ${formatCodeSpan(omission.file ?? '(project)')} — ${sanitizeText(omission.reason ?? 'unspecified')}`);
    for (const file of result.coverage?.unsupportedCodeFiles ?? []) lines.push(`- Unsupported code: ${formatCodeSpan(file)}`);
  }
  if (result.filters) lines.push(`Display filters are active. Showing ${result.filters.shownCount} of ${result.filters.totalMatching} matching findings. ${result.filters.hiddenBlockers ?? 0} blocking finding(s) are hidden from this view.`);
  lines.push('');
  lines.push(
    `**Laws:** ${summary.laws} · **Rules:** ${summary.rules} · **Review Signals:** ${summary.signals} · **Departures:** ${summary.suppressed}${resolvedPart} · **Mode:** ${formatCodeSpan(`fail-on=${result.failOn}`)}`,
  );
  lines.push(`**Threshold:** ${result.shouldFail ? 'breached' : 'within policy'} · **Analysis:** ${sanitizeText(result.analysisStatus ?? 'unknown')} · **Exit:** ${result.exitCode ?? (result.shouldFail ? 1 : 0)}`);
  lines.push('');

  if (hardFindings.length === 0 && signals.length === 0) {
    lines.push('No active SOLID findings or architectural review signals detected in this change.');
    lines.push('');
  }

  appendResolvedBlock(lines, resolved);

  if (hardFindings.length > 0) {
    lines.push('### Findings');
    lines.push('');
    lines.push(renderFindingsTable(hardFindings));
    lines.push('');
    for (const f of hardFindings) {
      if (f.minimalRefactor) {
        lines.push(`- **${formatRuleLink(f.ruleId)} (${formatLocation(f)}):** ${sanitizeText(f.minimalRefactor)}`);
      }
    }
    lines.push('');
  }

  if (signals.length > 0) {
    lines.push('<details>');
    lines.push(
      `<summary>Design Review Signals (${signals.length}) — advisory prompts for human or agent review</summary>`,
    );
    lines.push('');
    lines.push(renderFindingsTable(signals));
    lines.push('');
    lines.push(
      '_Signals never fail CI on their own. Run `solid-principles-check explain <RULE-ID>` or the `solid-pr-review` skill to inspect whether a real seam exists._',
    );
    lines.push('</details>');
    lines.push('');
  }

  appendLlmReviewBlock(lines, result.llmReview);

  if (result.suppressed.length > 0) {
    lines.push('<details>');
    lines.push(`<summary>Documented Departures (${result.suppressed.length})</summary>`);
    lines.push('');
    for (const s of result.suppressed) {
      lines.push(`- ${formatRuleLink(s.ruleId)} ${formatLocation(s)} — ${sanitizeText(s.departure?.reason ?? 'departure')}`);
    }
    lines.push('</details>');
    lines.push('');
  }

  let output = `${lines.join('\n').trimEnd()}\n`;
  if (output.length > MAX_MARKDOWN_CHARS) {
    const notice = '\n\n---\n_Report truncated to stay within GitHub PR comment limits. Inspect the JSON/SARIF artifact for the complete list._\n';
    output = `${output.slice(0, MAX_MARKDOWN_CHARS - notice.length)}${notice}`;
  }
  return output;
}
