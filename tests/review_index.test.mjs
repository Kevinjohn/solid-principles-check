import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSolid } from '../src/index.mjs';

const launcher = fileURLToPath(new URL('../skills/solid-pr-review/scripts/workflow.mjs', import.meta.url));
const read = file => fs.readFile(file, 'utf8');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-review-index-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: project, encoding: 'utf8' }).trim();
  const git = (...args) => run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args]);
  const put = (name, text) => fs.writeFile(path.join(project, name), text);
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); };
  git('init', '-q', '-b', 'main');
  const launch = async (...args) => {
    const review = JSON.parse(run(process.execPath, [launcher, ...args, '--checker', 'a'.repeat(40), '--out', root]));
    const bundle = JSON.parse(await read(path.join(review.directory, 'bundle.json')));
    return { review, bundle, md: await read(review.context) };
  };
  return { root, project, git, put, commit, launch };
}

test('full branch review indexes exact callers, inherited contracts and leads from the committed snapshot', async t => {
  const { project, git, put, commit, launch } = await fixture(t);
  await put('types.ts', [
    'export function parse(value: string): string;',
    'export function parse(value: number): number;',
    'export function parse(value: string | number) { return value; }',
    'export class Worker {',
    '  run() { return 0; }',
    '}',
    'export const Task = class {',
    '  run() { return 2; }',
    '};',
  ].join('\n'));
  await put('mixed.ts', "export { parse, Worker, Task } from './types.js';\nexport const flag = false;");
  await put('overloads.ts', "import { parse, Worker, Task } from './mixed.js';\nparse('text');\nparse(2);\nnew Worker();\nnew Task();");
  await put('base.ts', 'export interface Base { save(signal?: string): void }\n');
  await put('store.ts', "import { Base } from './base.js';\nexport interface Store extends Base {}\n");
  await put('api.ts', "export { Store } from './store.js';\n");
  await put('index.ts', "export { configure as options, unrelated } from './service.js';\n");
  await put('entry.ts', "export * from './index.js';\nexport const version = 1;\n");
  await put('caller.ts', "import { options as load } from './entry.js';\nload({ level: 'debug', app: {} }); load({ level: 'info', app: {} });\n");
  await put('other.ts', "import { unrelated } from './service.js';\nunrelated();\n");
  await put('shadow.ts', "import { configure } from './service.js';\nfunction f(configure: () => void) { configure(); }\n");
  await put('generated.ts', "// @generated\nimport { configure } from './service.js';\nconfigure();\n");
  const before = [
    "import type { Store } from './api.js';",
    'export function unrelated() {}',
    "let level = '';",
    'export function configure(input: { level: string, app: object }) {',
    '  return input.level;',
    '}',
    '',
  ];
  await put('service.ts', before.join('\n'));
  commit();
  git('switch', '-qc', 'feature');
  const original = await read(path.join(project, 'types.ts'));
  await put('types.ts', original.replace('value: number):', 'value: number, flag?: boolean):')
    .replace('return 0', 'return 1').replace('return 2', 'return 3'));
  if (process.platform !== 'win32') await put('a\nx.ts', 'export const n = 1;\n');
  // Explicit command-line choices can be overwritten by inherited settings.
  const after = [...before];
  after.splice(4, 1, '  level = input.level;', '  return process.env.LOG_LEVEL ?? level;');
  after.push('export class Disk implements Store { save() {} }', '');
  await put('service.ts', after.join('\n'));
  commit();
  await put('caller.ts', 'throw new Error("uncommitted");');
  const { review, bundle, md } = await launch('--branch');
  assert.equal(review.stage, 'review');
  assert.deepEqual(bundle.findings, []);
  const { changedContext, additionalContext } = bundle.prepareContext;
  assert.deepEqual(changedContext['types.ts'].callSites, [
    { file: 'overloads.ts', line: 3, declarationLine: 2 },
  ]);
  const service = changedContext['service.ts'];
  assert.deepEqual(service.callSites, [{ file: 'caller.ts', line: 2, declarationLine: 4 }]);
  assert.match(additionalContext['caller.ts'].sourceLines[1].text, /debug/);
  assert.equal(additionalContext['generated.ts'], undefined);
  assert.match(additionalContext['store.ts'].sourceLines[1].text, /extends Base/);
  assert.match(additionalContext['base.ts'].sourceLines[0].text, /signal/);
  assert.match(md, /Contracts.*"store.ts":2.*"base.ts":1/);
  assert.match(md, /Calls to declarations.*"caller.ts":2 → L4/);
  assert.match(md, /Structured inputs.*"level".*"input".*2 required/);
  assert.match(md, /Environment.*L6.*environment/);
  assert.match(md, /Shared bindings.*L5.*write.*L3.*L6.*read/);
  const offset = Number(md.match(/"service.ts" — context.md line (\d+)/)[1]);
  assert.match(md.split('\n')[offset - 1], /^### service.ts/);
  const options = { repoRoot: project, diffSpec: 'main...HEAD' };
  const mechanical = await checkSolid(options);
  const bounded = await checkSolid({ ...options, includePrepareContext: true });
  for (const result of [mechanical, bounded]) {
    assert.equal(result.exitCode, bundle.exitCode);
    assert.deepEqual(result.findings, bundle.findings);
    assert.doesNotMatch(JSON.stringify(result), /"reviewLeads"|"callSites"/);
  }
  assert.ok(!bounded.prepareContext.availableContext.some(row => ['base.ts', 'caller.ts'].includes(row.file)));
});

test('imported bundles ignore invalid optional hints without losing the source', async t => {
  const { root, put, commit, launch } = await fixture(t);
  await put('service.ts', 'export function load() { return process.env.LOG_LEVEL; }');
  commit();
  const { bundle } = await launch('--all');
  const service = bundle.prepareContext.changedContext['service.ts'];
  const site = { file: 'service.ts', line: 1, declarationLine: 1, constructorWriteLine: 1 };
  service.callSites = [null, site, { ...site, fieldReadLine: 1, viaContract: true }];
  service.classes = [null, { line: 1, contracts: {} }];
  service.reviewLeads = [null, { ruleId: 'SOLID-D05', line: 999 }, { ruleId: 'SOLID-D06', line: 1 }];
  const imported = path.join(root, 'malformed.json');
  await fs.writeFile(imported, JSON.stringify(bundle));
  const { md: view } = await launch('--bundle', imported);
  assert.doesNotMatch(view, /Environment|Shared bindings|undefined|Calls to|Possible calls/);
  assert.match(view, /return process.env.LOG_LEVEL/);
});

test('index distinguishes possible contract callers and prioritizes edited source and production calls', async t => {
  const { git, put, commit, launch } = await fixture(t);
  await put('store.ts', 'export interface Store { save(signal?: string): string | undefined }');
  await put('abstract.ts', "import type { Store } from './store.js';\nexport function persist(s: Store) { return s.save('abort'); }");
  await put('a.test.ts', "import { Disk } from './disk.js';\nnew Disk().save();\nnew Disk().save();\nnew Disk().save();");
  await put('production.ts', "import { Disk } from './disk.js';\nnew Disk()\n  .save('abort');");
  const source = [
    "import type { Store } from './store.js';",
    'const first = process.env.ONE;', 'const second = process.env.TWO;', 'const third = process.env.THREE;',
    'export class Disk implements Store {', '  save(signal?: string) { return signal; }', '}',
  ].join('\n');
  await put('disk.ts', source);
  commit();
  git('switch', '-qc', 'feature');
  await put('disk.ts', source.replace('return signal;', 'return process.env.OVERRIDE;'));
  commit();
  const { md, bundle } = await launch('--branch');
  const ctx = bundle.prepareContext;
  assert.ok(ctx.additionalContext['abstract.ts']);
  assert.match(md, /Possible calls via contract.*"abstract.ts":2 → L6/);
  assert.match(md, /Calls to declarations — "production.ts":3 → L6.*\+1 more/);
  assert.match(md, /Environment.*L6.*L2.*L3.*\+1 more/);
  assert.equal(ctx.changedContext['disk.ts'].callSites.length, 5);
});

test('inventory tracks accessors, merged symbols, assertion wrappers and physical lines in fluent calls', async t => {
  const { put, commit, launch } = await fixture(t);
  await put('api.ts', [
    "const mark = 'a\u2028b';",
    'export type load = typeof load;',
    'export const load = () => new Builder();',
    'class Builder {',
    '  set handler(fn: () => Builder) {}',
    '  get handler(): () => Builder { return () => this; }',
    '  next() { return this; }',
    '}',
    'export const flag = process.env.FLAG;',
  ].join('\n'));
  await put('use.ts', ["import { load } from './api.js';", "const split = 'x\u2029y';", 'load!()', '  .handler()', '  .next()', '  .next();'].join('\n'));
  commit();
  const { bundle } = await launch('--all');
  const api = bundle.prepareContext.changedContext['api.ts'];
  assert.deepEqual(api.callSites.map(site => [site.line, site.declarationLine]), [[3, 3], [4, 6], [5, 7], [6, 7]]);
  assert.equal(api.reviewLeads[0].line, 9);
});

test('deletion anchors can select an edited method but not unrelated adjacent declarations', async t => {
  const { git, put, commit, launch } = await fixture(t);
  const source = ['export function a() {}', 'export function gone() {}', 'export function b() {}',
    'export function c() {', '  return 1;', '}'].join('\n');
  await put('api.ts', source);
  await put('use.ts', "import { a, b, c } from './api.js';\na();\nb();\nc();");
  commit();
  git('switch', '-qc', 'feature');
  await put('api.ts', source.replace('export function gone() {}\n', '').replace('  return 1;\n', ''));
  commit();
  const { bundle } = await launch('--branch');
  assert.deepEqual(bundle.prepareContext.changedContext['api.ts'].callSites, [
    { file: 'use.ts', line: 4, declarationLine: 3 },
  ]);
});

test('support limits retain production calls and count sites without supplied source', async t => {
  const { git, put, commit, launch } = await fixture(t);
  await put('service.ts', 'export function load() { return 1; }');
  await put('index.ts', "export { load } from './service.js'; export const flag = 1;");
  const call = "import { load } from './index.js';\nload();";
  await put('a.test.ts', call);
  for (let i = 0; i < 199; i++) await put('client' + i + '.ts', call);
  commit();
  git('switch', '-qc', 'feature');
  await put('service.ts', 'export function load() { return 2; }');
  commit();
  const { bundle, review, md } = await launch('--branch');
  const ctx = bundle.prepareContext;
  const service = ctx.changedContext['service.ts'];
  assert.equal(ctx.omittedSupportingFiles, 1);
  assert.equal(service.omittedCallSites, 1);
  assert.equal(service.callSites.length, 199);
  assert.equal(ctx.additionalContext['a.test.ts'], undefined);
  assert.ok(service.callSites.every(site => ctx.additionalContext[site.file]));
  assert.match(md, /Call sites without supplied source — 1/);
  const offset = Number(md.match(/client0.ts.*supporting.md line (\d+)/)[1]);
  const supporting = await read(path.join(review.directory, 'supporting.md'));
  assert.equal(supporting.split('\n')[offset - 1], '## client0.ts');
});

test('construction, super and JSX point to the changed field, constructor and component', async t => {
  const { git, put, commit, launch } = await fixture(t);
  const source = ['export class Box {', '  value = 1;', '  other() {}', '}',
    'export class Base {', '  constructor(public count = 1) {}', '}',
    'export function View() { return 1; }'].join('\n');
  await put('api.ts', source);
  await put('client.tsx', ["import { Box, Base, View } from './api.js';", 'new Box();',
    'class Sub extends Base { constructor() { super(); } }', 'const view = <View />;'].join('\n'));
  commit();
  git('switch', '-qc', 'feature');
  await put('api.ts', source.replaceAll('1', '2').replace('other() {}', 'other() { return 0; }'));
  commit();
  const { bundle } = await launch('--branch');
  const api = bundle.prepareContext.changedContext['api.ts'];
  assert.deepEqual(api.callSites.map(site => [site.line, site.declarationLine]), [[2, 2], [3, 6], [4, 8]]);
});

test('index keeps direct contracts ahead of inherited members and marks unresolved evidence', async t => {
  const { put, commit, launch } = await fixture(t);
  await put('base.ts', 'export interface Parent {\n  a(): void;\n  b(): void;\n  c(): void;\n}');
  await put('api.ts', "import { Parent } from './base.js'; const s = 'a\u2028b';\nexport interface A extends Parent {}\nexport interface B {}");
  await put('client.ts', "import { A, B } from './api.js';\nexport class Client implements A, B, Unknown { a() {} b() {} c() {} }\n// hidden\rtext");
  commit();
  const { md } = await launch('--all');
  assert.match(md, /Contracts.*"api.ts":2.*"api.ts":3.*"base.ts":2/);
  assert.match(md, /Contract gaps — 1 unresolved/);
  assert.match(md, /\[escaped, cite bundle.json\].*hidden\\rtext/);
});

test('fixed base receivers do not suggest unrelated override callers', async t => {
  const { put, commit, launch } = await fixture(t);
  await put('base.ts', 'export class Base { save() {} }');
  await put('disk.ts', "import { Base } from './base.js';\nexport class Disk extends Base { save() {} }");
  await put('use.ts', ["import { Base } from './base.js';", 'new Base().save();',
    'class Other extends Base { flush() { super.save(); } }', "import { Disk } from './disk.js';",
    'export function save(b: Base, d: Disk) { b.save(); d.save(); d.save(); }'].join('\n'));
  commit();
  const { bundle } = await launch('--all');
  const files = bundle.prepareContext.changedContext;
  assert.deepEqual(files['disk.ts'].callSites, [
    { file: 'use.ts', line: 5, declarationLine: 2, viaContract: true },
    { file: 'use.ts', line: 5, declarationLine: 2 },
  ]);
  assert.deepEqual(files['base.ts'].callSites.map(site => site.line), [2, 3, 5]);
});

test('local diff navigates from changed constructor assignments to callers of instance methods that read the field', async t => {
  const { project, put, commit, launch } = await fixture(t);
  const model = [
    'export class Scope {',
    '  parent: number;',
    '  counter: number;',
    '  constructor() {',
    '    this.parent = 1;',
    '    this.counter = 0;',
    '  }',
    '  restore() {',
    '    return this.parent;',
    '  }',
    '  reset() { this.parent! = 0; }',
    '  count() { return this.counter; }',
    '  increment() { this.parent++; } run() {',
    '    return 0;',
    '  }',
    '}',
  ].join('\n');
  await put('scope.ts', model);
  await put('component.ts', "import type { Scope } from './scope.js';\nexport interface Component { scope: Scope }");
  await put('restore.ts', "import type { Component } from './component.js';\nexport function restore(vm: Component) { return vm.scope.restore(); }\nexport function increment(vm: Component) { vm.scope.increment(); vm.scope.run(); }");
  await put('other.ts', "import type { Component } from './component.js';\nexport function reset(vm: Component) { vm.scope.reset(); vm.scope.count(); }");
  commit();
  await put('scope.ts', model.replace('this.parent = 1', 'this.parent = 2').replace('return 0', 'return 1'));
  commit();
  const { bundle, md } = await launch('--diff', 'HEAD^..HEAD');
  const { changedContext, additionalContext } = bundle.prepareContext;
  assert.deepEqual(changedContext['scope.ts'].callSites, [{
    file: 'restore.ts', line: 3, declarationLine: 13,
  }, {
    file: 'restore.ts', line: 2, declarationLine: 8, fieldReadLine: 9, constructorWriteLine: 5,
  }, {
    file: 'restore.ts', line: 3, declarationLine: 13, fieldReadLine: 13, constructorWriteLine: 5,
  }]);
  assert.match(additionalContext['restore.ts'].sourceLines[1].text, /vm\.scope\.restore/);
  assert.equal(additionalContext['other.ts'], undefined);
  assert.match(md, /Calls to methods reading fields assigned by changed constructors.*"restore.ts":2 → L8 \(reads L9, constructor assignment L5\)/);
  assert.match(md, /Calls to declarations.*"restore.ts":3 → L13/);
  assert.doesNotMatch(md, /Calls to declarations.*"restore.ts":2/);
  const options = { repoRoot: project, diffSpec: 'HEAD^..HEAD' };
  const mechanical = await checkSolid(options);
  const bounded = await checkSolid({ ...options, includePrepareContext: true });
  assert.equal(mechanical.exitCode, bundle.exitCode);
  assert.deepEqual(mechanical.findings, bundle.findings);
  assert.equal(bounded.prepareContext.changedContext['scope.ts'].callSites, undefined);
  assert.ok(!bounded.prepareContext.availableContext.some(entry => entry.file === 'restore.ts'));
});

test('field-only callers use spare capacity without displacing imports or creating required omissions', async t => {
  const { put, commit, launch } = await fixture(t);
  const model = 'export class Scope {\n  parent: number;\n  constructor() { this.parent = 1; }\n  restore() { return this.parent; }\n}';
  await put('scope.ts', model);
  await put('component.ts', "import type { Scope } from './scope.js';\nexport interface Component { scope: Scope }");
  for (let i = 0; i < 200; i++) {
    await put(`client${i}.ts`, "import type { Component } from './component.js';\nexport function read(vm: Component) { return vm.scope.restore(); }");
  }
  commit();
  await put('scope.ts', model.replace('parent = 1', 'parent = 2'));
  commit();
  const { bundle } = await launch('--diff', 'HEAD^..HEAD');
  const { changedContext, additionalContext, omittedSupportingFiles } = bundle.prepareContext;
  assert.ok(additionalContext['component.ts']);
  assert.equal(changedContext['scope.ts'].callSites.length, 199);
  assert.equal(changedContext['scope.ts'].omittedCallSites, 1);
  assert.equal(omittedSupportingFiles, undefined);
});

test('local changed calls include implementations through CommonJS and ESM re-exports without expanding dependencies', async t => {
  const { project, put, commit, launch } = await fixture(t);
  await put('overload.ts', 'export function valid(v: string): boolean;\nexport function valid(v: string) { return !!v; }\n');
  await put('shape.ts', 'export function shape(v: string) { return false; }\n');
  await put('typed.ts', "import { shape } from './shape';\nexport const parse: typeof shape = v => !!v;\n");
  await put('alias.ts', "import { shape } from './shape';\nconst other = (v: string) => !!v;\nexport const alias: typeof shape = other;\n");
  await put('barrel.ts', "export { alias } from './alias';\nexport { valid } from './overload';\nexport { parse } from './typed';\n");
  await put('cli.ts', "import { valid, parse, alias } from './barrel';\nvalid('old');\nparse('old');\nalias('old');\n");
  await put('helper.js', 'module.exports = value => value;\n');
  await put('valid.js', "const helper = require('./helper');\nmodule.exports = function valid(value, options) { return helper(value); };\n");
  await put('other.js', 'module.exports = function other() { return 1; };\n');
  await put('index.js', "const valid = require('./valid');\nconst other = require('./other');\nmodule.exports = { valid, other };\n");
  await put('cli.js', "const api = require('./index.js');\napi.other();\napi.valid(value, options);\n");
  await put('helper.mjs', 'export const helper = value => value;\n');
  await put('valid.mjs', "import { helper } from './helper.mjs';\nexport function valid(value, options) { return helper(value); }\n");
  await put('other.mjs', 'export function other() { return 1; }\n');
  await put('index.mjs', "export { valid } from './valid.mjs';\nexport { other } from './other.mjs';\n");
  await put('cli.mjs', "import * as api from './index.mjs';\napi.valid(\n  value,\n  options\n);\n");
  commit();
  await put('cli.ts', "import { valid, parse, alias } from './barrel';\nvalid('new');\nparse('new');\nalias('new');\n");
  await put('cli.js', "const api = require('./index.js');\napi.other();\napi.valid(value);\n");
  await put('cli.mjs', "import * as api from './index.mjs';\napi.valid(\n  value\n);\n");
  commit();
  const { bundle } = await launch('--diff', 'HEAD^..HEAD');
  const { additionalContext, changedContext } = bundle.prepareContext;
  assert.deepEqual(Object.keys(changedContext).sort(), ['cli.js', 'cli.mjs', 'cli.ts']);
  assert.match(additionalContext['typed.ts'].sourceLines[1].text, /const parse/);
  for (const file of ['valid.js', 'valid.mjs', 'overload.ts']) {
    assert.match(additionalContext[file]?.sourceLines[1]?.text ?? '', /function valid/, file);
  }
  for (const file of ['other.js', 'other.mjs', 'helper.js', 'helper.mjs', 'shape.ts']) {
    assert.equal(additionalContext[file], undefined, file);
  }
  const options = { repoRoot: project, diffSpec: 'HEAD^..HEAD' };
  const mechanical = await checkSolid(options);
  const bounded = await checkSolid({ ...options, includePrepareContext: true });
  assert.deepEqual(mechanical.findings, bundle.findings);
  assert.deepEqual(bounded.findings, bundle.findings);
  assert.ok(!bounded.prepareContext.availableContext.some(({ file }) => file === 'valid.js'));
});

test('local changes include directly referenced type contracts through re-exports', async t => {
  const { project, put, commit, launch } = await fixture(t);
  await put('detail.ts', 'export interface Detail { validate: boolean }\n');
  await put('contract.ts', "import type { Detail } from './detail';\nexport type Update<T> = (value: T, options?: Detail) => void;\n");
  await put('input.ts', 'export interface Input { value: string }\n');
  await put('other.ts', 'export interface Other { unused: boolean }\n');
  await put('model.ts', 'export interface Model {}\n');
  await put('nested.ts', 'export interface Nested {}\n');
  await put('constraint.ts', 'export interface Constraint {}\n');
  await put('callback.ts', 'export interface Payload {}\n');
  await put('types.ts', "export * from './model';\nexport * from './nested';\nexport * from './constraint';\nexport * from './callback';\nexport type { Update as Save } from './contract';\nexport * from './input';\nexport * from './other';\n");
  const source = (body, call) => `import type { Save as Write, Input, Other, Nested, Constraint, Payload } from './types';
import type * as Types from './types';
export const untouched = (other: Other) => other;
interface Consumer<T> { accept(value: T): void }
export class Writer implements Consumer<Types.Model> {
  accept(value: unknown, options = {}) { ${body} }
}
export function run<T extends Constraint>(options: { input: Nested }, handler: (x: Payload) => void) {
  ${call}
}
export const save: Write<Input> = (value, options) => {
  ${body}
};
`;
  await put('api.ts', source('store(value, options);', 'send(options.input, handler);'));
  commit();
  await put('api.ts', source('store(value);', 'send<Other>(options.input as Other, handler);'));
  commit();
  const diffSpec = 'HEAD^..HEAD';
  const { bundle } = await launch('--diff', diffSpec);
  const { additionalContext } = bundle.prepareContext;
  assert.deepEqual(Object.keys(additionalContext).sort(), ['callback.ts', 'constraint.ts', 'contract.ts', 'input.ts', 'model.ts', 'nested.ts', 'types.ts']);
  assert.match(additionalContext['contract.ts'].sourceLines[1].text, /options\?: Detail/);
  const bounded = await checkSolid({ repoRoot: project, diffSpec, includePrepareContext: true });
  assert.ok(!bounded.prepareContext.availableContext.some(({ file }) => file === 'contract.ts'));
});
