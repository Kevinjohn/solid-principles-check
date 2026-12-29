import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkSolid } from '../src/index.mjs';

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'solid-identity-delta-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Identity fixture', '-c', 'user.email=identity@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${join(root, 'no-hooks')}`, ...args,
  ], { cwd: root, encoding: 'utf8' }).trim();
  const put = (file, content) => {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content + '\n');
  };
  const commit = (changes = {}) => {
    for (const [file, content] of Object.entries(changes)) {
      if (content === null) git('rm', '-f', file);
      else put(file, content);
    }
    git('add', '-A');
    git('commit', '-qm', 'Fixture', '--allow-empty');
  };
  git('init', '-q', '-b', 'main');
  for (const [file, content] of Object.entries(files)) put(file, content);
  commit();
  const check = (options = {}) => checkSolid({ repoRoot: root, diffSpec: 'HEAD~1...HEAD', failOn: 'error', ...options });
  const changedPaths = () => git('diff', '--name-status', '-M', 'HEAD~1', 'HEAD');
  return { root, git, put, commit, check, changedPaths };
}

function cycles(report) {
  return report.findings.filter((item) => item.ruleId === 'SOLID-D01');
}

test('Merging two cycles keeps both old witnesses and reports the merged cycle', async (t) => {
  const f = fixture(t, {
    'a.ts': 'import "./b";', 'b.ts': 'import "./a";',
    'c.ts': 'import "./d";', 'd.ts': 'import "./c";',
  });
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 2);
  f.commit({ 'b.ts': 'import "./a"; import "./c";', 'd.ts': 'import "./c"; import "./a";' });
  const merged = await f.check();
  assert.equal(cycles(merged).length, 1);
  assert.deepEqual(merged.resolved, []);
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
});

test('Splitting a component into two surviving cycles keeps both active', async (t) => {
  const f = fixture(t, {
    'a.ts': 'import "./b";', 'b.ts': 'import "./c";',
    'c.ts': 'import "./d";', 'd.ts': 'import "./a";',
  });
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
  f.commit({ 'b.ts': 'import "./a";', 'd.ts': 'import "./c";' });
  const split = await f.check();
  assert.equal(cycles(split).length, 2);
  assert.deepEqual(split.resolved, []);
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 2);
});

test('A pure rename preserves the directed cycle identity', async (t) => {
  const f = fixture(t, { 'a.ts': 'import "./b";', 'b.ts': 'import "./a";' });
  f.git('mv', 'a.ts', 'z.ts');
  f.put('b.ts', 'import "./z";');
  f.commit();
  const renamed = await f.check();
  assert.deepEqual(cycles(renamed), []);
  assert.deepEqual(renamed.resolved, []);
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
});

test('D01 reports a new cyclic edge when a helper moves to a differently named path', async (t) => {
  const f = fixture(t, {
    'src/selection/index.js': 'import "./exit.js";',
    'src/selection/exit.js': 'import "../emptyOf.js";',
    'src/emptyOf.js': 'import "./selection/index.js";',
  });
  f.commit({
    'src/emptyOf.js': null,
    'src/selection/exit.js': 'import "./blank.js";',
    'src/selection/blank.js': 'import "./index.js";',
  });

  const result = await f.check();
  assert.equal(result.exitCode, 1);
  assert.match(cycles(result)[0].message, /^Newly cyclic import \(other imports were already cyclic\):/);
  assert.deepEqual(cycles(result).map(({ file, line, metrics }) => [file, line, metrics.witness]), [
    ['src/selection/blank.js', 1, ['src/selection/blank.js', 'src/selection/index.js', 'src/selection/exit.js', 'src/selection/blank.js']],
  ]);
  assert.deepEqual(result.resolved, []);
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
});

