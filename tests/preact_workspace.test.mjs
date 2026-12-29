import assert from 'node:assert/strict';
import test from 'node:test';
import { buildResolverContext, resolveWorkspaceImport } from '../src/adapters/ts-js/import_resolver.mjs';

function context({ packageJson, files }) {
  const sourceMap = new Map([
    ['packages/example/package.json', JSON.stringify(packageJson)],
  ]);
  return buildResolverContext(files, sourceMap);
}

test('workspace root resolves to its declared source when selected built export is absent', () => {
  const ctx = context({
    packageJson: {
      name: '@example/signals',
      source: 'src/index.ts',
      exports: { '.': { import: './dist/index.mjs', require: './dist/index.js' } },
    },
    files: ['packages/example/src/index.ts'],
  });

  assert.equal(resolveWorkspaceImport('@example/signals', ctx, false), 'packages/example/src/index.ts');
});

test('workspace root source fallback follows selected import and require conditions', () => {
  const ctx = context({
    packageJson: {
      name: '@example/signals',
      source: 'src/index.ts',
      exports: { '.': { import: './dist/esm.mjs', require: './dist/cjs.js' } },
    },
    files: ['packages/example/src/index.ts'],
  });

  assert.equal(resolveWorkspaceImport('@example/signals', ctx, false), 'packages/example/src/index.ts');
  assert.equal(resolveWorkspaceImport('@example/signals', ctx, true), 'packages/example/src/index.ts');
});

test('workspace source does not expose unexported subpaths and invalid declarations remain unresolved', () => {
  const ctx = context({
    packageJson: {
      name: '@example/signals',
      source: 'src/index.ts',
      exports: { '.': { import: './dist/index.mjs' } },
    },
    files: ['packages/example/src/index.ts', 'packages/example/src/internal.ts'],
  });
  assert.equal(resolveWorkspaceImport('@example/signals/internal', ctx, false), null);

  const invalidSource = context({
    packageJson: {
      name: '@example/unknown',
      source: 42,
      exports: { '.': { import: './dist/index.mjs' } },
    },
    files: ['packages/example/src/index.ts'],
  });
  assert.equal(resolveWorkspaceImport('@example/unknown', invalidSource, false), null);

  const importOnly = context({
    packageJson: {
      name: '@example/import-only',
      source: 'src/index.ts',
      exports: { '.': { import: './dist/index.mjs' } },
    },
    files: ['packages/example/src/index.ts'],
  });
  assert.equal(resolveWorkspaceImport('@example/import-only', importOnly, true), null);

  const unrelatedMissingTarget = context({
    packageJson: {
      name: '@example/unrelated',
      source: 'src/index.ts',
      exports: { '.': { import: './invalid.js' } },
    },
    files: ['packages/example/src/index.ts'],
  });
  assert.equal(resolveWorkspaceImport('@example/unrelated', unrelatedMissingTarget, false), null);
});

test('declared Preact workspace sources cover the three missing package roots', () => {
  const packages = [
    {
      dir: 'packages/preact',
      name: '@preact/signals',
      source: 'src/index.ts',
      exports: { '.': { types: './dist/signals.d.ts', browser: './dist/signals.module.js', import: './dist/signals.mjs', require: './dist/signals.js' } },
    },
    {
      dir: 'packages/devtools-ui',
      name: '@preact/signals-devtools-ui',
      source: 'src/index.ts',
      exports: { '.': { types: './dist/devtools-ui.d.ts', browser: './dist/devtools-ui.module.js', import: './dist/devtools-ui.mjs', require: './dist/devtools-ui.js' } },
    },
    {
      dir: 'packages/devtools-adapter',
      name: '@preact/signals-devtools-adapter',
      source: 'src/index.ts',
      exports: { '.': { types: './dist/devtools-adapter.d.ts', browser: './dist/devtools-adapter.module.js', import: './dist/devtools-adapter.mjs', require: './dist/devtools-adapter.js' } },
    },
  ];
  const sourceMap = new Map(packages.map(pkg => [
    `${pkg.dir}/package.json`,
    JSON.stringify({ name: pkg.name, source: pkg.source, exports: pkg.exports }),
  ]));
  const files = packages.map(pkg => `${pkg.dir}/src/index.ts`);
  const ctx = buildResolverContext(files, sourceMap);

  for (const pkg of packages) {
    assert.equal(resolveWorkspaceImport(pkg.name, ctx, false), `${pkg.dir}/src/index.ts`);
    assert.equal(resolveWorkspaceImport(pkg.name, ctx, true), `${pkg.dir}/src/index.ts`);
  }
});

test('exported stylesheet resolves from the declared package source tree', () => {
  const ctx = context({
    packageJson: {
      name: '@preact/signals-devtools-ui',
      source: 'src/index.ts',
      exports: {
        '.': { import: './dist/devtools-ui.mjs', require: './dist/devtools-ui.js' },
        './styles': './dist/styles.css',
      },
    },
    files: ['packages/example/src/index.ts', 'packages/example/src/styles.css'],
  });

  assert.equal(resolveWorkspaceImport('@preact/signals-devtools-ui/styles', ctx, false), 'packages/example/src/styles.css');
});

test('declared workspace sources stay in-package and reject JSON, declarations, and ambiguous siblings', () => {
  for (const source of ['../outside.ts', 'src/../../outside.ts', 'src/%2e%2e/outside.ts', '/src/index.ts', 'src/package.json', 'src/index.d.ts', 'src/index.d.mts']) {
    const ctx = context({
      packageJson: {
        name: '@example/signals',
        source,
        exports: { '.': { import: './dist/index.mjs' } },
      },
      files: ['packages/example/src/index.ts', 'packages/outside.ts'],
    });
    assert.equal(resolveWorkspaceImport('@example/signals', ctx, false), null, source);
  }

  const ambiguous = context({
    packageJson: {
      name: '@example/signals',
      source: 'src/index.ts',
      exports: { './internal': './dist/internal.mjs' },
    },
    files: [
      'packages/example/src/index.ts',
      'packages/example/src/internal.ts',
      'packages/example/src/internal.mts',
    ],
  });
  assert.equal(resolveWorkspaceImport('@example/signals/internal', ambiguous, false), null);
});

test('declared source-tree inference leaves a missing exported stylesheet unresolved', () => {
  const ctx = context({
    packageJson: {
      name: '@example/ui',
      source: 'src/index.ts',
      exports: { './styles': './dist/styles.css' },
    },
    files: ['packages/example/src/index.ts'],
  });
  assert.equal(resolveWorkspaceImport('@example/ui/styles', ctx, false), null);
});

test('workspace source metadata preserves direct source targets and cannot repair missing data', () => {
  const ctx = context({
    packageJson: {
      name: '@example/site', source: 'src/index.ts',
      exports: { '.': './dist/missing.json', './direct': './src/actual.js', './util': './src/util' },
    },
    files: ['packages/example/src/index.ts', 'packages/example/src/actual.ts', 'packages/example/src/util/index.js'],
  });
  assert.equal(resolveWorkspaceImport('@example/site', ctx, false), null);
  assert.equal(resolveWorkspaceImport('@example/site/direct', ctx, false), 'packages/example/src/actual.ts');
  assert.equal(resolveWorkspaceImport('@example/site/util', ctx, false), 'packages/example/src/util/index.js');
});
