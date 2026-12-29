import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

async function checkFixture(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-neutral-contracts-'));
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

test('L01 uses explicit refusal text and resolved required contracts across names', async () => {
  const report = await checkFixture({
    'port.ts': 'export interface Port { execute(value: string): void; optional?(): void; }',
    'adapters.ts': `import type { Port } from './port.js';
class NotImplementedError extends Error {}
class OtherError extends Error {}
export class First implements Port { execute(_value: string) { throw new NotImplementedError(); } }
export class Second implements Port { execute(value: string) { throw new OtherError(); } }
export class Third implements Port { execute(_value: string) { throw new OtherError('Not implemented'); } }
export class Fourth implements Port { execute(value: string) { throw new NotImplementedError('Not implemented'); } }
export class Optional implements Port { execute(value: string) {} optional() { throw new Error('Unsupported'); } }
export class Unknown extends Missing { execute(value: string) { throw new Error('Unsupported'); } }`,
  });
  assert.deepEqual(report.findings.filter(({ ruleId }) => ruleId.startsWith('SOLID-L'))
    .map(({ ruleId, symbol }) => [ruleId, symbol]), [
    ['SOLID-L01', 'Third.execute'], ['SOLID-L01', 'Fourth.execute'],
  ]);
});

test('unused parameter spelling does not create a substitution finding', async () => {
  const report = await checkFixture({
    'port.ts': 'export interface Port { run(value: string, count: number): number; }',
    'use.ts': `import type { Port } from './port.js';
export class First implements Port { run(value: string, _count: number) { return value.length; } }
export class Second implements Port { run(value: string, count: number) { return value.length; } }`,
  });
  assert.deepEqual(report.findings.filter(({ ruleId }) => ruleId.startsWith('SOLID-L')), []);
});

test('L01 attributes zero-argument operations to the matching contracts only', async () => {
  const report = await checkFixture({
    'contracts.ts': `export interface Other { other(): void; }
export interface First { run(): void; }
export interface Second { run(): void; }`,
    'use.ts': `import type { Other, First, Second } from './contracts.js';
export class Adapter implements Other, First, Second {
  other() {}
  run() { throw new Error('Unsupported'); }
}`,
  });
  const findings = report.findings.filter(({ ruleId }) => ruleId === 'SOLID-L01');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].symbol, 'Adapter.run');
  assert.match(findings[0].message, /from First, Second\./u);
  assert.equal(findings[0].metrics.contractFile, 'contracts.ts');
});

test('L01 matches the required accessor direction, including non-callable getter results', async () => {
  const report = await checkFixture({
    'status.ts': `class Readable { get status(): string { return 'ready'; } }
class Writable { set status(value: string) {} }
class ReadRefusal extends Readable { get status(): never { throw new Error('Not supported'); } }
class WriteRefusal extends Writable { set status(value: string) { throw new Error('Not supported'); } }
class NoSetterContract extends Readable { set status(value: string) { throw new Error('Not supported'); } }
class NoGetterContract extends Writable { get status(): never { throw new Error('Not supported'); } }
class Works extends Readable { get status(): string { return 'running'; } }`,
  });
  assert.equal(report.analysisStatus, 'complete');
  assert.deepEqual(report.findings.map(item => [item.ruleId, item.symbol]), [
    ['SOLID-L01', 'ReadRefusal.status'], ['SOLID-L01', 'WriteRefusal.status'],
  ]);
});
