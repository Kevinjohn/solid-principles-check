import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkSolid,
  createLlmClient,
  resolveProviderConfig,
  reviewSolid,
  runTwoPassReview,
  STICKY_COMMENT_MARKER,
} from '../src/index.mjs';
import { parseUnifiedZeroDiff } from '../src/core/diff.mjs';
import { postOrUpdatePrComment } from '../scripts/post-pr-comment.mjs';

const LLM_ENV_KEYS = [
  'SOLID_LLM_PROVIDER',
  'SOLID_LLM_MODEL',
  'SOLID_LLM_API_KEY',
  'SOLID_LLM_BASE_URL',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
];

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function writeFiles(rootDir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(rootDir, relPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

async function withTempWorkspace(files, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-adv-'));
  try {
    await writeFiles(dir, files);
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function withTempGitRepo(baseFiles, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-adv-git-'));
  try {
    runGit(dir, ['init', '-b', 'main']);
    runGit(dir, ['config', 'user.email', 'test@example.com']);
    runGit(dir, ['config', 'user.name', 'Test User']);
    await writeFiles(dir, baseFiles);
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-m', 'base commit']);
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function withCleanLlmEnv(fn) {
  const saved = {};
  for (const key of LLM_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  try {
    return await fn();
  } finally {
    for (const key of LLM_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('adversarial: expanding a 2-file cycle (a <-> b) into a 3-file cycle (a -> b -> c -> a) reports SOLID-D01 and does not falsely resolve the 2-file cycle', async () => {
  await withTempGitRepo(
    {
      'src/a.ts': `import { b } from './b.js';\nexport const a = () => b();\n`,
      'src/b.ts': `import { a } from './a.js';\nexport const b = () => a();\n`,
    },
    async (dir) => {
      await writeFiles(dir, {
        'src/b.ts': `import { c } from './c.js';\nexport const b = () => c();\n`,
        'src/c.ts': `import { a } from './a.js';\nexport const c = () => a();\n`,
      });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'expand 2-file cycle to 3-file cycle']);

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      const d01 = result.findings.find((f) => f.ruleId === 'SOLID-D01');
      assert.ok(d01, 'Expected SOLID-D01 finding for expanded 3-file cycle');
      assert.deepEqual(
        [...(d01.metrics?.cycleMembers ?? [])].sort(),
        ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      );
      assert.equal(
        result.resolved.some((r) => r.ruleId === 'SOLID-D01'),
        false,
        `Expanding a cycle must NOT falsely report resolved SOLID-D01, got: ${JSON.stringify(result.resolved)}`,
      );
    },
  );
});

test('adversarial: renaming a file inside a pre-existing cycle or renaming a SOLID-D02 target does not falsely report resolved[]', async () => {
  const filler = Array.from({ length: 12 }, (_, i) => `export const pad${i} = ${i};`).join('\n');
  await withTempGitRepo(
    {
      'solid.config.json': JSON.stringify({
        layers: [
          { name: 'domain', include: ['src/domain/**'], disallow: ['infra'] },
          { name: 'infra', include: ['src/infra/**'], disallow: [] },
        ],
      }),
      'src/cycle_a.ts': `import { b } from './cycle_b.js';\nexport const a = () => b();\n${filler}\n`,
      'src/cycle_b.ts': `import { a } from './cycle_a.js';\nexport const b = () => a();\n${filler}\n`,
      'src/domain/order.ts': `import { runQuery } from '../infra/db.js';\nexport const saveOrder = () => runQuery();\n`,
      'src/infra/db.ts': `export const runQuery = () => 'ok';\n${filler}\n`,
    },
    async (dir) => {
      runGit(dir, ['mv', 'src/cycle_b.ts', 'src/cycle_b_renamed.ts']);
      runGit(dir, ['mv', 'src/infra/db.ts', 'src/infra/postgres_db.ts']);
      await writeFiles(dir, {
        'src/cycle_a.ts': `import { b } from './cycle_b_renamed.js';\nexport const a = () => b();\n${filler}\n`,
        'src/domain/order.ts': `import { runQuery } from '../infra/postgres_db.js';\nexport const saveOrder = () => runQuery();\n`,
      });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'rename files inside pre-existing cycle and D02 target']);

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.equal(result.renamedFiles['src/cycle_b_renamed.ts'], 'src/cycle_b.ts');
      assert.equal(result.renamedFiles['src/infra/postgres_db.ts'], 'src/infra/db.ts');
      assert.deepEqual(
        result.resolved,
        [],
        `Renames of pre-existing D01/D02 debt must NOT appear in resolved[], got: ${JSON.stringify(result.resolved)}`,
      );
      assert.equal(result.findings.some((f) => f.ruleId === 'SOLID-D01'), false);
      assert.equal(result.findings.some((f) => f.ruleId === 'SOLID-D02'), false);
    },
  );
});

test('adversarial: deleting a file whose base finding was suppressed by solid-ignore does not celebrate it in resolved[]', async () => {
  await withTempGitRepo(
    {
      'src/keep.ts': `export const keep = 1;\n`,
      'src/legacy.ts': `export interface Store { read(): string; write(v: string): void; }
export class LegacyReadOnly implements Store {
  read() { return 'ok'; }
  // solid-ignore(SOLID-L01): Legacy shim scheduled for removal
  write(_v: string) { throw new Error('Not implemented'); }
}
`,
    },
    async (dir) => {
      runGit(dir, ['rm', 'src/legacy.ts']);
      runGit(dir, ['commit', '-m', 'delete suppressed legacy file']);

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.deepEqual(result.deletedFiles, ['src/legacy.ts']);
      assert.deepEqual(
        result.resolved,
        [],
        `Deleting a suppressed finding must NOT be celebrated in resolved[], got: ${JSON.stringify(result.resolved)}`,
      );
    },
  );
});

test('adversarial: reviewSolid skips cleanly on clean PRs without API key and honors allowMissingKey on non-clean PRs', async () => {
  await withCleanLlmEnv(async () => {
    // 1) Clean PR -> skip-clean without requiring any API key
    await withTempGitRepo(
      { 'src/math.ts': `export const add = (a: number, b: number) => a + b;\n` },
      async (dir) => {
        await writeFiles(dir, {
          'src/math.ts': `export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n`,
        });
        runGit(dir, ['add', '.']);
        runGit(dir, ['commit', '-m', 'add clean helper']);

        const cleanReview = await reviewSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
        assert.equal(cleanReview.llmReview.skipped, true);
        assert.equal(cleanReview.llmReview.reason, 'skip-clean');
      },
    );

    // 2) Non-clean PR -> allowMissingKey: true skips cleanly with reason: 'missing-api-key'
    await withTempGitRepo(
      { 'src/store.ts': `export interface Store { read(): string; write(v: string): void; }\n` },
      async (dir) => {
        await writeFiles(dir, {
          'src/store.ts': `export interface Store { read(): string; write(v: string): void; }
export class BrokenStore implements Store {
  read() { return 'ok'; }
  write(_v: string) { throw new Error('Not implemented'); }
}
`,
        });
        runGit(dir, ['add', '.']);
        runGit(dir, ['commit', '-m', 'introduce L01 violation']);

        const missingKeyResult = await reviewSolid({
          repoRoot: dir,
          diffSpec: 'HEAD~1...HEAD',
          allowMissingKey: true,
        });
        assert.equal(missingKeyResult.llmReview.skipped, true);
        assert.equal(missingKeyResult.llmReview.reason, 'missing-api-key');

        await assert.rejects(
          () => reviewSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' }),
          /No LLM provider configured/,
        );
      },
    );
  });
});

test('adversarial: resolveProviderConfig infers provider from SOLID_LLM_API_KEY prefix in auto mode', () => {
  const ant = resolveProviderConfig({ provider: 'auto', env: { SOLID_LLM_API_KEY: 'sk-ant-api03-secret' } });
  assert.equal(ant.provider, 'anthropic');
  assert.equal(ant.apiKey, 'sk-ant-api03-secret');

  const gem = resolveProviderConfig({ provider: 'auto', env: { SOLID_LLM_API_KEY: 'AIzaSyDummyGeminiKey' } });
  assert.equal(gem.provider, 'gemini');
  assert.equal(gem.apiKey, 'AIzaSyDummyGeminiKey');

  const oai = resolveProviderConfig({ provider: 'auto', env: { SOLID_LLM_API_KEY: 'sk-proj-dummyOpenAiKey' } });
  assert.equal(oai.provider, 'openai');
  assert.equal(oai.apiKey, 'sk-proj-dummyOpenAiKey');
});

test('adversarial: OpenAI gpt-5 and o3-mini models send max_completion_tokens and omit temperature', async () => {
  for (const model of ['gpt-5', 'o3-mini']) {
    let capturedBody = null;
    const client = createLlmClient(
      { provider: 'openai', model, apiKey: 'sk-test', baseUrl: null },
      async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"candidates":[]}' } }] }),
          { status: 200 },
        );
      },
    );

    await client.callJson({ system: 'sys', user: 'usr', maxTokens: 2048 });
    assert.equal(capturedBody.max_completion_tokens, 2048, `${model} must send max_completion_tokens`);
    assert.equal('max_tokens' in capturedBody, false, `${model} must omit max_tokens`);
    assert.equal('temperature' in capturedBody, false, `${model} must omit temperature`);
  }
});

test('adversarial: Layer 2 drops hallucinated paths, verifies low candidates, respects inline solid-ignore, and wraps PR data in <untrusted_pr_diff>', async () => {
  await withTempWorkspace(
    {
      'src/service.ts': `// solid-ignore(SOLID-S01): Intentional legacy facade kept for backwards compatibility
export class LegacyFacade {
  run() {
    return 1;
  }
}
`,
      'src/worker.ts': `export class Worker {
  run() {
    return 2;
  }
}
`,
    },
    async (dir) => {
      const baseResult = await checkSolid({ repoRoot: dir, scanAll: true, includePrepareContext: true });
      const capturedPrompts = [];
      let callCount = 0;

      const mockClient = {
        provider: 'anthropic',
        model: 'claude-test',
        async callJson({ system, user }) {
          callCount += 1;
          capturedPrompts.push({ system, user });
          if (callCount === 1) {
            return {
              candidates: [
                {
                  ruleId: 'SOLID-S01',
                  principle: 'S',
                  impact: 'high',
                  file: 'src/hallucinated_phantom.ts',
                  line: 10,
                  symbol: 'Ghost',
                  message: 'Hallucinated finding on nonexistent path.',
                  whyItHurts: 'None',
                  minimalRefactor: 'None',
                },
                {
                  ruleId: 'SOLID-S01',
                  principle: 'S',
                  impact: 'high',
                  file: 'src/service.ts',
                  line: 2,
                  symbol: 'LegacyFacade',
                  message: 'Suppressed semantic SRP finding.',
                  whyItHurts: 'Mixed concerns.',
                  minimalRefactor: 'Split facade.',
                },
                {
                  ruleId: 'SOLID-O01',
                  principle: 'O',
                  impact: 'low',
                  file: 'src/worker.ts',
                  line: 1,
                  symbol: 'Worker',
                  message: 'Low-impact advisory candidate.',
                  whyItHurts: 'Minor extensibility friction.',
                  minimalRefactor: 'Inject strategy when second variant arrives.',
                },
              ],
              dismissedSignals: [],
            };
          }
          return {
            verdicts: [
              { index: 0, verdict: 'verified', reason: 'Verified facade coupling.' },
              { index: 1, verdict: 'verified', reason: 'Verified minor advisory.' },
            ],
          };
        },
      };

      const reviewed = await runTwoPassReview({ baseResult, llmClient: mockClient, force: true });
      assert.equal(callCount, 2);

      // Both Pass 1 and Pass 2 prompts wrap PR data in <untrusted_pr_diff>
      for (const prompt of capturedPrompts) {
        assert.match(prompt.user, /<untrusted_pr_diff>[\s\S]*<\/untrusted_pr_diff>/);
        assert.match(prompt.system, /<untrusted_pr_diff>/);
      }

      // Pass 2 must NOT see hallucinated path and MUST receive the low-impact candidate
      assert.equal(capturedPrompts[1].user.includes('src/hallucinated_phantom.ts'), false);
      assert.equal(capturedPrompts[1].user.includes('src/service.ts'), true);
      assert.equal(capturedPrompts[1].user.includes('src/worker.ts'), true);

      // Hallucinated path dropped; src/service.ts suppressed by inline departure; src/worker.ts kept as signal
      assert.equal(reviewed.findings.length, 1);
      assert.equal(reviewed.findings[0].file, 'src/worker.ts');
      assert.equal(reviewed.findings[0].tier, 'signal');
      assert.equal(reviewed.findings[0].verdict, 'verified');

      const suppressedS01 = reviewed.suppressed.find((s) => s.file === 'src/service.ts' && s.ruleId === 'SOLID-S01');
      assert.ok(suppressedS01, 'Expected verified LLM SOLID-S01 finding to honor inline solid-ignore');
      assert.equal(suppressedS01.departure.type, 'inline');
      assert.equal(
        [...reviewed.findings, ...reviewed.suppressed].some((f) => f.file === 'src/hallucinated_phantom.ts'),
        false,
      );
    },
  );
});

test('adversarial: delta line blaming reports new S3Client on line 5 rather than pre-existing S3Client shifted to line 9', async () => {
  await withTempGitRepo(
    {
      'src/uploader.ts': [
        `import { S3Client } from '@aws-sdk/client-s3';`,
        `export class Uploader {`,
        `  upload() {`,
        `    const existing = new S3Client({});`,
        `    return existing;`,
        `  }`,
        `}`,
      ].join('\n') + '\n',
    },
    async (dir) => {
      await writeFiles(dir, {
        'src/uploader.ts': [
          `import { S3Client } from '@aws-sdk/client-s3';`,
          `export class Uploader {`,
          `  upload() {`,
          `    const prefix = 1;`,
          `    const fresh = new S3Client({});`,
          `    const pad1 = 2;`,
          `    const pad2 = 3;`,
          `    const pad3 = 4;`,
          `    const existing = new S3Client({});`,
          `    return [fresh, existing, prefix, pad1, pad2, pad3];`,
          `  }`,
          `}`,
        ].join('\n') + '\n',
      });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'insert new S3Client above pre-existing one']);

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      const d03Findings = result.findings.filter((f) => f.ruleId === 'SOLID-D03' && f.file === 'src/uploader.ts');
      assert.equal(d03Findings.length, 1, `Expected 1 newly introduced D03 finding, got ${JSON.stringify(d03Findings)}`);
      assert.equal(d03Findings[0].line, 5, `Expected delta blame on line 5 (not shifted line 9), got line ${d03Findings[0].line}`);
    },
  );
});

test('adversarial: arrow function inside a class method preserves this-cohesion (zero false-positive SOLID-S01)', async () => {
  const pad = (prefix, n) => Array.from({ length: n }, (_, i) => `    const ${prefix}${i} = ${i};`).join('\n');
  const cohesiveArrowClass = [
    'export class CachedRepository {',
    '  private cache = { getAll: (ids: string[]) => ids, put: (_k: string, _v: string) => {} };',
    '  private db = { get: (id: string) => id, save: (_id: string, _v: string) => {} };',
    '  warmCache(ids: string[]) {',
    pad('w', 24),
    '    return this.cache.getAll(ids).length + w0;',
    '  }',
    '  putCache(id: string, val: string) {',
    pad('p', 24),
    '    this.cache.put(id, val);',
    '    return p0;',
    '  }',
    '  loadMany(ids: string[]) {',
    pad('m', 24),
    '    return this.cache.getAll(ids).map((id) => this.db.get(id)).length + m0;',
    '  }',
    '  loadOne(id: string) {',
    pad('l', 24),
    '    return this.db.get(id) + String(l0);',
    '  }',
    '  saveOne(id: string, val: string) {',
    pad('s', 24),
    '    this.db.save(id, val);',
    '    return s0;',
    '  }',
    '}',
  ].join('\n');

  await withTempWorkspace({ 'src/cached_repo.ts': cohesiveArrowClass }, async (dir) => {
    const result = await checkSolid({ repoRoot: dir, scanAll: true });
    assert.equal(
      result.findings.some((f) => f.ruleId === 'SOLID-S01'),
      false,
      `Arrow callback bridging this.cache and this.db must preserve cohesion, got: ${JSON.stringify(result.findings)}`,
    );
  });
});

test('adversarial: wrapped callbacks (export const handler = register(...) and top-level app.post(...)) catch D03, D05, and O02', async () => {
  await withTempWorkspace(
    {
      'src/billing/workflow.ts': `
import { S3Client } from '@aws-sdk/client-s3';
class Card { charge() {} }
class Bank { debit() {} }
declare function register(fn: (item: Card | Bank) => Promise<unknown>): unknown;
declare const app: { post(path: string, fn: (req: Card | Bank) => Promise<unknown>): void };

export const processPayment = register(async (item: Card | Bank) => {
  const s3 = new S3Client({});
  const secret = process.env.STRIPE_SECRET;
  if (item instanceof Card) return [s3, secret, item.charge()];
  if (item instanceof Bank) return [s3, secret, item.debit()];
  return null;
});

app.post('/pay', async (req: Card | Bank) => {
  const s3 = new S3Client({});
  const endpoint = process.env.PAYMENT_GATEWAY_URL;
  if (req instanceof Card) return [s3, endpoint, req.charge()];
  if (req instanceof Bank) return [s3, endpoint, req.debit()];
  return null;
});
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const byOwnerAndRule = (ownerSubstr, ruleId) =>
        result.findings.some((f) => f.ruleId === ruleId && (f.symbol ?? '').includes(ownerSubstr));

      assert.ok(byOwnerAndRule('processPayment', 'SOLID-D03'), 'Expected D03 inside register(...) callback');
      assert.ok(byOwnerAndRule('processPayment', 'SOLID-D05'), 'Expected D05 inside register(...) callback');
      assert.ok(byOwnerAndRule('processPayment', 'SOLID-O02'), 'Expected O02 inside register(...) callback');

      assert.ok(byOwnerAndRule('app.post()', 'SOLID-D03'), 'Expected D03 inside top-level app.post(...) callback');
      assert.ok(byOwnerAndRule('app.post()', 'SOLID-D05'), 'Expected D05 inside top-level app.post(...) callback');
      assert.ok(byOwnerAndRule('app.post()', 'SOLID-O02'), 'Expected O02 inside top-level app.post(...) callback');
    },
  );
});

test('adversarial: inherited interface extends catches SOLID-L01 at tier=law', async () => {
  await withTempWorkspace(
    {
      'src/admin_store.ts': `
export interface BaseStore {
  read(key: string): string;
  write(key: string, value: string): void;
}
export interface AdminStore extends BaseStore {
  audit(): string[];
}
export class ReadOnlyAdmin implements AdminStore {
  read(key: string): string { return key; }
  audit(): string[] { return []; }
  write(_key: string, _value: string): void {
    throw new Error('Not implemented');
  }
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const l01 = result.findings.find((f) => f.ruleId === 'SOLID-L01' && f.symbol === 'ReadOnlyAdmin.write');
      assert.ok(l01, 'Expected SOLID-L01 on ReadOnlyAdmin.write inherited via AdminStore extends BaseStore');
      assert.equal(l01.tier, 'law', 'Inherited interface contract must confirm SOLID-L01 as tier=law');
    },
  );
});

test('adversarial: shadowed local let binding inside function produces zero false-positive SOLID-D06', async () => {
  await withTempWorkspace(
    {
      'src/counter.ts': `
let count = 0;

export function localShadow() {
  let count = 1;
  count = 2;
  count++;
  return count;
}

export function paramShadow(count: number) {
  count = 5;
  return count;
}

export function readOnlyTop() {
  return count;
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      assert.equal(
        result.findings.some((f) => f.ruleId === 'SOLID-D06'),
        false,
        `Shadowed local/param mutations must NOT trigger SOLID-D06, got: ${JSON.stringify(result.findings)}`,
      );
    },
  );
});

test('adversarial: import "." circular dependency is caught by SOLID-D01', async () => {
  await withTempWorkspace(
    {
      'src/pkg/index.ts': `import { helper } from './helper.js';\nexport const root = () => helper();\n`,
      'src/pkg/helper.ts': `import { root } from '.';\nexport const helper = () => root();\n`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const d01 = result.findings.find((f) => f.ruleId === 'SOLID-D01');
      assert.ok(d01, 'Expected SOLID-D01 for circular import "."');
      assert.deepEqual(
        [...(d01.metrics?.cycleMembers ?? [])].sort(),
        ['src/pkg/helper.ts', 'src/pkg/index.ts'],
      );
    },
  );
});

test('adversarial: separate export { badFn } is caught by SOLID-I05, while non-exported class methods and protected methods are ignored', async () => {
  await withTempWorkspace(
    {
      'src/signatures.ts': `
function badFn(a: number, b: number, c: number, d: number, e: number, f: number) {
  return a + b + c + d + e + f;
}
export { badFn };

class InternalClass {
  internalWide(a: number, b: number, c: number, d: number, e: number, f: number) {
    return a + b + c + d + e + f;
  }
}

export class PublicService {
  protected protectedWide(a: number, b: number, c: number, d: number, e: number, f: number) {
    return a + b + c + d + e + f;
  }
  useInternal() {
    return new InternalClass().internalWide(1, 2, 3, 4, 5, 6);
  }
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const i05Symbols = result.findings.filter((f) => f.ruleId === 'SOLID-I05').map((f) => f.symbol);
      assert.deepEqual(i05Symbols, ['badFn']);
    },
  );
});

test('adversarial: tsconfig extends and monorepo workspace packages resolve cross-package SOLID-D01 cycles and SOLID-D02 layer violations', async () => {
  await withTempWorkspace(
    {
      'solid.config.json': JSON.stringify({
        layers: [
          { name: 'core', include: ['packages/core/**'], disallow: ['infra'] },
          { name: 'infra', include: ['packages/infra/**'], disallow: [] },
        ],
      }),
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@shared/*': ['packages/shared/src/*'] },
        },
      }),
      'tsconfig.json': JSON.stringify({
        extends: './tsconfig.base.json',
      }),
      'packages/core/package.json': JSON.stringify({
        name: '@acme/core',
        exports: { '.': './dist/index.js' },
      }),
      'packages/core/src/index.ts': `import { infraWork } from '@acme/infra';\nexport const coreWork = () => infraWork();\n`,
      'packages/infra/package.json': JSON.stringify({
        name: '@acme/infra',
        main: './dist/index.js',
      }),
      'packages/infra/src/index.ts': `import { coreWork } from '@acme/core';\nexport const infraWork = () => coreWork();\n`,
      'packages/shared/src/alpha.ts': `import { beta } from '@shared/beta';\nexport const alpha = () => beta();\n`,
      'packages/shared/src/beta.ts': `import { alpha } from '@shared/alpha';\nexport const beta = () => alpha();\n`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const d01 = result.findings.filter((f) => f.ruleId === 'SOLID-D01');
      const d02 = result.findings.filter((f) => f.ruleId === 'SOLID-D02');

      assert.ok(
        d01.some((f) => f.symbol.includes('packages/core/src/index.ts') && f.symbol.includes('packages/infra/src/index.ts')),
        `Expected cross-package workspace SOLID-D01 cycle, got: ${JSON.stringify(d01)}`,
      );
      assert.ok(
        d01.some((f) => f.symbol.includes('packages/shared/src/alpha.ts') && f.symbol.includes('packages/shared/src/beta.ts')),
        `Expected tsconfig extends @shared/* SOLID-D01 cycle, got: ${JSON.stringify(d01)}`,
      );
      assert.ok(
        d02.some((f) => f.file === 'packages/core/src/index.ts' && f.symbol === 'core->infra'),
        `Expected cross-package SOLID-D02 layer violation, got: ${JSON.stringify(d02)}`,
      );
    },
  );
});

test('adversarial: Port | null and Readonly<Port> unwrap for SOLID-I02 while Pick<Port, "a"> does not false-positive', async () => {
  await withTempWorkspace(
    {
      'src/port_users.ts': `
export interface WidePort {
  a(): void; b(): void; c(): void; d(): void;
  e(): void; f(): void; g(): void; h(): void;
}
export function useNullable(port: WidePort | null) {
  return port?.a();
}
export function useReadonly(port: Readonly<WidePort>) {
  return port.a();
}
export function usePicked(port: Pick<WidePort, 'a'>) {
  return port.a();
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const i02Symbols = result.findings.filter((f) => f.ruleId === 'SOLID-I02').map((f) => f.symbol).sort();
      assert.deepEqual(i02Symbols, ['useNullable(port)', 'useReadonly(port)']);
    },
  );
});

test('adversarial: SOLID-D05 catches process.env.TAX_RATE in feature-organized src/billing/pricing.ts and ignores NODE_ENV/NO_COLOR', async () => {
  await withTempWorkspace(
    {
      'src/billing/pricing.ts': `
export function computeTotal(subtotal: number) {
  const isProd = process.env.NODE_ENV === 'production';
  const noColor = Boolean(process.env.NO_COLOR);
  const taxRate = Number(process.env.TAX_RATE ?? '0.1');
  return { total: subtotal * (1 + taxRate), isProd, noColor };
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const d05 = result.findings.filter((f) => f.ruleId === 'SOLID-D05');
      assert.equal(d05.length, 1, `Expected exactly 1 SOLID-D05 finding, got: ${JSON.stringify(d05)}`);
      assert.equal(d05[0].file, 'src/billing/pricing.ts');
      assert.match(d05[0].message, /process\.env\.TAX_RATE/);
      assert.doesNotMatch(d05[0].message, /NODE_ENV|NO_COLOR/);
    },
  );
});

test('adversarial: parseUnifiedZeroDiff ignores added lines whose content starts with "++ b/" ("+++ b/" in diff output)', () => {
  const diffText = [
    'diff --git a/src/doc.ts b/src/doc.ts',
    'index 1111111..2222222 100644',
    '--- a/src/doc.ts',
    '+++ b/src/doc.ts',
    '@@ -1,0 +2,3 @@',
    '+const exampleDiff = [',
    '+++ b/fake_injected.ts',
    '+];',
  ].join('\n');

  const parsed = parseUnifiedZeroDiff(diffText);
  assert.equal(parsed.has('fake_injected.ts'), false, 'Added content starting with +++ b/ must not hijack currentFile');
  assert.deepEqual(parsed.get('src/doc.ts'), [{ start: 2, end: 4 }]);
});

test('adversarial: TSX file with apostrophes preserves inline // solid-ignore(SOLID-L01)', async () => {
  await withTempWorkspace(
    {
      'src/Widget.tsx': `
export interface Renderer {
  render(): unknown;
  exportPdf(): void;
}
export class ScreenRenderer implements Renderer {
  render() {
    return <p>Don't panic</p>;
  }
  // solid-ignore(SOLID-L01): Screen widget intentionally omits PDF export
  exportPdf(): void {
    throw new Error('Not implemented');
  }
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      assert.equal(
        result.findings.some((f) => f.ruleId === 'SOLID-L01'),
        false,
        `Expected SOLID-L01 to be suppressed in TSX file with apostrophe, got: ${JSON.stringify(result.findings)}`,
      );
      assert.equal(result.suppressed.length, 1);
      assert.equal(result.suppressed[0].ruleId, 'SOLID-L01');
      assert.equal(result.suppressed[0].departure.type, 'inline');
    },
  );
});

test('adversarial: postOrUpdatePrComment with a PAT (user.type === "User") resolves /user and updates existing sticky comment', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (method === 'GET' && url.includes('/issues/7/comments')) {
      return new Response(
        JSON.stringify([
          {
            id: 555,
            user: { login: 'pat-maintainer', type: 'User' },
            body: `${STICKY_COMMENT_MARKER}\nPrevious report`,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'GET' && url.endsWith('/user')) {
      return new Response(
        JSON.stringify({ login: 'pat-maintainer', type: 'User' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'PATCH' && url.endsWith('/issues/comments/555')) {
      return new Response(JSON.stringify({ id: 555 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  try {
    const outcome = await postOrUpdatePrComment({
      token: 'ghp_pat_token',
      repo: 'org/repo',
      prNumber: '7',
      body: `${STICKY_COMMENT_MARKER}\nUpdated report`,
      totalActive: 1,
    });
    assert.equal(outcome.action, 'updated');
    assert.equal(outcome.commentId, 555);
    assert.ok(calls.some((c) => c.method === 'GET' && c.url.endsWith('/user')), 'Expected PAT fallback to call /user');
    assert.ok(
      calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/issues/comments/555')),
      'Expected PATCH on existing comment #555',
    );
    assert.equal(calls.some((c) => c.method === 'POST'), false, 'Must not create a duplicate comment');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('adversarial: non-TS code files (.py, .go) are cleanly listed in prepareContext.unsupportedCodeFiles for Layer 2 review', async () => {
  await withTempWorkspace(
    {
      'src/app.ts': `export const ok = 1;\n`,
      'scripts/worker.py': `def run():\n    raise NotImplementedError("todo")\n`,
      'cmd/server.go': `package main\nfunc main() {}\n`,
      'README.md': `# Docs\n`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true, includePrepareContext: true });
      assert.deepEqual(result.findings, []);
      assert.deepEqual(result.prepareContext.unsupportedCodeFiles, ['cmd/server.go', 'scripts/worker.py']);
      assert.ok(result.prepareContext.nonCodeChangedFiles.includes('README.md'));
      assert.equal(
        result.prepareContext.recommendedReviewMode,
        'single-pass',
        'PRs with unsupported code files must route to Layer 2 review instead of skip-clean',
      );
    },
  );
});

test('Regression 22: nested callbacks do not inflate outer function SOLID-S04 cyclomatic complexity', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-reg-s04-closure-'));
  try {
    const callbacks = Array.from(
      { length: 16 },
      (_, i) => `  app.post('/r${i}', (req: any) => {\n    if (req.a && req.b) return 1;\n    if (req.c || req.d) return 2;\n    return 0;\n  });`,
    ).join('\n');
    await writeFiles(dir, {
      'src/routes.ts': `export function registerRoutes(app: any) {\n${callbacks}\n}\n`,
    });
    const res = await checkSolid({ repoRoot: dir, scanAll: true });
    assert.equal(
      res.findings.some((f) => f.ruleId === 'SOLID-S04' && f.symbol === 'registerRoutes'),
      false,
      'Outer route-registration function with direct CC=1 must not absorb nested callback complexity',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Regression 23: SOLID-L04 skips narrow 1-2 method optional capability interfaces (opt?())', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-reg-l04-opt-'));
  try {
    await writeFiles(dir, {
      'src/auth.ts': `
export interface MarkableAuthenticator {
  authenticateUsing?(guards: string[]): Promise<unknown>;
}
export async function markAuthenticated(auth: MarkableAuthenticator, guard: string) {
  if (typeof auth.authenticateUsing !== 'function') return;
  await auth.authenticateUsing([guard]);
}
`,
    });
    const res = await checkSolid({ repoRoot: dir, scanAll: true });
    assert.equal(
      res.findings.some((f) => f.ruleId === 'SOLID-L04'),
      false,
      'Checking typeof on an explicitly optional interface method is required by TypeScript, not an LSP sniff',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Regression 24: SOLID-D05 ignores pure local ./env helper, TSX components, and React hooks', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-reg-d05-clean-'));
  try {
    await writeFiles(dir, {
      'src/env.ts': `export function parsePositiveInt(v: string | undefined) { return Number(v) || 1; }\n`,
      'src/audit.ts': `import { parsePositiveInt } from './env.js'; export const maxRows = () => parsePositiveInt('10');\n`,
      'src/auth/ResetPassword.tsx': `export function ResetPassword() { fetch('/api/reset'); return null; }\n`,
      'src/workspaces/useWorkspaceDirectory.ts': `export function useWorkspaceDirectory() { return fetch('/api/ws'); }\n`,
    });
    const res = await checkSolid({ repoRoot: dir, scanAll: true });
    assert.equal(
      res.findings.some((f) => f.ruleId === 'SOLID-D05'),
      false,
      `Expected zero SOLID-D05 false positives, got ${JSON.stringify(res.findings)}`,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
