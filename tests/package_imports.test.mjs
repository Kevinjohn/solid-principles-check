import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkSolid } from '../src/index.mjs';
import { createSnapshotProject } from '../src/adapters/ts-js/project.mjs';
import { tsJsAdapter } from '../src/adapters/ts-js/index.mjs';

async function analyzePackageImports({ packageJson, files, sourceMap }) {
  const sources = new Map([
    ['package.json', JSON.stringify(packageJson)],
    ...Object.entries(sourceMap),
  ]);
  const allRepoFiles = ['package.json', ...files, ...[...sources.keys()].filter((file) => !files.includes(file) && file !== 'package.json')];
  const project = createSnapshotProject({ files, sources });
  const result = await tsJsAdapter.analyze({ files, allRepoFiles, sourceMap: sources, projectContext: project });
  return result.files.flatMap((file) => file.imports.map((item) => ({ file: file.path, ...item })));
}

test('package imports to external packages preserve the external identity of emitted loads', async () => {
  const imports = await analyzePackageImports({
    packageJson: {
      type: 'module',
      imports: {
        '#db': 'pg',
        '#local': './src/db.js',
        '#missing': './src/missing.js',
        '#alias': '#missing',
      },
    },
    files: ['app.mts', 'src/db.ts', 'pg.ts'],
    sourceMap: {
      'app.mts': "import pg from '#db';\nimport { connect } from '#local';\nimport missing from '#missing';\nimport alias from '#alias';\nexport { pg, connect, missing, alias };",
      'src/db.ts': 'export const connect = () => 1;',
      'pg.ts': 'export default 1;',
    },
  });
  const bySpecifier = new Map(imports.map((item) => [item.specifier, item]));
  assert.equal(bySpecifier.get('#db').isExternal, true);
  assert.equal(bySpecifier.get('#db').isEmitted, true);
  assert.equal(bySpecifier.get('#db').resolvedPath, null, 'external target must not bind to unrelated local pg.ts');
  assert.equal(bySpecifier.get('#db').specifier, '#db', 'the resolved record retains the declared import identity');
  assert.equal(bySpecifier.get('#local').isExternal, false);
  assert.equal(bySpecifier.get('#local').resolvedPath, 'src/db.ts');
  assert.equal(bySpecifier.get('#missing').isExternal, false);
  assert.equal(bySpecifier.get('#alias').isExternal, false);
});

test('package import conditions and nearest matching package scope classify external targets', async () => {
  const imports = await analyzePackageImports({
    packageJson: {
      type: 'module',
      imports: {
        '#conditional': { import: 'pg', require: './src/db.cjs', default: 'fallback-db' },
      },
    },
    files: ['esm.mts', 'common.cts', 'nested/app.mts'],
    sourceMap: {
      'esm.mts': "import db from '#conditional'; export { db };",
      'common.cts': "import db = require('#conditional'); export = db;",
      'nested/package.json': JSON.stringify({ imports: { '#conditional': './missing.js' } }),
      'nested/app.mts': "import db from '#conditional'; export { db };",
      'src/db.cjs': 'module.exports = 1;',
    },
  });
  assert.equal(imports.find((item) => item.file === 'esm.mts' && item.specifier === '#conditional').isExternal, true);
  assert.equal(imports.find((item) => item.file === 'common.cts' && item.specifier === '#conditional').isExternal, false);
  const nestedImport = imports.find((item) => item.file === 'nested/app.mts' && item.specifier === '#conditional');
  assert.equal(nestedImport.resolvedPath, null);
  assert.equal(nestedImport.isExternal, false);
});

test('custom conditions select the active package import target', async () => {
  const sources = new Map([
    ['package.json', JSON.stringify({ type: 'module', imports: { '#db': { custom: 'pg', default: './src/db.js' } } })],
    ['tsconfig.json', JSON.stringify({ compilerOptions: { customConditions: ['custom'] } })],
    ['app.mts', "import db from '#db'; export { db };"],
  ]);
  const project = createSnapshotProject({ files: ['app.mts'], sources });
  const result = await tsJsAdapter.analyze({ files: ['app.mts'], allRepoFiles: [...sources.keys()], sourceMap: sources, projectContext: project });
  const imported = result.files[0].imports.find((item) => item.specifier === '#db');
  assert.equal(imported.resolvedPath, null);
  assert.equal(imported.isExternal, true);
});

test('inactive defaults and parent package scopes do not make unresolved aliases external', async () => {
  const imports = await analyzePackageImports({
    packageJson: {
      type: 'module',
      imports: {
        '#local-first': { import: './src/not-present.js', default: 'pg' },
        '#external-fallback': ['./src/not-present.js', 'pg'],
        '#parent-only': 'pg',
      },
    },
    files: ['app.mts', 'nested/app.mts'],
    sourceMap: {
      'app.mts': "import local from '#local-first'; import external from '#external-fallback'; export { local, external };",
      'nested/package.json': '{}',
      'nested/app.mts': "import parent from '#parent-only'; export { parent };",
    },
  });
  const localFirst = imports.find((item) => item.file === 'app.mts' && item.specifier === '#local-first');
  assert.equal(localFirst.resolvedPath, null);
  assert.equal(localFirst.isExternal, false);
  const externalFallback = imports.find((item) => item.file === 'app.mts' && item.specifier === '#external-fallback');
  assert.equal(externalFallback.isExternal, false);
  assert.equal(externalFallback.isLocalAlias, true);
  const parentOnly = imports.find((item) => item.file === 'nested/app.mts' && item.specifier === '#parent-only');
  assert.equal(parentOnly.resolvedPath, null);
  assert.equal(parentOnly.isExternal, false);
});

