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
  const uncertain = report.findings.find((finding) => finding.ruleId === 'SOLID-L01' && finding.symbol === 'UnknownBaseOverride.run');
  assert.equal(uncertain?.tier, 'signal');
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

test('L04 preserves inequality and accepts optional capabilities on wide contracts', async () => {
  const report = await checkFixture({
    'contracts.ts': `
export interface WidePort {
  run(): void; stop(): void; flush?(): void;
}
export function use(port: WidePort) {
  if (typeof port.flush !== 'function') return;
  if (typeof port.run !== 'function') return;
}
`,
  });
  const l04 = report.findings.filter((finding) => finding.ruleId === 'SOLID-L04');
  assert.deepEqual(l04.map((finding) => finding.message.includes('!==')) , [true]);
});

test('I01 uses explicit required effects and leaves documented sinks nonblocking', async () => {
  const report = await checkFixture({
    'contracts.ts': `
export interface Writer {
  /** @remarks Must persist the record to storage. */
  write(record: string): void;
  /** @remarks Must not write to storage. */
  inspect(record: string): void;
}
export class EmptyWriter implements Writer {
  write(_record: string): void {}
  inspect(_record: string): void {}
}
`,
  });
  const i01 = report.findings.filter((finding) => finding.ruleId === 'SOLID-I01');
  assert.deepEqual(i01.map((finding) => finding.symbol), ['EmptyWriter.write']);
  assert.match(i01[0].message, /persist the record/u);
});

test('L03 binds body reads and reports only unused required base parameters', async () => {
  const report = await checkFixture({
    'base.ts': `
export interface Limiter { check(key: string, cost: number): number; }
`,
    'implementation.ts': `
import type { Limiter } from './base.js';
export class MemoryLimiter implements Limiter {
  private cost = 1;
  check(key: string, cost: number, options?: { trace: boolean }): number {
    return key.length + this.cost;
  }
}
`,
  });
  const l03 = report.findings.filter((finding) => finding.ruleId === 'SOLID-L03');
  assert.deepEqual(l03.map((finding) => finding.symbol), ['MemoryLimiter.check']);
  assert.deepEqual(l03[0].metrics.unusedParams, ['cost']);
  assert.equal(l03[0].metrics.baseParameters.length, 2);
  assert.equal(l03[0].metrics.contractFile, 'base.ts');
});

test('L05 distinguishes abstract hooks, named no-op classes, and concrete base behavior', async () => {
  const report = await checkFixture({
    'base.ts': `
export abstract class AbstractHook { abstract onChange(): void; }
export class BaseExporter {
  constructor(private auditSink: { write(): void }) {}
  writeAuditLog() { this.auditSink.write(); }
}
`,
    'child.ts': `
import { AbstractHook, BaseExporter } from './base.js';
export class ActiveExporter extends BaseExporter { writeAuditLog() {} }
export class FakeExporter extends BaseExporter { writeAuditLog() {} }
export class HookAdapter extends AbstractHook { onChange() {} }
`,
  });
  const l05 = report.findings.filter((finding) => finding.ruleId === 'SOLID-L05');
  assert.deepEqual(l05.map((finding) => finding.symbol), ['ActiveExporter.writeAuditLog']);
  assert.equal(l05[0].metrics.baseFile, 'base.ts');
  assert.equal(l05[0].metrics.baseLine, 5);
  assert.deepEqual(l05[0].metrics.baseEvidence, ['calls this.auditSink.write']);
});

test('L04 requires a caller branch and contrasting local implementations of the same required member', async () => {
  const sources = {
    'port.ts': 'export interface Port { save(): void; flush(): void; }',
    'client.ts': `import type { Port as Sink } from './port.js';
export function finish(sink: Sink) {
  if (typeof sink.flush !== 'function') return sink.save();
  sink.flush();
}`,
    'writer.ts': `import type { Port } from './port.js';
export class Writer implements Port { save() {} flush() { this.save(); } }`,
    'other.ts': `interface Port { flush(): void; }
export class Unrelated implements Port {}`,
  };
  const observations = async (extra) => (await checkFixture({ ...sources, ...extra }))
    .findings.filter(item => item.ruleId === 'SOLID-L04');
  const unproven = await observations({});
  assert.deepEqual(unproven.map(item => item.tier), ['signal']);
  const legacy = {
    'older.ts': `import type { Port } from './port.js';
// @ts-expect-error incomplete legacy implementation
export class Older implements Port { save() {} }`,
  };
  const mixed = await observations(legacy);
  assert.deepEqual(mixed.map(item => [item.file, item.line, item.tier]), [['client.ts', 3, 'rule']]);
  assert.match(mixed[0].message, /!==/);
  assert.deepEqual(mixed[0].metrics.implementations, [
    { file: 'older.ts', line: 3, symbol: 'Older', member: 'missing' },
    { file: 'writer.ts', line: 2, symbol: 'Writer', member: 'declared' },
  ]);
  assert.equal(mixed[0].metrics.contractFile, 'port.ts');
  assert.match(mixed[0].evidence.join(' '), /Older/);
  assert.match(mixed[0].evidence.join(' '), /Writer/);
  const repeated = await observations({
    ...legacy,
    'client.ts': sources['client.ts'].replace('  if (typeof', "  const available = typeof sink.flush === 'function';\n  if (typeof"),
  });
  assert.deepEqual(repeated.map(item => [item.line, item.tier]), [[4, 'rule']]);
  const alias = await observations({ ...legacy, 'port.ts': 'export type Port = { save(): void; flush(): void; };' });
  assert.deepEqual(alias.map(item => [item.line, item.tier]), [[3, 'rule']]);
  const optional = await observations({ 'port.ts': 'export interface Port { save(): void; flush?(): void; }' });
  assert.deepEqual(optional, []);
});
