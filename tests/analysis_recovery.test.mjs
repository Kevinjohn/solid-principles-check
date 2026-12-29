import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkSolid, formatReport } from '../src/index.mjs';
import { createFinding } from '../src/core/ir.mjs';

async function writeProject(repoRoot, files) {
  await Promise.all(Object.entries(files).map(async ([name, contents]) => {
    const file = path.join(repoRoot, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }));
}

async function scan(files, updates, rules) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'solid-analysis-'));
  try {
    await writeProject(repoRoot, files);
    if (!updates) return await checkSolid({ repoRoot, scanAll: true, failOn: 'warning' });
    const git = (...args) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture baseline');
    await writeProject(repoRoot, updates);
    return await checkSolid({ repoRoot, diffSpec: 'HEAD', failOn: 'warning', rules });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test('a line shift cannot create a warning or a resolution inside an unchanged callback', async () => {
  const file = 'src/domain/delivery.ts';
  const delivery = `class Parcel {}
class Letter {}
export function install(register: Function, archive: Function) {
  register((value: Parcel | Letter) => {
    const region = process.env.REGION;
    if (value instanceof Parcel) return ship(value, region);
    if (value instanceof Letter) return mail(value, region);
    return null;
  });
}`;
  const before = { [file]: delivery };
  const shifted = await scan(before, { [file]: '// Delivery registration\n' + delivery });
  assert.equal(shifted.analysisStatus, 'complete');
  assert.equal(shifted.exitCode, 0);
  assert.deepEqual(shifted.findings, []);
  assert.deepEqual(shifted.resolved, []);

  const changedOwner = await scan(before, { [file]: delivery.replace('  register(', '  archive(') });
  assert.equal(changedOwner.exitCode, 1);
  for (const events of [changedOwner.findings, changedOwner.resolved]) {
    assert.deepEqual(events.map(item => item.ruleId).sort(), ['SOLID-D05', 'SOLID-O02']);
  }
  for (const active of changedOwner.findings) {
    const prior = changedOwner.resolved.find(old => old.ruleId === active.ruleId);
    assert.notEqual(active.id, prior.id, 'distinct callbacks need distinct report fingerprints');
  }
  const adjacent = delivery.replace('  register(', '  archive(() => 0); register(');
  const wrapped = await scan({ [file]: adjacent }, { [file]: adjacent.replace('; register', ';\n  register') });
  assert.equal(wrapped.exitCode, 0);
  assert.deepEqual(wrapped.findings, []);
  assert.deepEqual(wrapped.resolved, []);

  const original = delivery.replace('export function install', 'export class Delivery { install') + '}';
  const renamed = await scan({ [file]: original }, { [file]: original.replace('Delivery', 'Shipment') });
  assert.equal(renamed.exitCode, 0);
  assert.deepEqual(renamed.findings, []);
  assert.deepEqual(renamed.resolved, []);

  const corrected = await scan(before, { [file]: 'export function install() {}' });
  assert.equal(corrected.exitCode, 0);
  assert.deepEqual(corrected.resolved.map(item => item.ruleId).sort(), ['SOLID-D05', 'SOLID-O02']);
});

test('constructors and ambient reads are attributed to the execution owner', async () => {
  const { findings } = await scan({
    'src/domain/invoices.ts': `import { PrismaClient as Db } from '@prisma/client';
const db = new Db();
const region = process.env.REGION;
export function createInvoice() { return new Db(); }
export function injected(Db: new () => object, process: { env: { REGION: string } }) {
  return [new Db(), process.env.REGION];
}
export function localFetch() {
  const fetch = (url: string) => url;
  return fetch('local');
}
export function selectRegion(preferred: string) {
  return preferred ?? process.env.REGION;
}
export function defaultRegion(value = process.env.REGION) { return value; }
export function register(add: (fn: () => void) => void) {
  add(() => { new Db(); fetch('https://example.test/'); });
}
export { db, region };`,
    'src/bootstrap.ts': `import { PrismaClient } from '@prisma/client'; export const db = new PrismaClient();`,
  });
  const constructors = findings.filter(({ ruleId }) => ruleId === 'SOLID-D03');
  assert.deepEqual(constructors.map(({ symbol }) => symbol).sort(), ['<module>', 'createInvoice', 'register.callback:17']);
  const ambient = findings.filter(({ ruleId }) => ruleId === 'SOLID-D05');
  assert.deepEqual(ambient.map(({ symbol, metrics }) => [symbol, metrics.condition]).sort(), [
    ['<module>', null], ['defaultRegion', 'parameter default'], ['register.callback:17', null], ['selectRegion', 'fallback'],
  ]);
});

test('mutable singleton evidence uses lexical bindings and distinguishes memoization', async () => {
  const { findings } = await scan({
    'src/state.ts': `const shared = { value: 0 };
let tenantCache = 'initial';
let tenant = 'initial';
const memo = new Map<string, number>();
function internal() { shared.value++; tenantCache = 'changed'; }
function shadow(tenant: string) { tenant = 'local'; return tenant; }
export function length(key: string) {
  if (!memo.has(key)) memo.set(key, key.length);
  return memo.get(key);
}
export { internal, shadow };`,
  });
  const singletonFindings = findings.filter(({ ruleId }) => ruleId === 'SOLID-D06');
  assert.deepEqual(singletonFindings.map(({ symbol, metrics }) => [symbol, metrics.mutationSites]).sort(), [
    ['shared', [{ owner: 'internal', line: 5 }]],
    ['tenantCache', [{ owner: 'internal', line: 5 }]],
  ]);
});

test('dispatch warnings require behavior and provider signals name concrete branch dependencies', async () => {
  const { findings } = await scan({
    'src/domain/dispatch.ts': `import { Client } from 'pg';
import { S3Client } from '@aws-sdk/client-s3';
class Dog { bark() { return 1; } }
class Cat { meow() { return 2; } }
export function passive(animal: Dog | Cat) { return [animal instanceof Dog, animal instanceof Cat]; }
export function active(animal: Dog | Cat) {
  if (animal instanceof Dog) return animal.bark();
  if (animal instanceof Cat) return animal.meow();
}
export function visit(animal: Dog | Cat, visitor: { visitDog(a: Dog): number; visitCat(a: Cat): number }) {
  if (animal instanceof Dog) return visitor.visitDog(animal);
  if (animal instanceof Cat) return visitor.visitCat(animal);
}
export function serialize(animal: Dog | Cat) {
  if (animal instanceof Dog) return { type: 'dog' };
  if (animal instanceof Cat) return { type: 'cat' };
}
export function caption(provider: string) {
  if (provider === 'pg') return 'Database';
  if (provider === 's3') return 'Storage';
}
export function connect(provider: string) {
  if (provider === 'pg') return new Client();
  else if (provider === 's3') return new S3Client();
}`,
  });
  assert.deepEqual(findings.filter(({ ruleId, tier }) => ruleId === 'SOLID-O02' && tier === 'rule')
    .map(({ symbol }) => symbol), ['active']);
  assert.deepEqual(findings.filter(({ ruleId, tier }) => ruleId === 'SOLID-O02' && tier === 'signal')
    .map(({ symbol }) => symbol).sort(), ['serialize', 'visit']);
  const providers = findings.filter(({ ruleId }) => ruleId === 'SOLID-O03');
  assert.equal(providers.length, 1);
  assert.deepEqual(providers[0].metrics.clients, { pg: ['pg'], s3: ['@aws-sdk/client-s3'] });
});

test('public CommonJS and ESM flags must control branches', async () => {
  const flags = '(force = false, dryRun = false) { if (force) return "force"; if (dryRun) return "dry"; }';
  const { findings } = await scan({
    'src/esm.ts': `function run${flags} export { run }; export function both(a: boolean, b: boolean) { return a && b; }`,
    'src/direct.cjs': `module.exports = function${flags};`,
    'src/member.cjs': `function run${flags} exports.run = run; function hidden${flags}`,
    'src/object.cjs': `module.exports = { run${flags} };`,
    'src/coords.ts': 'export function edge(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number) { return [x1, y1, z1, x2, y2, z2]; }',
  });
  assert.deepEqual(findings.filter(({ ruleId }) => ruleId === 'SOLID-I05').map(({ file }) => file).sort(),
    ['src/direct.cjs', 'src/esm.ts', 'src/member.cjs', 'src/object.cjs']);
});

test('mixed concern evidence counts live bindings and ignores re-exports and unused imports', async () => {
  const imports = `import Db from 'pg';\nimport Http from 'axios';\nimport Fs from 'node:fs';`;
  const { findings } = await scan({
    'src/live.ts': `${imports}\nexport function clients() { return [Db, Http, Fs]; }`,
    'src/unused.ts': `${imports}\nexport const live = 1;`,
    'src/public.ts': `export { default as Db } from 'pg';\nexport { default as Http } from 'axios';\nexport { default as Fs } from 'node:fs';`,
  });
  assert.deepEqual(findings.filter(({ ruleId }) => ruleId === 'SOLID-S02').map(({ file, metrics }) => [file, metrics.concerns]),
    [['src/live.ts', ['db', 'fs', 'http']]]);
});

test('executable function length excludes comments and nested callback bodies', async () => {
  function workflow(name, lines, branches, nested = false) {
    return `export function ${name}(mode: number) {
      ${nested ? 'const callback = () => {\n' + Array.from({ length: 60 }, () => 'mode += 1;').join('\n') + '\n};' : ''}
      ${Array.from({ length: branches }, (_, i) => `if (mode === ${i}) mode += 1;`).join('\n')}
      ${Array.from({ length: lines - branches - 1 - Number(nested) }, () => 'mode += 2;').join('\n')}
      /* comment\n${'words\n'.repeat(90)}*/
      return mode;
    }`;
  }
  const { findings } = await scan({
    'src/workflow.ts': [workflow('hits', 80, 11), workflow('short', 79, 11, true), workflow('linear', 80, 10)].join('\n'),
  });
  assert.deepEqual(findings.filter(({ ruleId }) => ruleId === 'SOLID-S04').map(({ symbol, metrics }) => [symbol, metrics]),
    [['hits', { codeLines: 80, complexity: 12 }]]);
});

test('I01 warns for a documented required effect and leaves optional hooks and intended sinks nonblocking', async () => {
  const { findings, exitCode } = await scan({
    'src/writer.ts': `interface Writer {
  /** @remarks Must persist the record to storage. */
  write(): void;
  flush?(): void;
}
export class FakeWriter implements Writer {
  write() {}
  flush() {}
}
export class DiscardWriter implements Writer {
  /** Intentionally empty because this is an explicit discard sink. */
  write() {}
}`,
  });
  assert.equal(exitCode, 1);
  assert.deepEqual(findings.filter(({ ruleId }) => ruleId === 'SOLID-I01')
    .map(({ symbol, tier, metrics }) => [symbol, tier, metrics.contractFile]),
  [['FakeWriter.write', 'rule', 'src/writer.ts']]);
});

test('exhaustive default evidence must be syntax bound to a narrowed discriminant', async () => {
  const valid = `type Kind = 'a' | 'b' | 'c' | 'd' | 'e';
export function handled(kind: Kind) {
  switch (kind) {
    case 'a': return 1;
    case 'b': return 2;
    case 'c': return 3;
    case 'd': return 4;
    case 'e': return 5;
    default: return kind satisfies never;
  }
}`;
  const imitation = valid.replace('return kind satisfies never;', "return 'kind: never';");
  const { findings } = await scan({ 'src/valid.ts': valid, 'src/imitation.ts': imitation });
  assert.deepEqual(findings.filter(({ ruleId }) => ruleId === 'SOLID-O01').map(({ file }) => file), ['src/imitation.ts']);
});

test('interface role evidence names field consumers, calls and references', async () => {
  const { findings } = await scan({
    'src/ports.ts': `export interface Port {
  start(): void; stop(): void; pause(): void; resume(): void;
  update(): void; reset(): void; connect(): void; disconnect(): void; check(): void; handle(): void;
}
export class Owner {
  constructor(private port: Port) {}
  consume() { this.port.start(); }
  reference() { return this.port.stop; }
}
export function other(port: Port) { port.connect(); port.disconnect(); }`,
  });
  const result = findings.find(({ ruleId }) => ruleId === 'SOLID-I03');
  assert.equal(result.metrics.typedFields, 1);
  assert.equal(result.metrics.consumingMethods, 2);
  assert.ok(result.metrics.unobservedMembers.includes('handle'));
  assert.ok(result.evidence.some((line) => /Owner\.port: calls \[start\], references \[stop\]/.test(line)));
});

test('O01 matches nearby dispatch sites individually and links only shared types and new variants', async () => {
  const switches = (labels) => `switch (kind) { ${labels.map((label, idx) =>
    `case '${label}': total += ${idx + 1}; break;`).join(' ')} }`;
  const many = (labels) => `export function dispatch(kind: string) {
    let total = 0;
    ${switches(labels)}
    ${switches(['m', 'n', 'o', 'p', 'q', 'r'])}
    return total;
  }`;
  const shared = (labels, typed) => `${typed ? "import type { Kind } from './kind.js';" : ''}
    export function dispatch(kind: ${typed ? 'Kind' : 'string'}) {
      let total = 0;
      ${switches(labels)}
      return total;
    }`;
  const long = 'src/multiple.ts';
  const baseLabels = ['a', 'b'];
  const headLabels = [...baseLabels, 'c'];
  const baseline = {
    'src/kind.ts': "export type Kind = 'a' | 'b' | 'c';",
    'src/sharedA.ts': shared(baseLabels, true),
    'src/sharedB.ts': shared(baseLabels, true),
    'src/unrelatedA.ts': shared(baseLabels, false),
    'src/unrelatedB.ts': shared(baseLabels, false),
    [long]: many(['a', 'b', 'c', 'd']),
  };
  const result = await scan(baseline, {
    'src/sharedA.ts': shared(headLabels, true),
    'src/sharedB.ts': shared(headLabels, true),
    'src/unrelatedA.ts': shared(headLabels, false),
    'src/unrelatedB.ts': shared(headLabels, false),
    [long]: many(['a', 'b', 'c', 'd', 'e']),
  });
  assert.deepEqual(result.findings.filter(({ ruleId }) => ruleId === 'SOLID-O01')
    .map(({ file, metrics }) => [file, metrics.prevBranches, metrics.branchCount, metrics.shotgunFiles]),
  [[long, 4, 5, 0], ['src/sharedA.ts', 2, 3, 2], ['src/sharedB.ts', 2, 3, 2]]);
});

test('D06 handles statements after cache writes and empty guard bodies', async () => {
  const report = await scan({
    'cache.ts': `const entries = new Map();
export function read(key: string) {
  const hit = entries.get(key);
  if (hit) return hit;
  const value = compute(key);
  entries.set(key, value);
  record(key);
  return value;
}
const active = new Map();
export function update(key: string, value: string) {
  if (!active.has(key)) {}
  active.set(key, value);
  record(key);
}`,
  });
  assert.equal(report.analysisStatus, 'complete');
  assert.deepEqual(report.findings.filter(f => f.ruleId === 'SOLID-D06').map(f => f.symbol), ['active']);
});

test('S03 distinguishes a literal table from executable initializers in scans and diffs', async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => `  { id: ${i}, xy: [-1, 0], label: 'region' },`).join('\n');
  const table = `export default [\n${rows}\n];`;
  const files = {
    'regions.ts': table,
    'points.ts': `export const data = [\n${rows}\n] as const;`,
    'mixed.ts': table.replace('id: 1,', 'id: allocate(),'),
    'computed.ts': table.replace('id: 1,', '[field()]: 1,'),
    'logic.ts': table + '\nexport function render() { return draw(); }',
  };
  for (const result of [await scan(files), await scan({ 'base.ts': 'export {};' }, files)]) {
    assert.equal(result.analysisStatus, 'complete');
    assert.deepEqual(result.findings.filter(f => f.ruleId === 'SOLID-S03').map(f => f.file),
      ['computed.ts', 'logic.ts', 'mixed.ts']);
  }
});

