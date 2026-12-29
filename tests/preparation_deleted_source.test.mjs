import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkSolid } from '../src/index.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'solid-deleted-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Mechanical fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + join(root, 'no-hooks'), ...args,
  ], { cwd: root, encoding: 'utf8' }).trim();
  const put = (file, source) => {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source + '\n');
  };
  git('init', '-q', '-b', 'main');
  put('a.ts', 'import "./foo"; export const result = 1;');
  put('foo.ts', 'export const x = 1;');
  put('foo/index.ts', 'import "../a";');
  put('src/ignored.test.ts', 'export const testOnly = true;');
  put('unsupported.py', 'value = 1');
  put('README.md', 'documentation');
  git('add', '-f', '.');
  git('commit', '-qm', 'base');
  git('rm', 'foo.ts');
  git('rm', 'src/ignored.test.ts', 'unsupported.py', 'README.md');
  git('commit', '-qm', 'delete direct resolution');
  return root;
}

test('deleted targets retain mechanically affected callers and named preparation omissions', async t => {
  const repoRoot = fixture(t);
  const result = await checkSolid({ repoRoot, diffSpec: 'HEAD~1...HEAD', failOn: 'error', includePrepareContext: true });
  assert.equal(result.shouldFail, true);
  assert.deepEqual(result.findings.map(item => [item.ruleId, item.file]), [['SOLID-D01', 'a.ts']]);
  assert.ok(result.prepareContext.changedContext['a.ts'], 'the affected unchanged caller remains available');
  assert.ok(result.prepareContext.omittedFiles.some(item =>
    item.file === 'foo.ts' && item.reason === 'deleted-source-unavailable'));
  assert.equal(result.prepareContext.omittedFiles.some(item =>
    ['src/ignored.test.ts', 'unsupported.py', 'README.md'].includes(item.file)), false);
});
