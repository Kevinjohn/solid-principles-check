import { requestedRange } from './comparison.mjs';
import { ruleDocUrl } from '../core/explain.mjs';

export const STICKY_COMMENT_MARKER = '<!-- solid-principles-check -->';
const MAX_MARKDOWN_CHARS = 60000;
const FOOTER_RESERVE = 700;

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
    .replaceAll('`', '\\`');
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

function repositorySlug() {
  const value = process.env.GITHUB_REPOSITORY ?? '';
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value) ? value : null;
}

function revisionLink(result, file, line, endLine, side = 'head', explicitCommit = null) {
  const commit = explicitCommit ?? (side === 'base' ? result.diff?.baseCommit : result.diff?.headCommit);
  const repository = repositorySlug();
  if (!repository || !/^[0-9a-f]{7,64}$/i.test(commit ?? '') || !file) return null;
  const safePath = String(file).split('/').map((part) => encodeURIComponent(part)).join('/');
  const firstLine = Number.isInteger(line) && line > 0 ? line : 1;
  const lastLine = Number.isInteger(endLine) && endLine > firstLine ? endLine : firstLine;
  const range = `#L${firstLine}${lastLine > firstLine ? `-L${lastLine}` : ''}`;
  return `https://github.com/${repository}/blob/${commit}/${safePath}${range}`;
}

function formatLocation(finding, result, side = 'head') {
  const endLine = finding.endLine ?? finding.line;
  const text = `${finding.file}:${finding.line}${endLine && endLine !== finding.line ? `-${endLine}` : ''}`;
  const link = revisionLink(result, finding.file, finding.line, endLine, side, side === 'base' ? finding.baseCommit : null);
  return link ? `[${formatCodeSpan(text)}](${link})` : formatCodeSpan(text);
}

function formatRuleLink(ruleId) {
  return `[${formatCodeSpan(ruleId)}](${ruleDocUrl(ruleId)})`;
}

function sortFindings(items) {
  const rank = { law: 0, rule: 1, signal: 2 };
  return [...items].sort((a, b) => (rank[a.tier] ?? 9) - (rank[b.tier] ?? 9) ||
    String(a.file).localeCompare(String(b.file)) || (a.line ?? 0) - (b.line ?? 0) || String(a.ruleId).localeCompare(String(b.ruleId)));
}

function findingBlock(finding, result, { resolved = false } = {}) {
  const side = resolved ? 'base' : 'head';
  const delta = finding.delta === 'reactivated' ? ' · reactivated after an exception ended' :
    finding.delta === 'worsened' ? ' · worsened' : '';
  const reviewTag = finding.source === 'llm' ? (finding.verdict === 'verified' ? ' _(AI verified)_' : ' _(AI note)_') : '';
  const title = `#### ${formatRuleLink(finding.ruleId)} · ${sanitizeText(finding.tier ?? 'unknown')} · ${sanitizeText(finding.principle ?? '?')} · ${formatLocation(finding, result, side)}${delta}${reviewTag}`;
  const lines = [title, '', sanitizeText(resolved ? `Previously reported finding resolved: ${finding.message}` : finding.message)];
  if (finding.cause?.files?.length) {
    lines.push(`- Triggering change (${sanitizeText(finding.cause.kind ?? 'change')}): ${finding.cause.files.map(formatCodeSpan).join(', ')}`);
  }
  if (finding.previousDeparture?.reason) lines.push(`- Previous exception: ${sanitizeText(finding.previousDeparture.reason)}`);
  for (const evidence of finding.evidence ?? []) lines.push(`- Evidence: ${sanitizeText(evidence)}`);
  const roles = finding.metrics?.callerRoles;
  if (Array.isArray(roles) && roles.length > 0) {
    for (const [index, role] of roles.entries()) {
      const methods = Array.isArray(role.methods) ? role.methods : [];
      lines.push(`- Caller role ${index + 1} (${role.callerCount ?? 0} caller(s)): ${methods.map(formatCodeSpan).join(', ')}`);
    }
    if (Number.isFinite(finding.metrics.totalCallSites)) lines.push(`- Caller sites observed: ${finding.metrics.totalCallSites}`);
  }
  if (finding.whyItHurts) lines.push(`- Why it matters: ${sanitizeText(finding.whyItHurts)}`);
  if (finding.minimalRefactor) lines.push(`- Suggested change: ${sanitizeText(finding.minimalRefactor)}`);
  return lines.join('\n');
}

