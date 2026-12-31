import { missingFileDiagnostic } from '../profiles/default.mjs';

export function coverageGuidance(omissions = []) {
  const hints = [];
  if (omissions.some(item => item.reason === 'invalid-compiler-config' && item.code === missingFileDiagnostic)) {
    hints.push('Check the missing file in each affected snapshot. For an external preset, use a version-matched local config and a relative extends path.');
  }
  if (omissions.some(item => item.reason === 'unresolved-local-import')) {
    hints.push('Check the import path, alias or package entry point against files present in that snapshot. The checker does not run the project build.');
  }
  const ignoredTargets = [...new Set(omissions.map(item => item.excludedByIgnorePolicy).filter(Boolean))];
  if (ignoredTargets.length) {
    const sample = ignoredTargets.slice(0, 3).join(', ');
    hints.push(`Excluded by ignore policy: ${sample}. If handwritten, re-include it in solid.config.json with a negated ignore pattern (for example, "!${ignoredTargets[0]}").`);
  }
  return hints;
}
