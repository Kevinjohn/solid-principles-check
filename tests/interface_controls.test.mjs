import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkSolid } from '../src/index.mjs';

async function scan(files) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'solid-interfaces-'));
  try {
    for (const [name, contents] of Object.entries(files)) {
      const file = path.join(repoRoot, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents);
    }
    return await checkSolid({ repoRoot, scanAll: true });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test('L01 follows inherited contracts and distinguishes required operations from optional hooks', async () => {
  const result = await scan({
    'src/contracts.ts': `export interface Base { read(): string; write(value: string): void; optional?(): void; }
export interface Store extends Base { close(): void; }`,
    'src/store.ts': `import type { Store } from './contracts.js';
export class PartialStore implements Store {
  read() { return 'ok'; }
  write(_value: string) { throw new Error('Not implemented'); }
  optional() { throw new Error('Not implemented'); }
  close() {}
}
export class CompleteStore implements Store {
  read() { return 'ok'; }
  write(_value: string) {}
  close() {}
}`,
  });
  assert.deepEqual(result.findings.filter(({ ruleId }) => ruleId === 'SOLID-L01')
    .map(({ symbol, tier, metrics }) => [symbol, tier, metrics.contractFile]),
  [['PartialStore.write', 'law', 'src/contracts.ts']]);
});

test('L02 identifies a suppressed incompatible contract and leaves compatible overrides alone', async () => {
  const result = await scan({
    'src/contract.ts': 'export interface Port { save(id: string): void; }',
    'src/adapter.ts': `import type { Port } from './contract.js';
export class Wrong implements Port {
  // @ts-expect-error incompatible parameter
  save(id: number) { void id; }
}
export class Right implements Port { save(_id: string) {} }`,
  });
  const findings = result.findings.filter(({ ruleId }) => ruleId === 'SOLID-L02');
  assert.deepEqual(findings.map(({ symbol, tier }) => [symbol, tier]), [['Wrong.save', 'law']]);
  assert.ok(findings[0].metrics.diagnosticCode);
});
