import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

async function checkFixture(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-contract-resolution-'));
  try {
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(root, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, text);
    }
    return await checkSolid({ repoRoot: root, scanAll: true });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const lawPairs = (report, ruleId = 'SOLID-L01') => report.findings
  .filter((finding) => finding.ruleId === ruleId && finding.tier === 'law')
  .map(({ symbol, metrics }) => [symbol, metrics?.contractFile]);

test('incomplete ancestry stays uncertain while inherited required and optional members remain accurate', async () => {
  const report = await checkFixture({
    'writer.ts': `export interface Writer {
  /** @remarks Must persist the record to storage. */
  write(): void;
  flush?(): void;
}
export type WriterAlias = Writer;`,
    'ports.ts': "import type { Writer, WriterAlias } from './writer.js'; export interface Writable extends Writer {} export abstract class AbstractAlias implements WriterAlias {}",
    'implementations.ts': `import { AbstractAlias } from './ports.js';
import type { Writable } from './ports.js';
export class Refusal implements Writable { write() { throw new Error('Unsupported'); } flush() { throw new Error('Unsupported'); } }
export class Empty implements Writable { write() {} flush() {} }
export class AliasRefusal extends AbstractAlias { write() { throw new Error('Unsupported'); } }`,
    'uncertain.ts': `interface Uncertain extends Missing { write(): void; }
interface Left extends Right { write(): void; } interface Right extends Left {}
export class MissingAncestor implements Uncertain { write() { throw new Error('Unsupported'); } }
export class CyclicAncestor implements Left { write() { throw new Error('Unsupported'); } }`,
  });

  assert.deepEqual(lawPairs(report), [['Refusal.write', 'writer.ts'], ['AliasRefusal.write', 'writer.ts']]);
  const uncertain = report.findings
    .filter(({ ruleId, tier }) => ruleId === 'SOLID-L01' && tier === 'signal')
    .map(({ symbol }) => symbol)
    .sort();
  assert.deepEqual(uncertain, ['CyclicAncestor.write', 'MissingAncestor.write']);
  assert.equal(report.findings.some(({ ruleId, symbol, tier }) =>
    ruleId === 'SOLID-L01' && symbol === 'Refusal.flush' && tier === 'law'), false);
  assert.deepEqual(report.findings
    .filter(({ ruleId, symbol, tier }) => ruleId === 'SOLID-I01' && symbol === 'Empty.write' && tier === 'rule')
    .map(({ symbol }) => symbol), ['Empty.write']);
});

test('checker-resolved imports remain valid and private or unbound textual matches cannot create laws', async () => {
  const report = await checkFixture({
    'origin.ts': `interface Private { run(): void; }
export default interface Public { run(): void; }
export interface Named { run(): void; }
export interface Merged { stop(): void; }
export interface Merged { run(): void; }`,
    'hop1.ts': "export { Named as Alias } from './origin.js';",
    'hop2.ts': "export { Alias } from './hop1.js';",
    'hop3.ts': "export { Alias } from './hop2.js';",
    'hop4.ts': "export * as Types from './hop3.js';",
    'uses.ts': `import type Public from './origin.js';
import type { Merged, Private } from './origin.js';
import type { Types } from './hop4.js';
type Intersection = Types.Alias & { other(): void };
export class DefaultImport implements Public { run() { throw new Error('Unsupported'); } }
export class FourHops implements Types.Alias { run() { throw new Error('Unsupported'); } }
export class Joined implements Intersection { run() { throw new Error('Unsupported'); } other() {} }
export class MergedImport implements Merged { run() { throw new Error('Unsupported'); } stop() {} }
export class PrivateImport implements Private { run() { throw new Error('Unsupported'); } }`,
    'unbound.ts': `import './origin.js';
export class Unbound implements Private { run() { throw new Error('Unsupported'); } }`,
  });

  assert.deepEqual(lawPairs(report), [
    ['DefaultImport.run', 'origin.ts'],
    ['FourHops.run', 'origin.ts'],
    ['Joined.run', 'origin.ts'],
    ['MergedImport.run', 'origin.ts'],
  ]);
  assert.deepEqual(report.findings
    .filter(({ ruleId, tier }) => ruleId === 'SOLID-L01' && tier === 'signal')
    .map(({ symbol }) => symbol)
    .sort(), ['PrivateImport.run', 'Unbound.run']);
});

test('a shadowing type parameter cannot inherit a textually matching imported interface', async () => {
  const report = await checkFixture({
    'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', paths: { '@contracts': ['./ports.ts'] } } }),
    'ports.ts': 'export interface Port { write(): void; }',
    'use.ts': `import type { Port as Contract } from '@contracts';
export class Resolved implements Contract { write() { throw new Error('Unsupported'); } }
export abstract class GenericBase<T extends Contract> { abstract write(): void; }
export class GenericResolved extends GenericBase<Contract> { write() { throw new Error('Unsupported'); } }
export class Shadow<Contract extends object> implements Contract { write() { throw new Error('Unsupported'); } }`,
  });

  assert.deepEqual(lawPairs(report), [['Resolved.write', 'ports.ts'], ['GenericResolved.write', 'use.ts']]);
  assert.deepEqual(report.findings
    .filter(({ ruleId, tier }) => ruleId === 'SOLID-L01' && tier === 'signal')
    .map(({ symbol }) => symbol), ['Shadow.write']);
});

test('named workspace imports and relative imports have the same compiler-confirmed contract', async () => {
  const result = await checkFixture({
    'ports/package.json': JSON.stringify({ name: 'ports', exports: { '.': './index.ts' } }),
    'ports/index.ts': 'export interface Port { read(): string; }',
    'ports/private.ts': 'export interface Hidden { read(): string; }',
    'reader.ts': `import type { Port } from 'ports';
import type { Port as Local } from './ports/index.js';
import type { Hidden } from 'ports/private';
export class Workspace implements Port { read(): string { throw new Error('Unsupported'); } }
export class Relative implements Local { read(): string { throw new Error('Unsupported'); } }
export class Private implements Hidden { read(): string { throw new Error('Unsupported'); } }`,
  });
  assert.deepEqual(lawPairs(result), [['Workspace.read', 'ports/index.ts'], ['Relative.read', 'ports/index.ts']]);
});