function resolvedBlock(resolved, result) {
  const lines = [`#### ${formatRuleLink(resolved.ruleId)} · resolved · ${sanitizeText(resolved.principle ?? '?')} · ${formatLocation(resolved, result, 'base')}`,
    '', `This finding was present at the base revision and is no longer active: ${sanitizeText(resolved.message)}`];
  if (resolved.headFile && resolved.headFile !== resolved.file) lines.push(`- Current path: ${formatCodeSpan(resolved.headFile)}`);
  if (resolved.cause?.files?.length) lines.push(`- Change: ${resolved.cause.files.map(formatCodeSpan).join(', ')}`);
  if (resolved.evidence?.length) for (const evidence of resolved.evidence) lines.push(`- Base evidence: ${sanitizeText(evidence)}`);
  return lines.join('\n');
}

function coverageBlocks(result) {
  const blocks = [];
  const coverage = result.coverage ?? {};
  for (const omission of coverage.omissions ?? []) {
    const side = omission.side ? ` (${omission.side})` : '';
    const stage = omission.stage ? ` at ${omission.stage}` : '';
    let block = `- Coverage omission: ${formatCodeSpan(omission.file ?? '(project)')}${sanitizeText(side)}${sanitizeText(stage)}: ${sanitizeText(omission.reason ?? 'unspecified')}`;
    if (Number.isInteger(omission.line)) block += ` at line ${omission.line}`;
    if (omission.specifier) block += ` (${formatCodeSpan(omission.specifier)})`;
    if (omission.message) block += ` — ${sanitizeText(omission.message)}`;
    for (const diagnostic of omission.diagnostics ?? []) block += `\n  - Diagnostic: ${sanitizeText(diagnostic)}`;
    blocks.push(block);
  }
  for (const file of coverage.unsupportedCodeFiles ?? []) blocks.push(`- Unsupported code: ${formatCodeSpan(file)}`);
  for (const file of coverage.nonCodeChangedFiles ?? []) blocks.push(`- Non-code change: ${formatCodeSpan(file)}`);
  return blocks;
}

function impactBlock(impact, result) {
  return `- ${formatRuleLink(impact.ruleId)} · ${sanitizeText(impact.change ?? 'changed')} · ${formatLocation(impact, result)} — ${sanitizeText(impact.message ?? impact.symbol ?? 'policy changed')}`;
}

function reviewNotices(llmReview) {
  if (!llmReview) return [];
  const blocks = [];
  if (llmReview.skipped && llmReview.reason) blocks.push('- Review skipped — ' + formatCodeSpan(llmReview.reason));
  for (const shard of llmReview.failedShards ?? []) {
    if (!shard || typeof shard !== 'object') continue;
    blocks.push(`- Failed review shard ${formatCodeSpan(shard.name ?? 'unknown')}: ${sanitizeText(shard.reason ?? shard.error ?? 'review failed')}`);
  }
  for (const file of llmReview.truncatedFiles ?? []) blocks.push(`- Clipped from review context: ${formatCodeSpan(file)}`);
  for (const omission of llmReview.omissions ?? []) {
    blocks.push('- Omitted ' + formatCodeSpan(omission.file ?? '(group)') + ' — ' + sanitizeText(omission.reason) + ' (' + sanitizeText(omission.stage ?? 'source') + ')');
  }
  for (const file of llmReview.omittedFiles ?? []) blocks.push(`- Omitted from review context: ${formatCodeSpan(file)}`);
  return blocks;
}

function outcomeText(result) {
  if (result.filters) {
    return `No claim about overall cleanliness follows from this filtered view. Showing ${result.filters.shownCount ?? result.findings.length} of ${result.filters.totalMatching ?? result.findings.length} matching findings. ${result.filters.hiddenBlockers ?? 0} blocking finding(s) are hidden.`;
  }
  if (result.analysisStatus === 'incomplete') return 'Analysis is incomplete. No clean result can be inferred from the findings shown.';
  if (result.analysisStatus === 'unsupported') return 'The changed code is unsupported or outside the analyzed language scope. No clean result can be inferred.';
  if (result.analysisStatus && result.analysisStatus !== 'complete') return `Analysis status is ${sanitizeText(result.analysisStatus)}. No clean result can be inferred.`;
  return 'No active SOLID findings were detected in analyzed scope.';
}

