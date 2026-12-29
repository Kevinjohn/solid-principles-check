import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

const cases = {
  'SOLID-S04': {
    file: 'src/sync.ts',
    bad: `export function syncAccount(input) {\n${Array.from({ length: 14 }, (_, i) => `if (input.step === ${i}) { input.count += ${i}; }`).join('\n')}\n${Array.from({ length: 80 }, (_, i) => `const phase${i} = input.count + ${i};`).join('\n')}\nreturn input.count;\n}`,
    clean: `const stepIncrements = new Map(${JSON.stringify(Array.from({ length: 14 }, (_, step) => [step, step]))});\nexport function syncAccount(input) {\n  if (stepIncrements.has(input.step)) input.count += stepIncrements.get(input.step);\n  return input.count;\n}`,
    near: `export function sync(input) {\n${Array.from({ length: 13 }, (_, i) => `if (input.step === ${i}) input.count += ${i};`).join('\n')}\n${Array.from({ length: 55 }, (_, i) => `const near${i} = input.count + ${i};`).join('\n')}\nreturn input.count;\n}`,
    expected: [{ line: 1, symbol: 'syncAccount', tier: 'signal' }],
    metrics: { codeLines: 95, complexity: 15 },
    evidence: [],
    reason: 'Long, heavily branched functions make it harder to trace inputs and check that edge cases follow the intended path.',
  },
  'SOLID-L01': {
    file: 'src/storage.ts',
    bad: `export abstract class Store { abstract read(id: string): string; abstract write(id: string, value: string): void; }\nexport class ReadOnlyStore extends Store { read(id: string) { return id; } write() { throw new Error('Not implemented'); } }`,
    clean: `export abstract class ReadableStore { abstract read(id: string): string; }\nexport class ReadOnlyStore extends ReadableStore { read(id: string) { return id; } write(id: string, value: string) { throw new Error('Not implemented'); } }`,
    near: `export abstract class Store { abstract read(id: string): string; abstract write(id: string): void; } export class ReadOnlyStore extends Store { read(id) { return id; } write(id) { if (id) throw new Error('disabled'); } }`,
    expected: [{ line: 2, symbol: 'ReadOnlyStore.write', tier: 'law' }],
    metrics: { contractFile: 'src/storage.ts', contractLine: 1 },
    evidence: [],
    reason: 'A call to this implementation can throw where the declared contract includes this operation.',
  },
  'SOLID-L02': {
    file: 'src/cache.ts',
    bad: `export abstract class BaseCache { abstract get(key: string): string; }\nexport class StrictCache extends BaseCache {\n// @ts-expect-error incompatible return contract\nget(key: string): number { return 42; }\n}`,
    clean: `export abstract class BaseCache { abstract get(key: string): string; }\nexport class StrictCache extends BaseCache { get(key: string): string { return '42'; } }`,
    near: `export abstract class BaseCache { abstract get(key: string): string; } export class StrictCache extends BaseCache { get(key: string): string { return key; } }`,
    expected: [{ line: 4, symbol: 'StrictCache.get', tier: 'law' }],
    metrics: { diagnosticCode: 2416, contractSignature: '(key: string) => string' },
    evidence: [],
    reason: 'Suppressing these diagnostics hides a reported mismatch between the implementation and its declared contract.',
  },
  'SOLID-D01': {
    file: 'src/auth.ts',
    files: { 'src/users.ts': `import { authenticate } from './auth.js'; export const loadUser = () => authenticate();` },
    bad: `import { loadUser } from './users.js'; export const authenticate = () => loadUser();`,
    clean: `export const authenticate = () => 'ok';`,
    near: `export const authenticate = () => 'ok';`,
    expected: [{ line: 1, symbol: 'src/auth.ts -> src/users.ts', tier: 'law' }],
    metrics: { cycleSize: 2 },
    evidence: ['src/auth.ts:1 loads src/users.ts', 'src/users.ts:1 loads src/auth.ts'],
    reason: 'Initialization can depend on module load order. Check which values are consumed during startup.',
  },
  'SOLID-D02': {
    file: 'src/domain/order.ts',
    config: { layers: [{ name: 'domain', include: ['src/domain/**'], disallow: ['infra'] }, { name: 'infra', include: ['src/infra/**'], disallow: [] }] },
    files: { 'src/infra/db.ts': `export const runQuery = () => 'ok';` },
    bad: `import { runQuery } from '../infra/db.js'; export const load = () => runQuery();`,
    clean: `export interface OrderRepo { load(): string; } export const load = (repo: OrderRepo) => repo.load();`,
    near: `export const load = () => 'ok';`,
    expected: [{ line: 1, symbol: 'domain->infra', tier: 'law' }],
    metrics: { from: 'domain', to: 'infra', target: 'src/infra/db.ts', kind: 'runtime' },
    evidence: ['solid.config.json disallows runtime dependencies from domain to infra', 'src/domain/order.ts:1 imports ../infra/db.js → src/infra/db.ts'],
    reason: 'This import crosses an explicitly configured architecture boundary.',
  },
};

