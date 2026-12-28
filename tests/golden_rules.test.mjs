import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid, formatReport } from '../src/index.mjs';

async function withTempWorkspace(files, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-fixtures-'));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const abs = path.join(dir, relPath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf8');
    }
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('Positive golden suite catches all core S/O/L/I/D findings, CJS/paths/#imports, and anonymous/arrow syntax', async () => {
  const padCode = (prefix, n) => Array.from({ length: n }, (_, i) => `    const ${prefix}${i} = ${i};`).join('\n');
  const bigDisjointClass = [
    'export class AccountAndBillingManager {',
    '  private email = "";',
    '  private passwordHash = "";',
    '  private invoiceTotal = 0;',
    '  private taxRate = 0.2;',
    '  setEmail(e: string) {',
    padCode('a', 26),
    '    this.email = e;',
    '    return this.email + a0;',
    '  }',
    '  resetPassword(hash: string) {',
    padCode('b', 26),
    '    this.passwordHash = hash;',
    '    return `${this.email}:${this.passwordHash}:${b0}`;',
    '  }',
    '  addCharge(amount: number) {',
    padCode('c', 26),
    '    this.invoiceTotal += amount;',
    '    return this.invoiceTotal + c0;',
    '  }',
    '  computeTax() {',
    padCode('d', 26),
    '    return this.invoiceTotal * this.taxRate + d0;',
    '  }',
    '}',
  ].join('\n');

  await withTempWorkspace(
    {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@/*': ['src/*'] },
        },
      }),
      'package.json': JSON.stringify({
        name: 'fixture',
        imports: { '#internal/*': './src/*' },
      }),
      'src/lsp_violations.ts': `
export abstract class BaseStorage {
  abstract read(key: string): string;
  abstract write(key: string, value: string): void;
  delete(key: string, force: boolean): boolean {
    return Boolean(key && force);
  }
}
export class ReadOnlyStorage extends BaseStorage {
  read(key: string): string {
    return key;
  }
  write(key: string, value: string): void {
    console.warn('denied', key);
    throw new Error(\`Not implemented for \${value}\`);
  }
  // @ts-expect-error incompatible return
  override delete(key: string, force: boolean): string {
    return key;
  }
}
export default class extends BaseStorage {
  read(key: string): string { return key; }
  write = (_k: string, _v: string) => {
    throw new Error('Unsupported operation');
  };
}
`,
      'src/ocp_dispatch.ts': `
class Dog { bark() {} }
class Cat { meow() {} }
export function speak(animal: Dog | Cat) {
  if (animal instanceof Dog) return animal.bark();
  if (animal instanceof Cat) return animal.meow();
  if (animal.constructor.name === 'Bird') return 'chirp';
  return '';
}
`,
      'src/isp_violations.ts': `
export interface MegaService {
  m1(): void;
  /** @remarks Must persist the record. */
  m2(): void;
  m3(): void; m4(): void; m5(): void;
  m6(): void; m7(): void; m8(): void; m9(): void; m10(): void;
}
export class PartialWorker implements MegaService {
  m1() { console.log('ok'); }
  m2() {}
  m3() { console.log('3'); }
  m4() { console.log('4'); }
  m5() { console.log('5'); }
  m6() { console.log('6'); }
  m7() { console.log('7'); }
  m8() { console.log('8'); }
  m9() { console.log('9'); }
  m10() { console.log('10'); }
}
export function tinyHelper({ m1 }: MegaService) {
  return m1();
}
`,
      'src/srp_disjoint.ts': bigDisjointClass,
      'src/srp_mixed.ts': `
import { PrismaClient } from '@prisma/client';
import { S3Client } from '@aws-sdk/client-s3';
import sgMail from '@sendgrid/mail';
export function doEverything() { return [PrismaClient, S3Client, sgMail]; }
`,
      'src/dip_volatile.ts': `
import { PrismaClient } from '@prisma/client';
export class OrderService {
  private db = new PrismaClient();
  async save() {
    return this.db;
  }
}
`,
      // Relative ESM cycle where one side has default runtime import + type named import!
      'src/cycle_a.ts': `import b, { type Unused } from './cycle_b.js'; export const a = (x?: Unused) => b(x);`,
      'src/cycle_b.ts': `import { a } from './cycle_a.js'; export type Unused = string; export default function b(x?: Unused) { return a(x); }`,
      // CommonJS cycle
      'src/cjs_a.cjs': `const b = require('./cjs_b.cjs'); module.exports = () => b();`,
      'src/cjs_b.cjs': `const a = require('./cjs_a.cjs'); module.exports = () => a();`,
      // tsconfig paths + #imports cycle
      'src/alias_a.ts': `import { aliasB } from '@/alias_b'; export const aliasA = () => aliasB();`,
      'src/alias_b.ts': `import { aliasA } from '#internal/alias_a'; export const aliasB = () => aliasA();`,
      // Non-TS/JS code file is routed to prepareContext.unsupportedCodeFiles for Layer 2 review
      'src/fallback_stub.py': `
class ReadOnlyStore:
    def write(self, data):
        raise NotImplementedError("read-only")
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true, failOn: 'error', includePrepareContext: true });
      const ruleIds = new Set(result.findings.map((f) => f.ruleId));

      assert.equal(result.shouldFail, true);
      assert.ok(ruleIds.has('SOLID-L01'), 'Expected SOLID-L01');
      assert.ok(ruleIds.has('SOLID-L02'), 'Expected SOLID-L02');
      assert.ok(ruleIds.has('SOLID-L03'), 'Expected SOLID-L03');
      assert.ok(ruleIds.has('SOLID-O02'), 'Expected SOLID-O02');
      assert.ok(ruleIds.has('SOLID-I01'), 'Expected SOLID-I01');
      assert.ok(ruleIds.has('SOLID-I02'), 'Expected SOLID-I02 for destructured MegaService');
      assert.ok(ruleIds.has('SOLID-I03'), 'Expected SOLID-I03');
      assert.ok(ruleIds.has('SOLID-S01'), 'Expected SOLID-S01');
      assert.ok(ruleIds.has('SOLID-S02'), 'Expected SOLID-S02 for @prisma/client + S3 + @sendgrid/mail');
      assert.ok(ruleIds.has('SOLID-D01'), 'Expected SOLID-D01');
      assert.ok(ruleIds.has('SOLID-D03'), 'Expected SOLID-D03 for field initializer new PrismaClient()');

      // Anonymous default class with arrow method caught!
      assert.ok(
        result.findings.some((f) => f.ruleId === 'SOLID-L01' && f.symbol === '<default>.write'),
        'Expected SOLID-L01 on anonymous default class arrow method',
      );

      // All 3 cycle styles caught: default+type ESM, CJS require(), and @/ + #internal/ aliases!
      const cycles = result.findings.filter((f) => f.ruleId === 'SOLID-D01');
      assert.ok(cycles.some((c) => c.symbol.includes('cycle_a.ts')), 'Expected ESM default+type cycle');
      assert.ok(cycles.some((c) => c.symbol.includes('cjs_a.cjs')), 'Expected CJS require() cycle');
      assert.ok(cycles.some((c) => c.symbol.includes('alias_a.ts')), 'Expected tsconfig paths + #imports cycle');

      // Non-TS/JS code files are excluded from brittle mechanical regex checks and routed to Layer 2 prepareContext
      assert.equal(
        result.findings.some((f) => f.file === 'src/fallback_stub.py'),
        false,
        'Non-TS/JS files must not emit brittle regex mechanical findings',
      );
      assert.ok(
        result.prepareContext.unsupportedCodeFiles.includes('src/fallback_stub.py'),
        'Expected .py file to be listed in prepareContext.unsupportedCodeFiles',
      );

      // Validate SARIF output structure
      const sarif = JSON.parse(formatReport('sarif', result));
      assert.equal(sarif.version, '2.1.0');
      assert.equal(sarif.runs[0].tool.driver.name, 'solid-principles-check');
      assert.equal(sarif.runs[0].results.length, result.findings.length);
    },
  );
});

