export function requestedRange(diff = {}) {
  const operator = diff.comparison === 'merge-base' ? '...' : '..';
  const range = (diff.baseRef ?? 'HEAD') + operator + (diff.headRef ?? 'WORKTREE');
  return diff.requestedBaseRef === 'auto' ? 'auto (' + range + ')' : range;
}
