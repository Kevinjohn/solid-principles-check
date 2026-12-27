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
    .replaceAll('|', '\\|')
    .replaceAll('`', "'");
  return `\`${safe}\``;
}

function formatLocation(finding) {
  return formatCodeSpan(`${finding.file}:${finding.line}`);
}

function renderFindingsTable(items) {
  const rows = [
    '| Rule | Principle | Location | Finding |',
    '| :--- | :---: | :--- | :--- |',
  ];
  for (const f of items) {
    rows.push(
      `| ${formatCodeSpan(f.ruleId)} | **${sanitizeText(f.principle)}** | ${formatLocation(f)} | ${sanitizeText(f.message)} |`,
    );
  }
  return rows.join('\n');
}

export function formatMarkdownReport(result) {
  const { summary } = result;
  const hardFindings = result.findings.filter((f) => f.tier === 'law' || f.tier === 'rule');
  const signals = result.findings.filter((f) => f.tier === 'signal');

  const lines = [STICKY_COMMENT_MARKER, '## SOLID Principles Check', ''];

  const scopeLabel =
    result.mode === 'diff'
      ? `Scoped to **${result.changedFiles.length}** changed file(s) (${formatCodeSpan(`${result.diff?.baseRef ?? 'base'}..${result.diff?.headRef ?? 'HEAD'}`)}).`
      : `Full scan across **${result.analyzedFiles ?? result.discoveredFiles ?? 0}** analyzed file(s).`;

  lines.push(scopeLabel);
  lines.push('');
  lines.push(
    `**Laws:** ${summary.laws} · **Rules:** ${summary.rules} · **Review Signals:** ${summary.signals} · **Departures:** ${summary.suppressed} · **Mode:** ${formatCodeSpan(`fail-on=${result.failOn}`)}`,
  );
  lines.push('');

  if (hardFindings.length === 0 && signals.length === 0) {
    lines.push('No active SOLID findings or architectural review signals detected in this change.');
    lines.push('');
  }

  if (hardFindings.length > 0) {
    lines.push('### Mechanical Findings');
    lines.push('');
    lines.push(renderFindingsTable(hardFindings));
    lines.push('');
    for (const f of hardFindings) {
      if (f.minimalRefactor) {
        lines.push(`- **${formatCodeSpan(f.ruleId)} (${formatLocation(f)}):** ${sanitizeText(f.minimalRefactor)}`);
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
      '_Signals never fail CI on their own. Run the `solid-pr-review` skill or inspect manually to confirm whether a real seam exists._',
    );
    lines.push('</details>');
    lines.push('');
  }

  if (result.suppressed.length > 0) {
    lines.push('<details>');
    lines.push(`<summary>Documented Departures (${result.suppressed.length})</summary>`);
    lines.push('');
    for (const s of result.suppressed) {
      lines.push(`- ${formatCodeSpan(s.ruleId)} ${formatLocation(s)} — ${sanitizeText(s.departure?.reason ?? 'departure')}`);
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
