import { exampleLanguage, overrideReason, ruleExamples } from '../profiles/default.mjs';
import { RULE_CATALOG } from './ir.mjs';

export const RULES_DOC_BASE_URL = 'https://github.com/Kevinjohn/solid-principles-check/blob/main/docs/RULES.md';

export const RULE_GUIDES = Object.freeze({
  'SOLID-S04': {
    why: 'The checker measures code lines and cyclomatic complexity. A signal requires both configured thresholds.',
    fix: 'Trace the branches and consider whether a separate behavior would be easier to understand and test.',
    ...ruleExamples['SOLID-S04'],
  },
  'SOLID-L01': {
    why: 'A resolved required contract operation throws an unsupported-operation error in its implementation.',
    fix: 'Check the contract and caller expectations. Implement the operation or change the contract if the capability is genuinely optional.',
    ...ruleExamples['SOLID-L01'],
  },
  'SOLID-L02': {
    why: overrideReason,
    fix: 'Align the override with its declared contract or revise the contract to express the intended types.',
    ...ruleExamples['SOLID-L02'],
  },
  'SOLID-D01': {
    why: 'The runtime dependency graph contains a directed cycle of eager module loads.',
    fix: 'Inspect initialization order and the actual dependency direction. Move a shared contract or invert an edge when the cycle creates a constraint.',
    ...ruleExamples['SOLID-D01'],
  },
  'SOLID-D02': {
    why: 'A resolved import crosses a boundary disallowed by an explicit consumer layer configuration.',
    fix: 'Review the import and the configured policy. Change the dependency or policy to reflect the intended boundary.',
    ...ruleExamples['SOLID-D02'],
  },
});

export function ruleDocUrl(ruleId) {
  const id = String(ruleId ?? '').toUpperCase();
  if (!Object.hasOwn(RULE_CATALOG, id)) return RULES_DOC_BASE_URL;
  return `${RULES_DOC_BASE_URL}#${id.toLowerCase()}`;
}

export function explainRule(ruleId) {
  const id = String(ruleId ?? '').trim().toUpperCase();
  if (!Object.hasOwn(RULE_CATALOG, id)) return null;
  return { ...RULE_CATALOG[id], ...RULE_GUIDES[id], docUrl: ruleDocUrl(id) };
}

export function formatRuleExplanation(ruleId) {
  const info = explainRule(ruleId);
  if (!info) return null;

  const lines = [
    `${info.id} - ${info.title}`,
    `Principle: ${info.principle} | Tier: ${info.tier} | Severity: ${info.severity}`,
    `Summary: ${info.shortDescription}`,
    '',
    'What the checker observes:',
    `  ${info.why}`,
    '',
    'Review question:',
    `  ${info.fix}`,
    '',
    'Illustration A:',
    ...info.badExample.split('\n').map((line) => `  ${line}`),
    '',
    'Illustration B:',
    ...info.goodExample.split('\n').map((line) => `  ${line}`),
    '',
    'Limits:',
    `  ${info.exceptions}`,
    '',
    `Docs: ${info.docUrl}`,
  ];
  return `${lines.join('\n')}\n`;
}

const PRINCIPLE_SECTIONS = Object.freeze([
  ['S', 'Single Responsibility Principle (S)'],
  ['L', 'Liskov Substitution Principle (L)'],
  ['D', 'Dependency Inversion Principle (D)'],
]);

export function renderRulesMarkdown() {
  const lines = [
    '<!-- Generated from src/core/explain.mjs via `pnpm run docs:rules`. Do not edit by hand. -->',
    '# SOLID Principles Check: Rule Reference',
    '',
    'The checker reports five mechanical checks. Laws are eligible for `--fail-on error`. The S04 signal is advisory and never sets the failure threshold. Review the evidence and coverage before requiring a check.',
    '',
    'Run `solid-principles-check explain <RULE-ID>` to view a rule offline. The sketches illustrate possible shapes and may omit the context required for a finding. Architectural judgments belong in the [portable review skill](../skills/solid-pr-review/SKILL.md). See the [migration table](SPEC.md#rule-and-configuration-migration) for retired IDs and configuration changes.',
  ];
  for (const [principleKey, heading] of PRINCIPLE_SECTIONS) {
    const rules = Object.values(RULE_CATALOG).filter((rule) => rule.principle === principleKey);
    if (!rules.length) continue;
    lines.push('', `## ${heading}`);
    for (const meta of rules) {
      const guide = RULE_GUIDES[meta.id];
      lines.push(
        '',
        `### ${meta.id}`,
        `**${meta.title}** · Tier: \`${meta.tier}\` · Severity: \`${meta.severity}\``,
        '',
        meta.shortDescription,
        '',
        `- **What the checker observes:** ${guide.why}`,
        `- **Review question:** ${guide.fix}`,
        `- **Limits:** ${guide.exceptions}`,
        '',
        '```' + exampleLanguage,
        '// Illustration A',
        guide.badExample,
        '',
        '// Illustration B',
        guide.goodExample,
        '```',
      );
    }
  }
  return `${lines.join('\n')}\n`;
}
