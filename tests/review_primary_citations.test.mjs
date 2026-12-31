import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSolid } from '../src/index.mjs';

const script = fileURLToPath(new URL('../skills/solid-pr-review/scripts/report.mjs', import.meta.url));
const sha = 'a'.repeat(40);
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const write = async (file, value) => fs.writeFile(file, JSON.stringify(value));

async function fixture(t, base) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-primary-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args,
  ], { cwd: project });
  const put = async (file, source) => {
    const target = path.join(project, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, source);
  };
  git('init', '-q', '-b', 'main');
  for (const [file, source] of Object.entries(base)) await put(file, source);
  git('add', '.');
  git('commit', '-qm', 'base', '--allow-empty');
  return { root, project, put, git };
}

async function exercise({ root, project }, { file, line, rule, kind, unrelated, departure, check }) {
  const bundle = path.join(root, 'bundle.json');
  const prepared = await checkSolid({ repoRoot: project, includePrepareContext: true });
  await write(bundle, prepared);
  const entry = prepared.prepareContext.changedContext[file];
  assert.ok(entry, 'the real preparation includes the review file');
  check(prepared, entry);
  const source = n => {
    const row = entry.sourceLines.find(item => item.line === n);
    assert.ok(row, 'expected supplied line ' + n);
    return { file, ...row };
  };
  const directory = path.join(root, 'run');
  const departures = path.join(root, 'departures.json');
  if (departure) await write(departures, [{ id: 1, ruleId: rule, file, line, reason: 'Approved migration.' }]);
  const invoke = command => spawnSync(process.execPath, [
    script, command, bundle, sha, directory, ...(departure ? [departures] : []),
  ], { encoding: 'utf8' });
  const ok = command => {
    const result = invoke(command);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  };
  ok('init');
  const reviewFile = path.join(directory, 'review.json');
  const review = await read(reviewFile);
  for (const group of review.groups) {
    group.reviewer = 'reviewer';
    group.filesRead = [...group.files];
    for (const item of group.items) Object.assign(item, { status: 'pass', reason: 'Reviewed the supplied evidence.' });
  }
  const group = review.groups.find(item => item.files.includes(file));
  assert.ok(group);
  const item = group.items.find(item => item.id === rule);
  Object.assign(item, {
    status: departure ? 'departure' : 'fail',
    reason: 'The changed behavior has a concrete consequence.',
    candidates: [{
      citations: [source(line)], harm: 'The caller receives an uncontrolled dependency or scope.',
      correction: 'Restore the explicit dependency or scope.',
      ...(departure && { departureId: 1 }),
    }],
  });
  if (unrelated) {
    item.candidates[0].citations = [source(unrelated)];
    await write(reviewFile, review);
    const rejected = invoke('queue');
    assert.equal(rejected.status, 2, rejected.stderr);
    assert.match(rejected.stderr, /Primary citation/);
    item.candidates[0].citations = [source(line)];
  }
  await write(reviewFile, review);
  ok('queue');
  const verifyFile = path.join(directory, 'verify.json');
  const verification = await read(verifyFile);
  assert.equal(verification.decisions.length, 1);
  Object.assign(verification.decisions[0], {
    verifier: 'independent', observed: 'The cited code line exhibits the reported dependency or state.',
    verdict: 'verified', note: 'The supplied source supports the consequence.',
  });
  await write(verifyFile, verification);
  ok('build');
  const result = await read(path.join(directory, 'result', 'findings.json'));
  assert.equal(result.summary.verified, 1);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].anchorKind, kind);
  assert.equal(result.findings[0].citations[0].line, line);
  if (departure) assert.equal(result.findings[0].departureId, 1);
}

