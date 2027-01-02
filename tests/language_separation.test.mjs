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
  const [review, verify] = instructions.split('## 5. Verify independently and report');
  assert.match(review, /entire `verify.json` queue to one verifier independent of all reviewers/);
  assert.match(verify, /separate decision for each candidate/);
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
  assert.ok((await read('SKILL.md')).includes('](bounded.md)'));
  const section = await read('bounded.md');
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

async function smallProject(t, files) {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-capabilities-'));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(repoRoot, name), source);
  return { repoRoot, scanAll: true, failOn: 'error' };
}

test('unrelated and empty registries never collect JS/TS inputs', async t => {
  const options = await smallProject(t, {
    'tsconfig.json': '{"extends":"./missing.json"}',
    'types.d.ts': 'export interface Writer {}',
    'sample.fixture': 'sample',
  });
  const registry = new AdapterRegistry();
  const empty = await checkSolid({ ...options, registry });
  assert.equal(empty.analysisStatus, 'unsupported');
  assert.deepEqual(empty.coverage.supportedRules, []);
  assert.ok(!empty.coverage.omissions.some(item => item.required));
  registry.register({
    id: 'fixture', extensions: ['.fixture'], mechanicalRuleIds: ['SOLID-S04'],
    async analyze({ sourceMap }) {
      assert.deepEqual([...sourceMap.keys()], ['sample.fixture']);
      return { files: [] };
    },
  });
  for (const project of [undefined, { isMetadata: () => false }]) {
    const result = await checkSolid({ ...options, registry: {
      project,
      canAnalyzeFile: file => registry.canAnalyzeFile(file),
      resolveForFile: file => registry.resolveForFile(file),
    } });
    assert.deepEqual([result.analysisStatus, result.exitCode], ['complete', 0]);
    assert.deepEqual(result.coverage.supportedRules, ['SOLID-S04']);
  }
});

test('an empty source selection preserves declared capabilities and cannot invent review coverage', async t => {
  const options = await smallProject(t, { 'README.md': 'Docs only' });
  for (const ids of [[], ['SOLID-S04']]) {
    const registry = new AdapterRegistry();
    if (ids.length) registry.register({ ...tsJsAdapter, mechanicalRuleIds: ids });
    const report = await checkSolid({ ...options, registry });
    assert.deepEqual(report.coverage.supportedRules, ids);
    await assert.rejects(checkSolid({ ...options, registry, includePrepareContext: true }), /full mechanical rule set/);
  }
  const standard = await checkSolid({ ...options, includePrepareContext: true });
  assert.deepEqual(standard.coverage.supportedRules, tsJsAdapter.mechanicalRuleIds);
  assert.equal(standard.prepareContext.recommendedReviewMode, 'skip-clean');
});

test('JS-only selection still supplies declarations referenced from JS', async t => {
  const options = await smallProject(t, {
    'caller.js': "import { write } from './writer.js';\nwrite('ok');",
    'writer.d.ts': 'export declare function write(value: string): void;',
  });
  const registry = new AdapterRegistry().register({ ...tsJsAdapter, extensions: ['.js'] });
  const result = await checkSolid({ ...options, registry, includePrepareContext: true, fullSource: true });
  assert.ok(result.prepareContext.availableContext.some(entry => entry.file === 'writer.d.ts' && entry.relation === 'import'));
});

test('the shared procedure contains the four workflow records and keeps proposed fixes out of the language guide', async () => {
  const instructions = await read('SKILL.md');
  const examples = text => [...text.matchAll(/^```json\n([\s\S]*?)\n```/gm)].map(match => JSON.parse(match[1]));
  assert.ok(instructions.includes('](audit-trail.md#recheck-previous-findings)'));
  assert.equal(examples(instructions).length, 1);
  const [candidate] = examples(instructions);
  const [departures, resolution] = examples(await read('audit-trail.md'));
  const [context] = examples(await read('bounded.md'));
  assert.deepEqual(Object.keys(departures[0]).sort(), ['file', 'id', 'line', 'reason', 'ruleId']);
  assert.ok(context.snapshotId && context.ranges[0].file);
  assert.ok(candidate.harm && candidate.correction && candidate.citations[0].text);
  assert.ok(resolution.key && resolution.reviewer && resolution.reason && resolution.citations[0].text);
  assert.doesNotMatch(await read('languages/ts-js.md'), /"correction"|"snapshotId"|"reviewer"/);
});
