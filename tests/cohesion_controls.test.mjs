import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkSolid } from '../src/index.mjs';

async function scan(files, updates) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'solid-cohesion-'));
  try {
    for (const [name, contents] of Object.entries(files)) {
      const file = path.join(repoRoot, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents);
    }
    if (updates) {
      if (Object.keys(files).length === 0) {
        const baseline = path.join(repoRoot, '.baseline');
        await writeFile(baseline, 'baseline');
      }
      const git = (...args) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
      git('init', '-q');
      git('add', '.');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture baseline');
      for (const [name, contents] of Object.entries(updates)) {
        const file = path.join(repoRoot, name);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, contents);
      }
    }
    return await checkSolid({ repoRoot, scanAll: !updates, diffSpec: updates ? 'HEAD' : null, failOn: 'warning' });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test('S01 reports connected fields and excludes a shared logger from connecting unrelated groups', async () => {
  const { findings } = await scan({
    'src/service.ts': `import { logger } from './logger.js';
export class Service {
  invoice = 0; customer = 0;
  loadInvoice() { logger.info('invoice'); return this.invoice; }
  saveInvoice() { logger.info('invoice'); return this.invoice++; }
  loadCustomer() { logger.info('customer'); return this.customer; }
  saveCustomer() { logger.info('customer'); return this.customer++; }
  auditInvoice() { return this.invoice; }
  resetInvoice() { this.invoice = 0; }
  details() {
${Array.from({ length: 135 }, (_, i) => `    const detail${i} = this.invoice + ${i};`).join('\n')}
    return this.invoice;
  }
}
`,
  });
  const s01 = findings.find(({ ruleId }) => ruleId === 'SOLID-S01');
  assert.ok(s01);
  assert.ok(s01.evidence.some((line) => line.includes('fields: invoice')));
  assert.ok(s01.evidence.some((line) => line.includes('fields: customer')));
  assert.ok(s01.evidence.some((line) => line.includes('singleton groups')));
});

test('S01 shared state connects groups while stateless methods do not create a cluster', async () => {
  const methods = [
    'loadInvoice() { return this.invoice + this.last; }',
    'saveInvoice() { this.invoice++; this.last++; }',
    'loadCustomer() { return this.customer + this.last; }',
    'saveCustomer() { this.customer++; this.last++; }',
    'format(value) { return String(value); }',
    'noop() { return 1; }',
  ].join('\n');
  const { findings } = await scan({
    'src/service.ts': `export class Service { invoice = 0; customer = 0; last = 0;\n${methods}\n${Array.from({ length: 130 }, (_, i) => `touch${i}() { return this.invoice + ${i}; }`).join('\n')}\n}`,
  });
  assert.equal(findings.filter(({ ruleId }) => ruleId === 'SOLID-S01').length, 0);
});

test('S02 equal bucket replacement and local wrappers do not claim new recognized growth', async () => {
  const before = `import Db from 'pg'; import Http from 'axios'; import Fs from 'node:fs';
export function run() { return [Db, Http, Fs]; }`;
  const after = `import Db from 'pg'; import Http from 'axios'; import Ui from 'react';
export function run() { return [Db, Http, Ui]; }`;
  const result = await scan({ 'src/service.ts': before }, { 'src/service.ts': after });
  assert.equal(result.findings.filter(({ ruleId }) => ruleId === 'SOLID-S02').length, 0);
  const wrapper = await scan({
    'src/service.ts': `import { connect } from './db.js'; import { send } from './mail.js'; import { read } from './files.js';
export function run() { return [connect(), send(), read()]; }`,
  });
  assert.equal(wrapper.findings.filter(({ ruleId }) => ruleId === 'SOLID-S02').length, 0);
});

test('S03 admits new files at 500 lines and does not resolve historical growth on shrinkage', async () => {
  const body = (n) => Array.from({ length: n }, (_, i) => `export const row${i} = ${i};`).join('\n');
  const [under, edge, shrink] = await Promise.all([
    scan({}, { 'src/new.ts': body(499) }),
    scan({}, { 'src/new.ts': body(500) }),
    scan({ 'src/large.ts': body(1000) }, { 'src/large.ts': body(999) }),
  ]);
  const prompts = (result) => result.findings.filter(({ ruleId }) => ruleId === 'SOLID-S03');
  assert.equal(prompts(under).length, 0);
  assert.equal(prompts(edge).length, 1);
  assert.equal(prompts(shrink).length, 0);
  assert.equal(shrink.resolved.filter(({ ruleId }) => ruleId === 'SOLID-S03').length, 0);
});