test('S03 uses exact percentage admission and separates snapshot-size and growth prompts', async () => {
  const file = 'src/workflow.ts';
  const body = (lines) => Array.from({ length: lines }, (_, index) => `const row${index} = ${index};`).join('\n');
  const growthFindings = (result) => result.findings.filter(({ ruleId }) => ruleId === 'SOLID-S03');
  const [small, boundary, justBelow, exact, prior] = await Promise.all([
    scan({ [file]: body(999) }),
    scan({ [file]: body(1000) }),
    scan({ [file]: body(1000) }, { [file]: body(1199) }),
    scan({ [file]: body(1000) }, { [file]: body(1200) }),
    scan({ [file]: body(1000) }, { [file]: body(999) }),
  ]);
  assert.equal(growthFindings(small).length, 0);
  assert.equal(growthFindings(boundary).length, 1);
  assert.equal(growthFindings(justBelow).length, 0);
  assert.equal(growthFindings(exact)[0].metrics.growthPercent, 20);
  assert.ok(!prior.resolved.some(({ ruleId }) => ruleId === 'SOLID-S03'));
});

test('I04 compares both optional-method proportion and count across snapshots', async () => {
  function contract(total, optional) {
    const methods = Array.from({ length: total }, (_, index) =>
      `  action${index}${index < optional ? '?' : ''}(): void;`).join('\n');
    return `export interface BillingConfig {\n${methods}\n}\n`;
  }
  const findings = (result) => result.findings.filter(({ ruleId }) => ruleId === 'SOLID-I04');
  const before = {
    'src/ratio.ts': contract(10, 3),
    'src/count.ts': contract(10, 4),
    'src/under.ts': contract(11, 3),
  };
  assert.deepEqual(findings(await scan(before)).map(({ file, metrics }) => [file, metrics.optionalMethodRatio]),
    [['src/count.ts', 0.4], ['src/ratio.ts', 0.3]]);
  const result = await scan(before, {
    'src/ratio.ts': contract(9, 3),
    'src/count.ts': contract(14, 5),
  });
  assert.deepEqual(findings(result).map(({ file, delta, previousMetrics, metrics }) =>
    [file, delta, previousMetrics.optionalMethods, metrics.optionalMethods, metrics.optionalMethodRatio]),
  [['src/count.ts', 'worsened', 4, 5, 5 / 14], ['src/ratio.ts', 'worsened', 3, 3, 1 / 3]]);
});

