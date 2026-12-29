import assert from 'node:assert/strict';
import test from 'node:test';
import {
  explainRule,
  renderRulesMarkdown,
  RULE_CATALOG,
} from '../src/index.mjs';
import { RULE_GUIDES } from '../src/core/explain.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The generated public reference must stay tied to the mechanical guide entries
// exposed by `explain`, so fixture-backed changes cannot drift from the docs.
test('public rule reference renders every catalog entry from its guide source', async () => {
  const ids = Object.keys(RULE_CATALOG);
  assert.deepEqual(ids.sort(), ['SOLID-D01', 'SOLID-D02', 'SOLID-L01', 'SOLID-L02', 'SOLID-S04']);
  assert.deepEqual(Object.keys(RULE_GUIDES).sort(), [...ids].sort());
  for (const id of ids) {
    const guide = explainRule(id);
    assert.ok(guide.badExample.trim(), `${id} has a before example`);
    assert.ok(guide.goodExample.trim(), `${id} has an after example`);
    assert.equal(guide.tier, RULE_CATALOG[id].tier, `${id} exposes its catalog tier`);
    assert.ok(guide.docUrl.endsWith(`#${id.toLowerCase()}`), `${id} links to its exact section`);
  }
  assert.equal(await fs.readFile(path.join(repoRoot, 'docs/RULES.md'), 'utf8'), renderRulesMarkdown());
});

test('the portable rubrics cover exactly twelve contextual assessments', async () => {
  const skill = path.join(repoRoot, 'skills/solid-pr-review');
  const rubrics = await fs.readFile(path.join(skill, 'rubrics.md'), 'utf8');
  const ids = [...rubrics.matchAll(/^### ([SOLDI]\d{2}):/gm)].map(match => match[1]);
  assert.deepEqual(ids, ['S01', 'O01', 'O02', 'L03', 'L04', 'L05', 'I01', 'I02', 'I03', 'D03', 'D05', 'D06']);
  const instructions = await fs.readFile(path.join(skill, 'SKILL.md'), 'utf8');
  for (const id of ids) {
    assert.ok(instructions.includes(id));
    assert.equal(explainRule('SOLID-' + id), null);
  }
});
