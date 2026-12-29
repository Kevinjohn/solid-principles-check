import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkSolid } from '../src/index.mjs';
import { dipStableDependenciesRule } from '../src/rules/dip.mjs';
import { tsJsAdapter } from '../src/adapters/ts-js/index.mjs';

async function writeProject(repoRoot, files) {
  await Promise.all(Object.entries(files).map(async ([name, contents]) => {
    const file = path.join(repoRoot, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }));
}

async function scan(files, updates) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'solid-interfaces-'));
  try {
    await writeProject(repoRoot, files);
    if (!updates) return await checkSolid({ repoRoot, scanAll: true, failOn: 'warning' });
    const git = (...args) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture baseline');
    await writeProject(repoRoot, updates);
    return await checkSolid({ repoRoot, diffSpec: 'HEAD', failOn: 'warning' });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test('I02 only suggests Pick for a fully understood unconstrained interface use', async () => {
  const contract = `export interface Context { read(): string; write(value: string): void; delete(): void; list(): string[]; clear(): void; count(): number; sync(): void; close(): void; }
export class Concrete { read() { return ''; } write(_value: string) {} delete() {} list() { return []; } clear() {} count() { return 0; } sync() {} close() {} }`;
  const { findings } = await scan({
    'src/contracts.ts': contract,
    'src/use.ts': `import { Context, Concrete } from './contracts.js';
export function precise(context: Context) { return context.read(); }
export function indexed(context: Context) { return context['read'](); }
export function alias(context: Context) { const other = context; return other.read(); }
export function forwarded(context: Context) { return context; }
export function concrete(context: Concrete) { return context.read(); }
class Framework { required(context: Context) { return context.read(); } }`,
  });
  const picks = findings.filter(({ ruleId }) => ruleId === 'SOLID-I02');
  assert.ok(picks.some(({ symbol, minimalRefactor }) => symbol === 'precise(context)' && minimalRefactor.startsWith('Consider Pick<')));
  assert.deepEqual(picks.filter(({ minimalRefactor }) => minimalRefactor.startsWith('Consider Pick<')).map(({ symbol }) => symbol).sort(), ['indexed(context)', 'precise(context)']);
  for (const name of ['alias', 'forwarded', 'concrete', 'required']) {
    const finding = picks.find(({ symbol }) => symbol.startsWith(`${name}(`) || symbol.startsWith(`Framework.${name}`));
    if (finding) assert.ok(!finding.minimalRefactor.startsWith('Consider Pick<'), `${name} must not receive a precise replacement`);
  }
});

test('destructured boolean bindings retain declarations, avoid member summaries and respect shadowing', async () => {
  const { findings } = await scan({
    'src/flags.ts': `export function run({ a, b }: { a: boolean; b: boolean }) {
  if (a['valueOf']()) return 1;
  if (b) return 2;
}
export function shadow({ a, b }: { a: boolean; b: boolean }) {
  { const a = 1, b = 2; if (a) return b; }
  return 0;
}
export function mixed({ a }: { a: boolean | string }) { if (a) return 1; }
export function numeric({ a }: { a: boolean | number }) { if (a) return 1; }
export class Flags { run({ a, b }: { a: boolean; b: boolean }) { if (a) return 1; if (b) return 2; } }`,
  });
  const flags = findings.filter(({ ruleId }) => ruleId === 'SOLID-I05');
  assert.deepEqual(flags.map(({ symbol, metrics }) => [symbol, metrics.booleanParamCount, metrics.branchFlags]).sort(), [
    ['Flags.run', 2, ['a', 'b']], ['run', 2, ['a', 'b']],
  ]);
  const source = `export function run({ a, b }: { a: boolean; b: boolean }) { if (a) return 1; if (b) return 2; }`;
  const sourceMap = new Map([['src/flags.ts', source]]);
  const ir = await tsJsAdapter.analyze({ files: ['src/flags.ts'], allRepoFiles: ['src/flags.ts'], sourceMap });
  assert.doesNotThrow(() => JSON.stringify(ir));
});

test('IIFE callable bodies are analyzed as private initializer implementations', async () => {
  const { findings } = await scan({
    'src/state.ts': `export const state = ((a: boolean, b: boolean) => { if (a) return 1; if (b) return 2; })(true, true);`,
  });
  assert.equal(findings.filter(({ ruleId }) => ruleId === 'SOLID-I05').length, 0);
});

test('D04 ignores graph-excluded import targets when instability threshold is zero', () => {
  const headIR = {
    files: [
      { path: 'src/service.ts', imports: [{ specifier: './skip.test.js', resolvedPath: 'src/skip.test.ts', line: 1 }] },
      { path: 'src/skip.test.ts', isTest: true, imports: [] },
      ...Array.from({ length: 5 }, (_, index) => ({
        path: `src/consumer${index}.ts`, imports: [{ specifier: './service.js', resolvedPath: 'src/service.ts', line: 1 }],
      })),
    ],
  };
  assert.doesNotThrow(() => dipStableDependenciesRule.evaluate({
    headIR,
    config: { thresholds: { stableFanIn: 5, instabilityThreshold: 0 } },
  }));
});

test('I03 distinguishes calls, references, forwarding, field counts and shared role bridges', async () => {
  const methods = Array.from({ length: 10 }, (_, i) => `m${i}(): void;`).join(' ');
  const { findings } = await scan({
    'src/port.ts': `export interface Port { ${methods} }`,
    'src/uses.ts': `import { Port } from './port.js';
export class Owner { constructor(private port: Port) {} first() { this.port.m0(); this.port.m1(); } second() { return this.port.m2; } third() { this.port.m3(); } }
export function left(port: Port) { port.m4(); port.m5(); }
export function right(port: Port) { port.m5(); port.m6(); }
export function unknown(port: Port) { return port; }
export function untyped(port) { return port.m7(); }`,
  });
  const finding = findings.find(({ ruleId }) => ruleId === 'SOLID-I03');
  assert.ok(finding);
  assert.equal(finding.metrics.typedFields, 1);
  assert.equal(finding.metrics.consumingMethods, 3);
  assert.ok(finding.evidence.some((line) => /Owner\.port: calls \[m0, m1, m3\], references \[m2\]/.test(line)));
  assert.ok(finding.evidence.some((line) => line.includes('Untyped and unresolved type uses are outside')));
  assert.ok(finding.metrics.sharedMethods.includes('m5'));
  assert.ok(finding.metrics.unobservedMembers.includes('m9'));
});

test('I04 applies ratio and count thresholds without name exemptions and labels plugin signals advisory', async () => {
  const contract = (name, count, optional) => `export interface ${name} { ${Array.from({ length: count }, (_, i) => `m${i}${i < optional ? '?' : ''}(): void;`).join(' ')} }`;
  const { findings } = await scan({
    'src/contracts.ts': [contract('BillingConfig', 10, 3), contract('Plugin', 11, 3), contract('OpenExtension', 10, 3)].join('\n'),
  });
  const optional = findings.filter(({ ruleId }) => ruleId === 'SOLID-I04');
  assert.deepEqual(optional.map(({ symbol }) => symbol).sort(), ['BillingConfig', 'OpenExtension']);
  assert.ok(optional.every(({ message, evidence }) => message.includes('advisory') && evidence.some((line) => line.includes('3/10 = 0.300'))));
});

test('I05 counts boolean unions and array-destructured public control flags', async () => {
  const { findings } = await scan({
    'src/flags.ts': `export function union(force: boolean | undefined, dry: boolean | null) { if (force) return 1; if (dry) return 2; }
export function array([force, dry]: [boolean, boolean]) { if (force) return 1; if (dry) return 2; }
export function positive(force: boolean, dry: boolean) { if (force) return 1; if (dry) return 2; }
function hidden(force: boolean, dry: boolean) { if (force) return 1; if (dry) return 2; }
export function both(a: boolean, b: boolean) { return a && b; }`,
  });
  assert.deepEqual(findings.filter(({ ruleId }) => ruleId === 'SOLID-I05').map(({ symbol }) => symbol).sort(), ['array', 'positive', 'union']);
});

test('D03 resolves shadowed constructor names and limits wiring exemptions to composition', async () => {
  const { findings } = await scan({
    'src/domain/create.ts': `import { PrismaClient } from '@prisma/client';
import { S3Client as StorageClient } from '@aws-sdk/client-s3';
export function createInvoice() { return new PrismaClient(); }
export function issueInvoice() { return new StorageClient(); }
export function shadow(PrismaClient: new () => object) { return new PrismaClient(); }
export function unrelated() { return 1; }`,
    'src/bootstrap.ts': `import { PrismaClient } from '@prisma/client';
export function wire() { return new PrismaClient(); }`,
  });
  assert.deepEqual(findings.filter(({ ruleId }) => ruleId === 'SOLID-D03').map(({ symbol }) => symbol).sort(), ['createInvoice', 'issueInvoice']);
});

test('D04 exposes both graph cutoff sides, contributing edges and zero-edge leaf behavior', async () => {
  const files = {
    'src/leaf.ts': 'export const sdk = 1;',
    'src/source.ts': `import { sdk } from './leaf.js'; export const value = sdk;`,
    'src/a.ts': `import './source.js'; export const a = 1;`,
    'src/b.ts': `import './source.js'; export const b = 1;`,
    'src/c.ts': `import './source.js'; export const c = 1;`,
    'src/d.ts': `import './source.js'; export const d = 1;`,
    'src/e.ts': `import './source.js'; export const e = 1;`,
  };
  const { findings } = await scan(files);
  const d04 = findings.filter(({ ruleId }) => ruleId === 'SOLID-D04');
  assert.equal(d04.length, 0, 'zero-outgoing-edge leaf must have instability 0 and remain below target cutoff');
  const graph = {
    ...files,
    'src/h.ts': 'export const h = 1;',
    'src/i.ts': 'export const i = 1;',
    'src/j.ts': 'export const j = 1;',
    'src/volatile.ts': `import './a.js'; import './b.js'; import './c.js'; import './d.js'; import './h.js'; import './i.js'; import './j.js'; export const v = 1;`,
  };
  const linked = await scan({ ...graph, 'src/source.ts': `import { sdk } from './leaf.js'; import './volatile.js'; export const value = sdk;` });
  const finding = linked.findings.find(({ ruleId }) => ruleId === 'SOLID-D04');
  assert.ok(finding, 'qualifying source to volatile target should report');
  {
    assert.equal(finding.metrics.sourceFanInMinimum, 5);
    assert.equal(finding.metrics.sourceInstabilityMaximum, 0.35);
    assert.equal(finding.metrics.targetFanInMaximum, 2);
    assert.equal(finding.metrics.targetInstabilityMinimum, 0.7);
    assert.ok(finding.evidence.some((line) => line.includes('->')));
  }
  const targetFanInTwo = await scan({
    ...graph,
    'src/source.ts': `import { sdk } from './leaf.js'; import './volatile.js'; export const value = sdk;`,
    'src/a.ts': `import './source.js'; import './volatile.js'; export const a = 1;`,
  });
  assert.ok(targetFanInTwo.findings.some(({ ruleId, metrics }) => ruleId === 'SOLID-D04' && metrics.targetFanIn === 2));
  const lowFanInFiles = { ...graph };
  delete lowFanInFiles['src/e.ts'];
  const lowFanIn = await scan(lowFanInFiles, {
    'src/source.ts': `import { sdk } from './leaf.js'; import './volatile.js'; export const value = sdk;`,
  });
  assert.equal(lowFanIn.findings.filter(({ ruleId }) => ruleId === 'SOLID-D04').length, 0);
  const highSourceInstability = await scan({
    ...graph,
    'src/extra.ts': 'export const extra = 1;',
    'src/source.ts': `import { sdk } from './leaf.js'; import './volatile.js'; import './extra.js'; export const value = sdk;`,
  });
  assert.equal(highSourceInstability.findings.filter(({ ruleId }) => ruleId === 'SOLID-D04').length, 0);
  const highTargetFanIn = await scan({
    ...graph,
    'src/source.ts': `import { sdk } from './leaf.js'; import './volatile.js'; export const value = sdk;`,
    'src/a.ts': `import './source.js'; import './volatile.js'; export const a = 1;`,
    'src/b.ts': `import './source.js'; import './volatile.js'; export const b = 1;`,
  });
  assert.equal(highTargetFanIn.findings.filter(({ ruleId }) => ruleId === 'SOLID-D04').length, 0);
});

test('D05 keeps local fetch clean and reports repeated ambient reads by owner and location', async () => {
  const { findings } = await scan({
    'src/domain/preferences.ts': `export const atLoad = process.env.REGION;
export function one() { return process.env.REGION; }
export function two() { return process.env.REGION; }
export function local() { const fetch = (url: string) => url; return fetch('x'); }
export function injected(process: { env: { REGION: string } }) { return process.env.REGION; }`,
    'src/billing/preferences.ts': `export function readRegion() { return process.env.REGION; }`,
    'lib/config-options.js': `function optionsFromEnv(key) { return process.env[key]; }`,
  });
  const ambient = findings.filter(({ ruleId }) => ruleId === 'SOLID-D05');
  assert.deepEqual(ambient.map(({ file, symbol, metrics, line }) =>
    [file, symbol, metrics.classification, metrics.access, line]), [
    ['lib/config-options.js', 'optionsFromEnv', undefined, 'process.env[computed]', 1],
    ['src/billing/preferences.ts', 'readRegion', undefined, 'process.env.REGION', 1],
    ['src/domain/preferences.ts', '<module>', 'domain/service', 'process.env.REGION', 1],
    ['src/domain/preferences.ts', 'one', 'domain/service', 'process.env.REGION', 2],
    ['src/domain/preferences.ts', 'two', 'domain/service', 'process.env.REGION', 3],
  ]);
  for (const { message, minimalRefactor, metrics } of ambient) {
    assert.equal(metrics.ambientKind, 'process.env');
    assert.ok(message.includes(metrics.access));
    assert.doesNotMatch(message, /domain|service/i);
    assert.match(minimalRefactor, /intentional config or boundary/);
  }
});

test('I05 gives equivalent identities to exported callable implementations across ESM and CommonJS forms', async () => {
  const body = `function run(force = false, dryRun = false) { if (force) return 'force'; if (dryRun) return 'dry'; }`;
  const { findings } = await scan({
    'src/direct.ts': `export ${body}`,
    'src/list.ts': `${body} export { run };`,
    'src/default.ts': `${body} export default run;`,
    'src/common.cjs': `module.exports = function${body.slice('function run'.length)};`,
    'src/member.cjs': `${body} exports.run = run;`,
    'src/object.cjs': `module.exports = { run${body.slice('function run'.length)} };`,
    'src/private.ts': `${body} function hidden(force = false, dryRun = false) { if (force) return 'force'; if (dryRun) return 'dry'; }`,
  });
  const publicFlags = findings.filter(({ ruleId }) => ruleId === 'SOLID-I05');
  assert.deepEqual(publicFlags.map(({ file }) => file).sort(), [
    'src/common.cjs', 'src/default.ts', 'src/direct.ts', 'src/list.ts', 'src/member.cjs', 'src/object.cjs',
  ]);
  assert.ok(publicFlags.every(({ metrics }) => JSON.stringify([
    metrics.branchFlags, metrics.booleanParamCount, metrics.positionalParamCount,
  ]) === JSON.stringify([['force', 'dryRun'], 2, 2])));
});
