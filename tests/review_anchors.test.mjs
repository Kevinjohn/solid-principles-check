import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

async function fixture(files, run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-review-anchors-'));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args,
  ], { cwd: root, encoding: 'utf8' }).trim();
  const put = async (file, source) => {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, source);
  };
  const prepare = options => checkSolid({ repoRoot: root, includePrepareContext: true, ...options });
  try {
    git('init', '-q', '-b', 'main');
    for (const [file, source] of Object.entries(files)) await put(file, source);
    git('add', '.');
    git('commit', '-qm', 'base');
    await run({ git, put, prepare });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('untracked production files have a full change range without exceeding the excerpt limit', async () => {
  await fixture({ 'base.ts': 'export const base = 1;\n' }, async ({ put, prepare }) => {
    await put('new.ts', Array.from({ length: 160 }, (_, i) => `export const value${i} = ${i};`).join('\n') + '\n');
    const result = await prepare({});
    const entry = result.prepareContext.changedContext['new.ts'];
    assert.equal(entry.sourceKind, 'changed');
    assert.deepEqual(entry.changeRanges, [{ start: 1, end: 160 }]);
    assert.deepEqual(entry.deletionRanges, []);
    assert.equal(entry.sourceLines.length, 120);
    assert.ok(entry.omittedLines > 0);
    assert.match(entry.diffExcerpt, /^\+export const value0/m);
  });
});

test('zero-addition deletions retain surviving boundaries alongside separate additions', async () => {
  const before = [
    '// removed at start', 'export const a = 1;', '// removed in middle',
    'export const b = 2;', 'export const c = 3;', '// replace this',
    'export const d = 4;', '// removed at end',
  ].join('\n') + '\n';
  const after = [
    'export const a = 1;', 'export const b = 2;', 'export const c = 3;',
    '// replacement', 'export const d = 4;',
  ].join('\n') + '\n';
  await fixture({ 'entry.ts': before }, async ({ git, put, prepare }) => {
    await put('entry.ts', after);
    git('commit', '-qam', 'change');
    const result = await prepare({ diffSpec: 'HEAD~1..HEAD' });
    const entry = result.prepareContext.changedContext['entry.ts'];
    assert.deepEqual(entry.changeRanges, [{ start: 4, end: 4 }]);
    assert.deepEqual(entry.deletionRanges, [
      { start: 1, end: 1 }, { start: 1, end: 2 }, { start: 5, end: 5 },
    ]);
    assert.match(entry.diffExcerpt, /^ export const a = 1;/m);
    assert.match(entry.diffExcerpt, /^\+\/\/ replacement/m);
    assert.doesNotMatch(entry.diffExcerpt, /^\+export const [abd] =/m);
  });
});

test('late deletion boundaries receive excerpt priority in long files', async () => {
  const prefix = Array.from({ length: 155 }, (_, i) => `export const value${i} = ${i};`);
  const before = [...prefix, '// guard removed', 'export function run() { return 1; }'].join('\n') + '\n';
  const after = [...prefix, 'export function run() { return 1; }'].join('\n') + '\n';
  await fixture({ 'entry.ts': before }, async ({ git, put, prepare }) => {
    await put('entry.ts', after);
    git('commit', '-qam', 'remove guard');
    const result = await prepare({ diffSpec: 'HEAD~1..HEAD' });
    const entry = result.prepareContext.changedContext['entry.ts'];
    assert.deepEqual(entry.changeRanges, []);
    assert.deepEqual(entry.deletionRanges, [{ start: 155, end: 156 }]);
    for (const line of [155, 156]) assert.ok(entry.sourceLines.some(row => row.line === line));
    assert.ok(entry.omittedLines > 0);
    assert.doesNotMatch(entry.diffExcerpt, /^\+/m);
  });
});

test('unchanged affected files expose only actual mechanical finding anchors', async () => {
  await fixture({
    'a.ts': 'import "./foo";\nexport const result = 1;\n',
    'foo.ts': 'export const x = 1;\n',
    'foo/index.ts': 'import "../a";\n',
  }, async ({ git, prepare }) => {
    git('rm', 'foo.ts');
    git('commit', '-qm', 'delete direct resolution');
    const result = await prepare({ diffSpec: 'HEAD~1..HEAD' });
    const entry = result.prepareContext.changedContext['a.ts'];
    const findings = result.findings.filter(item => item.file === 'a.ts');
    assert.ok(findings.length > 0);
    assert.equal(entry.sourceKind, 'affected');
    assert.deepEqual(entry.changeRanges, []);
    assert.deepEqual(entry.deletionRanges, []);
    assert.deepEqual(entry.affectedLines, [...new Set(findings.map(item => item.line))].sort((a, b) => a - b));
    for (const line of entry.affectedLines) assert.ok(entry.sourceLines.some(row => row.line === line));
    assert.ok(result.prepareContext.omittedFiles.some(item =>
      item.file === 'foo.ts' && item.reason === 'deleted-source-unavailable'));
  });
});

test('a removed source with no surviving affected source remains a no-source skip', async () => {
  await fixture({ 'gone.ts': 'export const value = 1;\n' }, async ({ git, prepare }) => {
    git('rm', 'gone.ts');
    git('commit', '-qm', 'delete source');
    const result = await prepare({ diffSpec: 'HEAD~1..HEAD' });
    assert.equal(result.prepareContext.recommendedReviewMode, 'skip-no-source');
    assert.deepEqual(Object.keys(result.prepareContext.changedContext), []);
  });
});

test('many deletion boundaries are bounded and their omissions are explicit', async () => {
  const values = Array.from({ length: 65 }, (_, i) => `export const value${i} = ${i};`);
  const before = values.flatMap((line, i) => [`// removed ${i}`, line]).join('\n') + '\n';
  const after = values.join('\n') + '\n';
  await fixture({ 'entry.ts': before }, async ({ git, put, prepare }) => {
    await put('entry.ts', after);
    git('commit', '-qam', 'remove comments');
    const result = await prepare({ diffSpec: 'HEAD~1..HEAD' });
    const entry = result.prepareContext.changedContext['entry.ts'];
    assert.equal(entry.deletionRanges.length, 60);
    assert.equal(entry.omittedDeletionRanges, 5);
    assert.deepEqual(entry.changeRanges, []);
    assert.ok(entry.sourceLines.length <= 120);
    assert.doesNotMatch(entry.diffExcerpt, /^\+/m);
  });
});
