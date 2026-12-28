import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkSolid,
  createLlmClient,
  extractJsonObject,
  formatReport,
  resolveProviderConfig,
  reviewSolid,
  runTwoPassReview,
  STICKY_COMMENT_MARKER,
} from '../src/index.mjs';
import { parseUnifiedZeroDiff } from '../src/core/diff.mjs';
import { listFilesAtRef } from '../src/core/git.mjs';
import { postOrUpdatePrComment, scopedCommentMarker } from '../scripts/post-pr-comment.mjs';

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
                  evidence: ['src/service.ts:2: export class LegacyFacade {'],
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
                  evidence: ['src/worker.ts:1: export class Worker {'],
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
    if (method === 'GET' && url.endsWith('/pulls/7')) return Response.json({ head: { sha: 'current-head' } });
    if (method === 'GET' && url.includes('/issues/7/comments')) {
      return new Response(
        JSON.stringify([
          {
            id: 555,
            user: { login: 'pat-maintainer', type: 'User' },
            body: `${scopedCommentMarker(".", "")}\nPrevious report`,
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
      expectedHead: 'current-head',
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
        'skip-clean',
        'Unsupported-only changes skip automatic provider setup',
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

test('Regression 25: malformed LLM responses (null verdicts, falsy indices, null dismissedSignals, float/Infinity lines, single-pass dedup, backticks in JSON strings)', async () => {
  // 1) extractJsonObject handles triple backticks inside JSON string values (raw, fenced, and prose-wrapped)
  const rawWithBackticks = JSON.stringify({
    candidates: [{ message: 'Refactor:\n```ts\nexport const port = {};\n```\nto inject dependency.' }],
  });
  assert.equal(
    extractJsonObject(rawWithBackticks).candidates[0].message.includes('```ts'),
    true,
    'Raw JSON containing triple backticks inside string value must parse cleanly',
  );

  const fencedWithInnerBackticks = `\`\`\`json\n${rawWithBackticks}\n\`\`\``;
  assert.equal(
    extractJsonObject(fencedWithInnerBackticks).candidates[0].message.includes('```ts'),
    true,
    'Fenced JSON containing inner triple backticks must strip only the outer fence',
  );

  const proseWithBracesAndFence = `Note {context}:\n\`\`\`json\n${rawWithBackticks}\n\`\`\`\nDone.`;
  assert.equal(
    extractJsonObject(proseWithBracesAndFence).candidates[0].message.includes('```ts'),
    true,
    'Prose with stray braces around fenced JSON containing inner triple backticks must parse cleanly',
  );

  // 2) Single-pass dedup, falsy verdict indices never verifying candidate 0, invalid location rejection, and null dismissedSignals
  await withTempWorkspace(
    {
      'src/service.ts': `export class OrderService {\n  run() { return 1; }\n  save() { return 2; }\n}\n`,
    },
    async (dir) => {
      const baseResult = await checkSolid({ repoRoot: dir, scanAll: true, includePrepareContext: true });
      let pass2Candidates = null;
      let callCount = 0;

      const mockClient = {
        provider: 'openai',
        model: 'gpt-4.1',
        async callJson({ user }) {
          callCount += 1;
          if (callCount === 1) {
            return {
              candidates: [
                {
                  ruleId: 'SOLID-S01',
                  principle: 'S',
                  impact: 'high',
                  file: 'src/service.ts',
                  line: 3,
                  endLine: 4,
                  symbol: 'OrderService',
                  message: 'First duplicate at line 3',
                  evidence: ['src/service.ts:3: save() { return 2; }'],
                  whyItHurts: 'The service couples two independently changing responsibilities.',
                },
                {
                  ruleId: 'SOLID-S01',
                  principle: 'S',
                  impact: 'high',
                  file: 'src/service.ts',
                  line: 3,
                  endLine: 4,
                  symbol: 'OrderService',
                  message: 'Duplicate collapsing to line 3',
                  evidence: ['src/service.ts:3: save() { return 2; }'],
                  whyItHurts: 'The service couples two independently changing responsibilities.',
                },
                {
                  ruleId: 'SOLID-O01',
                  principle: 'O',
                  impact: 'medium',
                  file: 'src/service.ts',
                  line: Number.POSITIVE_INFINITY,
                  endLine: Number.POSITIVE_INFINITY,
                  symbol: 'OrderService.run',
                  message: 'Infinity line candidate',
                  evidence: ['src/service.ts:1 invalid location candidate.'],
                },
              ],
              dismissedSignals: [
                null,
                'not-an-object',
                42,
                { ruleId: 'SOLID-S02', file: 'src/service.ts', line: 2.8, reason: 'Single concern' },
              ],
            };
          }
          const match = /<untrusted_pr_diff>\n([\s\S]*)\n<\/untrusted_pr_diff>/.exec(user);
          pass2Candidates = JSON.parse(match[1]).candidates;
          return {
            verdicts: [
              null,
              { index: null, verdict: 'verified', reason: 'null must not coerce to 0' },
              { index: '', verdict: 'verified', reason: 'empty string must not coerce to 0' },
              { index: false, verdict: 'verified', reason: 'false must not coerce to 0' },
              { index: 1, verdict: 'verified', reason: 'Legitimate candidate 1' },
            ],
          };
        },
      };

      const reviewed = await runTwoPassReview({ baseResult, llmClient: mockClient, force: true });
      assert.equal(callCount, 2);

      // Fractional and infinite locations are rejected before verification.
      assert.equal(pass2Candidates.length, 1);
      assert.equal(pass2Candidates[0].line, 3);
      assert.equal(pass2Candidates[0].endLine, 4);

      // Candidate 0 must NOT be verified by null / "" / false verdict indices
      assert.equal(reviewed.findings.length, 0);
      assert.equal(reviewed.llmReview.incomplete, true);
      assert.equal(reviewed.llmReview.disprovedCount, 0);

      // JSON report has integer lines
      const jsonParsed = JSON.parse(formatReport('json', reviewed));
      assert.deepEqual(jsonParsed.findings, []);

      // SARIF omits invalid locations even for raw non-integer findings
      const sarifFromReviewed = JSON.parse(formatReport('sarif', reviewed));
      assert.equal(sarifFromReviewed.runs[0].results.length, 0);

      const rawBadResult = {
        ...reviewed,
        findings: [
          { id: 'one', ruleId: 'SOLID-S01', principle: 'S', tier: 'signal', severity: 'note', file: 'src/service.ts', message: 'line', line: 3.7, endLine: Number.POSITIVE_INFINITY },
          { id: 'two', ruleId: 'SOLID-S01', principle: 'S', tier: 'signal', severity: 'note', file: 'src/service.ts', message: 'line', line: Number.POSITIVE_INFINITY, endLine: 5.9 },
        ],
        llmReview: {
          ...reviewed.llmReview,
          dismissedSignals: [null, { ruleId: 'SOLID-S01', file: 'src/service.ts', line: 2, reason: 'ok' }],
        },
      };
      const sarifWithoutLocations = JSON.parse(formatReport('sarif', rawBadResult));
      assert.equal(sarifWithoutLocations.runs[0].results.length, 2);
      assert.deepEqual(sarifWithoutLocations.runs[0].results.map((item) => item.locations), [[], []]);

      // Markdown never crashes when dismissedSignals contains null entries
      const md = formatReport('markdown', rawBadResult);
      assert.match(md, /Dismissed \/ Disproved Signals \(1\)/);
    },
  );
});

test('Regression 26: partial shard failure via Promise.allSettled succeeds for remaining shards, records failedShards, and renders Markdown warning', async () => {
  const files = {};
  for (const sub of ['alpha', 'beta', 'gamma', 'delta']) {
    for (let i = 1; i <= 4; i += 1) {
      files[`src/${sub}/f${i}.ts`] = `export const ${sub}${i} = () => ${i};\n`;
    }
  }

  await withTempWorkspace(files, async (dir) => {
    const baseResult = await checkSolid({ repoRoot: dir, scanAll: true, includePrepareContext: true });
    assert.equal(baseResult.prepareContext.recommendedReviewMode, 'skip-clean');

    const mockClient = {
      provider: 'anthropic',
      model: 'claude-test',
      async callJson({ system, user }) {
        if (system.includes('adversarial code review verifier')) {
          return { verdicts: [{ index: 0, verdict: 'verified', reason: 'Confirmed across surviving shards.' }] };
        }
        if (user.includes('subsystem shard "src/beta"')) {
          throw new Error('503 upstream timeout');
        }
        if (user.includes('subsystem shard "src/alpha"')) {
          return {
            candidates: [
              {
                ruleId: 'SOLID-S01',
                principle: 'S',
                impact: 'high',
                file: 'src/alpha/f1.ts',
                line: 1,
                symbol: 'alpha1',
                message: 'Alpha mixes unrelated concerns.',
                evidence: ['src/alpha/f1.ts:1: export const alpha1 = () => 1;'],
                whyItHurts: 'Increases coupling.',
                minimalRefactor: 'Split responsibilities.',
              },
            ],
            dismissedSignals: [],
          };
        }
        return { candidates: [], dismissedSignals: [] };
      },
    };

    let automaticCalls = 0;
    const automatic = await runTwoPassReview({ baseResult, llmClient: { ...mockClient, async callJson() { automaticCalls += 1; } } });
    assert.equal(automatic.llmReview.reason, 'skip-clean');
    assert.equal(automaticCalls, 0);

    const reviewed = await runTwoPassReview({ baseResult, llmClient: mockClient, force: true });
    assert.equal(reviewed.llmReview.shards, 4);
    assert.equal(reviewed.llmReview.failedShards.length, 1);
    assert.equal(reviewed.llmReview.failedShards[0].name, 'src/beta');
    assert.equal(reviewed.llmReview.failedShards[0].error, 'request-failed');
    assert.equal(reviewed.findings.length, 1);
    assert.equal(reviewed.findings[0].file, 'src/alpha/f1.ts');

    const md = formatReport('markdown', reviewed);
    assert.match(md, /\*\*Warning:\*\* 1 Layer 2 subsystem shard\(s\) failed \(`src\/beta`\); AI review results are partial\./);

    // If all shards fail, the mechanical result remains available with incomplete status.
    const allFailClient = {
      provider: 'anthropic',
      model: 'claude-test',
      async callJson() {
        throw new Error('rate limited');
      },
    };
    const allFailed = await runTwoPassReview({ baseResult, llmClient: allFailClient, force: true });
    assert.equal(allFailed.llmReview.incomplete, true);
    assert.equal(allFailed.llmReview.failedShards.length, 4);
  });
});

test('Regression 27: renaming files with file-path-symbol findings (SOLID-S05 module-fanout, SOLID-S02 mixed concerns, SOLID-D05 ambient singleton import) yields zero new findings and zero false resolved[]', async () => {
  const baseFiles = {};
  const fanoutImports = [];
  const fanoutUses = [];
  for (let i = 1; i <= 15; i += 1) {
    const id = String(i).padStart(2, '0');
    baseFiles[`src/deps/mod_${id}.ts`] = `export const m${id} = () => ${i};\n`;
    fanoutImports.push(`import { m${id} } from '../deps/mod_${id}.js';`);
    fanoutUses.push(`m${id}()`);
  }
  const padLines = Array.from({ length: 12 }, (_, i) => `export const pad${i} = ${i};`).join('\n');
  baseFiles['src/billing/fanout_old.ts'] = `${fanoutImports.join('\n')}\nexport const runAll = () => [${fanoutUses.join(', ')}];\n`;
  baseFiles['src/billing/mixed_old.ts'] = [
    `import pg from 'pg';`,
    `import axios from 'axios';`,
    `import fs from 'node:fs';`,
    `export const mixed = () => [pg, axios, fs];`,
    padLines,
  ].join('\n') + '\n';
  baseFiles['src/billing/ambient_old.ts'] = [
    `import db from '@adonisjs/lucid/services/db';`,
    `export const query = () => db;`,
    padLines,
  ].join('\n') + '\n';

  await withTempGitRepo(baseFiles, async (dir) => {
    // Confirm all three file-path-symbol findings exist on base
    const baseScan = await checkSolid({ repoRoot: dir, scanAll: true });
    assert.ok(
      baseScan.findings.some((f) => f.ruleId === 'SOLID-S05' && f.file === 'src/billing/fanout_old.ts' && f.symbol === 'src/billing/fanout_old.ts'),
      'Expected base SOLID-S05 module-fanout with file-path symbol',
    );
    assert.ok(
      baseScan.findings.some((f) => f.ruleId === 'SOLID-S02' && f.file === 'src/billing/mixed_old.ts' && f.symbol === 'src/billing/mixed_old.ts'),
      'Expected base SOLID-S02 mixed concerns with file-path symbol',
    );
    assert.ok(
      baseScan.findings.some((f) => f.ruleId === 'SOLID-D05' && f.file === 'src/billing/ambient_old.ts' && f.symbol === 'src/billing/ambient_old.ts'),
      'Expected base SOLID-D05 ambient import with file-path symbol',
    );

    runGit(dir, ['mv', 'src/billing/fanout_old.ts', 'src/billing/fanout_new.ts']);
    runGit(dir, ['mv', 'src/billing/mixed_old.ts', 'src/billing/mixed_new.ts']);
    runGit(dir, ['mv', 'src/billing/ambient_old.ts', 'src/billing/ambient_new.ts']);
    runGit(dir, ['commit', '-m', 'rename files carrying file-path-symbol findings']);

    const diffRes = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
    assert.equal(diffRes.renamedFiles['src/billing/fanout_new.ts'], 'src/billing/fanout_old.ts');
    assert.equal(diffRes.renamedFiles['src/billing/mixed_new.ts'], 'src/billing/mixed_old.ts');
    assert.equal(diffRes.renamedFiles['src/billing/ambient_new.ts'], 'src/billing/ambient_old.ts');
    assert.deepEqual(
      diffRes.findings,
      [],
      `Renaming files with S05/S02/D05 must produce zero new findings, got: ${JSON.stringify(diffRes.findings)}`,
    );
    assert.deepEqual(
      diffRes.resolved,
      [],
      `Renaming files with S05/S02/D05 must produce zero false resolved[] celebrations, got: ${JSON.stringify(diffRes.resolved)}`,
    );
  });
});

test('Regression 28: deleting a file with SOLID-S04 and renaming a SOLID-D06 variable in the same file are NOT falsely celebrated in resolved[]', async () => {
  const branches = Array.from(
    { length: 14 },
    (_, i) => `  if (n === ${i}) {\n    acc += ${i + 1};\n    acc += ${i + 2};\n    acc += ${i + 3};\n    acc += ${i + 4};\n    acc += ${i + 5};\n  }`,
  ).join('\n');
  const complexFn = `export function massiveCalc(n: number) {\n  let acc = 0;\n${branches}\n  return acc;\n}\n`;

  await withTempGitRepo(
    {
      'src/legacy_complex.ts': complexFn,
      'src/aliases.ts': [
        `const warnedAliases = new Set<string>();`,
        `export function warnAlias(name: string) {`,
        `  warnedAliases.add(name);`,
        `  return warnedAliases.size;`,
        `}`,
      ].join('\n') + '\n',
    },
    async (dir) => {
      const baseScan = await checkSolid({ repoRoot: dir, scanAll: true });
      assert.ok(baseScan.findings.some((f) => f.ruleId === 'SOLID-S04' && f.file === 'src/legacy_complex.ts'));
      assert.ok(baseScan.findings.some((f) => f.ruleId === 'SOLID-D06' && f.symbol === 'warnedAliases'));

      // 1) Delete file with SOLID-S04 & 2) Rename SOLID-D06 variable in same file
      runGit(dir, ['rm', 'src/legacy_complex.ts']);
      await writeFiles(dir, {
        'src/aliases.ts': [
          `const warnedAliasesBySource = new Set<string>();`,
          `export function warnAlias(name: string) {`,
          `  warnedAliasesBySource.add(name);`,
          `  return warnedAliasesBySource.size;`,
          `}`,
        ].join('\n') + '\n',
      });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'delete complex file and rename D06 variable']);

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.deepEqual(result.deletedFiles, ['src/legacy_complex.ts']);
      assert.deepEqual(
        result.resolved,
        [],
        `Deleting S04 file or renaming D06 variable must NOT produce false resolved[], got: ${JSON.stringify(result.resolved)}`,
      );
    },
  );
});

test('Regression 29: SOLID-S04 skips composition root (server/src/app.ts), ignores JSX line-wraps (cc +0) and +1 cc edits, and catches +2 cc increases', async () => {
  const makeBigFn = (extraBranches = 0, wrappedJsx = false) => {
    const baseBranches = Array.from(
      { length: 13 },
      (_, i) => `  if (step === ${i}) {\n    score += ${i + 1};\n    score += ${i + 2};\n    score += ${i + 3};\n    score += ${i + 4};\n    score += ${i + 5};\n  }`,
    ).join('\n');
    const added = Array.from(
      { length: extraBranches },
      (_, i) => `  if (step === ${100 + i}) {\n    score += 1;\n  }`,
    ).join('\n');
    const jsx = wrappedJsx
      ? `  return (\n    <section\n      data-score={score}\n      className="panel"\n    >\n      <span>{score}</span>\n    </section>\n  );`
      : `  return <section data-score={score} className="panel"><span>{score}</span></section>;`;
    return `export function renderDashboard(step: number) {\n  let score = 0;\n${baseBranches}\n${added}\n${jsx}\n}\n`;
  };

  const makeBigApp = () => {
    const branches = Array.from(
      { length: 14 },
      (_, i) => `  if (mode === ${i}) {\n    v += ${i + 1};\n    v += ${i + 2};\n    v += ${i + 3};\n    v += ${i + 4};\n    v += ${i + 5};\n  }`,
    ).join('\n');
    return `export function bootstrapApp(mode: number) {\n  let v = 0;\n${branches}\n  return v;\n}\n`;
  };

  await withTempGitRepo(
    {
      'server/src/app.ts': makeBigApp(),
      'src/dashboard/BigView.tsx': makeBigFn(0, false),
    },
    async (dir) => {
      // Composition root server/src/app.ts is skipped by SOLID-S04
      const baseScan = await checkSolid({ repoRoot: dir, scanAll: true });
      assert.equal(
        baseScan.findings.some((f) => f.ruleId === 'SOLID-S04' && f.file === 'server/src/app.ts'),
        false,
        'SOLID-S04 must skip composition root server/src/app.ts',
      );
      assert.ok(
        baseScan.findings.some((f) => f.ruleId === 'SOLID-S04' && f.file === 'src/dashboard/BigView.tsx'),
        'Expected pre-existing SOLID-S04 in BigView.tsx',
      );

      // Pure JSX line-wrap (cc +0, lines increase) -> ignored
      await writeFiles(dir, { 'src/dashboard/BigView.tsx': makeBigFn(0, true) });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'pure JSX line-wrap']);
      const wrapRes = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.equal(
        wrapRes.findings.some((f) => f.ruleId === 'SOLID-S04'),
        false,
        `Pure JSX line-wrap (cc +0) must not trigger SOLID-S04, got: ${JSON.stringify(wrapRes.findings)}`,
      );

      // +1 cc edit -> still ignored (below worseningMinDelta: 2)
      await writeFiles(dir, { 'src/dashboard/BigView.tsx': makeBigFn(1, true) });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'add +1 complexity']);
      const plus1Res = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.equal(
        plus1Res.findings.some((f) => f.ruleId === 'SOLID-S04'),
        false,
        `+1 cc edit on pre-existing large function must not trigger SOLID-S04, got: ${JSON.stringify(plus1Res.findings)}`,
      );

      // +2 cc increase -> caught as worsened
      await writeFiles(dir, { 'src/dashboard/BigView.tsx': makeBigFn(3, true) });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'add +2 complexity']);
      const plus2Res = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      const s04 = plus2Res.findings.find((f) => f.ruleId === 'SOLID-S04' && f.symbol === 'renderDashboard');
      assert.ok(s04, 'Expected +2 cc increase to trigger SOLID-S04');
      assert.equal(s04.delta, 'worsened');
    },
  );
});

