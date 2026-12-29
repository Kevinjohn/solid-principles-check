import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

async function withProject(files, run) {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-preparation-coverage-'));
  try {
    for (const [file, contents] of Object.entries(files)) {
      const target = path.join(repoRoot, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, contents);
    }
    return await run(repoRoot);
  } finally {
    await fs.rm(repoRoot, { recursive: true, force: true });
  }
}

test('preparation groups more than fifteen eligible root sources and excludes tests and generated files', async () => {
  const expectedFiles = ['a.ts', 'b.ts', ...Array.from({ length: 14 }, (_, index) => `src/service/f${index}.ts`)];
  const files = Object.fromEntries(expectedFiles.map((file) => [file, 'export const value = 1;\n']));
  files['a.ts'] = "import './b';\nexport const a = 1;\n";
  files['b.ts'] = "import './a';\nexport const b = 1;\n";
  files['ignored.test.ts'] = 'export const testFile = 0;\n';
  files['src/service/generated.ts'] = '// @generated\nexport const generated = true;\n';

  await withProject(files, async (repoRoot) => {
    const result = await checkSolid({ repoRoot, scanAll: true, includePrepareContext: true });
    const preparation = result.prepareContext;
    assert.equal(result.analysisStatus, 'complete');
    assert.equal(result.summary.laws, 1);
    assert.equal(preparation.recommendedReviewMode, 'sharded-by-subsystem');
    assert.deepEqual(Object.keys(preparation.changedContext).sort(), expectedFiles.slice().sort());
    assert.deepEqual(preparation.subsystems['.'], ['a.ts', 'b.ts']);
    assert.deepEqual(preparation.subsystems['src/service'], expectedFiles.slice(2).sort());
    assert.equal(Object.values(preparation.subsystems).flat().length, expectedFiles.length);
    assert.equal(Object.values(preparation.subsystems).flat().includes('ignored.test.ts'), false);
    assert.equal(Object.values(preparation.subsystems).flat().includes('src/service/generated.ts'), false);
  });
});

test('preparation records exact omitted source ranges after the context line budget', async () => {
  const source = Array.from({ length: 150 }, (_, index) => `export const line${index + 1} = ${index + 1};`).join('\n') + '\n';
  await withProject({ 'long.ts': source }, async (repoRoot) => {
    const result = await checkSolid({ repoRoot, scanAll: true, includePrepareContext: true });
    const entry = result.prepareContext.changedContext['long.ts'];
    assert.ok(entry);
    assert.equal(entry.sourceLines.length, 120);
    assert.deepEqual(entry.omittedRanges, [{ start: 121, end: 150 }]);
    assert.equal(entry.omittedLines, 30);
  });
});

test('preparation distinguishes incomplete, unsupported-only and eligible clean recommendations', async () => {
  await withProject({ 'broken.ts': 'export const value = ;\n' }, async (repoRoot) => {
    const result = await checkSolid({ repoRoot, scanAll: true, includePrepareContext: true });
    assert.equal(result.analysisStatus, 'incomplete');
    assert.equal(result.prepareContext.recommendedReviewMode, 'skip-incomplete');
    assert.ok(result.coverage.omissions.some((item) => item.file === 'broken.ts' && item.reason === 'parse-error'));
  });

  await withProject({ 'worker.py': 'def run():\n    return 1\n' }, async (repoRoot) => {
    const result = await checkSolid({ repoRoot, scanAll: true, includePrepareContext: true });
    assert.equal(result.analysisStatus, 'unsupported');
    assert.equal(result.prepareContext.recommendedReviewMode, 'skip-unsupported');
    assert.deepEqual(result.prepareContext.unsupportedCodeFiles, ['worker.py']);
  });

  await withProject({ 'clean.ts': 'export const value = 1;\n' }, async (repoRoot) => {
    const result = await checkSolid({ repoRoot, scanAll: true, includePrepareContext: true });
    assert.equal(result.analysisStatus, 'complete');
    assert.equal(result.summary.totalActive, 0);
    assert.equal(result.prepareContext.recommendedReviewMode, 'single-pass');
    assert.equal(result.prepareContext.changedContext['clean.ts'].sourceKind, 'snapshot');
    assert.equal('reviewReasons' in result.prepareContext, false);
  });
});

