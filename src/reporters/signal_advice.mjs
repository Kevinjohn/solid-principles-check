// Keep every location and its evidence. Repeat identical guidance only when
// the reviewer reaches another file or a different rule.
export function appendWithDistinctSignalAdvice(findings, append) {
  const seen = new Set();
  for (const finding of findings) {
    if (finding.tier !== 'signal') {
      append(finding);
      continue;
    }
    const key = JSON.stringify([finding.file, finding.ruleId, finding.whyItHurts, finding.minimalRefactor]);
    if (seen.has(key)) {
      append({ ...finding, whyItHurts: undefined, minimalRefactor: undefined });
    } else if (append(finding) !== false) {
      seen.add(key);
    }
  }
}