test('untracked production files have changed primary anchors', async t => {
  const f = await fixture(t, { 'existing.ts': 'export const existing = 1;\n' });
  await f.put('src/rate.ts', 'export function rate() {\n  return process.env.RATE;\n}\n');
  await exercise(f, {
    file: 'src/rate.ts', line: 2, rule: 'SOLID-D05', kind: 'changed',
    check: (_, entry) => {
      assert.equal(entry.sourceKind, 'changed');
      assert.ok(entry.changeRanges.some(range => range.start <= 2 && range.end >= 2));
    },
  });
});

test('deletion-only edits allow boundary anchors and reject unrelated unchanged lines', async t => {
  const source = [
    'interface Reader { list(tenant: string): string[]; }',
    'export class Store implements Reader {',
    '  list(tenant: string) {',
    '    let rows = ["a", "b"];',
    '',
    '    rows = rows.filter(row => row === tenant);',
    '  ',
    '    return rows;',
    '  }',
    '}',
    '',
  ].join('\n');
  const f = await fixture(t, { 'src/store.ts': source });
  await f.put('src/store.ts', source.replace('    rows = rows.filter(row => row === tenant);\n', ''));
  await exercise(f, {
    file: 'src/store.ts', line: 7, unrelated: 1, rule: 'SOLID-L03', kind: 'deletion',
    check: (_, entry) => {
      assert.deepEqual(entry.changeRanges, []);
      assert.deepEqual(entry.deletionRanges, [{ start: 4, end: 7 }]);
    },
  });
});

test('alias changes permit affected import anchors and approved departures', async t => {
  const config = target => JSON.stringify({ compilerOptions: { paths: { '@db': [target] } } });
  const f = await fixture(t, {
    'tsconfig.json': config('./src/ports/db.ts'),
    'solid.config.json': JSON.stringify({ layers: [
      { name: 'domain', include: ['src/domain/**'], disallow: ['infra'] },
      { name: 'infra', include: ['src/infra/**'] },
    ] }),
    'src/ports/db.ts': 'export class Db { connect() {} }\n',
    'src/infra/db.ts': 'export class Db { constructor() { connect(); } }\n',
    'src/domain/order.ts': "import { Db } from '@db';\nexport function order() { return new Db(); }\n",
  });
  await f.put('tsconfig.json', config('./src/infra/db.ts'));
  await exercise(f, {
    file: 'src/domain/order.ts', line: 1, unrelated: 2, rule: 'SOLID-D03', kind: 'affected', departure: true,
    check: (prepared, entry) => {
      assert.equal(entry.sourceKind, 'affected');
      assert.ok(prepared.findings.some(item => item.ruleId === 'SOLID-D02' && item.file === 'src/domain/order.ts' && item.line === 1));
      assert.ok(entry.affectedLines.includes(1));
    },
  });
});

test('whitespace replacement accepts nearest nonblank deletion evidence only', async t => {
  const source = [
    'interface Reader { list(tenant: string): string[]; }',
    'export function list(tenant: string): string[] {',
    '  if (!tenant) return [];',
    '  return loadAll();',
    '}',
    '',
  ].join('\n');
  const f = await fixture(t, { 'src/list.ts': source });
  await f.put('src/list.ts', source.replace('  if (!tenant) return [];\n', '  \n'));
  await exercise(f, {
    file: 'src/list.ts', line: 4, unrelated: 5, rule: 'SOLID-L03', kind: 'deletion',
    check: (_, entry) => {
      assert.ok(entry.deletionRanges.some(range => range.start <= 4 && range.end >= 4));
      assert.ok(entry.sourceLines.find(row => row.line === 3)?.text.trim() === '');
    },
  });
});

