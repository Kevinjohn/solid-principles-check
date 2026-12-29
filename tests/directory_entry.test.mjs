import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveDirectoryEntry } from '../src/adapters/ts-js/directory_entry.mjs';
import { checkSolid } from '../src/index.mjs';

function context(sources) {
  return { snapshotProject: { sources: new Map(Object.entries(sources)) } };
}

test('maps a declared main through an unambiguous tsc outDir and include mapping', () => {
  const ctx = context({
    'src/main.cjs': '',
    'src/library/package.json': JSON.stringify({ main: './dist/cjs/index.js' }),
    'src/library/tsconfig.json': JSON.stringify({
      include: ['src/**/*.ts'],
      compilerOptions: { rootDir: './src', outDir: './dist/cjs' },
    }),
    'src/library/src/index.ts': 'export const value = 1;',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), 'src/library/src/index.ts');
});

test('uses the compiler common source root for nested includes', () => {
  const ctx = context({
    'src/main.cjs': '',
    'src/library/package.json': JSON.stringify({ main: './dist/src/index.js' }),
    'src/library/tsconfig.json': JSON.stringify({
      include: ['src/**/*.ts', 'tools/**/*.ts'],
      compilerOptions: { outDir: './dist' },
    }),
    'src/library/src/index.ts': '',
    'src/library/tools/helper.ts': '',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), 'src/library/src/index.ts');
});

test('reads inherited compiler include and outDir settings from the snapshot', () => {
  const ctx = context({
    'src/main.cjs': '',
    'src/library/package.json': JSON.stringify({ main: './dist/cjs/index-cjs.js' }),
    'src/library/tsconfig-base.json': JSON.stringify({ include: ['src/**/*.ts'] }),
    'src/library/tsconfig.json': JSON.stringify({
      extends: './tsconfig-base.json', compilerOptions: { outDir: './dist/cjs' },
    }),
    'src/library/src/index-cjs.ts': '',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), 'src/library/src/index-cjs.ts');
});

test('resolves a compiler config inherited from the snapshot root', () => {
  const ctx = context({
    'base.json': '{"compilerOptions":{"strict":true}}',
    'src/main.cjs': '',
    'src/library/package.json': '{"main":"./dist/index.js"}',
    'src/library/tsconfig.json': JSON.stringify({
      extends: '../../base', include: ['src/**/*.ts'], compilerOptions: { rootDir: './src', outDir: './dist' },
    }),
    'src/library/src/index.ts': '',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), 'src/library/src/index.ts');
});

test('follows explicit tshy bundle exports for a generated directory entry', () => {
  const ctx = context({
    'src/main.cjs': '',
    'src/library/package.json': JSON.stringify({
      main: './dist/commonjs/index.min.js',
      tshy: { exports: { './raw': './src/index.ts' }, bundle: { '.': './raw' } },
    }),
    'src/library/src/index.ts': 'export const value = 1;',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), 'src/library/src/index.ts');
});

test('does not resolve a missing or condition-only export as a source entry', () => {
  const missing = context({
    'src/main.cjs': '',
    'src/library/package.json': JSON.stringify({ main: './dist/index.js' }),
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', missing), null);

  const conditional = context({
    'src/main.cjs': '',
    'src/library/package.json': JSON.stringify({
      main: './dist/index.js',
      tshy: { exports: { '.': { import: './src/esm.ts', require: './src/cjs.ts' } } },
    }),
    'src/library/src/esm.ts': '',
    'src/library/src/cjs.ts': '',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', conditional), null);
});

test('rejects escaping, non-source, and mismatched tshy targets', () => {
  for (const main of ['./sub/../../outside.ts', './dist/index.json', './dist/index.d.ts']) {
    const ctx = context({
      'src/main.cjs': '',
      'src/library/package.json': JSON.stringify({ main }),
      'src/library/src/index.ts': '',
      'outside.ts': '',
    });
    assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), null, main);
  }

  const mismatchedTshy = context({
    'src/main.cjs': '',
    'src/library/package.json': JSON.stringify({
      main: './dist/unrelated.js',
      tshy: { main: true, exports: { '.': './src/index.ts' } },
    }),
    'src/library/src/index.ts': '',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', mismatchedTshy), null);
});

test('requires a valid JavaScript emit mapping under the package config root', () => {
  const base = {
    'src/main.cjs': '',
    'src/library/package.json': JSON.stringify({ main: './dist/cjs/index.js' }),
    'src/library/src/index.ts': '',
  };
  for (const compilerOptions of [
    { rootDir: './src', outDir: './dist/cjs', noEmit: true },
    { rootDir: './src', outDir: './dist/cjs', emitDeclarationOnly: true },
  ]) {
    const ctx = context({
      ...base,
      'src/library/tsconfig.json': JSON.stringify({ include: ['src/**/*.ts'], compilerOptions }),
    });
    assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), null);
  }

  const wrongExtension = context({
    'src/main.cjs': '',
    'src/library/src/index.mts': '',
    'src/library/package.json': JSON.stringify({ main: './dist/cjs/index.js' }),
    'src/library/tsconfig.json': JSON.stringify({
      include: ['src/**/*.mts'], compilerOptions: { rootDir: './src', outDir: './dist/cjs' },
    }),
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', wrongExtension), null);

  const outsideRoot = context({
    'src/main.cjs': '',
    'src/shared.ts': '',
    'src/library/package.json': JSON.stringify({ main: './dist/cjs/index.js' }),
    'src/library/tsconfig.json': JSON.stringify({
      include: ['src/**/*.ts', '../shared.ts'],
      compilerOptions: { rootDir: './src', outDir: './dist/cjs' },
    }),
    'src/library/src/index.ts': '',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', outsideRoot), null);
});

test('directory entry participates in a checkSolid circular-dependency finding', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-directory-entry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  await fs.mkdir(path.join(root, 'src', 'library', 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'main.cjs'), "require('./library');\n");
  await fs.writeFile(path.join(root, 'src', 'library', 'package.json'), JSON.stringify({ main: './dist/cjs/index.js' }));
  await fs.writeFile(path.join(root, 'src', 'library', 'tsconfig.json'), JSON.stringify({
    include: ['src/**/*.ts'], compilerOptions: { rootDir: './src', outDir: './dist/cjs' },
  }));
  await fs.writeFile(path.join(root, 'src', 'library', 'src', 'index.ts'), "import '../../main.cjs'; export const value = 1;\n");
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const result = await checkSolid({ repoRoot: root, scanAll: true });
  assert.equal(result.analysisStatus, 'complete');
  assert.ok(result.findings.some((finding) => finding.ruleId === 'SOLID-D01'));
});

test('common directory calculation terminates for root files and disjoint folders', () => {
  const ctx = context({
    'package.json': '{"main":"./dist/src/index.js"}',
    'tsconfig.json': '{"include":["**/*.ts"],"compilerOptions":{"outDir":"dist"}}',
    'src/index.ts': '',
    'helpers/file.ts': '',
    'root.ts': '',
  });
  for (const name of ['..', '../']) assert.equal(resolveDirectoryEntry('examples/g.js', name, ctx), 'src/index.ts');
});