test('D04 rename and removal preserve exactly the removed target across reversed import order', async (t) => {
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const files = {};
    for (let index = 0; index < 5; index += 1) files[`src/consumer${index}.ts`] = 'import {run} from "./service"; export const value=run()';
    for (let index = 0; index < 3; index += 1) files[`src/leaf${index}.ts`] = `export const value=${index}`;
    files['src/a.ts'] = 'import {value as a} from "./leaf0"; import {value as b} from "./leaf1"; import {value as c} from "./leaf2"; export const id=a+b+c';
    files['src/b.ts'] = files['src/a.ts'] + '; export const extra=2';
    files['src/service.ts'] = order.map((name) => `import {id as ${name.toUpperCase()}} from "./${name}";`).join('\n') + '\nexport function run(){return ' + order.map((name) => name.toUpperCase()).join('+') + '}';
    const f = fixture(t, files);
    assert.deepEqual((await f.check({ scanAll: true, diffSpec: null })).findings.filter((item) => item.ruleId === 'SOLID-D04').map((item) => item.symbol).sort(), ['src/a.ts', 'src/b.ts']);
    f.git('mv', 'src/a.ts', 'src/z.ts');
    f.put('src/service.ts', 'import {id as A} from "./z";\nexport function run(){return A}');
    f.commit();
    const delta = await f.check();
    assert.deepEqual(delta.findings.filter((item) => item.ruleId === 'SOLID-D04').map((item) => item.symbol), []);
    assert.deepEqual(delta.resolved.filter((item) => item.ruleId === 'SOLID-D04').map((item) => item.symbol), ['src/b.ts']);
  }
});

test('S05 module identity survives line-only and path-only changes', async (t) => {
  const config = JSON.stringify({ thresholds: { moduleMaxLocalImports: 1, constructorMaxParams: 1 } });
  const f = fixture(t, {
    'solid.config.json': config,
    'src/a.ts': 'import {dependency} from "./dependency"; export const output = dependency; export class Worker { constructor(value: typeof dependency) {} }',
    'src/dependency.ts': 'export const dependency = 1;',
  });
  const original = await f.check({ scanAll: true, diffSpec: null });
  assert.deepEqual(original.findings.filter((item) => item.ruleId === 'SOLID-S05').map((item) => [item.file, item.symbol]).sort(), [['src/a.ts', 'Worker'], ['src/a.ts', 'src/a.ts']]);
  f.commit({ 'src/a.ts': '\nimport {dependency} from "./dependency"; export const output = dependency; export class Worker { constructor(value: typeof dependency) {} }' });
  const lineOnly = await f.check();
  assert.deepEqual(lineOnly.findings.filter((item) => item.ruleId === 'SOLID-S05'), []);
  assert.deepEqual(lineOnly.resolved.filter((item) => item.ruleId === 'SOLID-S05'), []);
  f.git('mv', 'src/a.ts', 'src/z.ts');
  f.commit();
  const pathOnly = await f.check();
  assert.deepEqual(pathOnly.findings.filter((item) => item.ruleId === 'SOLID-S05'), []);
  assert.deepEqual(pathOnly.resolved.filter((item) => item.ruleId === 'SOLID-S05'), []);
  assert.deepEqual((await f.check({ scanAll: true, diffSpec: null })).findings.filter((item) => item.ruleId === 'SOLID-S05').map((item) => item.file), ['src/z.ts', 'src/z.ts']);
});

test('D01 points at the new dependency when both files in the cycle changed', async t => {
  const prior = 'import "./checks";\nexport const limit = 1;';
  const f = fixture(t, { 'build.ts': prior, 'checks.ts': 'export const ok = true;' });
  f.commit({
    'build.ts': '// Updated build options\n' + prior,
    'checks.ts': 'import { limit } from "./build";\nexport const ok = limit > 0;',
  });
  const result = await f.check();
  assert.equal(result.exitCode, 1);
  assert.deepEqual(cycles(result).map(({ file, line, metrics }) => [file, line, metrics.witness]), [
    ['checks.ts', 1, ['checks.ts', 'build.ts', 'checks.ts']],
  ]);
});