function appendReportReferences(result) {
  const urls = result.reportUrls ?? {};
  const entries = Object.entries(urls).filter(([name, value]) => {
    if (!['json', 'sarif', 'review'].includes(name) || typeof value !== 'string') return false;
    try { return new URL(value).protocol === 'https:'; } catch { return false; }
  });
  return entries.map(([name, rawUrl]) => {
    const url = new URL(rawUrl).href;
    return `[${name.toUpperCase()} report](<${url}>)`;
  }).join(' · ') || null;
}

function filterDescription(filters) {
  const parts = [];
  if (filters.tiers?.length) parts.push(`tier=${filters.tiers.join(',')}`);
  if (filters.principles?.length) parts.push(`principle=${filters.principles.join(',')}`);
  if (filters.top !== null && filters.top !== undefined) parts.push(`top=${filters.top}`);
  return parts.length ? ` (${parts.join(' ')})` : '';
}

export function formatMarkdownReport(result) {
  const summary = result.summary ?? {};
  const findings = sortFindings(result.findings ?? []);
  const laws = findings.filter((finding) => finding.tier === 'law');
  const rules = findings.filter((finding) => finding.tier === 'rule');
  const signals = findings.filter((finding) => finding.tier === 'signal');
  const resolved = result.resolved ?? [];
  const comparison = result.diff
    ? `Requested comparison ${formatCodeSpan(requestedRange(result.diff))}. The effective commits are ${formatCodeSpan(`${result.diff.baseCommit ?? result.diff.baseRef ?? 'base'}..${result.diff.headCommit ?? result.diff.headRef ?? 'HEAD'}`)}.`
    : 'Full scan of the selected snapshot.';
  const header = [
    STICKY_COMMENT_MARKER,
    '## SOLID Principles Check',
    '',
    comparison,
    result.targetPrefix ? `Target: ${formatCodeSpan(result.targetPrefix)}` : '',
    `**Laws:** ${summary.laws ?? laws.length} · **Rules:** ${summary.rules ?? rules.length} · **Signals:** ${summary.signals ?? signals.length} · **Resolved:** ${summary.resolved ?? resolved.length} · **Departures:** ${summary.suppressed ?? 0}`,
    `**Threshold:** ${result.shouldFail ? 'breached' : result.analysisStatus === 'complete' && !result.filters ? 'within policy' : 'not established'} · **Analysis:** ${sanitizeText(result.analysisStatus ?? 'unknown')} · **Exit:** ${result.exitCode ?? (result.shouldFail ? 1 : 0)}`,
    result.filters ? `Display filters are active${filterDescription(result.filters)}. ${outcomeText(result)}` : '',
    result.analysisStatus && result.analysisStatus !== 'complete' ? `Coverage is ${sanitizeText(result.analysisStatus)}. ${outcomeText({ ...result, filters: null })}` : '',
    result.diff?.baseCommit && result.diff?.headCommit ? `Revisions compared: ${formatCodeSpan(result.diff.baseCommit)} to ${formatCodeSpan(result.diff.headCommit)}.` : '',
    '',
  ].filter(Boolean).join('\n');

  const counters = { active: 0, resolved: 0, policy: 0, coverage: 0, suppressed: 0, review: 0 };
  const blocks = [];
  let length = header.length;
  const append = (block, kind, countIfSkipped = true) => {
    const text = `\n${block}\n`;
    if (length + text.length <= MAX_MARKDOWN_CHARS - FOOTER_RESERVE) {
      blocks.push(text);
      length += text.length;
    } else if (countIfSkipped && kind) counters[kind] += 1;
  };

  if (findings.length) append('### Active findings', 'active', false);
  for (const finding of laws) append(findingBlock(finding, result), 'active');
  for (const finding of rules) append(findingBlock(finding, result), 'active');
  for (const finding of signals) append(findingBlock(finding, result), 'active');
  if (resolved.length) append(`### Resolved SOLID Debt (${resolved.length})`, 'resolved', false);
  for (const item of resolved) append(resolvedBlock(item, result), 'resolved');

  if ((result.policyImpacts ?? []).length) {
    append('### Policy impacts', 'policy', false);
    for (const impact of result.policyImpacts) append(impactBlock(impact, result), 'policy');
  }
  const coverage = coverageBlocks(result);
  if (coverage.length) {
    append('### Coverage and excluded inputs', 'coverage', false);
    for (const block of coverage) append(block, 'coverage');
  }
  const suppressed = Array.isArray(result.suppressed) ? result.suppressed : [];
  if (suppressed.length) append(`### Documented Departures (${suppressed.length})`, 'suppressed', false);
  for (const item of suppressed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      append('- Unavailable suppressed report item (invalid entry).', 'suppressed');
      continue;
    }
    const rule = typeof item.ruleId === 'string' && item.ruleId.trim()
      ? formatRuleLink(item.ruleId)
      : formatCodeSpan('unknown rule');
    append(`- ${rule} · suppressed · ${formatLocation(item, result)} — ${sanitizeText(item.departure?.reason ?? 'documented departure')}`, 'suppressed');
  }
  if (result.llmReview) {
    const llm = result.llmReview;
    const status = llm.incomplete || llm.failedShards?.length || llm.truncatedFiles?.length || llm.omittedFiles?.length ? 'incomplete' : llm.skipped ? 'skipped' : 'complete';
    const omittedFiles = new Set([...(llm.omittedFiles ?? []), ...(llm.omissions ?? []).map(item => item.file)]);
    const shards = llm.shards > 1 ? ` across ${llm.shards} subsystem shards` : '';
    append(`### Layer 2 AI review\n\nStatus: ${status}; ${llm.passes ?? 0} pass(es)${shards}, ${llm.verifiedCount ?? 0} verified, ${llm.disprovedCount ?? 0} disproved; ${llm.failedShards?.length ?? 0} failed shard(s), ${llm.truncatedFiles?.length ?? 0} clipped file(s), ${omittedFiles.size} omitted file(s).`, 'review');
    if (llm.truncatedFiles?.length) append(`> **Note:** ${llm.truncatedFiles.length} file(s) exceeded the Layer 2 context budget and were not sent to the LLM.`, 'review');
    if (llm.failedShards?.length) {
      const names = llm.failedShards.filter((shard) => shard && typeof shard === 'object').map((shard) => formatCodeSpan(shard.name ?? 'unknown')).join(', ');
      append(`> **Warning:** ${llm.failedShards.length} Layer 2 subsystem shard(s) failed (${names || 'unknown'}); AI review results are partial.`, 'review');
    }
    for (const block of reviewNotices(llm)) append(block, 'review');
    const dismissals = (llm.dismissedSignals ?? []).filter(item => item && typeof item === 'object');
    if (dismissals.length) append(`Dismissed / Disproved Signals (${dismissals.length})`, 'review', false);
    for (const dismissed of dismissals) {
      append(`- ${dismissed.ruleId ? formatRuleLink(dismissed.ruleId) : formatCodeSpan('unknown rule')}${dismissed.file ? ` ${formatCodeSpan(`${dismissed.file}:${dismissed.line ?? 1}`)}` : ''} — ${sanitizeText(dismissed.reason ?? 'disproved')}`, 'review');
    }
  }

  const omittedTotal = Object.values(counters).reduce((sum, value) => sum + value, 0);
  let footer = '';
  if (omittedTotal) {
    const details = Object.entries(counters).filter(([, count]) => count > 0).map(([name, count]) => `${count} ${name} block(s)`).join(', ');
    const refs = appendReportReferences(result);
    footer = `\n\n---\n**Comment detail omitted to stay within ${MAX_MARKDOWN_CHARS} characters:** ${details}.` +
      (refs ? ` Complete reports: ${refs}.` : ' No downloadable complete report URL was supplied.') +
      '\n';
  }
  const output = `${header}${blocks.join('')}${footer}`;
  if (output.length <= MAX_MARKDOWN_CHARS) return output;
  // The fixed header and omission notice are intentionally kept bounded too.
  const safeFooter = `\n\n---\nAdditional report details were omitted to stay within ${MAX_MARKDOWN_CHARS} characters.\n`;
  return `${output.slice(0, MAX_MARKDOWN_CHARS - safeFooter.length).trimEnd()}${safeFooter}`;
}