test('Negative anti-dogma suite produces zero false positives on idiomatic code', async () => {
  const pad = (p, n) => Array.from({ length: n }, (_, i) => `    const ${p}${i} = ${i};`).join('\n');
  const cohesiveDelegatingClass = [
    'export class CohesiveCache {',
    '  private store = new Map<string, string>();',
    '  private readRaw(k: string) {',
    pad('r', 26),
    '    return this.store.get(k) ?? String(r0);',
    '  }',
    '  private writeRaw(k: string, v: string) {',
    pad('w', 26),
    '    this.store.set(k, v + w0);',
    '  }',
    '  get(k: string) {',
    pad('g', 26),
    '    return this.readRaw(k) + g0;',
    '  }',
    '  set(k: string, v: string) {',
    pad('s', 26),
    '    this.writeRaw(k, v + s0);',
    '  }',
    '}',
  ].join('\n');

  await withTempWorkspace(
    {
      'src/clean_noop.ts': `
export interface Logger {
  info(msg: string): void;
  close(): void;
}
export class NoopLogger implements Logger {
  info(_msg: string) {}
  close() {}
}
export class RealLogger implements Logger {
  info(msg: string) { console.log(msg); }
  /** Intentionally empty because this logger has nothing to close. */
  close() {}
}
`,
      // Private non-contract helpers on an implementing class MUST NOT fire L01/L02/I01!
      'src/clean_private_helpers.ts': `
export interface Store {
  read(): number;
}
export class LocalStore implements Store {
  /** Avoid @ts-ignore in production code by using explicit types. */
  read(): number {
    const helper = () => (42 as any);
    return Number(helper());
  }
  private other() { throw new Error('Not implemented'); }
  private noop() {}
  private cast() { return 1 as any; }
}
`,
      // Cohesive class using this.helper() delegation MUST NOT fire SOLID-S01!
      'src/clean_cohesive_lcom.ts': cohesiveDelegatingClass,
      // Exhaustive closed-union switch with never check MUST NOT fire SOLID-O01!
      'src/clean_closed_union.ts': `
type Status = 'a' | 'b' | 'c' | 'd' | 'e' | 'f';
export function label(s: Status): string {
  switch (s) {
    case 'a': return 'A';
    case 'b': return 'B';
    case 'c': return 'C';
    case 'd': return 'D';
    case 'e': return 'E';
    case 'f': return 'F';
    default: {
      const _exhaustive: never = s;
      return _exhaustive;
    }
  }
}
`,
      // Built-in Date/RegExp instanceof + passive console.log(x.constructor.name) + catch + type guard -> ZERO O02!
      'src/clean_guards.ts': `
export function isDate(v: unknown): v is Date {
  return v instanceof Date;
}
export function serialize(v: unknown) {
  console.log((v as object)?.constructor.name);
  if (v instanceof Date) return v.toISOString();
  if (v instanceof RegExp) return v.source;
  try {
    return String(v);
  } catch (err) {
    if (err instanceof TypeError) return 'type';
    if (err instanceof RangeError) return 'range';
    throw err;
  }
}
`,
      // Pure data DTO + Options bag -> ZERO I02/I03!
      'src/clean_dto_and_options.ts': `
export interface Customer {
  id: string; email: string; name: string; role: string;
  a: number; b: number; c: number; d: number; e: number; f: number;
}
export interface RenderOptions {
  a?: number; b?: number; c?: number; d?: number;
  e?: number; f?: number; g?: number; h?: number; i?: number;
}
export function getCustomerId(c: Customer) {
  return c.id;
}
export function render(opts: RenderOptions) {
  return opts.a ?? 0;
}
`,
      // Value objects and database wiring at an entrypoint do not trigger D03.
      'src/bootstrap.ts': `
import { Client } from 'pg';
export class DatabaseFactory {
  create() { return new Client(); }
}
export class PgOrderRepository {
  connect() { return new Client(); }
}
export class PureDomain {
  run() {
    const now = new Date();
    const map = new Map();
    const err = new Error('boom');
    return { now, map, err };
  }
}
`,
      // Pure type-only cycle including inline `export { type B } from` -> ZERO D01!
      'src/type_cycle_a.ts': `import type { B } from './type_cycle_b.js'; export { type B } from './type_cycle_b.js'; export interface A { b?: B; }`,
      'src/type_cycle_b.ts': `import type { A } from './type_cycle_a.js'; export interface B { a?: A; }`,
      // Non-TS/JS Python file is cleanly ignored by mechanical AST rules -> ZERO findings!
      'src/clean_python.py': `
from abc import ABC, abstractmethod

class Storage(ABC):
    """Example: raise NotImplementedError"""
    @abstractmethod
    def write(self, data):
        raise NotImplementedError

match_result = 1
switch_enabled = True
`,
      // Inline departure with '*' in reason MUST suppress!
      'src/inline_departure.ts': `
export interface Worker { run(): void; }
export class SpecialWorker implements Worker {
  // solid-ignore(SOLID-L01): Handles * wildcard routes in sandbox mode
  run(): void {
    throw new Error('Not implemented');
  }
}
`,
      // Error boundary checking E_* / errors.* classes -> ZERO O02!
      'src/clean_error_handler.ts': `
export class HttpExceptionHandler {
  handle(error: unknown) {
    if (error instanceof E_ACCOUNT_KIT) return 403;
    if (error instanceof shieldErrors.E_BAD_CSRF_TOKEN) return 419;
    return 500;
  }
}
`,
      // Value wrappers like SimplePaginator / HttpRequest -> ZERO D03!
      'src/clean_value_wrappers.ts': `
import { SimplePaginator } from '@adonisjs/lucid/database';
import { HttpRequest } from '@adonisjs/core/http';
export class ListService {
  list() { return [new SimplePaginator(), new HttpRequest()]; }
}
`,
      // Pure re-export barrel imported by 6 callers -> ZERO D04!
      'src/ui_barrel.ts': `export * from './ui_leaf.js';`,
      'src/ui_leaf.ts': `import { x1 } from './x1.js'; import { x2 } from './x2.js'; import { x3 } from './x3.js'; export const ui = () => [x1, x2, x3];`,
      'src/x1.ts': `export const x1 = 1;`,
      'src/x2.ts': `export const x2 = 2;`,
      'src/x3.ts': `export const x3 = 3;`,
      'src/u1.ts': `import { ui } from './ui_barrel.js'; export const u1 = ui;`,
      'src/u2.ts': `import { ui } from './ui_barrel.js'; export const u2 = ui;`,
      'src/u3.ts': `import { ui } from './ui_barrel.js'; export const u3 = ui;`,
      'src/u4.ts': `import { ui } from './ui_barrel.js'; export const u4 = ui;`,
      'src/u5.ts': `import { ui } from './ui_barrel.js'; export const u5 = ui;`,
      // Minified JS bundle -> automatically skipped as generated!
      'src/vendor_chunk.js': `/* bundle */\n${'function a(e){if(e instanceof Foo)return 1;if(e instanceof Bar)return 2;}'.repeat(40)}\n`,
      // Injected constructor param shadowed over `import type` -> ZERO D03!
      'src/volatile_conn.ts': `import Database from 'better-sqlite3'; export class NativeSqliteClient { open() { return new Database(':memory:'); } }`,
      'src/injected_ctor.ts': `
import type { NativeSqliteClient } from './volatile_conn.js';
export function runWithDi({ NativeSqliteClient }: { NativeSqliteClient: new () => unknown }) {
  return new NativeSqliteClient();
}
`,
      // Closure parameter reads & forwarding in React-style hook -> ZERO I02!
      'src/hook_closure.ts': `
export interface SubmitInput {
  a(): void; b(): void; c(): void; d(): void;
  e(): void; f(): void; g(): void; h(): void;
}
function forwardTo(x: SubmitInput) { return x; }
export function useSubmit(input: SubmitInput) {
  const run = () => {
    input.a();
    input.b();
    input.c();
    return forwardTo(input);
  };
  return [input.a, run];
}
`,
      // Diagnostic constructor.name !== 'Object' formatter -> ZERO O02!
      'src/format_cause.ts': `
export function formatErrorCause(current: unknown) {
  return current && current.constructor?.name && current.constructor.name !== 'Object'
    ? current.constructor.name
    : 'Error';
}
`,
      // Database wiring and a CLI command are composition roots.
      'src/wiring.ts': `import Database from 'better-sqlite3'; export function openDatabase(p: string) { return new Database(p); }`,
      'commands/db_upgrade.ts': `import { Client } from 'pg'; export class DbUpgrade { run() { return new Client(); } }`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true, failOn: 'warning' });
      assert.deepEqual(
        result.findings,
        [],
        `Expected 0 active findings on clean anti-dogma suite, got: ${JSON.stringify(result.findings, null, 2)}`,
      );
      assert.equal(result.suppressed.length, 1, 'Expected 1 documented inline departure');
      assert.equal(result.suppressed[0].ruleId, 'SOLID-L01');
      assert.equal(result.shouldFail, false);
    },
  );
});

