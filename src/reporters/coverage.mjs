export function coverageGuidance(omissions = []) {
  const hints = [];
  if (omissions.some(item => item.reason === 'invalid-compiler-config' && item.code === 6053)) {
    hints.push('Check the missing file in each affected snapshot. For an external preset, use a version-matched local config and a relative extends path.');
  }
  if (omissions.some(item => item.reason === 'unresolved-local-import')) {
    hints.push('Check the import path, alias or package entry point against files present in that snapshot. The checker does not run the project build.');
  }
  return hints;
}
