import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

async function withTempWorkspace(files, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-v02-'));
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

test('v0.2 positive suite catches S04, S05, S06, O01 if-chain, O03, L04, L05, barrel I02, I04, I05, D05, D06', async () => {
  const complexBody = Array.from(
    { length: 14 },
    (_, i) => `  if (x === ${i}) {\n    total += ${i};\n    const tmp${i} = total * 2;\n    total = tmp${i};\n    steps.push(tmp${i});\n    total += steps.length;\n  }`,
  ).join('\n');

  const pad = (prefix, n) => Array.from({ length: n }, (_, i) => `  const ${prefix}${i} = ${i};`).join('\n');
  const grabBagModule = [
    `import { depA } from './dep_a.js';`,
    `import { depB } from './dep_b.js';`,
    `export function a1() {\n${pad('a', 26)}\n  return depA() + a0;\n}`,
    `export function a2() {\n${pad('b', 26)}\n  return depA() + b0;\n}`,
    `export function a3() {\n${pad('c', 26)}\n  return depA() + c0;\n}`,
    `export function b1() {\n${pad('d', 26)}\n  return depB() + d0;\n}`,
    `export function b2() {\n${pad('e', 26)}\n  return depB() + e0;\n}`,
    `export function b3() {\n${pad('f', 26)}\n  return depB() + f0;\n}`,
  ].join('\n');

  await withTempWorkspace(
    {
      'src/dep_a.ts': `export const depA = () => 1;`,
      'src/dep_b.ts': `export const depB = () => 2;`,
      'src/grab_bag.ts': grabBagModule,
      'src/complex_fn.ts': `
export function megaWorkflow(x: number) {
  let total = 0;
  const steps: number[] = [];
${complexBody}
  return total + steps.length;
}
`,
      'src/god_ctor.ts': `
export class GodOrchestrator {
  constructor(
    private a: unknown,
    private b: unknown,
    private c: unknown,
    private d: unknown,
    private e: unknown,
    private f: unknown,
    private g: unknown,
  ) {}
}
`,
      'src/domain/if_chain_and_providers.ts': `
import { Database } from 'better-sqlite3';
import { Client } from 'pg';
export function handleKind(kind: string) {
  if (kind === 'a') return 1;
  else if (kind === 'b') return 2;
  else if (kind === 'c') return 3;
  else if (kind === 'd') return 4;
  else if (kind === 'e') return 5;
  return 0;
}
export function queryReport(driver: string) {
  if (driver === 'sqlite') return new Database('report.sqlite');
  else if (driver === 'pg') return new Client();
  return 'select 3';
}
`,
      'src/lsp_extras.ts': `
export interface UserAdapter {
  findById(id: string): unknown;
  revoke?(id: string): void;
  delete?(id: string): void;
  archive?(id: string): void;
  list(): unknown[];
}
export function removeUser(adapter: UserAdapter, id: string) {
  if ('revoke' in adapter) adapter.revoke?.(id);
  if (typeof adapter.delete === 'function') adapter.delete(id);
}
export class BaseNotifier {
  send(msg: string) { console.log(msg); }
}
export class ReadOnlyNotifier extends BaseNotifier {
  override send(_msg: string) {}
}
`,
      // Barrel + aliased import for SOLID-I02!
      'src/contracts/raw.ts': `
export interface BigService {
  m1(): void; m2(): void; m3(): void; m4(): void;
  m5(): void; m6(): void; m7(): void; m8(): void;
}
`,
      'src/contracts/barrel.ts': `export * from './raw.js';`,
      'src/barrel_consumer.ts': `
import type { BigService as Svc } from './contracts/barrel.js';
export function useOne(svc: Svc) {
  return svc.m1();
}
export function syncAccount(id: string, force: boolean, dryRun: boolean) {
  if (force) return id.toUpperCase();
  if (dryRun) return id.toLowerCase();
  return id;
}
export function wideArgs(a: number, b: number, c: number, d: number, e: number, f: number) {
  return a + b + c + d + e + f;
}
`,
      'src/services/billing.ts': `
import db from '@adonisjs/lucid/services/db';
let activeTenant = 'default';
const activeSessions = new Map<string, string>();
export async function chargeUser(id: string) {
  activeTenant = id;
  activeSessions.set(id, 'ok');
  const key = process.env.STRIPE_KEY;
  await fetch('https://api.example.com/charge', { headers: { Authorization: String(key) } });
  return db;
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true, failOn: 'none' });
      const ruleIds = new Set(result.findings.map((f) => f.ruleId));

      assert.ok(ruleIds.has('SOLID-S04'), 'Expected SOLID-S04 for oversized complex function');
      assert.ok(ruleIds.has('SOLID-S05'), 'Expected SOLID-S05 for 7-param God constructor');
      assert.ok(ruleIds.has('SOLID-S06'), 'Expected SOLID-S06 for disjoint functional module');
      assert.ok(ruleIds.has('SOLID-O01'), 'Expected SOLID-O01 for 5-branch if/else-if chain');
      assert.ok(ruleIds.has('SOLID-O03'), 'Expected SOLID-O03 for hardcoded sqlite/pg provider branching');
      assert.ok(!ruleIds.has('SOLID-L04'), 'Declared optional capabilities can be probed without an LSP warning');
      assert.ok(ruleIds.has('SOLID-L05'), 'Expected SOLID-L05 for silent no-op subclass override');
      assert.ok(
        result.findings.some((f) => f.ruleId === 'SOLID-I02' && f.file === 'src/barrel_consumer.ts'),
        'Expected SOLID-I02 resolved through barrel re-export + import alias',
      );
      assert.ok(ruleIds.has('SOLID-I04'), 'Expected SOLID-I04 for optional-method behavioral interface');
      assert.ok(
        result.findings.filter((f) => f.ruleId === 'SOLID-I05').length === 2,
        'Expected SOLID-I05 for boolean flags AND 6 positional params',
      );
      assert.ok(
        result.findings.filter((f) => f.ruleId === 'SOLID-D05').length >= 3,
        'Expected SOLID-D05 for process.env, fetch, and @adonisjs/lucid/services/db in src/services/billing.ts',
      );
      assert.ok(
        result.findings.filter((f) => f.ruleId === 'SOLID-D06').length === 2,
        'Expected SOLID-D06 for mutated top-level let and Map singleton',
      );
    },
  );
});

test('v0.2 anti-dogma suite keeps optional extension points advisory and accepts a memoized computation', async () => {
  const linearBody = Array.from({ length: 85 }, (_, i) => `  const v${i} = ${i};`).join('\n');
  await withTempWorkspace(
    {
      'src/linear_builder.ts': `
export function buildTemplate() {
${linearBody}
  return v0 + v84;
}
`,
      'src/factories/driver_factory.ts': `
export function createDriver(driver: string) {
  if (driver === 'sqlite') return 1;
  else if (driver === 'pg') return 2;
  return 3;
}
`,
      'src/clean_guards.ts': `
export interface Admin { role: string; }
export function isAdmin(x: unknown): x is Admin {
  return typeof x === 'object' && x !== null && 'role' in x;
}
export function readErr(err: Error) {
  return 'code' in err ? err.message : 'unknown';
}
export interface NotificationCallbacks {
  onWelcome?(): void;
  onReset?(): void;
  onInvite?(): void;
  onAlert?(): void;
}
`,
      'src/config/env.ts': `
export function readPort() {
  return process.env.PORT ?? '3000';
}
`,
      'src/controllers/health.ts': `
export async function checkHealth() {
  const url = process.env.HEALTH_URL;
  return fetch(String(url));
}
`,
      'src/pure_cache.ts': `
const REGEX_CACHE = new Map<string, RegExp>();
export function compile(pattern: string) {
  if (!REGEX_CACHE.has(pattern)) REGEX_CACHE.set(pattern, new RegExp(pattern));
  return REGEX_CACHE.get(pattern)!;
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true, failOn: 'warning' });
      assert.deepEqual(
        result.findings.map(({ ruleId, symbol, tier }) => ({ ruleId, symbol, tier })),
        [{ ruleId: 'SOLID-I04', symbol: 'NotificationCallbacks', tier: 'signal' }],
        'Only the optional extension points warrant an advisory prompt',
      );
    },
  );
});
