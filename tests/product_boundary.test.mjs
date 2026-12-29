import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, DEFAULT_RULES, RULE_CATALOG, explainRule, mergeConfig } from '../src/index.mjs';

const cli = fileURLToPath(new URL('../bin/solid-principles-check.mjs', import.meta.url));
const mechanical = ['S04', 'L01', 'L02', 'D01', 'D02'].map(id => 'SOLID-' + id);
const moved = ['S01', 'O01', 'O02', 'L03', 'L04', 'L05', 'I01', 'I02', 'I03', 'D03', 'D05', 'D06'];
const retired = ['S02', 'S03', 'S05', 'S06', 'O03', 'I04', 'I05', 'D04'];

test('only the five mechanical IDs can affect configured policy', () => {
  assert.deepEqual(Object.keys(RULE_CATALOG), mechanical);
  assert.deepEqual(DEFAULT_RULES.map(rule => rule.id), mechanical);
  assert.deepEqual(Object.keys(DEFAULT_CONFIG.thresholds), ['functionMaxLines', 'functionMaxComplexity']);
  for (const id of [...moved, ...retired]) {
    const rule = 'SOLID-' + id;
    const message = new RegExp(rule + (moved.includes(id) ? ' moved to the advisory skill' : ' was retired'));
    assert.equal(explainRule(rule), null);
    for (const setting of ['off', 'on']) assert.throws(() => mergeConfig({ rules: { [rule]: setting } }), message);
    assert.throws(() => mergeConfig({ departures: [{ rule, path: '**', reason: 'migration' }] }), message);
  }
  assert.throws(() => mergeConfig({ thresholds: { seamWarnLines: 500 } }), /unknown threshold key.*SPEC/);
});

test('obsolete policies cannot silently produce a clean CLI result, including on the base side', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-policy-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (file, data) => fs.writeFile(path.join(cwd, file), data);
  const rejected = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    return result;
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  await write('a.ts', '// solid-ignore-file(SOLID-I02): legacy\n/* solid-ignore(SOLID-O03): old */\nexport const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'before');
  await write('a.ts', 'export const a = 1;\n');
  git('commit', '-qam', 'after');
  const data = JSON.parse(rejected('check', '--diff', 'HEAD^..HEAD', '--format', 'json').stdout);
  assert.equal(data.analysisStatus, 'incomplete');
  assert.equal(data.resolved.length, 0);
  const issues = data.coverage.omissions.filter(x => x.required && x.side === 'base');
  assert.deepEqual(issues.map(x => x.line), [1, 2]);
  assert.match(issues[0].message, /SOLID-I02 moved/);
  assert.match(issues[1].message, /SOLID-O03 was retired/);
  assert.match(rejected('explain', 'SOLID-D05').stderr, /moved to the advisory skill/);
  await write('solid.config.json', '{"rules":{"SOLID-D04":"off"}}');
  assert.match(rejected('check', '--all').stderr, /SOLID-D04 was retired/);
});
