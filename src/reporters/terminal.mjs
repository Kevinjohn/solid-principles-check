function useColor() {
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

function tierBadge(tier, color) {
  if (tier === 'law') return paint('1;31', '[LAW]', color);
  if (tier === 'rule') return paint('1;33', '[RULE]', color);
  return paint('1;36', '[SIGNAL]', color);
}

export function formatTerminalReport(result) {
  const color = useColor();
  const lines = [];
  const { summary } = result;
  const timing = typeof result.durationMs === 'number' ? ` in ${result.durationMs}ms` : '';
  const scopeDesc =
    result.mode === 'diff'
      ? `diff ${result.diff?.baseRef ?? 'HEAD'}..${result.diff?.headRef ?? 'WORKTREE'} (${result.changedFiles.length} changed file(s)${timing})`
      : `full scan (${result.analyzedFiles ?? result.discoveredFiles ?? 0} analyzed file(s)${timing})`;

  lines.push(`${paint('1', 'solid-principles-check', color)} — ${scopeDesc}`);
  lines.push(
    `Summary: ${summary.laws} law(s), ${summary.rules} rule(s), ${summary.signals} signal(s), ${summary.suppressed} departure(s) | fail-on: ${result.failOn}`,
  );

  if (result.findings.length === 0) {
    lines.push(paint('32', 'No active SOLID findings detected in scope.', color));
  } else {
    lines.push('');
    for (const f of result.findings) {
      const badge = tierBadge(f.tier, color);
      const loc = paint('2', formatLocation(f), color);
      lines.push(`${badge} ${paint('1', f.ruleId, color)} (${f.principle}) ${loc}`);
      lines.push(`  ${f.message}`);
      if (f.minimalRefactor) {
        lines.push(`  ${paint('2', `Suggestion: ${f.minimalRefactor}`, color)}`);
      }
    }
  }

  if (result.suppressed.length > 0) {
    lines.push('');
    lines.push(`Suppressed by departures (${result.suppressed.length}):`);
    for (const s of result.suppressed) {
      lines.push(`  - ${s.ruleId} ${formatLocation(s)} — ${s.departure?.reason ?? 'documented departure'}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