test('Regression 30: SOLID-D05 ignores DI fallbacks (input.env ?? process.env, env = process.env) while still catching process.env.STRIPE_KEY ?? "fallback"', async () => {
  await withTempWorkspace(
    {
      'src/billing/di_fallbacks.ts': `
export function withNullishFallback(input: { env?: Record<string, string | undefined> }) {
  const env = input.env ?? process.env;
  return env.STRIPE_KEY ?? 'none';
}
export function withOrFallback(input: { env?: Record<string, string | undefined> }) {
  const env = input.env || process.env;
  return env.STRIPE_KEY ?? 'none';
}
export function withDefaultParam(env: Record<string, string | undefined> = process.env) {
  return env.STRIPE_KEY ?? 'none';
}
`,
      'src/billing/stripe_charge.ts': `
export function readStripeKey() {
  return process.env.STRIPE_KEY ?? 'fallback';
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const d05 = result.findings.filter((f) => f.ruleId === 'SOLID-D05');
      assert.equal(d05.length, 1, `Expected only direct process.env.STRIPE_KEY to trigger SOLID-D05, got: ${JSON.stringify(d05)}`);
      assert.equal(d05[0].file, 'src/billing/stripe_charge.ts');
      assert.match(d05[0].message, /process\.env\.STRIPE_KEY/);
    },
  );
});

test('Regression 31: SOLID-S05 excludes exception/error module imports from local runtime fan-out count', async () => {
  const files = {};
  const imports = [];
  const uses = [];
  for (let i = 1; i <= 14; i += 1) {
    const id = String(i).padStart(2, '0');
    files[`src/mods/m${id}.ts`] = `export const m${id} = () => ${i};\n`;
    imports.push(`import { m${id} } from '../mods/m${id}.js';`);
    uses.push(`m${id}()`);
  }
  files['src/exceptions/not_found_exception.ts'] = `export class NotFoundException extends Error {}\n`;
  files['src/errors/validation_error.ts'] = `export class ValidationError extends Error {}\n`;
  files['src/billing/conflict_exception.ts'] = `export class ConflictException extends Error {}\n`;
  files['src/billing/orchestrator.ts'] = [
    ...imports,
    `import { NotFoundException } from '../exceptions/not_found_exception.js';`,
    `import { ValidationError } from '../errors/validation_error.js';`,
    `import { ConflictException } from './conflict_exception.js';`,
    `export const run = () => [NotFoundException, ValidationError, ConflictException, ${uses.join(', ')}];`,
  ].join('\n') + '\n';

  await withTempWorkspace(files, async (dir) => {
    const underLimit = await checkSolid({ repoRoot: dir, scanAll: true });
    assert.equal(
      underLimit.findings.some((f) => f.ruleId === 'SOLID-S05'),
      false,
      '14 regular imports + 3 exception/error imports must stay below threshold 15',
    );

    // Adding a 15th regular local runtime import crosses the threshold
    await writeFiles(dir, {
      'src/mods/m15.ts': `export const m15 = () => 15;\n`,
      'src/billing/orchestrator.ts': [
        ...imports,
        `import { m15 } from '../mods/m15.js';`,
        `import { NotFoundException } from '../exceptions/not_found_exception.js';`,
        `export const run = () => [NotFoundException, m15(), ${uses.join(', ')}];`,
      ].join('\n') + '\n',
    });
    const overLimit = await checkSolid({ repoRoot: dir, scanAll: true });
    assert.ok(
      overLimit.findings.some((f) => f.ruleId === 'SOLID-S05' && f.file === 'src/billing/orchestrator.ts'),
      '15 non-error local runtime imports must still trigger SOLID-S05',
    );
  });
});

test('Regression 32: prepareContext classifies patches/foo.patch and .env.example as nonCodeChangedFiles (not unsupportedCodeFiles), preserving skip-clean', async () => {
  await withTempGitRepo(
    {
      'src/math.ts': `export const add = (a: number, b: number) => a + b;\n`,
    },
    async (dir) => {
      await writeFiles(dir, {
        'src/math.ts': `export const add = (a: number, b: number) => a + b;\nexport const mul = (a: number, b: number) => a * b;\n`,
        'patches/foo.patch': `--- a/foo.js\n+++ b/foo.js\n@@ -1 +1 @@\n-old\n+new\n`,
        '.env.example': `PORT=3000\nDATABASE_URL=postgres://localhost/app\n`,
      });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'add patch, env example, and clean helper']);

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD', includePrepareContext: true });
      assert.deepEqual(result.findings, []);
      assert.deepEqual(result.prepareContext.unsupportedCodeFiles, []);
      assert.ok(result.prepareContext.nonCodeChangedFiles.includes('patches/foo.patch'));
      assert.ok(result.prepareContext.nonCodeChangedFiles.includes('.env.example'));
      assert.equal(result.prepareContext.recommendedReviewMode, 'skip-clean');
    },
  );
});

