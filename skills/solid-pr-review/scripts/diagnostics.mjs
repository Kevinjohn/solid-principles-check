// Older preparations omitted required for policy exclusions at selection.
// A required import from an excluded path is a separate coverage record.
export function limitsCoverage(item) {
  return item.required ?? !(item.stage === 'selection' && item.reason === 'ignored-by-policy');
}

export function comparisonWarnings(diff, mode) {
  if (diff?.headCommit && diff.headCommit === diff.baseCommit) return ['empty-commit-range'];
  if (diff?.comparison === 'worktree' && mode === 'skip-clean') return ['no-worktree-source-selected'];
  return [];
}

export function comparisonDetails(diff, mode) {
  return {
    requestedBase: diff?.requestedBaseRef ?? diff?.baseRef ?? null,
    requestedHead: diff?.headRef ?? null,
    comparison: diff?.comparison ?? null,
    effectiveBase: diff?.baseCommit ?? null,
    warnings: comparisonWarnings(diff, mode),
  };
}

export function blankFields(rows, keys, path) {
  return rows.flatMap((row, i) => keys.filter(key => row[key] === '')
    .map(key => path + '[' + i + '].' + key));
}

export function missingReviewFields(groups) {
  return [
    ...blankFields(groups, ['reviewer'], 'groups'),
    ...groups.flatMap((group, i) => {
      const prefix = 'groups[' + i + ']';
      const missing = blankFields(group.items, ['status', 'reason'], prefix + '.items');
      if (Array.isArray(group.filesRead) && !group.filesRead.length) missing.push(prefix + '.filesRead');
      return missing;
    }),
  ];
}