test('moved import with a changed runtime binding is reviewable and same-binding moves stay ineligible', async t => {
  const f = await fixture(t, {
    'first/app.ts': "import { createDb } from './db';\nexport const value = createDb();\n",
    'first/db.ts': 'export function createDb() { return {}; }\n',
    'second/db.ts': 'const shared = {}; export function createDb() { return shared; }\n',
    'db.ts': 'export function createDb() { return {}; }\n',
  });
  await fs.mkdir(path.join(f.project, 'second'), { recursive: true });
  f.git('mv', 'first/app.ts', 'second/app.ts');
  await exercise(f, {
    file: 'second/app.ts', line: 1, rule: 'SOLID-D06', kind: 'affected', unrelated: 2,
    check: (prepared, entry) => {
      assert.equal(prepared.prepareContext.recommendedReviewMode, 'single-pass');
      assert.ok(prepared.prepareContext.runtimeBindingChanges.some(change =>
        change.file === 'second/app.ts' && change.line === 1 &&
        change.specifier === './db' && change.before === 'first/db.ts' && change.after === 'second/db.ts'));
      assert.ok(entry.bindingLines.includes(1));
    },
  });

  const control = await fixture(t, {
    'first/app.ts': "import { createDb } from '../db';\nexport const value = createDb();\n",
    'db.ts': 'export function createDb() { return {}; }\n',
  });
  await fs.mkdir(path.join(control.project, 'second'), { recursive: true });
  control.git('mv', 'first/app.ts', 'second/app.ts');
  const prepared = await checkSolid({ repoRoot: control.project, includePrepareContext: true });
  assert.equal(prepared.prepareContext.runtimeBindingChanges.length, 0);
  const entry = prepared.prepareContext.changedContext['second/app.ts'];
  assert.ok(entry, 'the rename remains visible to review');
  assert.ok(!entry.bindingLines?.includes(1));
  assert.equal(entry.changeRanges.length, 0);
  assert.equal(entry.deletionRanges.length, 0);
  const bundle = path.join(control.root, 'bundle.json');
  await write(bundle, prepared);
  const directory = path.join(control.root, 'run');
  const invoke = command => spawnSync(process.execPath, [script, command, bundle, sha, directory], { encoding: 'utf8' });
  assert.equal(invoke('init').status, 0);
  const review = await read(path.join(directory, 'review.json'));
  for (const group of review.groups) {
    group.reviewer = 'reviewer';
    group.filesRead = [...group.files];
    for (const item of group.items) Object.assign(item, { status: 'pass', reason: 'Reviewed the supplied evidence.' });
  }
  const group = review.groups.find(item => item.files.includes('second/app.ts'));
  const item = group.items.find(item => item.id === 'SOLID-D06');
  Object.assign(item, {
    status: 'fail', reason: 'A moved import changes its shared state behavior.',
    candidates: [{
      citations: [{ file: 'second/app.ts', line: 1, text: entry.sourceLines.find(row => row.line === 1).text }],
      harm: 'The moved module unexpectedly shares mutable state.',
      correction: 'Keep the dependency binding unchanged.',
    }],
  });
  await write(path.join(directory, 'review.json'), review);
  const rejected = invoke('queue');
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /Primary citation/);
});

test('alias redirect with no layer policy reports changed runtime binding to review', async t => {
  const config = target => JSON.stringify({ compilerOptions: { paths: { '@db': [target] } } });
  const f = await fixture(t, {
    'tsconfig.json': config('./src/ports/db.ts'),
    'src/ports/db.ts': 'export class Db { constructor() {} }\n',
    'src/infra/db.ts': 'const shared = {}; export class Db { constructor() { return shared; } }\n',
    'src/domain/order.ts': "import { Db } from '@db';\nexport function order() { return new Db(); }\n",
  });
  await f.put('tsconfig.json', config('./src/infra/db.ts'));
  await exercise(f, {
    file: 'src/domain/order.ts', line: 1, rule: 'SOLID-D03', kind: 'affected', unrelated: 2,
    check: (prepared, entry) => {
      assert.deepEqual(prepared.findings, [], 'no mechanical layer policy masks this case');
      assert.equal(prepared.prepareContext.recommendedReviewMode, 'single-pass');
      assert.ok(prepared.prepareContext.runtimeBindingChanges.some(change =>
        change.file === 'src/domain/order.ts' && change.line === 1 &&
        change.specifier === '@db' && change.before === 'src/ports/db.ts' && change.after === 'src/infra/db.ts'));
      assert.ok(entry.bindingLines.includes(1));
    },
  });
});

