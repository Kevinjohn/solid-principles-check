import assert from 'node:assert/strict';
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

test('preparation distinguishes incomplete, unsupported-only and clean recommendations', async () => {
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
    assert.equal(result.prepareContext.recommendedReviewMode, 'skip-clean');
  });
});