test('inline departures only use real comments across template literal boundaries', async () => {
  const { findings, suppressed } = await scan({
    'src/template.ts': [
      'const marker = `',
      '// solid-ignore(SOLID-L01): text rendered to the user',
      '${String(1)}',
      '// solid-ignore(SOLID-L01): more literal text',
      '`;',
      'export interface Port { run(): void; }',
      'export class TemplateText implements Port {',
      '  run() { throw new Error("Unsupported"); }',
      '}',
      'export class RealComment implements Port {',
      '  // solid-ignore(SOLID-L01): actual compatibility exception',
      '  run() { throw new Error("Unsupported"); }',
      '}',
      'export { marker };',
    ].join('\n'),
  });
  assert.deepEqual(findings.filter(({ ruleId }) => ruleId === 'SOLID-L01').map(({ symbol }) => symbol), ['TemplateText.run']);
  assert.deepEqual(suppressed.filter(({ ruleId }) => ruleId === 'SOLID-L01').map(({ symbol }) => symbol), ['RealComment.run']);
});

test('invalid selected compiler config and missing declared alias make analysis incomplete', async () => {
  const malformed = await scan({
    'tsconfig.json': '{"compilerOptions":{"module":"NodeNext"}}',
    'app/tsconfig.json': '{"compilerOptions":{"module":"unknown"}}',
    'app/main.ts': 'export const value = 1;',
  });
  assert.equal(malformed.exitCode, 2);
  assert.equal(malformed.analysisStatus, 'incomplete');
  assert.ok(malformed.coverage.omissions.some(({ file, stage, reason, required }) =>
    file === 'app/tsconfig.json' && stage === 'project' && reason === 'invalid-compiler-config' && required));
  const missingAlias = await scan({
    'tsconfig.json': '{"compilerOptions":{"paths":{"@local/*":["./src/*"]}}}',
    'src/main.ts': "import '@local/missing'; import 'optional-external'; export const value = 1;",
  });
  assert.equal(missingAlias.exitCode, 2);
  assert.equal(missingAlias.analysisStatus, 'incomplete');
  assert.deepEqual(missingAlias.coverage.omissions.filter(({ reason }) => reason === 'unresolved-local-import')
    .map(({ file, specifier }) => [file, specifier]), [['src/main.ts', '@local/missing']]);
});

