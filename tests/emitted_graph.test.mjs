import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { createSnapshotProject } from '../src/adapters/ts-js/project.mjs';
import { tsJsAdapter } from '../src/adapters/ts-js/index.mjs';
import { checkSolid } from '../src/index.mjs';

async function withProject(files, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-emitted-graph-'));
  try {
    for (const [file, contents] of Object.entries(files)) {
      const target = path.join(root, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, contents, 'utf8');
    }
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function emitProject(root, files, compilerOptions) {
  const outputs = new Map();
  const program = ts.createProgram(files.map((file) => path.join(root, file)), {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    rootDir: root,
    outDir: path.join(root, '.emitted'),
    ...compilerOptions,
  });
  const emit = program.emit(undefined, (fileName, contents) => {
    outputs.set(path.relative(root, fileName).replaceAll(path.sep, '/'), contents);
  });
  const diagnostics = [...ts.getPreEmitDiagnostics(program), ...emit.diagnostics]
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  assert.deepEqual(diagnostics.map((diagnostic) => [
    diagnostic.code,
    ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
  ]), [], 'TypeScript project emit must not report diagnostics');
  return outputs;
}

const moduleConfig = (compilerOptions) => JSON.stringify({ compilerOptions: {
  target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', ...compilerOptions,
} });

test('emitted dependency edges agree with compiler output for normal and verbatim type imports', async () => {
  const normalFiles = {
    'tsconfig.json': moduleConfig({}),
    'src/a.ts': "import { B } from './b.js'; export type A = number; export const a: B = 1;",
    'src/b.ts': "import { A } from './a.js'; export type B = A;",
  };
  await withProject(normalFiles, async (root) => {
    const emitted = emitProject(root, ['src/a.ts', 'src/b.ts'], {});
    assert.doesNotMatch(emitted.get('.emitted/src/a.js'), /(?:from\s+|import\s*)['"]\.\/b\.js['"]/u);
    assert.doesNotMatch(emitted.get('.emitted/src/b.js'), /(?:from\s+|import\s*)['"]\.\/a\.js['"]/u);
    const result = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
    assert.equal(result.findings.some(({ ruleId }) => ruleId === 'SOLID-D01'), false);
    assert.equal(result.analysisStatus, 'complete');
  });

  const verbatimFiles = {
    'tsconfig.json': moduleConfig({ verbatimModuleSyntax: true }),
    'src/a.ts': "import { type B } from './b.js'; export type A = number; export const a = 1;",
    'src/b.ts': "import { type A } from './a.js'; export type B = A;",
    'src/type_only.ts': "import type { A } from './a.js'; export type C = A;",
  };
  await withProject(verbatimFiles, async (root) => {
    const emitted = emitProject(root, ['src/a.ts', 'src/b.ts', 'src/type_only.ts'], { verbatimModuleSyntax: true });
    assert.match(emitted.get('.emitted/src/a.js'), /import\s*\{\s*\}\s*from\s*['"]\.\/b\.js['"]/u);
    assert.match(emitted.get('.emitted/src/b.js'), /import\s*\{\s*\}\s*from\s*['"]\.\/a\.js['"]/u);
    assert.doesNotMatch(emitted.get('.emitted/src/type_only.js'), /(?:from\s+|import\s*)['"]\.\/a\.js['"]/u);
    const result = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
    const cycle = result.findings.find(({ ruleId }) => ruleId === 'SOLID-D01');
    assert.ok(cycle, 'the two emitted inline-type imports form a runtime cycle');
    assert.deepEqual(new Set(cycle.metrics.edges.map(({ from, to }) => `${from} -> ${to}`)), new Set([
      'src/a.ts -> src/b.ts', 'src/b.ts -> src/a.ts',
    ]));
    const typeOnlyFile = result.coverage.head.analyzed.includes('src/type_only.ts');
    assert.equal(typeOnlyFile, true);
    assert.equal(cycle.metrics.edges.some(({ from }) => from === 'src/type_only.ts'), false);
  });
});

test('dependency cycles include eager imports and exclude deferred import and shadowed require edges', async () => {
  const config = moduleConfig({});
  const eagerFiles = {
    'tsconfig.json': config,
    'src/a.ts': "import { b } from './b.js'; export const a = b;",
    'src/b.ts': "import { a } from './a.js'; export const b = a;",
  };
  await withProject(eagerFiles, async (root) => {
    const result = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
    const cycles = result.findings.filter(({ ruleId }) => ruleId === 'SOLID-D01');
    assert.equal(cycles.length, 1);
    assert.equal(cycles[0].tier, 'law');
    assert.deepEqual(new Set(cycles[0].metrics.edges.map(({ from, to }) => `${from} -> ${to}`)), new Set([
      'src/a.ts -> src/b.ts', 'src/b.ts -> src/a.ts',
    ]));
  });

  const nonEagerFiles = {
    'tsconfig.json': config,
    'src/a.ts': "export async function later() { return import('./b.js'); }\nexport function local(require: (specifier: string) => unknown) { return require('./b.js'); }\nexport const a = 1;",
    'src/b.ts': "import { a } from './a.js'; export const b = a;",
  };
  await withProject(nonEagerFiles, async (root) => {
    const result = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
    assert.equal(result.findings.some(({ ruleId }) => ruleId === 'SOLID-D01'), false);
    const unresolved = result.coverage.omissions.filter(({ reason }) => reason === 'unresolved-local-import');
    assert.deepEqual(unresolved, []);

    const files = ['src/a.ts', 'src/b.ts'];
    const sources = new Map(await Promise.all(files.map(async (file) => [
      file,
      await fs.readFile(path.join(root, file), 'utf8'),
    ])));
    const project = createSnapshotProject({
      files,
      sources,
      config: { compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler' } },
    });
    const ir = await tsJsAdapter.analyze({
      files,
      allRepoFiles: files,
      sourceMap: sources,
      projectContext: project,
    });
    const aImports = ir.files.find(({ path: file }) => file === 'src/a.ts').imports;
    const deferred = aImports.find(({ isDeferred }) => isDeferred);
    assert.equal(deferred?.specifier, './b.js');
    assert.equal(deferred?.resolvedPath, 'src/b.ts');
    assert.equal(aImports.some(({ isDeferred, resolvedPath }) => !isDeferred && resolvedPath === 'src/b.ts'), false,
      'the require call with a local parameter binding contributes no eager import edge');
  });
});

test('type boundaries resolve aliases and report missing relative type inputs as incomplete', async () => {
  const source = `import type { InvoiceRecord } from '../infra/record.js';
export type DomainRecord = InvoiceRecord;
export const read = (record: DomainRecord): string => record.id;
`;
  const baseFiles = {
    'src/domain/order.ts': source,
    'src/infra/record.ts': `export type InvoiceRecord = { id: string };
`,
  };
  const runtimePolicy = {
    layers: [
      { name: 'domain', include: ['src/domain/**'], disallow: ['infra'] },
      { name: 'infra', include: ['src/infra/**'], disallow: [] },
    ],
  };
  await withProject({ ...baseFiles, 'solid.config.json': JSON.stringify(runtimePolicy) }, async (root) => {
    const result = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
    assert.equal(result.findings.some(({ ruleId }) => ruleId === 'SOLID-D02'), false,
      'type-only imports pass when only runtime boundaries are configured');
    assert.equal(result.analysisStatus, 'complete');
    assert.equal(result.exitCode, 0);
  });

  const typePolicy = {
    ...runtimePolicy,
    layers: [
      { name: 'domain', include: ['src/domain/**'], disallow: ['infra'], disallowTypes: ['infra'] },
      runtimePolicy.layers[1],
    ],
  };
  await withProject({ ...baseFiles, 'solid.config.json': JSON.stringify(typePolicy) }, async (root) => {
    const result = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
    const boundary = result.findings.filter(({ ruleId }) => ruleId === 'SOLID-D02');
    assert.deepEqual(boundary.map(({ file, symbol, tier, metrics }) => [file, symbol, tier, metrics.kind]), [
      ['src/domain/order.ts', 'domain->infra', 'law', 'type'],
    ]);
    assert.equal(result.shouldFail, true);
    assert.equal(result.exitCode, 1);
  });

  const missingFiles = {
    'src/domain/order.ts': `import type { InvoiceRecord } from '../infra/missing.js';\nexport type DomainRecord = InvoiceRecord;\nexport const read = (record: DomainRecord) => record;\n`,
    'solid.config.json': JSON.stringify(typePolicy),
  };
  await withProject(missingFiles, async (root) => {
    const result = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
    assert.equal(result.findings.some(({ ruleId }) => ruleId === 'SOLID-D02'), false,
      'an unresolved relative type import is not assigned to a layer by guesswork');
    assert.equal(result.analysisStatus, 'incomplete');
    assert.equal(result.exitCode, 2);
    assert.ok(result.coverage.omissions.some(({ file, reason, required }) =>
      file === 'src/domain/order.ts' && reason === 'unresolved-local-import' && required === true));
  });
});

test('local emitted loads use the runtime file beside a declaration, while types retain compiler evidence', async () => {
  for (const [js, declaration] of [['js', 'd.ts'], ['mjs', 'd.mts'], ['cjs', 'd.cts']]) {
    const target = 'infra/lib/index.' + js;
    const types = 'infra/lib/index.' + declaration;
    await withProject({
      'solid.config.json': JSON.stringify({ layers: [
        { name: 'domain', include: ['app/**'], disallow: ['infra'] },
        { name: 'infra', include: ['infra/**'] },
      ] }),
      'app/read.mts': `import { value } from '../${target}'; export const data = value;`,
      'app/type.mts': `import type { Port } from '../${target}'; export type Reference = Port;`,
      [types]: 'export declare const value: number; export interface Port { read(): number; }',
      [target]: js === 'cjs' ? 'exports.value = 42;' : 'export const value = 42;',
    }, async root => {
      const analyze = () => checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
      const present = await analyze();
      assert.equal(present.exitCode, 1, target);
      assert.deepEqual(present.findings.filter(x => x.ruleId === 'SOLID-D02').map(x => [x.file, x.metrics.target]),
        [['app/read.mts', target]]);
      await fs.unlink(path.join(root, target));
      const missing = await analyze();
      assert.equal(missing.exitCode, 2, target);
      assert.deepEqual(missing.coverage.omissions.filter(x => x.required).map(x => [x.file, x.reason]),
        [['app/read.mts', 'unresolved-local-import']]);
      assert.equal(missing.findings.filter(x => x.ruleId === 'SOLID-D02').length, 0);
    });
  }
});

test('only sources with candidate runtime loads request emit evidence', async () => {
  const sources = {
    'values.ts': 'export const value = 42; export type V = number;',
    'types.ts': "import type { V } from './values.js'; export type Reading = V;",
    'use.ts': "import { value } from './values.js'; export const live = value;",
    'broken.ts': 'export const broken = ;',
  };
  const files = Object.keys(sources);
  const project = createSnapshotProject({ files, sources });
  const emitted = [];
  const projectContext = {
    ...project,
    emittedOriginsFor(file) {
      emitted.push(file);
      return project.emittedOriginsFor(file);
    },
  };
  const ir = await tsJsAdapter.analyze({ files, allRepoFiles: files, sourceMap: new Map(Object.entries(sources)), projectContext });
  assert.deepEqual(emitted, ['use.ts']);
  assert.equal(ir.byPath.get('use.ts').imports[0].isEmitted, true);
  assert.equal(ir.byPath.get('types.ts').imports[0].isTypeOnly, true);
  assert.ok(ir.byPath.get('broken.ts').parseErrors.length > 0);
});

test('D01 excludes an inferred type re-export even when the other module loads the barrel', async () => {
  const sources = {
    'src/barrel.ts': "export { Port } from './port.js'; export const live = 1;",
    'src/port.ts': "import { live } from './barrel.js'; export interface Port {} export const value = live;",
  };
  await withProject({ 'tsconfig.json': moduleConfig({ noEmit: true }), ...sources }, async root => {
    const emitted = emitProject(root, Object.keys(sources), {});
    assert.doesNotMatch(emitted.get('.emitted/src/barrel.js'), /port\.js/);
    assert.match(emitted.get('.emitted/src/port.js'), /barrel\.js/);
    const report = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
    assert.equal(report.analysisStatus, 'complete');
    assert.equal(report.exitCode, 0);
    assert.deepEqual(report.findings.filter(item => item.ruleId === 'SOLID-D01'), []);
  });
});

test('D01 follows const enum inlining directly and through a barrel', async () => {
  const sources = {
    'src/direct.ts': "import { Code } from './code.js'; export const direct = Code.Ready;",
    'src/code.ts': "import './direct.js'; import './through.js'; export const enum Code { Ready = 1 }",
    'src/through.ts': "import { Code } from './barrel.js'; export const through = Code.Ready;",
    'src/barrel.ts': "export { Code } from './code.js';",
  };
  for (const isolatedModules of [false, true]) {
    const options = { isolatedModules };
    await withProject({ 'tsconfig.json': moduleConfig(options), ...sources }, async root => {
      const emitted = emitProject(root, Object.keys(sources), options);
      for (const name of ['direct', 'through', 'barrel']) {
        assert.equal(/from\s+['"]\.\/(?:code|barrel)\.js['"]/.test(emitted.get(`.emitted/src/${name}.js`)), isolatedModules);
      }
      const result = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
      assert.equal(result.analysisStatus, 'complete');
      assert.equal(result.exitCode, Number(isolatedModules));
      const cycles = result.findings.filter(item => item.ruleId === 'SOLID-D01');
      assert.deepEqual(cycles.map(item => item.metrics.cycleMembers), isolatedModules ? [Object.keys(sources).sort()] : []);
    });
  }
});

test('D01 keeps concrete re-exports in mixed TypeScript and JavaScript dependency cycles', async () => {
  for (const extension of ['ts', 'js']) {
    const sources = {
      [`src/barrel.${extension}`]: extension === 'ts' ? "export { Port, value } from './port.js';" : "export { value } from './port.js';",
      [`src/port.${extension}`]: "import './barrel.js'; export const value = 1;" + (extension === 'ts' ? ' export interface Port {}' : ''),
    };
    await withProject({ 'tsconfig.json': moduleConfig({ allowJs: true, noEmit: true }), ...sources }, async root => {
      const emitted = emitProject(root, Object.keys(sources), { allowJs: true });
      assert.match(emitted.get('.emitted/src/barrel.js'), /port\.js/);
      assert.match(emitted.get('.emitted/src/port.js'), /barrel\.js/);
      const report = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
      assert.equal(report.analysisStatus, 'complete');
      assert.equal(report.exitCode, 1);
      assert.deepEqual(report.findings.map(item => item.ruleId), ['SOLID-D01']);
    });
  }
});

const cycles = (report) => report.findings.filter(({ ruleId }) => ruleId === 'SOLID-D01');

test('D01 distinguishes module initialization from deferred require calls', async () => {
  for (const [expression, eager] of [
    ["(() => require('./b.cjs'))()", true],
    ["(function () { require('./b.cjs'); })()", true],
    ["function later() { (() => require('./b.cjs'))(); }", false],
    ["(async () => { await delay(); require('./b.cjs'); })()", false],
    ["(function* () { require('./b.cjs'); })()", false],
    ["class A { b = require('./b.cjs'); }", false],
    ["class A { static b = require('./b.cjs'); }", true],
    ["class A { [require('./b.cjs')] = 1; }", true],
    ["class A { b = require('./b.cjs'); } module.exports = new A();", true],
    ["class A { b = require('./b.cjs'); static instance = new this(); }", true],
    ["class A { a = new A(); b = require('./b.cjs'); }", false],
    ["const A = class { b = require('./b.cjs'); }; new A();", true],
    ["new (function () { require('./b.cjs'); })()", true],
    ["class A { b = require('./b.cjs'); } function later() { return new A(); }", false],
    ["class A { b = require('./b.cjs'); } (() => { class A {} new A(); })();", false],
    ["module.exports = new class { b = require('./b.cjs'); }();", true],
    ["function later() { return new class { b = require('./b.cjs'); }(); }", false],
  ]) {
    await withProject({ 'a.cjs': expression, 'b.cjs': "require('./a.cjs');" }, async repoRoot => {
      const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
      assert.deepEqual([report.analysisStatus, cycles(report).length, report.exitCode],
        ['complete', Number(eager), Number(eager)], expression);
    });
  }
});

test('D01 follows long chains of deferred instance fields without recursing', async () => {
  const chain = Array.from({ length: 5000 }, (_, i) => `class A${i+1} { a = new A${i}(); }`).join('\n');
  await withProject({ 'a.cjs': "class A0 { b = require('./b.cjs'); }\n" + chain,
    'b.cjs': "require('./a.cjs');" }, async repoRoot => {
    const report = await checkSolid({ repoRoot, scanAll: true });
    assert.equal(report.analysisStatus, 'complete');
    assert.deepEqual(cycles(report), []);
  });
});

test('D01 skips an immediate-call default when a definite argument supplies the parameter', async () => {
  for (const [expression, eager] of [
    ["((b = require('./b.cjs')) => b)(42)", false],
    ["((b = require('./b.cjs')) => b)(-1)", false],
    ["((b = require('./b.cjs')) => b)(1n)", false],
    ["((b = require('./b.cjs')) => b)(/b/)", false],
    ["((b = require('./b.cjs')) => b)(`x${42}`)", false],
    ["((b = require('./b.cjs')) => b)(typeof 42)", false],
    ["((b = require('./b.cjs')) => b)()", true],
    ["((b = require('./b.cjs')) => b)(undefined)", true],
    ["((b = require('./b.cjs')) => b)({})", false],
    ["((a, b = require('./b.cjs')) => b)(...[], 42)", true],
  ]) {
    await withProject({ 'a.cjs': expression, 'b.cjs': "require('./a.cjs');" }, async repoRoot => {
      const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
      assert.deepEqual([report.analysisStatus, cycles(report).length, report.exitCode],
        ['complete', Number(eager), Number(eager)], expression);
    });
  }
});

test('D01 follows runtime expressions after TypeScript erases wrappers and this parameters', async () => {
  for (const [expression, eager] of [
    ["class A { b = require('./b.cjs'); } new (A!)()", true],
    ["class A<T> { b = require('./b.cjs'); } new (A<string>)()", true],
    ["namespace S { export class A { b = require('./b.cjs'); } } new S.A()", true],
    ["((<T>() => require('./b.cjs'))<string>)()", true],
    ["(function(this: void, b = require('./b.cjs'), ...rest: any[]) {})(undefined, 42)", true],
    ["(function(this: void, b = require('./b.cjs')) {})(42!)", false],
  ]) {
    await withProject({ 'a.cts': expression, 'b.cjs': "require('./a.cjs');" }, async repoRoot => {
      const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
      assert.deepEqual([report.analysisStatus, cycles(report).length, report.exitCode],
        ['complete', Number(eager), Number(eager)], expression);
    });
  }
});

test('D01 includes a directly awaited module load only at top level', async () => {
  for (const [expression, eager] of [
    ["await import('./b.mjs');", true],
    ["async function later() { await import('./b.mjs'); }", false],
    ["void import('./b.mjs');", false],
  ]) {
    await withProject({ 'a.mjs': expression, 'b.mjs': "import './a.mjs';" }, async repoRoot => {
      const report = await checkSolid({ repoRoot, scanAll: true });
      assert.deepEqual([report.analysisStatus, cycles(report).length], ['complete', Number(eager)], expression);
    });
  }
});

test('type re-export and deferred import of the same specifier do not close a cycle', async () => {
  await withProject({
    'tsconfig.json': moduleConfig({}),
    'src/a.ts': "export { Port } from './b.js'; export const later = () => import('./b.js');",
    'src/b.ts': "import './a.js'; export interface Port {} export const ok = true;",
  }, async (repoRoot) => {
    const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
    assert.deepEqual(cycles(report), []);
    assert.equal(report.analysisStatus, 'complete');
  });
});

test('an erased re-export does not hide a later eager import of the same specifier', async () => {
  await withProject({
    'tsconfig.json': moduleConfig({}),
    'src/a.ts': "// solid-ignore(SOLID-D01): staged\nexport { Port } from './b.js';\nimport './b.js';",
    'src/b.ts': "import './a.js'; export interface Port {} export const ok = true;",
  }, async (repoRoot) => {
    const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
    assert.equal(report.analysisStatus, 'complete');
    assert.equal(report.exitCode, 1);
    assert.deepEqual(cycles(report).map(({ metrics }) => metrics.edges.map(({ from, to, line }) => [from, to, line])), [[
      ['src/a.ts', 'src/b.ts', 3], ['src/b.ts', 'src/a.ts', 1],
    ]]);
  });
});

test('rewritten TypeScript extensions retain runtime cycle identity', async () => {
  await withProject({
    'tsconfig.json': moduleConfig({ rewriteRelativeImportExtensions: true }),
    'src/a.ts': "import './b.ts';",
    'src/b.ts': "import './a.ts';",
  }, async (repoRoot) => {
    const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
    assert.equal(report.analysisStatus, 'complete');
    assert.equal(report.exitCode, 1);
    assert.deepEqual(cycles(report).map(({ metrics }) => metrics.edges.map(({ from, to, line }) => [from, to, line])), [[
      ['src/a.ts', 'src/b.ts', 1], ['src/b.ts', 'src/a.ts', 1],
    ]]);
  });
});

test('CommonJS, AMD, and System project emits retain eager runtime cycles', async () => {
  for (const module of ['CommonJS', 'AMD', 'System']) {
    await withProject({
      'tsconfig.json': moduleConfig({ module, moduleResolution: 'Node10' }),
      'src/a.ts': "import { b } from './b'; export const a = b;",
      'src/b.ts': "import { a } from './a'; export const b = a;",
    }, async (repoRoot) => {
      const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
      assert.equal(report.analysisStatus, 'complete');
      assert.deepEqual(cycles(report).map(({ metrics }) => new Set(metrics.edges.map(({ from, to }) => `${from} -> ${to}`))), [new Set([
        'src/a.ts -> src/b.ts', 'src/b.ts -> src/a.ts',
      ])], `${module} must preserve both eager edges`);
    });
  }
});

test('a deferred and eager import of one specifier keep only the eager cycle edge', async () => {
  await withProject({
    'tsconfig.json': moduleConfig({}),
    'src/a.ts': "import { b } from './b.js';\nexport const later = () => import('./b.js');\nexport const a = b;",
    'src/b.ts': "import { a } from './a.js'; export const b = a;",
  }, async (repoRoot) => {
    const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
    assert.equal(report.analysisStatus, 'complete');
    assert.equal(report.exitCode, 1);
    assert.deepEqual(cycles(report).map(({ metrics }) => metrics.edges.map(({ from, to, line }) => [from, to, line])), [[
      ['src/a.ts', 'src/b.ts', 1], ['src/b.ts', 'src/a.ts', 1],
    ]]);
  });
});

test('uppercase source extensions can import a lower-case module without aborting the scan', async () => {
  for (const name of ['src/main.JS', 'src/main.TS']) {
    await withProject({
      [name]: "import './helper.js';",
      'src/helper.js': 'export const ok = true;',
    }, async repoRoot => {
      const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
      assert.equal(report.analysisStatus, 'complete');
      assert.deepEqual(report.coverage.head.analyzed, ['src/helper.js', name]);
      assert.equal(report.exitCode, 0);
    });
  }
});

test('a downleveled template literal still identifies its original require call', async () => {
  for (const target of ['ES5', 'ES2022']) {
    await withProject({
      'tsconfig.json': moduleConfig({ target, module: 'CommonJS', moduleResolution: 'Node', allowJs: true }),
      'src/a.js': "const b = require(`./b.js`); exports.b = b;",
      'src/b.js': "const a = require('./a.js'); exports.a = a;",
    }, async repoRoot => {
      const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'error' });
      assert.equal(report.analysisStatus, 'complete');
      assert.equal(report.exitCode, 1);
      assert.deepEqual(cycles(report).map(item => item.metrics.cycleMembers), [['src/a.js', 'src/b.js']]);
    });
  }
});

test('a downleveled dynamic import remains an emitted deferred load', async () => {
  const sources = {
    'a.ts': 'export const load = () => import(`./b.js`);',
    'b.ts': 'export const live = true;',
  };
  const files = Object.keys(sources);
  const config = { compilerOptions: { target: 'ES5', module: 'CommonJS', moduleResolution: 'Node' } };
  const projectContext = createSnapshotProject({ files, sources, config });
  const ir = await tsJsAdapter.analyze({ files, allRepoFiles: files, sourceMap: new Map(Object.entries(sources)), projectContext });
  const [edge] = ir.byPath.get('a.ts').imports;
  assert.equal(edge.resolvedPath, 'b.ts');
  assert.equal(edge.isEmitted, true);
  assert.equal(edge.isDeferred, true);
});
