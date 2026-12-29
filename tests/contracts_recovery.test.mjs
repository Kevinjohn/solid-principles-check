import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

async function checkFixture(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-contracts-'));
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

test('L01 requires a resolved required method and unconditional refusal, including abstract concrete methods', async () => {
  const report = await checkFixture({
    'contracts.ts': `
export interface RequiredPort { run(ok: boolean): string; optional?(): void }
export abstract class AbstractPort implements RequiredPort {
  run(ok: boolean): string {
    console.log('audit one'); console.log('audit two'); console.log('audit three');
    console.log('audit four'); console.log('audit five');
    throw new Error('Unsupported');
  }
  optional() { if (Math.random()) throw new Error('Unsupported'); }
}
export abstract class AbstractOnly implements RequiredPort { abstract run(ok: boolean): string; }
export class ConditionalPort implements RequiredPort {
  run(ok: boolean): string { if (ok) return 'ok'; throw new Error('Unsupported'); }
  optional() {}
}
export interface AsyncPort { run(): Promise<string>; }
export class ShadowedPromise implements AsyncPort {
  run(): Promise<string> {
    const Promise = { reject: (_error: Error) => Promise.resolve('ok') };
    return Promise.reject(new Error('Unsupported'));
  }
}
export class UnknownBaseOverride extends MissingBase {
  override run(): string { throw new Error('Unsupported'); }
}
` ,
  });
  const l01 = report.findings.filter((finding) => finding.ruleId === 'SOLID-L01');
  assert.deepEqual(l01.filter((finding) => finding.tier === 'law').map((finding) => finding.symbol), ['AbstractPort.run']);
  assert.equal(l01.some((finding) => finding.symbol === 'UnknownBaseOverride.run'), false);
  assert.equal(l01.length, 1);
});

test('L02 only makes a suppressed incompatible contract diagnostic a law', async () => {
  const report = await checkFixture({
    'contracts.ts': `
export interface Values { read(value: string): number; }
export class Compatible implements Values {
  // @ts-expect-error vendor workaround, contract remains compatible
  read(value: string): number { return value.length; }
}
export class Incompatible implements Values {
  // @ts-expect-error intentionally isolated contract break 🧭
  read(value: number): number { return value; }
}
`,
  });
  const l02 = report.findings.filter((finding) => finding.ruleId === 'SOLID-L02');
  assert.deepEqual(l02.map((finding) => [finding.symbol, finding.tier]), [['Incompatible.read', 'law']]);
  assert.equal(l02[0].metrics.diagnosticCode, 2416);
  assert.equal(typeof l02[0].metrics.diagnosticStart, 'number');
  assert.equal(l02[0].metrics.contractFile, 'contracts.ts');
});

test('L02 rejects a directive that does not suppress the method diagnostic', async () => {
  const report = await checkFixture({
    'contracts.ts': `
export interface Values { read(value: string): number; }
function dec(_value: Function, _context: ClassMethodDecoratorContext) {}
export class DecoratedWrong implements Values {
  // @ts-expect-error this directive is attached to the decorator line only
  @dec
  read(value: number): number { return value; }
}
`,
  });
  assert.equal(report.findings.some((finding) => finding.ruleId === 'SOLID-L02' && finding.tier === 'law'), false);
});
