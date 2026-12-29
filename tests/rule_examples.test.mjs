import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { explainRule, renderRulesMarkdown, RULE_CATALOG } from '../src/index.mjs';
import { RULE_GUIDES } from '../src/core/explain.mjs';
import { renderRubrics } from '../scripts/generate-rules-doc.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skill = path.join(root, 'skills/solid-pr-review');
const mechanical = ['SOLID-S04', 'SOLID-L01', 'SOLID-L02', 'SOLID-D01', 'SOLID-D02'];
const assessments = ['SOLID-S01', 'SOLID-O01', 'SOLID-O02', 'SOLID-L03', 'SOLID-L04', 'SOLID-L05', 'SOLID-I01', 'SOLID-I02', 'SOLID-I03', 'SOLID-D03', 'SOLID-D05', 'SOLID-D06'];

test('public rule reference renders every mechanical catalog entry', async () => {
  const ids = Object.keys(RULE_CATALOG);
  assert.deepEqual([...ids].sort(), [...mechanical].sort());
  assert.deepEqual(Object.keys(RULE_GUIDES).sort(), [...ids].sort());
  for (const id of ids) {
    const guide = explainRule(id);
    assert.ok(guide.badExample.trim(), `${id} has a before example`);
    assert.ok(guide.goodExample.trim(), `${id} has an after example`);
    assert.equal(guide.tier, RULE_CATALOG[id].tier);
    assert.ok(guide.docUrl.endsWith(`#${id.toLowerCase()}`));
  }
  assert.equal(await fs.readFile(path.join(root, 'docs/RULES.md'), 'utf8'), renderRulesMarkdown());
});

test('portable checklist, rubrics and cookbook agree on the 5 mechanical and 12 assessment IDs', async () => {
  const checklist = JSON.parse(await fs.readFile(path.join(skill, 'checklist.json'), 'utf8'));
  assert.deepEqual(checklist.filter(entry => entry.kind === 'mechanical').map(entry => entry.id).sort(), [...mechanical].sort());
  assert.deepEqual(checklist.filter(entry => entry.kind === 'assessment').map(entry => entry.id).sort(), [...assessments].sort());
  assert.equal(checklist.length, 17);
  for (const entry of checklist) {
    for (const key of ['id', 'kind', 'title', 'criterion', 'appliesWhen', 'evidence', 'exclusions']) {
      assert.equal(typeof entry[key], 'string', `${entry.id} has ${key}`);
      assert.ok(entry[key].trim());
    }
  }
  const rubrics = await fs.readFile(path.join(skill, 'rubrics.md'), 'utf8');
  assert.equal(rubrics, renderRubrics(checklist));
  const rubricIds = [...rubrics.matchAll(/^### ([SOLDI]\d{2}):/gm)].map(match => 'SOLID-' + match[1]);
  assert.deepEqual(rubricIds.sort(), [...assessments].sort());
  const cookbook = await fs.readFile(path.join(skill, 'cookbook.md'), 'utf8');
  const examples = [...cookbook.matchAll(/^### (SOLID-[SOLDI]\d{2})\n([\s\S]*?)(?=^### |$(?![\s\S]))/gm)];
  assert.deepEqual(examples.map(match => match[1]).sort(), [...mechanical, ...assessments].sort());
  for (const [, id, example] of examples) assert.ok(example.trim().length > 100, `${id} has a worked example`);
  for (const id of assessments) assert.equal(explainRule(id), null);
});