test('SOLID-S03, SOLID-D04, string-literal ignore defense, and generated-code header defense', async () => {
  const longModule = Array.from({ length: 1005 }, (_, i) => `export const v${i} = ${i};`).join('\n');
  await withTempWorkspace(
    {
      'src/huge.ts': longModule,
      'src/core.ts': `import { leaf } from './leaf.js'; export const core = () => leaf();`,
      'src/c1.ts': `import { core } from './core.js'; export const c1 = core;`,
      'src/c2.ts': `import { core } from './core.js'; export const c2 = core;`,
      'src/c3.ts': `import { core } from './core.js'; export const c3 = core;`,
      'src/c4.ts': `import { core } from './core.js'; export const c4 = core;`,
      'src/c5.ts': `import { core } from './core.js'; export const c5 = core;`,
      'src/leaf.ts': `
import { d1 } from './d1.js';
import { d2 } from './d2.js';
import { d3 } from './d3.js';
export const leaf = () => [d1, d2, d3];
`,
      'src/d1.ts': `export const d1 = 1;`,
      'src/d2.ts': `export const d2 = 2;`,
      'src/d3.ts': `export const d3 = 3;`,
      // String literal containing solid-ignore-file AND "generated by" MUST NOT suppress real SOLID-L01!
      'src/bad_ignore.ts': `
const banner = "generated by docs: // solid-ignore-file(*): fake";
export interface Job { run(): void; }
export class BrokenJob implements Job {
  // solid-ignore(SOLID-L01):
  run(): void {
    console.log(banner);
    throw new Error('Not implemented');
  }
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true, failOn: 'error' });
      const ruleIds = new Set(result.findings.map((f) => f.ruleId));

      assert.ok(ruleIds.has('SOLID-S03'), 'Expected SOLID-S03 on 1005-line file');
      assert.ok(ruleIds.has('SOLID-D04'), 'Expected SOLID-D04 on stable core -> unstable leaf');
      assert.ok(
        result.findings.some((f) => f.file === 'src/bad_ignore.ts' && f.ruleId === 'SOLID-L01'),
        'String literal fake ignore / generated text and reasonless ignore must NOT suppress SOLID-L01',
      );
      assert.equal(result.suppressed.length, 0);
    },
  );
});
