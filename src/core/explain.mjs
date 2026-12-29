import { RULE_CATALOG } from './ir.mjs';

export const RULES_DOC_BASE_URL = 'https://github.com/Kevinjohn/solid-principles-check/blob/main/docs/RULES.md';

export const RULE_GUIDES = Object.freeze({
  'SOLID-S04': {
    why: 'The checker measures code lines and cyclomatic complexity. A signal requires both configured thresholds.',
    fix: 'Trace the branches and consider whether a separate behavior would be easier to understand and test.',
    badExample: `// With functionMaxLines 3 and functionMaxComplexity 3
export function clamp(value: number) {
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}`,
    goodExample: `export function clamp(value: number) {
  return Math.min(100, Math.max(0, value));
}`,
    exceptions: 'The first example meets the illustrative thresholds. The defaults are 80 lines and complexity 12. Neither measurement establishes a cohesion or performance problem.',
  },
  'SOLID-L01': {
    why: 'A resolved required contract operation throws an unsupported-operation error in its implementation.',
    fix: 'Check the contract and caller expectations. Implement the operation or change the contract if the capability is genuinely optional.',
    badExample: `interface Store { write(value: string): void; }
class ReadOnlyStore implements Store {
  write(value: string) { throw new Error('Not implemented'); }
}`,
    goodExample: `interface Reader { read(): string; }
interface Writer { write(value: string): void; }
class ReadOnlyStore implements Reader { read() { return ''; } }`,
    exceptions: 'An optional operation or an unresolved contract does not establish this law.',
  },
  'SOLID-L02': {
    why: 'Removing a suppression on an override exposes a TypeScript signature incompatibility.',
    fix: 'Align the override with its declared contract or revise the contract to express the intended types.',
    badExample: `class Base { read(): string { return ''; } }
class Derived extends Base {
  // @ts-expect-error incompatible return type
  read(): number { return 1; }
}`,
    goodExample: `class Base { read(): string { return ''; } }
class Derived extends Base { read(): string { return 'value'; } }`,
    exceptions: 'A suppression alone is insufficient. The compiler must confirm the override signature diagnostic.',
  },
  'SOLID-D01': {
    why: 'The runtime dependency graph contains a directed cycle of eager module loads.',
    fix: 'Inspect initialization order and the actual dependency direction. Move a shared contract or invert an edge when the cycle creates a constraint.',
    badExample: `// a.ts
import { b } from './b.js';
export function a(): unknown { return b; }
// b.ts
import { a } from './a.js';
export function b(): unknown { return a; }`,
    goodExample: `// a.ts and b.ts both import a shared contract from types.ts`,
    exceptions: 'A cycle alone does not establish a runtime failure. Type-only imports and deferred loads do not form an eager cycle.',
  },
  'SOLID-D02': {
    why: 'A resolved import crosses a boundary disallowed by an explicit consumer layer configuration.',
    fix: 'Review the import and the configured policy. Change the dependency or policy to reflect the intended boundary.',
    badExample: `// The configured domain layer disallows infrastructure imports.
// src/domain/order.ts
import { save } from '../infra/store.js';
export const persist = save;`,
    goodExample: `// src/domain/order.ts
import type { Store } from './store-contract.js';`,
    exceptions: 'Type-only edges are checked when the layer declares disallowTypes. The checker does not infer layers.',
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
        '```ts',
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
