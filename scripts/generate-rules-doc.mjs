#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderRulesMarkdown } from '../src/core/explain.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_DIR = path.join(REPO_ROOT, 'skills/solid-pr-review');

export function renderRubrics(checklist) {
  const lines = [
    '<!-- Generated from checklist.json via `pnpm run docs:rules`. Do not edit by hand. -->',
    '# SOLID review rubrics',
    '',
    'Use these advisory rubrics on supplied production code (branch diffs, working changes, or full repository inventories) and its cited context. The mechanical checks remain independent. Establish a concrete consequence and check the smallest useful correction. Names, paths and vendor identity do not establish intent.',
    '',
    'In a **full-repository inventory** (`--all`), there is no diff history: evaluate present architectural structure (multiple actors in one module, duplicated consumer dispatch, ignored contract inputs, wide client contracts, direct volatile construction, ambient dependencies, and shared mutable state). Mark items `n/a` only when their applicability condition is absent (for example, no subtype/contract or no repeated variation across consumers).',
  ];
  for (const [prefix, title] of [
    ['S', 'Single Responsibility'],
    ['O', 'Open/Closed'],
    ['L', 'Liskov Substitution'],
    ['I', 'Interface Segregation'],
    ['D', 'Dependency Inversion'],
  ]) {
    const entries = checklist.filter(entry => entry.kind === 'assessment' && entry.id.startsWith('SOLID-' + prefix));
    if (!entries.length) continue;
    lines.push('', `## ${title}`);
    for (const entry of entries) {
      lines.push('', `### ${entry.id.slice(6)}: ${entry.title}`, '',
        `- **Criterion**. ${entry.criterion}`,
        `- **Applies when**. ${entry.appliesWhen}`,
        `- **Evidence**. ${entry.evidence}`,
        `- **Limits**. ${entry.exclusions}`);
    }
  }
  lines.push('', '## Cross-cutting checks', '',
    '- **Performance**. Identify repeated work, allocation, I/O, contention or latency and its frequency. Do not infer a defect from abstraction shape.',
    '- **Compatibility**. Check visible inputs, outputs, errors, timing, ordering and public contracts. State the affected consumers or supported behavior.',
    '- **Scope and proof**. Cite only supplied lines. If missing evidence prevents a decision, reviewers use `unclear` and ask a specific question. Only independent verifiers use `pending` for an inconclusive candidate.');
  return lines.join('\n') + '\n';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checklist = JSON.parse(await fs.readFile(path.join(SKILL_DIR, 'checklist.json'), 'utf8'));
  const outputs = [
    [path.join(REPO_ROOT, 'docs/RULES.md'), renderRulesMarkdown()],
    [path.join(SKILL_DIR, 'rubrics.md'), renderRubrics(checklist)],
  ];
  for (const [output, content] of outputs) {
    await fs.writeFile(output, content, 'utf8');
    process.stdout.write(`Generated ${output}\n`);
  }
}
