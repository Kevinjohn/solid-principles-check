import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';
import { isTestFilePath } from '../src/adapters/ts-js/paths.mjs';

async function withProject(files, run) {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-type-test-selection-'));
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

test('declaration test fixtures are excluded from coverage and preparation context', async () => {
  const fixture = "import './index';\nexport {};\n";
  await withProject({
    'typings/commander-tests.ts': fixture,
    'typings/index.d.ts': 'export interface Options { enabled: boolean; }\n',
    'typings/runner-tests.tsx': fixture,
    'typings/runner.d.ts': 'export interface Runner { run(): void; }\n',
  }, async (repoRoot) => {
    const result = await checkSolid({ repoRoot, scanAll: true, includePrepareContext: true });
    assert.equal(result.analysisStatus, 'complete', JSON.stringify(result.coverage.omissions));
    assert.equal(result.coverage.omissions.some(({ reason }) => reason === 'unresolved-local-import'), false);
    assert.ok(result.coverage.omissions.every(({ required }) => required !== true));
    assert.deepEqual(result.coverage.omissions.filter(item => item.reason === 'test').map(item => item.file).sort(),
      ['typings/commander-tests.ts', 'typings/runner-tests.tsx']);
    assert.equal(result.prepareContext.changedContext['typings/commander-tests.ts'], undefined);
    assert.equal(result.prepareContext.changedContext['typings/runner-tests.tsx'], undefined);
  });
});

test('type test matching stays limited to TypeScript test suffixes in declaration directories', () => {
  assert.equal(isTestFilePath('typings/commander-tests.ts'), true);
  assert.equal(isTestFilePath('typings/runner-tests.tsx'), true);
  assert.equal(isTestFilePath('src/blood-tests.ts'), false);
  assert.equal(isTestFilePath('types/models.ts'), false);
  assert.equal(isTestFilePath('src/types/blood-tests.ts'), false);
  assert.equal(isTestFilePath('types/blood-tests.ts'), false);
  assert.equal(isTestFilePath('src/typings/blood-tests.ts'), false);
  assert.equal(isTestFilePath('src/types/health/blood-tests.ts'), false);
  assert.equal(isTestFilePath('typings/commander-tests.js'), false);
});

test('production unresolved imports still make checkSolid incomplete', async () => {
  await withProject({
    'src/index.ts': "export * from './types/blood-tests';\n",
    'src/types/blood-tests.ts': "import './missing';\nexport const production = true;\n",
  }, async (repoRoot) => {
    const result = await checkSolid({ repoRoot, scanAll: true });
    assert.equal(result.analysisStatus, 'incomplete');
    assert.equal(result.exitCode, 2);
    assert.ok(result.coverage.omissions.some(({ file, reason, required }) =>
      file === 'src/types/blood-tests.ts' && reason === 'unresolved-local-import' && required === true));
  });
});