test('Regression 33: --diff HEAD compares HEAD..WORKTREE and catches uncommitted edits (not HEAD..HEAD)', async () => {
  await withTempGitRepo(
    {
      'src/store.ts': `export interface Store { read(): string; write(v: string): void; }\n`,
    },
    async (dir) => {
      // Uncommitted edit in worktree introducing SOLID-L01
      await writeFiles(dir, {
        'src/store.ts': `export interface Store { read(): string; write(v: string): void; }
export class ReadOnlyStore implements Store {
  read() { return 'ok'; }
  write(_v: string) { throw new Error('Not implemented'); }
}
`,
      });

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD' });
      assert.equal(result.diff.baseRef, 'HEAD');
      assert.equal(result.diff.headRef, 'WORKTREE');
      const l01 = result.findings.find((f) => f.ruleId === 'SOLID-L01' && f.symbol === 'ReadOnlyStore.write');
      assert.ok(l01, 'Expected --diff HEAD to compare HEAD..WORKTREE and catch uncommitted SOLID-L01');
      assert.equal(l01.tier, 'law');
    },
  );
});

test('Regression 34: tracked git symlinks (mode 120000) are ignored in --diff commit mode (listFilesAtRef)', async () => {
  await withTempGitRepo(
    {
      'src/real.ts': `export const real = () => 1;\n`,
    },
    async (dir) => {
      await fs.symlink('real.ts', path.join(dir, 'src/link.ts'));
      await fs.symlink('../outside/missing.ts', path.join(dir, 'src/dangling_link.ts'));
      runGit(dir, ['add', 'src/link.ts', 'src/dangling_link.ts']);
      runGit(dir, ['commit', '-m', 'add tracked symlinks']);

      // Confirm git actually stored mode 120000
      const tree = runGit(dir, ['ls-tree', '-r', 'HEAD']);
      assert.match(tree, /^120000 blob [0-9a-f]+\tsrc\/link\.ts$/m);
      assert.match(tree, /^120000 blob [0-9a-f]+\tsrc\/dangling_link\.ts$/m);

      // listFilesAtRef must ignore mode 120000 entries
      const filesAtHead = listFilesAtRef(dir, 'HEAD');
      assert.equal(filesAtHead.includes('src/real.ts'), true);
      assert.equal(filesAtHead.includes('src/link.ts'), false);
      assert.equal(filesAtHead.includes('src/dangling_link.ts'), false);

      // End-to-end --diff commit mode runs cleanly without treating symlink targets as TS source
      await writeFiles(dir, { 'src/added.ts': `export const added = () => 2;\n` });
      runGit(dir, ['add', 'src/added.ts']);
      runGit(dir, ['commit', '-m', 'add clean file alongside symlinks']);

      const diffRes = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.deepEqual(diffRes.findings, []);
    },
  );
});

