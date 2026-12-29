import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkSolid } from '../src/index.mjs';
import { createSnapshotProject } from '../src/adapters/ts-js/project.mjs';

test('malformed paths entries are diagnosed and valid aliases remain usable', () => {
  const sources = new Map([
    ['tsconfig.json', JSON.stringify({ compilerOptions: { paths: {
      broken: true,
      partial: ['./src/*', 1],
      '@local/*': ['./src/*'],
    } } })],
    ['src/main.ts', "import 'broken'; import 'partial'; import '@local/target';"],
    ['src/target.ts', 'export const target = 1;'],
  ]);

  const project = createSnapshotProject({ files: ['src/main.ts'], sources });

  assert.equal(project.resolveModule('src/main.ts', '@local/target'), 'src/target.ts');
  assert.equal(project.resolveModule('src/main.ts', 'broken'), null);
  assert.equal(project.resolveModule('src/main.ts', 'partial'), null);
  assert.deepEqual(project.projectDiagnostics.map(({ file, code, message }) => ({ file, code, message })), [
    { file: 'tsconfig.json', code: 5024, message: "Compiler option 'paths.broken' requires a value of type string[]." },
    { file: 'tsconfig.json', code: 5024, message: "Compiler option 'paths.partial' requires a value of type string[]." },
  ]);
});

test('malformed paths supplied by a preset are diagnosed through the project API', () => {
  const sources = new Map([
    ['tsconfig.json', JSON.stringify({ extends: '@fixture/preset/config.json' })],
    ['src/main.ts', "import 'broken'; import '@local/target';"],
    ['src/target.ts', 'export const target = 1;'],
  ]);
  const compilerPresets = new Map([
    ['node_modules/@fixture/preset/config.json', JSON.stringify({ compilerOptions: {
      baseUrl: '../../..',
      paths: {
        broken: [1],
        '@local/*': ['./src/*'],
      },
    } })],
  ]);

  const project = createSnapshotProject({ files: ['src/main.ts'], sources, compilerPresets });

  assert.equal(project.resolveModule('src/main.ts', '@local/target'), 'src/target.ts');
  assert.equal(project.resolveModule('src/main.ts', 'broken'), null);
  assert.deepEqual(project.projectDiagnostics.map(({ file, code, message }) => ({ file, code, message })), [
    { file: 'tsconfig.json', code: 5024, message: "Compiler option 'paths.broken' requires a value of type string[]." },
  ]);
  assert.equal(project.sourceFiles.has('node_modules/@fixture/preset/config.json'), false);
});

test('empty or invalid path mappings leave the comparison incomplete', async t => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-invalid-paths-'));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(repoRoot, 'main.ts'), "import 'foo';");
  for (const [paths, code] of [
    [{ foo: [] }, 5066], [{ 'foo**': ['./src/*'] }, 5061], [{ foo: ['./src/**'] }, 5062],
    [{ foo: true }, 5024], [{ foo: [1] }, 5024],
  ]) {
    await fs.writeFile(path.join(repoRoot, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths } }));
    const result = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
    assert.equal(result.exitCode, 2);
    assert.ok(result.coverage.omissions.some(item => item.required &&
      item.reason === 'invalid-compiler-config' && item.file === 'tsconfig.json' && item.code === code));
  }
});

test('init rejects an empty explicit target before writing any file', async t => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-init-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../bin/solid-principles-check.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'init', '--target', ''], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Empty option --target/);
  assert.deepEqual(await fs.readdir(cwd), []);
});