test('D01 cannot use an exception on an old import for a new reverse edge', async t => {
  const prior = '// solid-ignore(SOLID-D01): staged migration\nimport "./checks";';
  const f = fixture(t, { 'build.ts': prior, 'checks.ts': 'export const ready = true;' });
  f.commit({
    'build.ts': prior + '\nexport const version = 2;',
    'checks.ts': 'import "./build";\nexport const ready = true;',
  });
  const result = await f.check();
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.suppressed, []);
  assert.deepEqual(cycles(result).map(({ file, line }) => [file, line]), [['checks.ts', 1]]);
});

test('D01 selects an uncovered new edge when several imports close a cycle', async t => {
  const f = fixture(t, { 'a.ts': 'export const a = 1;', 'b.ts': 'export const b = 2;' });
  f.commit({
    'a.ts': '// solid-ignore(SOLID-D01): staged migration\nimport "./b";',
    'b.ts': 'import "./a";',
  });
  const result = await f.check();
  assert.equal(result.exitCode, 1);
  assert.deepEqual(cycles(result).map(({ file, line }) => [file, line]), [['b.ts', 1]]);
});

test('D01 maps an existing dependency through a rename before applying a new exception', async t => {
  const f = fixture(t, {
    'first.ts': 'import "./z";\nexport const limit = 1;\nexport const value = 2;',
    'z.ts': 'export const ready = true;',
  });
  f.git('mv', 'first.ts', 'a.ts');
  f.commit({ 'z.ts': '// solid-ignore(SOLID-D01): staged migration\nimport "./a";' });
  const result = await f.check();
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.suppressed.map(({ file, line }) => [file, line]), [['z.ts', 2]]);
});

test('D01 reactivates an existing edge even when a new cycle in the component is exempt', async t => {
  const imports = 'import "./a";\nimport "./c";';
  const f = fixture(t, {
    'a.ts': 'import "./b";',
    'b.ts': '// solid-ignore(SOLID-D01): pending extraction\n' + imports,
    'c.ts': 'export const ready = true;',
  });
  f.commit({
    'b.ts': imports,
    'c.ts': '// solid-ignore(SOLID-D01): staged migration\nimport "./b";',
  });
  const result = await f.check();
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.suppressed, []);
  const [item] = cycles(result);
  assert.equal(item.delta, 'reactivated');
  assert.equal(item.previousDeparture.reason, 'pending extraction');
  assert.equal(item.file, 'b.ts');
  assert.equal(item.line, 1);
  assert.deepEqual(item.metrics.witness, ['b.ts', 'a.ts', 'b.ts']);
  assert.match(item.message, /b\.ts -> a\.ts -> b\.ts/);
});

test('D01 compares eager loads under the same file selection policy on both sides', async t => {
  const f = fixture(t, {
    'solid.config.json': JSON.stringify({ ignore: ['a.ts'] }),
    'a.ts': 'import "./b";',
    'b.ts': 'export const ready = true;',
  });
  f.commit({
    'solid.config.json': JSON.stringify({ ignore: [] }),
    'b.ts': '// solid-ignore(SOLID-D01): staged migration\nimport "./a";',
  });
  const result = await f.check();
  assert.equal(result.analysisStatus, 'complete');
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.suppressed.map(({ file, line }) => [file, line]), [['b.ts', 2]]);
});

test('D01 keeps a JS helper to TypeScript port from creating a new cycle delta', async (t) => {
  const f = fixture(t, {
    'src/main.js': 'import "./helper.js"; export const ready = true;',
    'src/helper.js': 'import "./main.js"; export function helper(value) { return value; }',
  });
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
  const longComment = '// ' + 'ported helper documentation '.repeat(12);
  f.commit({
    'src/main.js': 'import "./helper.ts"; export const ready = true;',
    'src/helper.js': null,
    'src/helper.ts': `${longComment}\n${longComment}\nimport "./main.js";\nexport function helper(value: string): string { return value; }`,
  });
  assert.match(f.changedPaths(), /^D\tsrc\/helper\.js$/m);
  assert.match(f.changedPaths(), /^A\tsrc\/helper\.ts$/m);
  const delta = await f.check();
  assert.deepEqual(cycles(delta), []);
  assert.deepEqual(delta.resolved, []);
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
});