test('clean mechanical results carry changed source and structural evidence for contextual review', async () => {
  const before = "import { Gateway } from './gateway.js';\nexport function price(amount: number) {\n  return amount;\n}\n";
  const after = "import { Gateway } from './gateway.js';\nexport function price(amount: number) {\n  const gateway = new Gateway();\n  return gateway.quote(amount);\n}\n";
  await withProject({
    'src/price.ts': before,
    'src/gateway.ts': 'export class Gateway { quote(amount: number) { return amount; } }\n',
    'src/clean.ts': 'export const double = (value: number) => value * 2;\n',
    'src/ignored.test.ts': 'export const privateTest = "test-only";\n',
    'README.md': 'Initial documentation\n',
  }, async (repoRoot) => {
    const git = (...args) => execFileSync('git', [
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(repoRoot, 'no-hooks'), ...args,
    ], { cwd: repoRoot, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'base');
    await fs.writeFile(path.join(repoRoot, 'src/price.ts'), after);
    await fs.writeFile(path.join(repoRoot, 'src/clean.ts'), 'export const double = (value: number) => value + value;\n');
    await fs.writeFile(path.join(repoRoot, 'src/ignored.test.ts'), 'export const privateTest = "changed-test-only";\n');
    git('add', '.');
    git('commit', '-qm', 'change');

    const result = await checkSolid({ repoRoot, diffSpec: 'HEAD~1...HEAD', includePrepareContext: true });
    assert.equal(result.analysisStatus, 'complete');
    assert.equal(result.summary.totalActive, 0);
    const prep = result.prepareContext;
    assert.equal(prep.recommendedReviewMode, 'single-pass');
    assert.equal(prep.changedProductionCodeCount, 2);
    assert.deepEqual(Object.keys(prep.changedContext).sort(), ['src/clean.ts', 'src/price.ts']);
    assert.equal('reviewReasons' in prep, false);
    const price = prep.changedContext['src/price.ts'];
    assert.equal(price.sourceKind, 'changed');
    assert.deepEqual(price.changeRanges, [{ start: 3, end: 4 }]);
    assert.match(price.diffExcerpt, /\+  const gateway = new Gateway\(\);/);
    assert.match(price.diffExcerpt, /\n import \{ Gateway \}/);
    assert.ok(price.imports.some(item => item.line === 1 && item.resolvedPath === 'src/gateway.ts' && item.hasRuntimeUse));
    assert.ok(price.functions.some(item => item.name === 'price' && item.line === 2));
    assert.ok(price.constructions.some(item => item.targetName === 'Gateway' && item.line === 3));
    assert.ok(prep.changedContext['src/clean.ts'].sourceLines.some(item => item.line === 1));
    assert.doesNotMatch(JSON.stringify(prep), /changed-test-only/);

    await fs.writeFile(path.join(repoRoot, 'README.md'), 'Updated documentation\n');
    git('add', 'README.md');
    git('commit', '-qm', 'documentation');
    const docs = await checkSolid({ repoRoot, diffSpec: 'HEAD~1...HEAD', includePrepareContext: true });
    assert.equal(docs.prepareContext.recommendedReviewMode, 'skip-clean');
    assert.deepEqual(Object.keys(docs.prepareContext.changedContext), []);
    assert.deepEqual(docs.prepareContext.nonCodeChangedFiles, ['README.md']);
  });
});

test('large edits retain the reported head line and deletion-only changes name the missing source', async () => {
  await withProject({ 'entry.ts': 'export const start = 1;\n' }, async repoRoot => {
    const git = (...args) => execFileSync('git', [
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(repoRoot, 'no-hooks'), ...args,
    ], { cwd: repoRoot });
    const check = () => checkSolid({ repoRoot, diffSpec: 'HEAD~1..HEAD', includePrepareContext: true });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'base');
    const source = [
      ...Array.from({ length: 155 }, (_, i) => 'const n' + i + ' = ' + i + ';'),
      'export function score(n: number) {',
      ...Array.from({ length: 81 }, (_, i) => '  if (n === ' + i + ') return n;'),
      '  return 0;', '}',
    ];
    await fs.writeFile(path.join(repoRoot, 'entry.ts'), source.join('\n'));
    git('commit', '-qam', 'large edit');
    const result = await check();
    assert.deepEqual(result.findings.map(item => [item.ruleId, item.line]), [['SOLID-S04', 156]]);
    const entry = result.prepareContext.changedContext['entry.ts'];
    assert.ok(entry.sourceLines.some(item => item.line === 156 && item.text === source[155]));
    assert.ok(entry.sourceLines.some(item => item.line === 1));
    assert.ok(entry.omittedLines > 0);
    git('rm', 'entry.ts');
    git('commit', '-qm', 'deletion');
    const { prepareContext } = await check();
    assert.equal(prepareContext.recommendedReviewMode, 'skip-no-source');
    assert.deepEqual(prepareContext.omittedFiles, [{ file: 'entry.ts', reason: 'deleted-source-unavailable' }]);
  });
});

test('snapshot and deletion-only preparation reserve late reactivated anchors', async () => {
  const source = '\n'.repeat(140) + 'interface Port { run(): void }\nclass Stub implements Port {\n' +
    '  run(): void { throw new Error("Not implemented"); }\n}\n';
  const suppressed = source.replace('  run()', '  // solid-ignore(SOLID-L01): temporary stub\n  run()');
  await withProject({ 'entry.ts': suppressed }, async repoRoot => {
    const git = (...args) => execFileSync('git', [
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(repoRoot, 'no-hooks'), ...args,
    ], { cwd: repoRoot });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'base');
    await fs.writeFile(path.join(repoRoot, 'entry.ts'), source);
    git('commit', '-qam', 'remove exception only');
    for (const options of [{ scanAll: true }, { diffSpec: 'HEAD~1..HEAD' }]) {
      const result = await checkSolid({ repoRoot, ...options, includePrepareContext: true });
      assert.deepEqual(result.findings.map(item => [item.ruleId, item.line]), [['SOLID-L01', 143]]);
      const entry = result.prepareContext.changedContext['entry.ts'];
      assert.deepEqual(entry.changeRanges, []);
      assert.equal(entry.sourceLines.length, 120);
      assert.ok(entry.sourceLines.some(item => item.line === 143 && item.text.includes('throw')));
    }
  });
});