test('Regression 35: object-literal methods, class static {} blocks, and satisfies/ternary top-level expressions catch SOLID-D03 and SOLID-D05', async () => {
  await withTempWorkspace(
    {
      'src/billing/top_exprs.ts': `
import { S3Client } from '@aws-sdk/client-s3';

export const svc = {
  run() {
    const client = new S3Client({});
    return [client, process.env.OBJ_METHOD_KEY];
  },
  arrowProp: () => {
    const client = new S3Client({});
    return [client, process.env.OBJ_ARROW_KEY];
  },
};

export class StaticEngine {
  static {
    const client = new S3Client({});
    void [client, process.env.STATIC_BLOCK_KEY];
  }
}

type Runner = () => unknown;
export const satisfiedRunner = (() => {
  const client = new S3Client({});
  return [client, process.env.SATISFIES_KEY];
}) satisfies Runner;

const USE_FAST = true;
export const ternaryRunner = USE_FAST
  ? () => {
      const client = new S3Client({});
      return [client, process.env.TERNARY_TRUE_KEY];
    }
  : () => {
      const client = new S3Client({});
      return [client, process.env.TERNARY_FALSE_KEY];
    };
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const hasFinding = (ruleId, symbol, msgSubstr = null) =>
        result.findings.some(
          (f) => f.ruleId === ruleId && f.symbol === symbol && (!msgSubstr || f.message.includes(msgSubstr)),
        );

      for (const owner of ['svc.run', 'svc.arrowProp', 'StaticEngine.static', 'satisfiedRunner', 'ternaryRunner']) {
        assert.ok(hasFinding('SOLID-D03', owner), `Expected SOLID-D03 on ${owner}`);
      }
      assert.ok(hasFinding('SOLID-D05', 'svc.run', 'OBJ_METHOD_KEY'));
      assert.ok(hasFinding('SOLID-D05', 'svc.arrowProp', 'OBJ_ARROW_KEY'));
      assert.ok(hasFinding('SOLID-D05', 'StaticEngine.static', 'STATIC_BLOCK_KEY'));
      assert.ok(hasFinding('SOLID-D05', 'satisfiedRunner', 'SATISFIES_KEY'));
      assert.ok(hasFinding('SOLID-D05', 'ternaryRunner', 'TERNARY_TRUE_KEY'));
      assert.ok(hasFinding('SOLID-D05', 'ternaryRunner', 'TERNARY_FALSE_KEY'));
    },
  );
});

test('Regression 36: local namespace/aliased imports trigger SOLID-D03 and namespace-qualified contracts (Contracts.Foo) resolve to SOLID-L01 law and SOLID-I02', async () => {
  await withTempWorkspace(
    {
      'src/infra/pg_db.ts': `
import pg from 'pg';
export class PgDatabase {
  connect() { return pg; }
}
`,
      'src/billing/db_caller.ts': `
import * as db from '../infra/pg_db.js';
import { PgDatabase as AliasDb } from '../infra/pg_db.js';

export function useNamespaceDb() {
  return new db.PgDatabase().connect();
}
export function useAliasedDb() {
  return new AliasDb().connect();
}
`,
      'src/contracts/foo.ts': `
export interface Foo {
  a(): void; b(): void; c(): void; d(): void;
  e(): void; f(): void; g(): void; h(): void;
}
`,
      'src/contracts/index.ts': `export * as Contracts from './foo.js';\n`,
      'src/impl/direct_ns.ts': `
import * as Contracts from '../contracts/foo.js';

export class DirectBadFoo implements Contracts.Foo {
  a() {} b() {} c() {} d() {} e() {} f() {} g() {}
  h() { throw new Error('Not implemented'); }
}
export function useDirectNs(foo: Contracts.Foo) {
  return foo.a();
}
`,
      'src/impl/reexported_ns.ts': `
import { Contracts } from '../contracts/index.js';

export class ReexportedBadFoo implements Contracts.Foo {
  a() {} b() {} c() {} d() {} e() {} f() {} g() {}
  h() { throw new Error('Not implemented'); }
}
export function useReexportedNs(foo: Contracts.Foo) {
  return foo.a();
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });

      assert.ok(
        result.findings.some((f) => f.ruleId === 'SOLID-D03' && f.symbol === 'useNamespaceDb'),
        'Expected SOLID-D03 for local namespace instantiation new db.PgDatabase()',
      );
      assert.ok(
        result.findings.some((f) => f.ruleId === 'SOLID-D03' && f.symbol === 'useAliasedDb'),
        'Expected SOLID-D03 for aliased local instantiation new AliasDb()',
      );

      for (const clsName of ['DirectBadFoo', 'ReexportedBadFoo']) {
        const l01 = result.findings.find((f) => f.ruleId === 'SOLID-L01' && f.symbol === `${clsName}.h`);
        assert.ok(l01, `Expected SOLID-L01 on ${clsName}.h via Contracts.Foo`);
        assert.equal(l01.tier, 'law', `Expected ${clsName}.h SOLID-L01 to resolve at tier=law`);
      }

      const i02Symbols = result.findings.filter((f) => f.ruleId === 'SOLID-I02').map((f) => f.symbol).sort();
      assert.deepEqual(i02Symbols, ['useDirectNs(foo)', 'useReexportedNs(foo)']);
    },
  );
});

