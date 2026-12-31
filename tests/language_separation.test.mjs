import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry, checkSolid, createDefaultRegistry, DEFAULT_RULES, tsJsAdapter } from '../src/index.mjs';
import { loadScope } from '../skills/solid-pr-review/scripts/scope.mjs';

const skill = new URL('../skills/solid-pr-review/', import.meta.url);
const read = name => fs.readFile(new URL(name, skill), 'utf8');

test('the JS/TS adapter declares exactly the existing mechanical checks and extensions', async () => {
  const checklist = JSON.parse(await read('checklist.json'));
  const ids = checklist.filter(item => item.kind === 'mechanical').map(item => item.id);
  assert.deepEqual(tsJsAdapter.mechanicalRuleIds, ids);
  assert.deepEqual(ids, DEFAULT_RULES.map(rule => rule.id));
  assert.deepEqual(tsJsAdapter.extensions, ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
  assert.equal(createDefaultRegistry().canAnalyzeFile('unsupported.unknown'), false);
});

test('both review passes have the same language guidance without extending the checklist', async () => {
  const instructions = await read('SKILL.md');
  const guide = await read('languages/ts-js.md');
  const ids = new Set(JSON.parse(await read('checklist.json')).map(item => item.id));
  const [review, verify] = instructions.split('## 6. Verify independently and report');
  for (const pass of [review, verify]) assert.ok(pass.includes('languages/ts-js.md'));
  for (const [, id] of guide.matchAll(/^### (SOLID-\w+)$/gm)) assert.ok(ids.has(id), id);
  assert.match(guide, /@ts-expect-error/);
  assert.match(guide, /process\.env\.RATE/);
  for (const shared of [instructions, await read('cookbook.md'), await read('rubrics.md')]) {
    assert.doesNotMatch(shared, /@ts-expect-error|process\.env\.RATE|tsconfig|node_modules|\binstanceof\b|\btrx\?/);
  }
});

async function fixture(t) {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-profile-'));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  const files = {
    'tsconfig.json': '{"extends":"./shared.json"}',
    'shared.json': '{"compilerOptions":{"allowJs":true}}',
    'solid.config.json': JSON.stringify({
      thresholds: { functionMaxLines: 3, functionMaxComplexity: 3 },
      layers: [
        { name: 'domain', include: ['domain/**'], disallow: ['infra'] },
        { name: 'infra', include: ['infra/**'] },
      ],
    }),
    'types.d.ts': 'export interface Writer { write(value: string): void; }',
    'order.test.ts': "import './domain/order.js';",
    'infra/store.js': "import '../domain/order.js'; export const store = () => {};",
    'domain/order.ts': `import { store } from '../infra/store.js';
import type { Writer } from '../types.js';
export class ReadOnly implements Writer {
  write(value: string) { throw new Error('Not implemented'); }
}
class Base { read(): string { return ''; } }
class Derived extends Base {
  // @ts-expect-error incompatible return type
  read(): number { return 1; }
}
export function clamp(value: number) {
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}
export const persist = store;`,
  };
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(repoRoot, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text + '\n');
  }
  return { repoRoot, scanAll: true, failOn: 'error', includePrepareContext: true, fullSource: true };
}

test('v0.7.0 mixed JS/TS findings, evidence selection and exit status stay stable', async t => {
  const options = await fixture(t);
  const result = await checkSolid(options);
  assert.deepEqual([result.analysisStatus, result.exitCode], ['complete', 1]);
  assert.deepEqual(result.findings.map(f => [f.ruleId, f.file, f.line]), [
    ['SOLID-D01', 'domain/order.ts', 1],
    ['SOLID-D02', 'domain/order.ts', 1],
    ['SOLID-L01', 'domain/order.ts', 4],
    ['SOLID-L02', 'domain/order.ts', 9],
    ['SOLID-S04', 'domain/order.ts', 11],
  ]);
  assert.equal(result.findings[3].message,
    '"Derived.read" suppresses TypeScript diagnostic TS2416 for an incompatible contract signature.');
  assert.deepEqual(result.prepareContext.availableContext, [
    { file: 'domain/order.ts', relation: 'changed' },
    { file: 'infra/store.js', relation: 'changed' },
    { file: 'types.d.ts', relation: 'import', via: 'domain/order.ts' },
    { file: 'order.test.ts', relation: 'test', via: 'domain/order.ts' },
  ]);
  await fs.unlink(path.join(options.repoRoot, 'shared.json'));
  const gap = await checkSolid(options);
  assert.deepEqual([gap.analysisStatus, gap.exitCode], ['incomplete', 2]);
  assert.ok(gap.coverage.omissions.some(item => item.file === 'shared.json' && item.reason === 'extended-config-missing'));
});

test('restricting adapter capabilities limits default evaluation and reported coverage together', async t => {
  const options = await fixture(t);
  const registry = new AdapterRegistry().register({ ...tsJsAdapter, mechanicalRuleIds: ['SOLID-S04'] });
  const result = await checkSolid({ repoRoot: options.repoRoot, scanAll: true, failOn: options.failOn, registry });
  assert.deepEqual(result.coverage.supportedRules, ['SOLID-S04']);
  assert.deepEqual(result.findings.map(f => f.ruleId), ['SOLID-S04']);
  assert.equal(result.exitCode, 0);
});

test('legacy adapters and forwarding registries retain project evidence and missing config errors', async t => {
  const options = await fixture(t);
  const { id, extensions, analyze } = tsJsAdapter;
  const original = createDefaultRegistry();
  const registries = [
    new AdapterRegistry().register({ id, extensions, analyze }),
    {
      canAnalyzeFile: file => original.canAnalyzeFile(file),
      resolveForFile: file => original.resolveForFile(file),
      listAdapters: () => original.listAdapters(),
    },
  ];
  for (const registry of registries) {
    const result = await checkSolid({ ...options, registry });
    assert.ok(result.findings.some(finding => finding.ruleId === 'SOLID-L01'));
    assert.ok(result.prepareContext.availableContext.some(entry => entry.file === 'types.d.ts'));
  }
  await fs.unlink(path.join(options.repoRoot, 'shared.json'));
  for (const registry of registries) {
    const gap = await checkSolid({ ...options, registry });
    assert.deepEqual([gap.analysisStatus, gap.exitCode], ['incomplete', 2]);
    assert.ok(gap.coverage.omissions.some(item => item.reason === 'extended-config-missing'));
  }
});

test('an unused adapter cannot enable rules on another adapter’s files', async t => {
  const { repoRoot } = await fixture(t);
  const registry = new AdapterRegistry().register({
    ...tsJsAdapter, extensions: ['.js', '.ts'], mechanicalRuleIds: ['SOLID-S04'],
  });
  const options = { repoRoot, scanAll: true, failOn: 'error', registry };
  const before = await checkSolid(options);
  registry.register({ ...tsJsAdapter, extensions: ['.mjs'] });
  const after = await checkSolid(options);
  assert.deepEqual(after.coverage.supportedRules, ['SOLID-S04']);
  assert.deepEqual(after.findings, before.findings);
  assert.equal(after.exitCode, 0);

  await fs.writeFile(path.join(repoRoot, 'other.mjs'), 'export const value = 1;');
  await assert.rejects(checkSolid(options), /different mechanical rule sets/);
});

test('partial capabilities cannot produce a preparation that the review workflow would reject', async t => {
  const options = await fixture(t);
  const registry = new AdapterRegistry().register({ ...tsJsAdapter, mechanicalRuleIds: ['SOLID-S04'] });
  await assert.rejects(checkSolid({ ...options, registry }), /full mechanical rule set/);
  await assert.rejects(checkSolid({ ...options, rules: [DEFAULT_RULES[0]] }), /full mechanical rule set/);

  // Explicit policy disables remain accounted for and pass the real bundle validator.
  const policy = path.join(options.repoRoot, 'solid.config.json');
  await fs.writeFile(policy, JSON.stringify({ rules: { 'SOLID-L01': 'off' } }));
  const bundle = await checkSolid(options);
  assert.deepEqual(bundle.disabledRuleIds, ['SOLID-L01']);
  const file = path.join(options.repoRoot, 'bundle.json');
  await fs.writeFile(file, JSON.stringify(bundle));
  assert.doesNotThrow(() => loadScope(file, 'a'.repeat(40)));
});

test('the shared procedure requires operator approval and a fresh run for additional context', async () => {
  const section = (await read('SKILL.md')).split('## 3. Evidence mode')[1].split('## 4.')[0];
  assert.match(section, /Only the operator can approve additional disclosure/);
  assert.match(section, /start a new run.*--context/);
  assert.match(section, /same snapshot/);
});

test('legacy JS/TS registration cannot silently pass a refusal behind a path alias', async t => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-legacy-alias-'));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(repoRoot, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { paths: { '@app/*': ['./*.ts'] } },
  }));
  await fs.writeFile(path.join(repoRoot, 'type.ts'), 'export interface Writer { write(): void; }');
  await fs.writeFile(path.join(repoRoot, 'implementation.ts'), `import type { Writer } from '@app/type';
export class ReadOnly implements Writer {
  write() { throw new Error('Not implemented'); }
}`);
  const { id, extensions, analyze } = tsJsAdapter;
  const registry = new AdapterRegistry().register({ id, extensions, analyze });
  const result = await checkSolid({ repoRoot, registry, scanAll: true, failOn: 'error' });
  assert.deepEqual(result.findings.map(item => [item.ruleId, item.file, item.line]), [
    ['SOLID-L01', 'implementation.ts', 3],
  ]);
  assert.deepEqual([result.analysisStatus, result.exitCode], ['complete', 1]);
});
