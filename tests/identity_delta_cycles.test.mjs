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
  return { root, git, put, commit, check };
}

function cycles(report) {
  return report.findings.filter((item) => item.ruleId === 'SOLID-D01');
}

test('F082 merge of two cycles keeps both old witnesses and reports the merged cycle', async (t) => {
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

test('F082 splitting a component into two surviving cycles keeps both active', async (t) => {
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

test('F082 pure rename preserves the directed cycle identity', async (t) => {
  const f = fixture(t, { 'a.ts': 'import "./b";', 'b.ts': 'import "./a";' });
  f.git('mv', 'a.ts', 'z.ts');
  f.put('b.ts', 'import "./z";');
  f.commit();
  const renamed = await f.check();
  assert.deepEqual(cycles(renamed), []);
  assert.deepEqual(renamed.resolved, []);
  assert.equal((await f.check({ scanAll: true, diffSpec: null })).summary.laws, 1);
});

test('F083 D04 rename and removal preserve exactly the removed target across reversed import order', async (t) => {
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

test('F083 S05 module identity survives line-only and path-only changes', async (t) => {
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
