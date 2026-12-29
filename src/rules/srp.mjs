import { createFinding } from '../core/ir.mjs';

export const srpComplexFunctionRule = Object.freeze({
  id: 'SOLID-S04',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];
    const maxLines = config.thresholds.functionMaxLines;
    const maxComplexity = config.thresholds.functionMaxComplexity;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const fn of file.functions) {
        const codeLines = fn.codeLines ?? 0;
        const complexity = fn.complexity ?? 1;
        // Require BOTH length AND branching complexity so declarative JSX/tables don't false-positive.
        if (codeLines < maxLines || complexity < maxComplexity) continue;

        findings.push({
          ...createFinding({
            ruleId: 'SOLID-S04',
            file: file.path,
            line: fn.line,
            endLine: fn.endLine,
            symbol: fn.name,
            worseningMetric: complexity,
            message: `Function "${fn.name}" has ${codeLines} code lines and cyclomatic complexity ${complexity} (thresholds: ${maxLines} lines, complexity ${maxComplexity}).`,
            whyItHurts:
              'Long, heavily branched functions make it harder to trace inputs and check that edge cases follow the intended path.',
            minimalRefactor:
              'Focus on the changed paths. Where a sub-step can be isolated, cover its behavior with focused tests before extracting it. Preserve the existing fast path if the change is performance-sensitive.',
            metrics: { codeLines, complexity },
          }),
          worseningMinDelta: 2,
        });
      }
    }

    return findings;
  },
});

export const srpRules = Object.freeze([srpComplexFunctionRule]);