test('public checkSolid does not mark external package aliases as missing local coverage', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-pkg-import-'));
  try {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', imports: { '#db': 'pg' } }));
    await fs.writeFile(path.join(dir, 'app.mts'), "import pg from '#db'; export { pg };\n");
    await fs.writeFile(path.join(dir, 'pg.ts'), 'export default 1;\n');
    const result = await checkSolid({ repoRoot: dir, scanAll: true });
    assert.equal(result.analysisStatus, 'complete');
    assert.deepEqual(result.coverage.omissions, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a CommonJS load cannot invent an import-only workspace edge', async () => {
  const imports = await analyzePackageImports({
    packageJson: { type: 'commonjs' },
    files: ['app.cts', 'app.mts', 'pkg/src/index.ts'],
    sourceMap: {
      'pkg/package.json': JSON.stringify({
        name: 'only-esm', exports: { types: './types/index.d.ts', import: './dist/index.mjs' },
      }),
      'app.cts': "import lib = require('only-esm'); export = lib;",
      'app.mts': "import { run } from 'only-esm'; export { run };",
      'pkg/src/index.ts': 'export function run() {}',
    },
  });
  assert.equal(imports.find(item => item.file === 'app.cts').resolvedPath, null);
  assert.equal(imports.find(item => item.file === 'app.mts').resolvedPath, 'pkg/src/index.ts');
});

test('dynamic import in CommonJS uses the import target and preserves a real forbidden layer crossing', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-workspace-mode-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'domain'));
  await fs.mkdir(path.join(root, 'infra'));
  await fs.writeFile(path.join(root, 'solid.config.json'), JSON.stringify({ layers: [
    { name: 'domain', include: ['domain/**'], disallow: ['infra'] },
    { name: 'infra', include: ['infra/**'] },
  ] }));
  await fs.writeFile(path.join(root, 'infra/package.json'), JSON.stringify({ name: 'pkg', exports: { import: './index.mjs' } }));
  await fs.writeFile(path.join(root, 'infra/index.mjs'), 'export const value = 1;');
  await fs.writeFile(path.join(root, 'domain/main.cjs'), "exports.load = () => import('pkg');");
  const report = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
  assert.equal(report.exitCode, 1);
  assert.deepEqual(report.findings.filter(item => item.ruleId === 'SOLID-D02')
    .map(item => [item.file, item.metrics.target]), [['domain/main.cjs', 'infra/index.mjs']]);
});

test('emitted package arrays select a valid target before testing its existence', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-pkg-target-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = (file, contents) => fs.writeFile(path.join(root, file), contents);
  await fs.mkdir(path.join(root, 'infra'));
  await fs.mkdir(path.join(root, 'domain'));
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.symlink(path.join(root, 'infra'), path.join(root, 'node_modules/toolkit'), 'junction');
  await write('solid.config.json', JSON.stringify({ layers: [
    { name: 'domain', include: ['domain/**'], disallow: ['infra'] },
    { name: 'infra', include: ['infra/**'] },
  ] }));
  await write('infra/chosen.mjs', 'export const value = 42;');
  await write('domain/by-name.mjs', "import { value } from 'toolkit'; console.log(value);");
  await write('domain/by-import.mjs', "import { value } from '#toolkit'; console.log(value);");
  const cases = [
    ['./missing.mjs', true],
    [{ inactive: './missing.mjs' }, false],
    ['../invalid.mjs', false],
    ['./%2e%2e/invalid.mjs', false],
    [{ import: '../invalid.mjs', default: './missing.mjs' }, false],
  ];
  for (const [first, missing] of cases) {
    await write('package.json', JSON.stringify({ imports: { '#toolkit': [first, './infra/chosen.mjs'] } }));
    await write('infra/package.json', JSON.stringify({ name: 'toolkit', exports: [first, './chosen.mjs'] }));
    for (const file of ['domain/by-name.mjs', 'domain/by-import.mjs']) {
      const actual = spawnSync(process.execPath, [file], { cwd: root, encoding: 'utf8' });
      if (missing) assert.match(actual.stderr, /ERR_MODULE_NOT_FOUND.*missing\.mjs/s);
      else assert.equal(actual.stdout.trim(), '42', actual.stderr);
    }
    const report = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
    assert.equal(report.exitCode, missing ? 2 : 1);
    const missingImports = report.coverage.omissions.filter(x => x.reason === 'unresolved-local-import');
    assert.deepEqual(missingImports.map(x => x.specifier).sort(), missing ? ['#toolkit', 'toolkit'] : []);
    const targets = report.findings.filter(x => x.ruleId === 'SOLID-D02').map(x => x.metrics.target);
    assert.deepEqual(targets, missing ? [] : ['infra/chosen.mjs', 'infra/chosen.mjs']);
  }
});

test('successful compiler aliases precede competing package entries, including wildcard and hash aliases', async () => {
  for (const [specifier, options] of [
    ['toolkit', { baseUrl: './ports' }],
    ['toolkit', { paths: { '*': ['./ports/*'] } }],
    ['#toolkit', { paths: { '#toolkit': ['./ports/toolkit.ts'] } }],
  ]) {
    const imports = await analyzePackageImports({
      packageJson: { type: 'module', imports: { '#toolkit': './infra/index.js' } },
      files: ['domain/main.ts', 'ports/toolkit.ts', 'infra/index.ts'],
      sourceMap: {
        'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', ...options } }),
        'domain/main.ts': `import { value } from '${specifier}'; export { value };`,
        'ports/toolkit.ts': 'export const value = 1;',
        'infra/package.json': JSON.stringify({ name: 'toolkit', exports: './index.js' }),
        'infra/index.ts': 'export const value = 2;',
      },
    });
    assert.equal(imports[0].resolvedPath, 'ports/toolkit.ts', JSON.stringify(options));
  }
});
