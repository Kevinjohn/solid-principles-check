import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDirectoryEntry } from '../src/adapters/ts-js/directory_entry.mjs';

function context(packageFields = {}, files = {}) {
  return { snapshotProject: { sources: new Map(Object.entries({
    'src/main.cjs': '',
    'src/library/package.json': JSON.stringify({ main: './dist/index.js', ...packageFields }),
    ...files,
  })) } };
}

test('generic directory resolution uses declared compiler mapping without package naming assumptions', () => {
  const ctx = context({ arbitraryMetadata: { source: './src/index.ts' } }, {
    'src/library/tsconfig.json': JSON.stringify({
      include: ['src/**/*.ts'],
      compilerOptions: { rootDir: './src', outDir: './dist' },
    }),
    'src/library/src/index.ts': '',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), 'src/library/src/index.ts');
});

test('unrecognized package metadata is not interpreted as a source map', () => {
  const ctx = context({
    source: './src/index.ts',
    build: { entry: './src/index.ts' },
  }, { 'src/library/src/index.ts': '' });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), null);
});

test('tshy source mapping is isolated and requires an explicit matching declaration', () => {
  const mapped = context({
    tshy: { main: true, exports: { '.': './src/index.ts' } },
  }, { 'src/library/src/index.ts': '' });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', mapped), 'src/library/src/index.ts');

  const conditional = context({
    tshy: { main: true, exports: { '.': { import: './src/index.ts', require: './src/index.ts' } } },
  }, { 'src/library/src/index.ts': '' });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', conditional), null);
});

test('compiler source mapping remains incomplete when output mapping is ambiguous', () => {
  const ctx = context({}, {
    'src/library/tsconfig.json': JSON.stringify({
      include: ['src/a/index.ts'],
      compilerOptions: { rootDir: './src/a', outDir: './dist' },
    }),
    'src/library/tsconfig.other.json': JSON.stringify({
      include: ['src/b/index.ts'],
      compilerOptions: { rootDir: './src/b', outDir: './dist' },
    }),
    'src/library/src/a/index.ts': '',
    'src/library/src/b/index.ts': '',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), null);
});

test('compiler mapping rejects paths outside its declared root', () => {
  const ctx = context({}, {
    'src/library/tsconfig.json': JSON.stringify({
      include: ['src/**/*.ts', '../index.ts'],
      compilerOptions: { rootDir: './src', outDir: './dist' },
    }),
    'src/library/src/index.ts': '',
    'src/index.ts': '',
  });
  assert.equal(resolveDirectoryEntry('src/main.cjs', './library', ctx), null);
});