test('formatting-only alias configuration change with the same resolved binding stays clean', async t => {
  const f = await fixture(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@db': ['./src/db.ts'] } } }),
    'src/db.ts': 'export class Db { constructor() {} }\n',
    'src/domain/order.ts': "import { Db } from '@db';\nexport function order() { return new Db(); }\n",
  });
  await f.put('tsconfig.json', '{\n  "compilerOptions": { "paths": { "@db": ["./src/db.ts"] } }\n}\n');
  const prepared = await checkSolid({ repoRoot: f.project, includePrepareContext: true });
  assert.deepEqual(prepared.findings, []);
  assert.equal(prepared.prepareContext.recommendedReviewMode, 'skip-clean');
  assert.deepEqual(prepared.prepareContext.runtimeBindingChanges, []);
  assert.equal(prepared.prepareContext.changedContext['src/domain/order.ts'], undefined);
});

test('config-only transition from type-erased to runtime-emitted import surfaces for review', async t => {
  const f = await fixture(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
    'src/dep.ts': 'globalThis.__sideEffect = true;\nexport interface Dep { id: string }\n',
    'src/domain/order.ts': "import { Dep } from '../dep';\nexport function idOf(dep: Dep) { return dep.id; }\n",
  });
  await f.put('tsconfig.json', JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }));
  await exercise(f, {
    file: 'src/domain/order.ts', line: 1, rule: 'SOLID-D06', kind: 'affected', unrelated: 2,
    check: (prepared, entry) => {
      assert.deepEqual(prepared.findings, []);
      assert.equal(prepared.prepareContext.recommendedReviewMode, 'single-pass');
      assert.ok(prepared.prepareContext.runtimeBindingChanges.some(change =>
        change.file === 'src/domain/order.ts' && change.line === 1 &&
        change.specifier === '../dep' && change.before === null && change.after === 'src/dep.ts'));
      assert.ok(entry.bindingLines.includes(1));
    },
  });
});

test('duplicate specifier bindings match exact lines and external package imports redirects surface for review', async t => {
  // Duplicate specifier: line 1 erased -> emitted while line 2 stays emitted; line 1 must be reported.
  const dup = await fixture(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
    'src/dep.ts': 'export interface Dep { id: string }\nexport const live = 1;\n',
    'src/app.ts': "import { Dep } from './dep';\nimport { live } from './dep';\nexport const run = (d: Dep) => d.id + live;\n",
  });
  await dup.put('tsconfig.json', JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }));
  const dupPrepared = await checkSolid({ repoRoot: dup.project, includePrepareContext: true });
  assert.ok(dupPrepared.prepareContext.runtimeBindingChanges.some(c =>
    c.file === 'src/app.ts' && c.line === 1 && c.before === null && c.after === 'src/dep.ts'));
  assert.ok(!dupPrepared.prepareContext.runtimeBindingChanges.some(c => c.line === 2));

  // External subpath import (`#db`) redirected from one external package to another.
  const ext = await fixture(t, {
    'package.json': JSON.stringify({ name: 'demo', imports: { '#db': 'pg' } }),
    'src/app.ts': "import db from '#db';\nexport const run = () => db;\n",
  });
  await ext.put('package.json', JSON.stringify({ name: 'demo', imports: { '#db': 'mysql2' } }));
  const extPrepared = await checkSolid({ repoRoot: ext.project, includePrepareContext: true });
  assert.equal(extPrepared.prepareContext.recommendedReviewMode, 'single-pass');
  assert.ok(extPrepared.prepareContext.runtimeBindingChanges.some(c =>
    c.file === 'src/app.ts' && c.line === 1 && c.specifier === '#db' &&
    c.beforeExternal === 'pg' && c.afterExternal === 'mysql2'));
  assert.ok(extPrepared.prepareContext.changedContext['src/app.ts'].bindingLines.includes(1));
});