test('S04 requires both length and complexity at the configured thresholds', async () => {
  const fn = (filler, branches) => `export function work(value) {\n${Array.from({ length: branches }, (_, i) => `if (value === ${i}) value++;`).join('\n')}\n${Array.from({ length: filler }, (_, i) => `value += ${i};`).join('\n')}\nreturn value;\n}`;
  const result = await scan({
    'src/work.ts': [fn(68, 11), fn(70, 10)].join('\n'),
  });
  const s04 = result.findings.filter(({ ruleId }) => ruleId === 'SOLID-S04');
  assert.deepEqual(s04.map(({ symbol, metrics }) => [symbol, metrics.complexity]), [['work', 12]]);
  assert.ok(s04[0].message.includes('80 code lines'));
});

test('S04 requires at least two added code lines at flat complexity for an existing risky function', async () => {
  const fn = (filler) => `export function work(value) {\n${Array.from({ length: 11 }, (_, i) => `if (value === ${i}) value++;`).join('\n')}\n${Array.from({ length: filler }, (_, i) => `value += ${i};`).join('\n')}\nreturn value;\n}`;
  const [smallGrowth, largerGrowth] = await Promise.all([
    scan({ 'src/work.ts': fn(68) }, { 'src/work.ts': fn(69) }),
    scan({ 'src/work.ts': fn(68) }, { 'src/work.ts': fn(70) }),
  ]);
  assert.ok(!smallGrowth.findings.some(({ ruleId }) => ruleId === 'SOLID-S04'));
  const s04 = largerGrowth.findings.find(({ ruleId, symbol }) => ruleId === 'SOLID-S04' && symbol === 'work');
  assert.ok(s04);
  assert.equal(s04.metrics.complexity, 12);
  assert.equal(s04.metrics.codeLines, 82);
  assert.equal(s04.previousMetrics.codeLines, 80);
  assert.equal(s04.previousMetrics.complexity, 12);
  assert.equal(s04.metrics.baseCodeLines, 80);
  assert.equal(s04.metrics.baseComplexity, 12);
  assert.equal(s04.metrics.complexityChange, 0);
  assert.equal(s04.metrics.codeLineChange, 2);
  assert.match(s04.message, /from 80 to 82 code lines \(\+2\) and complexity 12 to 12 \(\+0\)/);
});

test('S05 names constructor parameters and exposes unresolved local imports alongside distinct resolved imports', async () => {
  const { findings } = await scan({
    ...Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`src/a${i}.ts`, `export const A${i} = ${i};`])),
    'src/service.ts': `${Array.from({ length: 15 }, (_, i) => `import { A${i} } from './a${i}.js';`).join('\n')}
import { A0 as Again } from './a0.js'; import './missing.js';
export class Service { constructor(a: number, b: number, c: number, d: number, e: number, f: number, g: number) {} }
export const values = [${Array.from({ length: 15 }, (_, i) => `A${i}`).join(', ')}, Again];`,
  });
  const s05 = findings.filter(({ ruleId }) => ruleId === 'SOLID-S05');
  const constructor = s05.find(({ symbol }) => symbol === 'Service');
  assert.ok(constructor.message.includes('7 parameters'));
  assert.ok(!/inject|collaborator/i.test(constructor.message));
  const fanout = s05.find(({ symbol }) => symbol === 'src/service.ts');
  assert.ok(fanout);
  assert.deepEqual(fanout.metrics.resolvedLocalImports.length, 15);
  assert.deepEqual(fanout.metrics.unresolvedLocalCandidates, ['./missing.js']);
});

test('S06 shows grouped features while excluding shared logging and singleton functions', async () => {
  const exports = ['loadA', 'saveA', 'loadB', 'saveB', 'readAudit', 'writeAudit'].map((name, i) =>
    `export function ${name}() {\n${Array.from({ length: 24 }, (_, n) => `  const row${n} = ${i % 2 ? 'b' : 'a'} + ${n};`).join('\n')}\n  logger.info('${name}'); return ${i % 2 ? 'b' : 'a'}();\n}`).join('\n');
  const { findings } = await scan({
    'src/logger.ts': 'export const logger = { info(value) { return value; } };',
    'src/grouped.ts': `import { logger } from './logger.js'; import { a } from './a.js'; import { b } from './b.js';\n${exports}\nexport function singleton() { return isolated(); }`,
  });
  const s06 = findings.find(({ ruleId }) => ruleId === 'SOLID-S06');
  assert.ok(s06);
  assert.ok(s06.evidence.some((line) => line.includes('import:a') || line.includes('import:b')));
  assert.ok(s06.evidence.some((line) => line.includes('Only multi-function groups count')));
  assert.ok(!s06.evidence.some((line) => line.includes('singleton')));
});