test('coverage reports explain absent compiler presets and identify unresolved specifiers on both sides', async () => {
  const result = await scan({
    'tsconfig.json': '{"extends":"@example/tsconfig/web"}',
    'app.ts': "import './missing.js'; export const value = 1;",
  }, { 'app.ts': "import './missing.js'; export const value = 2;" });
  assert.equal(result.exitCode, 2);
  assert.equal(result.analysisStatus, 'incomplete');
  for (const format of ['terminal', 'markdown']) {
    const text = formatReport(format, result, { color: false });
    assert.match(text, /@example\/tsconfig\/web/);
    const lines = text.split('\n');
    for (const side of ['head', 'base']) {
      assert.ok(lines.some(line => line.includes(`(${side})`) && line.includes('./missing.js')), text);
    }
    assert.equal(text.match(/version-matched local config/g)?.length, 1);
    assert.equal(text.match(/package entry point/g)?.length, 1);
  }
  const recovered = await scan({
    'tsconfig.json': '{"extends":"./config/web.json"}',
    'config/web.json': '{"compilerOptions":{"strict":true}}',
    'app.ts': "import './missing.js'; export const value = 1;",
    'missing.ts': 'export {};',
  });
  assert.equal(recovered.exitCode, 0);
  assert.equal(recovered.analysisStatus, 'complete');
  assert.doesNotMatch(formatReport('terminal', recovered), /version-matched local config|package entry point/);
});