test('D01 keeps a module.js to module/index.js reorganization in the same cycle', async (t) => {
  const f = fixture(t, {
    'src/module.js': 'import "./helper.js"; export const ready = true;',
    'src/helper.js': 'import "./module.js"; export const helper = true;',
  });
  f.commit({
    'src/module.js': null,
    'src/module/index.js': 'import "../helper.js"; export const ready = true;',
    'src/helper.js': 'import "./module/index.js"; export const helper = true;',
  });
  assert.match(f.changedPaths(), /^D\tsrc\/module\.js$/m);
  assert.match(f.changedPaths(), /^A\tsrc\/module\/index\.js$/m);
  const delta = await f.check();
  assert.deepEqual(cycles(delta), []);
  assert.deepEqual(delta.resolved, []);
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
});

test('D01 still reports a newly introduced back edge during a same-stem port', async (t) => {
  const f = fixture(t, {
    'src/main.js': 'import "./helper.js"; export const ready = true;',
    'src/helper.js': 'export const helper = true;',
  });
  f.commit({
    'src/main.js': 'import "./helper.ts"; export const ready = true;',
    'src/helper.js': null,
    'src/helper.ts': 'import "./main.js"; export const helper: boolean = true;',
  });
  const result = await f.check();
  assert.equal(result.exitCode, 1);
  assert.deepEqual(cycles(result).map(({ file, line }) => [file, line]), [['src/helper.ts', 1]]);
  assert.deepEqual(result.resolved, []);
});

test('D01 reactivates a removed exception across a same-stem port', async (t) => {
  const f = fixture(t, {
    'src/main.js': '// solid-ignore(SOLID-D01): staged port\nimport "./helper.js";',
    'src/helper.js': 'import "./main.js";',
  });
  f.commit({
    'src/main.js': null,
    'src/main.ts': 'import "./helper.js";',
  });
  const result = await f.check();
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.suppressed, []);
  assert.equal(cycles(result).length, 1);
  assert.equal(cycles(result)[0].delta, 'reactivated');
  assert.equal(cycles(result)[0].previousDeparture.reason, 'staged port');
});

test('D01 does not join an ambiguous index reorganization to hide a new cycle', async (t) => {
  const f = fixture(t, {
    'src/module.js': 'import "./consumer.js"; export const ready = true;',
    'src/module/index.js': 'export const nested = true;',
    'src/consumer.js': 'import "./module.js";',
  });
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
  f.commit({
    'src/module.js': null,
    'src/consumer.js': 'import "./module/index.js";',
    'src/module/index.js': 'import "../consumer.js"; export const nested = true;',
  });
  const result = await f.check();
  assert.equal(result.exitCode, 1);
  assert.equal(cycles(result).length, 1);
  assert.deepEqual(result.resolved, []);
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
});

test('D01 does not join competing same-stem modules to hide a new cycle', async (t) => {
  const f = fixture(t, {
    'src/module.js': 'import "./consumer.js"; export const ready = true;',
    'src/module.jsx': 'export const other = true;',
    'src/consumer.js': 'import "./module.js";',
  });
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
  f.commit({
    'src/module.js': null,
    'src/consumer.js': 'import "./module.ts";',
    'src/module.ts': 'import "./consumer.js"; export const migrated: boolean = true;',
  });
  const result = await f.check();
  assert.equal(result.exitCode, 1);
  assert.equal(cycles(result).length, 1);
  assert.deepEqual(result.resolved, []);
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
});