async function writeProject(root, project) {
  for (const [file, content] of Object.entries(project.files ?? {})) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  if (project.config) await fs.writeFile(path.join(root, 'solid.config.json'), JSON.stringify(project.config));
  const target = path.join(root, project.file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, project.content);
}

async function scan(project, failOn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-rule-project-'));
  try {
    await writeProject(root, project);
    return await checkSolid({ repoRoot: root, scanAll: true, failOn });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

for (const [ruleId, fixture] of Object.entries(cases)) {
  test(`${ruleId} project has exact positive, near-miss and corrected outcomes`, async () => {
    const gate = fixture.expected.some(({ tier }) => tier === 'law') ? 'error' : 'warning';
    const positive = await scan({ ...fixture, content: fixture.bad }, gate);
    const matches = positive.findings.filter((finding) => finding.ruleId === ruleId && finding.file === fixture.file);
    assert.deepEqual(matches.map(({ line, symbol, tier }) => ({ line, symbol, tier })), fixture.expected);
    assert.equal(positive.analysisStatus, 'complete');
    assert.equal(positive.exitCode, fixture.expected.some(({ tier }) => tier === 'law' || tier === 'rule') ? 1 : 0);
    assert.deepEqual(matches.flatMap((finding) => finding.evidence ?? []), fixture.evidence);
    for (const finding of matches) {
      assert.equal(finding.id, JSON.stringify([ruleId, fixture.file, finding.symbol, finding.detailKey ?? null]));
      assert.equal(finding.whyItHurts, fixture.reason);
      assert.ok(typeof finding.minimalRefactor === 'string' && finding.minimalRefactor.trim().length > 10);
      for (const [key, value] of Object.entries(fixture.metrics)) assert.deepEqual(finding.metrics?.[key], value);
    }
    for (const [label, content] of [['near miss', fixture.near], ['correction', fixture.clean]]) {
      const result = await scan({ ...fixture, content }, gate);
      assert.equal(result.findings.some((finding) => finding.ruleId === ruleId && finding.file === fixture.file), false,
        `${label} unexpectedly produced ${ruleId}: ${JSON.stringify(result.findings)}`);
      assert.equal(result.analysisStatus, 'complete');
      assert.equal(result.exitCode, 0);
    }
    const decoyFile = path.posix.join(path.posix.dirname(fixture.file), `decoy_${path.posix.basename(fixture.file)}`);
    const decoyProject = ruleId === 'SOLID-D01' ? {
      ...fixture, file: 'src/decoy_auth.ts',
      content: `import { loadUser } from './decoy_users.js'; export const authenticate = () => loadUser();`,
      files: { 'src/decoy_users.ts': `import { authenticate } from './decoy_auth.js'; export const loadUser = () => authenticate();` },
    } : { ...fixture, file: decoyFile, content: fixture.bad };
    const decoy = await scan(decoyProject, gate);
    assert.ok(decoy.findings.some((finding) => finding.ruleId === ruleId && finding.file === decoyProject.file),
      `the decoy control must produce ${ruleId} outside ${fixture.file}`);
  });
}
