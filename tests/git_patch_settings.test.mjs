import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';
import { primaryAnchor } from '../skills/solid-pr-review/scripts/scope.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-git-patch-settings-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', ...args,
  ], { cwd: root, encoding: 'utf8' }).trim();
  const put = async (file, contents) => {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents);
  };
  const commit = message => {
    git('add', 'source.ts');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const prepare = async () => checkSolid({
    repoRoot: root, diffSpec: 'HEAD~1..HEAD', includePrepareContext: true,
  });
  git('init', '-q', '-b', 'main');
  return { root, git, put, commit, prepare };
}

test('inter-hunk settings cannot widen changed source ranges', async t => {
  const f = await fixture(t);
  const original = Array.from({ length: 12 }, (_, i) => `export const item${i} = ${i};`);
  await f.put('source.ts', original.join('\n') + '\n');
  f.commit('base');
  f.git('config', 'diff.interHunkContext', '10');
  const changed = [...original];
  changed[1] = 'export const changed1 = 1;';
  changed[7] = 'export const changed7 = 7;';
  await f.put('source.ts', changed.join('\n') + '\n');
  f.commit('two edits');

  const result = await f.prepare();
  const entry = result.prepareContext.changedContext['source.ts'];
  assert.deepEqual(entry.changeRanges, [{ start: 2, end: 2 }, { start: 8, end: 8 }]);
  assert.equal(primaryAnchor(entry, 2), 'changed');
  assert.equal(primaryAnchor(entry, 8), 'changed');
  assert.equal(primaryAnchor(entry, 5), null);
});

test('submodule log settings cannot desynchronize following source paths', async t => {
  const f = await fixture(t);
  await f.put('source.ts', 'export const first = 1;\nexport const second = 1;\n');
  const firstCommit = f.commit('initial source');
  await f.put('source.ts', 'export const first = 2;\nexport const second = 1;\n');
  const secondCommit = f.commit('second pointer target');
  await f.put('source.ts', 'export const first = 1;\nexport const second = 1;\n');
  f.git('update-index', '--add', '--cacheinfo', `160000,${firstCommit},nested`);
  f.commit('submodule baseline');
  f.git('config', 'diff.submodule', 'log');
  f.git('update-index', '--add', '--cacheinfo', `160000,${secondCommit},nested`);
  await f.put('source.ts', 'export const first = 1;\nexport const second = 2;\n');
  f.commit('submodule and source change');
  assert.match(f.git('diff', '--raw', 'HEAD~1', 'HEAD'), /^:160000 160000 .*M\tnested\n.*M\tsource.ts$/);

  const result = await f.prepare();
  const entry = result.prepareContext.changedContext['source.ts'];
  assert.deepEqual(entry.changeRanges, [{ start: 2, end: 2 }]);
  assert.equal(primaryAnchor(entry, 2), 'changed');
  assert.equal(primaryAnchor(entry, 1), null);
});

test('configured text conversion cannot shift source coordinates', async t => {
  const f = await fixture(t);
  await f.put('.gitattributes', '*.ts diff=shift\n');
  f.git('add', '.gitattributes');
  await f.put('source.ts', 'export const first = 1;\nexport const second = 1;\n');
  f.commit('base');
  f.git('config', 'diff.shift.textconv', `awk 'BEGIN {print "display header"} {print}'`);
  await f.put('source.ts', 'export const first = 1;\nexport const second = 2;\n');
  f.commit('source edit');

  const result = await f.prepare();
  const entry = result.prepareContext.changedContext['source.ts'];
  assert.deepEqual(entry.changeRanges, [{ start: 2, end: 2 }]);
  assert.equal(primaryAnchor(entry, 2), 'changed');
  assert.equal(primaryAnchor(entry, 1), null);
});

test('forced terminal colors cannot hide source edits', async t => {
  const f = await fixture(t);
  await f.put('source.ts', 'export const a = 1;\nexport const b = 1;\n');
  f.commit('base');
  await f.put('source.ts', 'export const a = 1;\nexport const b = 2;\n');
  f.commit('update b');
  f.git('config', 'color.ui', 'always');
  const result = await f.prepare();
  assert.deepEqual(result.prepareContext.changedContext['source.ts'].changeRanges, [{ start: 2, end: 2 }]);
});
