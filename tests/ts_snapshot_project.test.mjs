import assert from 'node:assert/strict';
import test from 'node:test';
import { createSnapshotProject } from '../src/adapters/ts-js/project.mjs';
import { tsJsAdapter } from '../src/adapters/ts-js/index.mjs';

test('snapshot project resolves aliases from only the supplied configuration and files', () => {
  const sources = new Map([
    ['tsconfig.json', '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}'],
    ['src/main.ts', "import { value } from '@/value'; export { value };"],
    ['src/value.ts', 'export const value = 1;'],
    ['src/private.ts', 'export const secret = 1;'],
  ]);
  const project = createSnapshotProject({ files: ['src/main.ts'], sources, configPath: 'tsconfig.json' });
  assert.equal(project.resolveModule('src/main.ts', '@/value'), 'src/value.ts');
  assert.equal(project.resolveModule('src/main.ts', './missing'), null);
  assert.equal(project.resolveModule('src/main.ts', 'unavailable-package'), null);
  assert.equal(project.sourceFiles.has('src/private.ts'), true);
});

test('snapshot project follows import and require export conditions and blocks private subpaths', async () => {
  const files = ['esm.mts', 'common.cts'];
  const sources = new Map([
    ['node_modules/pkg/package.json', JSON.stringify({
      name: 'pkg',
      type: 'module',
      exports: { './db': { import: './esm.mjs', require: [{ browser: './browser.cjs' }, './cjs.cjs'] } },
    })],
    ['node_modules/pkg/esm.mjs', 'export const db = 1;'],
    ['node_modules/pkg/cjs.cjs', 'exports.db = 1;'],
    ['node_modules/pkg/src/private.js', 'export const privateValue = 1;'],
    ['esm.mts', "import { db } from 'pkg/db'; import 'pkg/src/private.js';"],
    ['common.cts', "import pkg = require('pkg/db');"],
  ]);
  const project = createSnapshotProject({ files, sources });
  const ir = await tsJsAdapter.analyze({ files, allRepoFiles: [...sources.keys()], sourceMap: sources, projectContext: project });
  assert.equal(ir.files.find((file) => file.path === 'esm.mts').imports[0].resolvedPath, 'node_modules/pkg/esm.mjs');
  assert.equal(ir.files.find((file) => file.path === 'common.cts').imports[0].resolvedPath, 'node_modules/pkg/cjs.cjs');
  assert.equal(ir.files.find((file) => file.path === 'esm.mts').imports[1].resolvedPath, null);
});

test('snapshot project resolves nonstandard extended paths and workspace conditions by module mode', async () => {
  const files = ['consumer.mts', 'consumer.cts'];
  const sources = new Map([
    ['tsconfig.json', '{"extends":"./configs/base.json"}'],
    ['configs/base.json', '{"compilerOptions":{"baseUrl":"..","paths":{"@shared/*":["shared/*"]}}}'],
    ['shared/value.ts', 'export const value = 1;'],
    ['packages/conditional/package.json', JSON.stringify({
      name: '@fixture/conditional',
      exports: { '.': { import: './dist/esm.mjs', require: './dist/cjs.cjs' } },
    })],
    ['packages/conditional/src/esm.ts', 'export const mode = "esm";'],
    ['packages/conditional/src/cjs.ts', 'export const mode = "cjs";'],
    ['consumer.mts', "import { value } from '@shared/value'; import { mode } from '@fixture/conditional';"],
    ['consumer.cts', "import shared = require('@fixture/conditional');"],
  ]);
  const project = createSnapshotProject({ files, sources });
  const ir = await tsJsAdapter.analyze({ files, allRepoFiles: [...sources.keys()], sourceMap: sources, projectContext: project });
  const esm = ir.files.find((file) => file.path === 'consumer.mts').imports;
  const cjs = ir.files.find((file) => file.path === 'consumer.cts').imports;
  assert.equal(esm[0].resolvedPath, 'shared/value.ts');
  assert.equal(esm[1].resolvedPath, 'packages/conditional/src/esm.ts');
  assert.equal(cjs[0].resolvedPath, 'packages/conditional/src/cjs.ts');
});

