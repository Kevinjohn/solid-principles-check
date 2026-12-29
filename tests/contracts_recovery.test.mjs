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

test('L01 recognizes global Promise rejection while excluding local and imported bindings', async () => {
  const report = await checkFixture({
    'promise.ts': `export const Promise = { reject: (_error: Error) => 'local' };`,
    'contracts.ts': `import { Promise as Imported } from './promise.js';
export interface AsyncPort { run(): unknown; }
export class Global implements AsyncPort { run() { return Promise.reject(new Error('Not implemented')); } }
export class Local implements AsyncPort { run() { const Promise = Imported; return Promise.reject(new Error('Not implemented')); } }
export class ImportedBinding implements AsyncPort { run() { return Imported.reject(new Error('Not implemented')); } }
`,
    'shadow.ts': `import { Promise } from './promise.js';
interface Port { run(): unknown; }
export class Imported implements Port { run() { return Promise.reject(new Error('Not implemented')); } }`,
  });
  assert.deepEqual(report.findings.filter(item => item.ruleId === 'SOLID-L01').map(item => item.symbol), ['Global.run']);
});

test('L01 supports required property signatures and respects readonly and optional properties', async () => {
  const report = await checkFixture({
    'contracts.ts': `interface Account { readonly balance: number; status: string; optional?: string; }
export class Read implements Account {
  get balance(): number { throw new Error('Not supported'); }
  get status(): string { return 'ready'; }
  set status(value: string) { throw new Error('Not supported'); }
  get optional(): string { throw new Error('Not supported'); }
}
export class ReadonlyWrite implements Account {
  get balance(): number { return 1; }
  set balance(value: number) { throw new Error('Not supported'); }
  status = 'ready';
}`,
  });
  assert.deepEqual(report.findings.filter(item => item.ruleId === 'SOLID-L01').map(item => item.symbol), ['Read.balance', 'Read.status']);
});

test('L02 ties suppressed diagnostics to the concrete instance member and accessor', async () => {
  const report = await checkFixture({
    'contracts.ts': `abstract class Base {
  abstract get value(): string;
  abstract set value(v: string);
  abstract get other(): string;
  abstract set other(v: string);
  abstract run(v: string): string;
  abstract execute(v: string): string;
}
export class Derived extends Base {
  // @ts-expect-error incompatible getter
  get value(): number { return 1; }
  set value(v: string) {}
  // @ts-expect-error incompatible getter
  get other(): number { return 1; }
  // @ts-expect-error incompatible setter
  set other(v: number) {}
  static run() {}
  // @ts-expect-error incompatible instance method
  run(v: number): string { return ''; }
  execute(v: string): number;
  // @ts-expect-error incompatible overload implementation
  execute(v: string): number { return 1; }
}`,
  });
  const findings = report.findings.filter(item => item.ruleId === 'SOLID-L02');
  assert.deepEqual(findings.map(item => [item.symbol, item.line]), [
    ['Derived.value', 11], ['Derived.other', 14], ['Derived.other', 16], ['Derived.run', 19], ['Derived.execute', 22],
  ]);
  assert.ok(findings.every(item => item.metrics.diagnosticCode === 2416));
});