test('declared required contracts remain enforceable whether declarations are context or included files', async () => {
  const sources = {
    'src/contracts/port.d.ts': 'export interface Port { write(): void; }',
    'src/adapter.ts': `import type { Port } from './contracts/port.js';
export class Adapter implements Port {
  write() { throw new Error('Unsupported'); }
}`,
  };
  const expectedLaw = [['Adapter.write', 'law', 'src/contracts/port.d.ts']];
  for (const includeDeclaration of [false, true]) {
    const result = await scan(includeDeclaration ? {
      ...sources,
      'solid.config.json': JSON.stringify({ ignore: ['!src/contracts/port.d.ts'] }),
    } : sources);
    assert.equal(result.exitCode, 1);
    assert.equal(result.coverage.head.analyzed.includes('src/contracts/port.d.ts'), includeDeclaration);
    assert.deepEqual(result.findings.filter(({ ruleId }) => ruleId === 'SOLID-L01')
      .map(({ symbol, tier, metrics }) => [symbol, tier, metrics?.contractFile]), expectedLaw);
    assert.deepEqual(result.suppressed, []);
  }
});

test('D05 withholds resolution credit when a helper takes over named environment reads', async () => {
  const before = {
    'lib/main.js': `exports.read = function read() {
  return [process.env.COLOR, process.env.WIDTH];
};`,
  };
  const helper = `exports.option = function option(name) { return process.env[name]; };`;
  const after = {
    'lib/main.js': `const {option} = require('./config-options');
exports.read = function read() { return [option('COLOR'), option('WIDTH')]; };`,
    'lib/config-options.js': helper,
  };
  const moved = await scan(before, after);
  assert.equal(moved.analysisStatus, 'complete');
  assert.deepEqual(moved.findings.map(f => [f.ruleId, f.file, f.line]), [['SOLID-D05', 'lib/config-options.js', 1]]);
  assert.deepEqual(moved.resolved, []);

  const reused = await scan({ ...before, 'lib/config-options.js': helper }, after);
  assert.equal(reused.analysisStatus, 'complete');
  assert.deepEqual(reused.findings, []);
  assert.deepEqual(reused.resolved, []);

  const injected = await scan(before, {
    'lib/main.js': `exports.read = function read(options) { return [options.color, options.width]; };`,
    'lib/unrelated.js': helper,
  });
  assert.equal(injected.analysisStatus, 'complete');
  assert.deepEqual(injected.resolved.map(f => [f.ruleId, f.file, f.line]), [
    ['SOLID-D05', 'lib/main.js', 2], ['SOLID-D05', 'lib/main.js', 2],
  ]);
});