test('emitted dependency evidence follows normal elision and verbatim module syntax', async () => {
  const files = ['a.ts', 'b.ts'];
  const sources = new Map([
    ['a.ts', "import { B } from './b.js'; export const a: B = 1 as any;"],
    ['b.ts', "import { A } from './a.js'; export type B = A;"],
  ]);
  const normalProject = createSnapshotProject({ files, sources, config: { compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler' } } });
  const normal = await tsJsAdapter.analyze({ files, allRepoFiles: files, sourceMap: sources, projectContext: normalProject });
  assert.deepEqual(normal.files.map((file) => file.imports[0].isEmitted), [false, false]);
  assert.deepEqual(normal.files.map((file) => file.imports[0].isTypeOnly), [true, true]);

  const verbatimSources = new Map([
    ['a.ts', "import { type B } from './b.js'; import type { A } from './b.js'; export const a = 1;"],
    ['b.ts', "import { type A } from './a.js'; export type B = A;"],
  ]);
  const verbatimProject = createSnapshotProject({
    files,
    sources: verbatimSources,
    config: { compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', verbatimModuleSyntax: true } },
  });
  const verbatim = await tsJsAdapter.analyze({ files, allRepoFiles: files, sourceMap: verbatimSources, projectContext: verbatimProject });
  assert.equal(verbatim.files[0].imports[0].isEmitted, true);
  assert.equal(verbatim.files[0].imports[0].isTypeOnly, false);
  assert.equal(verbatim.files[0].imports[1].isEmitted, false);
  assert.equal(verbatim.files[1].imports[0].isEmitted, true);
});

test('imports expose deferred loads, shadowed require calls, parse failures, and minified status', async () => {
  const files = ['entry.js', 'target.js', 'broken.ts', 'bundle.js'];
  const sources = new Map([
    ['entry.js', `import './target.js';\nfunction later() { return import('./target.js'); }\nfunction local(require) { return require('./target.js'); }`],
    ['target.js', 'export const target = 1;'],
    ['broken.ts', 'export const broken = ;'],
    ['bundle.js', `const x=${'a'.repeat(1800)};`],
  ]);
  const project = createSnapshotProject({ files, sources });
  const ir = await tsJsAdapter.analyze({ files, allRepoFiles: files, sourceMap: sources, projectContext: project });
  const entry = ir.files.find((file) => file.path === 'entry.js');
  assert.deepEqual(entry.imports.map((record) => record.isDeferred), [false, true]);
  assert.equal(ir.files.find((file) => file.path === 'broken.ts').parseErrors.length > 0, true);
  const minified = ir.files.find((file) => file.path === 'bundle.js');
  assert.equal(minified.isMinified, true);
  assert.deepEqual(minified.parseErrors, []);
});

test('whole type declarations cannot claim a later runtime load of the same specifier', async () => {
  const sources = new Map([
    ['a.ts', [
      "import type { Port } from './b.js';",
      "export type { Port } from './b.js';",
      "import { run } from './b.js';",
      'export const start = () => run(null as Port | null);',
    ].join('\n')],
    ['b.ts', 'export interface Port {} export function run(input: Port | null) { return input; }'],
  ]);
  const files = [...sources.keys()];
  const { files: [entry] } = await tsJsAdapter.analyze({ files, allRepoFiles: files, sourceMap: sources });
  assert.deepEqual(entry.imports.map(({ isTypeOnly, isEmitted, line }) => [isTypeOnly, isEmitted, line]),
    [[true, false, 1], [true, false, 2], [false, true, 3]]);
});

test('repeated value declarations attribute emission to the runtime binding use', async () => {
  const sources = new Map([
    ['a.ts', [
      "import { Port } from './b.js';",
      "import { run } from './b.js';",
      'export const start = () => run(null as Port | null);',
    ].join('\n')],
    ['b.ts', 'export interface Port {} export function run(input: Port | null) { return input; }'],
  ]);
  const files = [...sources.keys()];
  const { files: [entry] } = await tsJsAdapter.analyze({ files, allRepoFiles: files, sourceMap: sources });
  assert.deepEqual(entry.imports.map(({ isTypeOnly, isEmitted, hasRuntimeUse, line }) =>
    [isTypeOnly, isEmitted, hasRuntimeUse, line]),
  [[true, false, false, 1], [false, true, true, 2]]);
});

test('nearest canonical configs give identical imports opposite runtime outcomes', async () => {
  const sources = new Map([
    ['tsconfig.base.json', '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","verbatimModuleSyntax":true}}'],
    ['tsconfig.json', '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","verbatimModuleSyntax":false,"paths":{"@shared/*":["./shared/*"]}}}'],
    ['nested/tsconfig.json', '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","verbatimModuleSyntax":true}}'],
    ['web/jsconfig.json', '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","paths":{"@web/*":["./lib/*"]}}}'],
    ['root.mts', "import { type Port } from './port.mjs'; export type { Port }; import { root } from '@shared/target'; export { root };"],
    ['port.mts', 'export interface Port {}'],
    ['nested/entry.mts', "import { type Port } from './port.mjs'; export type { Port }; import { root } from '@shared/target'; export { root };"],
    ['nested/port.mts', 'export interface Port {}'],
    ['web/index.js', "import { run } from '@web/job'; export const start = () => run();"],
    ['web/lib/job.js', 'export function run() { return 1; }'],
    ['shared/target.ts', 'export const root = 1;'],
  ]);
  const files = ['root.mts', 'nested/entry.mts', 'web/index.js'];
  const { byPath, projectDiagnostics } = await tsJsAdapter.analyze({ files, allRepoFiles: [...sources.keys()], sourceMap: sources });
  assert.equal(byPath.get('root.mts').imports[0].isTypeOnly, true);
  assert.equal(byPath.get('nested/entry.mts').imports[0].isTypeOnly, false);
  assert.equal(byPath.get('root.mts').imports[1].resolvedPath, 'shared/target.ts');
  assert.equal(byPath.get('nested/entry.mts').imports[1].resolvedPath, null);
  assert.equal(byPath.get('web/index.js').imports[0].resolvedPath, 'web/lib/job.js');
  assert.deepEqual(projectDiagnostics, []);
});

test('project diagnostics identify malformed selected configs and omit unused configurations', async () => {
  const sources = new Map([
    ['tsconfig.json', '{"compilerOptions":{"module":"NodeNext"}}'],
    ['jsconfig.json', '{invalid root fallback'],
    ['unused/tsconfig.json', '{invalid unused config'],
    ['nested/tsconfig.json', '{"compilerOptions":{"module": "unknown-module"'],
    ['valid.ts', 'export const valid = 1;'],
    ['nested/first.ts', 'export const first = 1;'],
    ['nested/second.ts', 'export const second = 2;'],
  ]);
  const files = ['valid.ts', 'nested/first.ts', 'nested/second.ts'];
  const { projectDiagnostics } = await tsJsAdapter.analyze({ files, allRepoFiles: [...sources.keys()], sourceMap: sources });
  assert.ok(projectDiagnostics.length);
  assert.deepEqual([...new Set(projectDiagnostics.map(({ file }) => file))], ['nested/tsconfig.json']);
  assert.ok(projectDiagnostics.every(({ code, message }) => Number.isInteger(code) && message.length > 0));
});

test('only explicit local alias mappings identify required unresolved resolution', async () => {
  const sources = new Map([
    ['tsconfig.json', JSON.stringify({
      compilerOptions: {
        paths: { '@local/*': ['./src/*'], '@external/*': ['./node_modules/*'], '*': ['./fallback/*'] },
      },
    })],
    ['src/main.ts', [
      "import '@local/missing';",
      "import '@external/missing';",
      "import 'otherwise-missing';",
      "import './relative-missing';",
    ].join('\n')],
  ]);
  const files = ['src/main.ts'];
  const { byPath } = await tsJsAdapter.analyze({ files, allRepoFiles: [...sources.keys()], sourceMap: sources });
  assert.deepEqual(byPath.get('src/main.ts').imports.map(({ isLocalAlias, resolvedPath }) => [isLocalAlias, resolvedPath]),
    [[true, null], [false, null], [false, null], [false, null]]);
});

test('declaration modules supply contract types without generating runtime dependencies', async () => {
  const sources = new Map([
    ['port.d.ts', "import './side-effect.js'; export interface Port { write(): void; }"],
    ['esm-port.d.mts', 'export interface Port { write(): void; }'],
    ['cjs-port.d.cts', 'export interface Port { write(): void; }'],
    ['side-effect.ts', 'export const value = 1;'],
    ['adapter.ts', `import type { Port } from './port.js';
export class Adapter implements Port {
  write() { throw new Error('Unsupported'); }
}`],
  ]);
  const contentFiles = ['adapter.ts'];
  const allRepoFiles = [...sources.keys()];
  const withContextOnly = await tsJsAdapter.analyze({ files: contentFiles, allRepoFiles, sourceMap: sources });
  assert.equal(withContextOnly.byPath.has('port.d.ts'), false);
  assert.equal(withContextOnly.byPath.get('adapter.ts').classes[0].contractEvidence.targets[0].members[0].file, 'port.d.ts');

  const included = await tsJsAdapter.analyze({ files: allRepoFiles, allRepoFiles, sourceMap: sources });
  assert.deepEqual(included.byPath.get('port.d.ts').imports.map(({ isEmitted, isTypeOnly }) => [isEmitted, isTypeOnly]), [[false, true]]);
  assert.ok(included.byPath.has('esm-port.d.mts'));
  assert.ok(included.byPath.has('cjs-port.d.cts'));
});

test('solution-style tsconfig.json routes files to the matching referenced project config', async () => {
  const sources = new Map([
    ['tsconfig.json', JSON.stringify({ files: [], references: [{ path: './apps/web/tsconfig.json' }] })],
    ['apps/web/tsconfig.json', JSON.stringify({
      files: [],
      include: [],
      references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }],
    })],
    ['apps/web/tsconfig.app.json', JSON.stringify({
      compilerOptions: { module: 'ESNext', moduleResolution: 'bundler', paths: { '@/*': ['./src/*'] } },
      include: ['src'],
    })],
    ['apps/web/tsconfig.node.json', JSON.stringify({
      compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
      include: ['vite.config.ts'],
    })],
    ['apps/web/src/app.ts', "import { helper } from './helper'; import { util } from '@/util'; export const run = () => helper + util;"],
    ['apps/web/src/helper.ts', 'export const helper = 1;'],
    ['apps/web/src/util.ts', 'export const util = 2;'],
    ['apps/web/vite.config.ts', "import { helper } from './src/helper.js'; export default helper;"],
  ]);
  const files = ['apps/web/src/app.ts', 'apps/web/src/helper.ts', 'apps/web/src/util.ts', 'apps/web/vite.config.ts'];
  const { byPath, projectDiagnostics } = await tsJsAdapter.analyze({ files, allRepoFiles: [...sources.keys()], sourceMap: sources });
  assert.deepEqual(projectDiagnostics, []);
  assert.deepEqual(
    byPath.get('apps/web/src/app.ts').imports.map(i => i.resolvedPath),
    ['apps/web/src/helper.ts', 'apps/web/src/util.ts'],
  );
  assert.deepEqual(
    byPath.get('apps/web/vite.config.ts').imports.map(i => i.resolvedPath),
    ['apps/web/src/helper.ts'],
  );
});