test('Regression 37: abstract class Abs implements BasePort passes BasePort members to concrete subclasses (SOLID-L01 law)', async () => {
  await withTempWorkspace(
    {
      'src/port.ts': `
export interface BasePort {
  read(id: string): string;
  write(id: string, value: string): void;
}
export abstract class Abs implements BasePort {
  read(id: string): string {
    return id;
  }
}
export class ConcreteSub extends Abs {
  write(_id: string, _value: string): void {
    throw new Error('Not implemented');
  }
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const l01 = result.findings.find((f) => f.ruleId === 'SOLID-L01' && f.symbol === 'ConcreteSub.write');
      assert.ok(l01, 'Expected SOLID-L01 on ConcreteSub.write inherited via abstract class Abs implements BasePort');
      assert.equal(l01.tier, 'law', 'Expected ConcreteSub.write SOLID-L01 to be confirmed at tier=law');
    },
  );
});

test('Regression 38: fallthrough labels and provider labels without distinct operations stay silent', async () => {
  await withTempWorkspace(
    {
      'src/domain/storage.ts': `
import {Client} from 'pg';
import {S3Client} from '@aws-sdk/client-s3';
export function save(p: string) {
  switch (p) {
    case 'pg': return new Client();
    case 's3': return new S3Client({});
    default: throw new Error('Unsupported provider');
  }
}
`,
      'src/billing/dispatch.ts': `
export function mapTier(code: string) {
  switch (code) {
    case 'a':
    case 'b':
    case 'c':
    case 'd':
    case 'e':
      return 1;
    default:
      return 0;
  }
}

export function routePayment(p: string) {
  if (p === 'stripe' || p === 'paypal') {
    return 'external';
  }
  return 'internal';
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      assert.equal(
        result.findings.some((f) => f.ruleId === 'SOLID-O01'),
        false,
        `Fallthrough switch labels sharing 1 executable branch must not trigger SOLID-O01, got: ${JSON.stringify(result.findings)}`,
      );
      const dispatch = result.findings.filter(f => f.ruleId === 'SOLID-O03');
      assert.deepEqual(dispatch.map(f => [f.file, f.symbol]), [['src/domain/storage.ts', 'save:provider(p)']]);
    },
  );
});

test('Regression 39: // @ts-expect-error placed between @dec() and method name triggers SOLID-L02 law', async () => {
  await withTempWorkspace(
    {
      'src/repo.ts': `
export interface Repo {
  save(id: string): void;
}
function dec() {
  return (_target: unknown, _key: string, _desc: PropertyDescriptor) => {};
}
export class DecoratedRepo implements Repo {
  @dec()
  // @ts-expect-error incompatible override
  save(id: number): void {
    void id;
  }
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const l02 = result.findings.find((f) => f.ruleId === 'SOLID-L02' && f.symbol === 'DecoratedRepo.save');
      assert.ok(l02, `Expected SOLID-L02 for @ts-expect-error between @dec() and method name, got: ${JSON.stringify(result.findings)}`);
      assert.equal(l02.tier, 'law');
    },
  );
});

test('Regression 40: workspace .mjs/.cjs exports swap to .ts, top-level conditional exports without "." resolve, runtime import beats .d.ts types, and ./dir/ + root ./.. resolve cleanly', async () => {
  await withTempWorkspace(
    {
      // 1) Workspace .mjs / .cjs exports swapping to .ts sources
      'packages/mjs-pkg/package.json': JSON.stringify({
        name: '@acme/mjs-pkg',
        exports: { '.': './dist/index.mjs' },
      }),
      'packages/mjs-pkg/src/index.ts': `import { fromCjs } from '@acme/cjs-pkg';\nexport const fromMjs = () => fromCjs();\n`,
      'packages/cjs-pkg/package.json': JSON.stringify({
        name: '@acme/cjs-pkg',
        exports: { '.': './dist/index.cjs' },
      }),
      'packages/cjs-pkg/src/index.ts': `import { fromMjs } from '@acme/mjs-pkg';\nexport const fromCjs = () => fromMjs();\n`,

      // 2) Top-level conditional exports without "." + runtime import beats checked-in .d.ts types
      'packages/cond-a/package.json': JSON.stringify({
        name: '@acme/cond-a',
        exports: { types: './types/index.d.ts', import: './dist/index.mjs' },
      }),
      'packages/cond-a/types/index.d.ts': `export declare const condA: () => unknown;\n`,
      'packages/cond-a/src/index.ts': `import { condB } from '@acme/cond-b';\nexport const condA = () => condB();\n`,
      'packages/cond-b/package.json': JSON.stringify({
        name: '@acme/cond-b',
        type: 'module',
        exports: { types: './types/index.d.ts', default: './dist/index.cjs' },
      }),
      'packages/cond-b/types/index.d.ts': `export declare const condB: () => unknown;\n`,
      'packages/cond-b/src/index.ts': `import { condA } from '@acme/cond-a';\nexport const condB = () => condA();\n`,

      // 3) Trailing slash import './sub/' + root import '.' + parent-to-root import '..'
      'index.ts': `import { subVal } from './sub/';\nimport { peerVal } from './root_peer.js';\nexport const rootVal = () => [subVal(), peerVal()];\n`,
      'sub/index.ts': `import { rootVal } from '..';\nexport const subVal = () => rootVal();\n`,
      'root_peer.ts': `import { rootVal } from '.';\nexport const peerVal = () => rootVal();\n`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const cycles = result.findings
        .filter((f) => f.ruleId === 'SOLID-D01')
        .map((f) => [...(f.metrics?.cycleMembers ?? [])].sort());

      assert.ok(
        cycles.some((m) => m.length === 2 && m[0] === 'packages/cjs-pkg/src/index.ts' && m[1] === 'packages/mjs-pkg/src/index.ts'),
        `Expected .mjs/.cjs workspace exports to swap to .ts and detect cycle, got cycles: ${JSON.stringify(cycles)}`,
      );
      assert.ok(
        cycles.some((m) => m.length === 2 && m[0] === 'packages/cond-a/src/index.ts' && m[1] === 'packages/cond-b/src/index.ts'),
        `Expected top-level conditional exports to prefer runtime import over .d.ts types, got cycles: ${JSON.stringify(cycles)}`,
      );
      assert.ok(
        cycles.some((m) => m.length === 3 && m[0] === 'index.ts' && m[1] === 'root_peer.ts' && m[2] === 'sub/index.ts'),
        `Expected ./sub/, root ".", and ".." imports to resolve cleanly, got cycles: ${JSON.stringify(cycles)}`,
      );
    },
  );
});