test('D05 distinguishes a relocated key from a different read and a type-only dependency', async () => {
  const before = {
    'src/business.ts': `export function settings() { return [process.env.AREA, process.env.COLOR]; }`,
  };
  const after = {
    'src/business.ts': `import { color } from './settings';
import type { Options } from './types';
export function settings(options: Options) { return [options.area, color()]; }`,
    'src/settings.ts': `export function color() { return process.env.COLOR; }`,
    'src/types.ts': `export type Options = { area: string };
export function fallback() { return process.env.AREA; }`,
  };
  const partial = await scan(before, after);
  assert.equal(partial.analysisStatus, 'complete');
  assert.deepEqual(partial.findings.map(f => [f.ruleId, f.file]), [
    ['SOLID-D05', 'src/settings.ts'], ['SOLID-D05', 'src/types.ts'],
  ]);
  assert.deepEqual(partial.resolved.map(f => f.detailKey), ['process.env:process.env.AREA']);
});

test('D05 recognizes finite settings adapters without crediting relocated reads as fixes', async () => {
  const before = { 'lib/entry.js': 'export function read() { return process.env.APP_WIDTH; }' };
  const adapter = `export function settings() {
    const result = {};
    for (const name of ['WIDTH', 'COLOR']) {
      const value = process.env[\`APP_\${name}\`] != null
        ? process.env[\`APP_\${name}\`] : process.env[\`DEFAULT_\${name}\`];
      if (value != null) {
        result[name.toLowerCase()] = name === 'COLOR' ? value : Number(value);
      }
    }
    return result;
  }`;
  const after = {
    'lib/entry.js': "import { settings } from './settings'; export function read() { return settings().width; }",
    'lib/settings.js': adapter,
  };
  for (const files of [before, { ...before, 'lib/settings.js': adapter }]) {
    const result = await scan(files, after);
    assert.equal(result.analysisStatus, 'complete');
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.resolved, []);
  }
  const domain = await scan({ 'lib/price.js': adapter.replace('Number(value)', 'Number(value) * basePrice') });
  assert.deepEqual(domain.findings.map(f => f.ruleId), ['SOLID-D05']);
});