test('S06 direct exports and equivalent export lists produce the same grouped features', async () => {
  const declarations = Array.from({ length: 6 }, (_, i) =>
    `function task${i}() {\n${Array.from({ length: 25 }, (_, n) => `  const value${n} = store${i < 3 ? 'A' : 'B'} + ${i + n};`).join('\n')}\n  return value0;\n}`).join('\n');
  const direct = declarations.replaceAll('function task', 'export function task');
  const listed = `${declarations}\nexport { ${Array.from({ length: 6 }, (_, i) => `task${i}`).join(', ')} };`;
  const result = await scan({
    'src/direct.ts': `import { storeA } from './store-a.js'; import { storeB } from './store-b.js';\n${direct}`,
    'src/listed.ts': `import { storeA } from './store-a.js'; import { storeB } from './store-b.js';\n${listed}`,
  });
  const groups = result.findings.filter(({ ruleId }) => ruleId === 'SOLID-S06');
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map(({ file }) => file), ['src/direct.ts', 'src/listed.ts']);
  assert.deepEqual(groups[0].evidence, groups[1].evidence);
});

test('O01 binds assertNever, recognizes numeric literals, and leaves enum-member chains outside coverage', async () => {
  const { findings } = await scan({
    'src/dispatch.ts': `type Kind = 'a' | 'b' | 'c' | 'd' | 'e';
function assertNever(value: never): never { throw new Error(String(value)); }
export function verified(kind: Kind) { switch (kind) {
case 'a': return 1; case 'b': return 2; case 'c': return 3; case 'd': return 4; case 'e': return 5;
default: return assertNever(kind);
} }
export function numeric(value: number) { if (value === 1) return 1; else if (value === 2) return 2; else if (value === 3) return 3; else if (value === 4) return 4; else if (value === 5) return 5; else return 0; }
export enum Mode { A, B, C, D, E }
export function enumChain(value: Mode) { if (value === Mode.A) return 1; else if (value === Mode.B) return 2; else if (value === Mode.C) return 3; else if (value === Mode.D) return 4; else if (value === Mode.E) return 5; else return 0; }`,
  });
  assert.equal(findings.filter(({ ruleId, symbol }) => ruleId === 'SOLID-O01' && /verified/.test(symbol)).length, 0);
  assert.ok(findings.some(({ ruleId, symbol }) => ruleId === 'SOLID-O01' && /numeric/.test(symbol)));
  assert.equal(findings.filter(({ ruleId, symbol }) => ruleId === 'SOLID-O01' && /enumChain/.test(symbol)).length, 0);
});

test('O03 requires concrete known provider clients and ignores labels, path exclusions, and unlisted vendors', async () => {
  const { findings } = await scan({
    'src/domain/labels.ts': `export function label(provider) { if (provider === 'pg') return 'SQL'; if (provider === 's3') return 'Blob'; if (provider === 'new-vendor') return 'Other'; }`,
    'src/factory/providers.ts': `import pg from 'pg'; import s3 from '@aws-sdk/client-s3'; export function make(provider) { if (provider === 'pg') return pg; if (provider === 's3') return s3; }`,
  });
  assert.equal(findings.filter(({ ruleId }) => ruleId === 'SOLID-O03').length, 0);
});

test('O03 and D05 classify JSX and TSX as UI even in a domain directory', async () => {
  const source = `import { Client } from 'pg';
import { S3Client } from '@aws-sdk/client-s3';
export function connect(provider) {
  const region = process.env.REGION_OVERRIDE;
  if (provider === 'pg') return new Client();
  else if (provider === 's3') return new S3Client({ region });
}`;
  const files = Object.fromEntries(['js', 'ts', 'jsx', 'tsx'].map(ext => [`src/domain/choose-${ext}.${ext}`, source]));
  const report = await scan(files);
  assert.equal(report.analysisStatus, 'complete');
  for (const id of ['SOLID-O03', 'SOLID-D05']) {
    assert.deepEqual(report.findings.filter(f => f.ruleId === id).map(f => f.file).sort(),
      ['src/domain/choose-js.js', 'src/domain/choose-ts.ts']);
  }
});

test('initializer nested switch and I/O effects are attributed once to their execution owner', async () => {
  const { findings } = await scan({
    'src/domain/initialize.ts': `import { PrismaClient } from '@prisma/client';
export const state = (() => { const client = new PrismaClient(); const region = process.env.REGION;
  switch (region) { case 'a': client.$connect(); break; default: client.$disconnect(); }
  return { client, region };
})();`,
  });
  for (const [ruleId, symbol] of [['SOLID-D03', 'state'], ['SOLID-D05', 'state']]) {
    const matches = findings.filter(({ ruleId: id, symbol: foundSymbol }) => id === ruleId && foundSymbol === symbol);
    assert.equal(matches.length, 1, `${ruleId} should be attributed once to module initialization. Got ${JSON.stringify(findings.filter(({ ruleId: id }) => id === ruleId))}`);
  }
});