test('D05 withholds credit for changed settings in an existing adapter in either file', async () => {
  const adapter = key => `export function options() {
    const result = {};
    for (const key of ['${key}']) result[key] = process.env[key];
    return result;
  }`;
  for (const separate of [false, true]) {
    const sources = (key, value) => ({
      'read.ts': (separate ? "import {options} from './config';" : adapter(key)) +
        `export function read() { return ${value}; }`,
      ...(separate ? { 'config.ts': adapter(key) } : {}),
    });
    const before = sources('AREA', 'process.env.VAT');
    const changed = await scan(before, sources('VAT', 'options().VAT'));
    assert.equal(changed.analysisStatus, 'complete');
    assert.deepEqual(changed.resolved, []);
    assert.deepEqual(changed.findings, []);
    const unchanged = await scan(before, sources('AREA', '0'));
    assert.deepEqual(unchanged.resolved.map(item => item.detailKey), ['process.env:process.env.VAT']);
  }
});

test('D05 keeps credit for a removed read alongside an unrelated existing import', async () => {
  const unchanged = `import { color } from './colors';
export const accent = color('ACCENT');`;
  const report = await scan({
    'preferences.ts': unchanged + `\nexport const region = process.env.REGION;`,
    'colors.ts': `export function color(name: string) { return process.env[name]; }`,
  }, { 'preferences.ts': unchanged });
  assert.equal(report.analysisStatus, 'complete');
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.resolved.map(item => item.detailKey), ['process.env:process.env.REGION']);
});

test('custom D05 rules can omit optional ambient metrics', async () => {
  const rule = {
    id: 'SOLID-D05',
    evaluate({ headIR }) {
      const file = headIR.byPath.has('b.js') ? 'b.js' : 'a.js';
      return [createFinding({ ruleId: this.id, file, line: 1, message: 'Check the source of the value.' })];
    },
  };
  const report = await scan({ 'a.js': 'export const a = 1;' }, { 'b.js': 'export const b = 2;' }, [rule]);
  assert.deepEqual(report.findings.map(item => item.file), ['b.js']);
  assert.deepEqual(report.resolved.map(item => item.file), ['a.js']);
});
