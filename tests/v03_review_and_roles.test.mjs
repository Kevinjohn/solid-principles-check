import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkSolid,
  createLlmClient,
  explainRule,
  extractJsonObject,
  formatReport,
  resolveProviderConfig,
  RULE_CATALOG,
  runTwoPassReview,
} from '../src/index.mjs';
import { postOrUpdatePrComment } from '../scripts/post-pr-comment.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin/solid-principles-check.mjs');

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('v0.3: data-driven ISP caller-role clustering suggests concrete Role 1 vs Role 2 splits', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-isp-roles-'));
  try {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'src/ports.ts'),
      `export interface AccountPort {
  findById(id: string): Promise<string | null>;
  listUsers(): Promise<string[]>;
  countUsers(): Promise<number>;
  getProfile(id: string): Promise<string>;
  getPreferences(id: string): Promise<string>;
  suspendUser(id: string): Promise<void>;
  deleteUser(id: string): Promise<void>;
  rotateApiKey(id: string): Promise<string>;
  impersonate(id: string): Promise<void>;
  exportAuditCsv(): Promise<string>;
}
`,
    );

    await fs.writeFile(
      path.join(dir, 'src/readerA.ts'),
      `import type { AccountPort } from './ports.js';
export async function loadDashboard(port: AccountPort, id: string) {
  const user = await port.findById(id);
  const all = await port.listUsers();
  return { user, total: all.length, count: await port.countUsers() };
}
`,
    );

    await fs.writeFile(
      path.join(dir, 'src/readerB.ts'),
      `import type { AccountPort } from './ports.js';
export async function loadProfile(port: AccountPort, id: string) {
  return [await port.findById(id), await port.getProfile(id)];
}
`,
    );

    await fs.writeFile(
      path.join(dir, 'src/adminA.ts'),
      `import type { AccountPort } from './ports.js';
export async function lockAccount(port: AccountPort, id: string) {
  await port.suspendUser(id);
  await port.rotateApiKey(id);
}
`,
    );

    await fs.writeFile(
      path.join(dir, 'src/adminB.ts'),
      `import type { AccountPort } from './ports.js';
export async function purgeAccount(port: AccountPort, id: string) {
  await port.suspendUser(id);
  await port.deleteUser(id);
  return port.exportAuditCsv();
}
`,
    );

    const result = await checkSolid({ repoRoot: dir, scanAll: true });
    const i03 = result.findings.find((f) => f.ruleId === 'SOLID-I03' && f.symbol === 'AccountPort');
    assert.ok(i03, 'Expected SOLID-I03 finding for AccountPort');
    assert.ok(Array.isArray(i03.metrics?.callerRoles), 'Expected metrics.callerRoles');
    assert.equal(i03.metrics.callerRoles.length, 2, 'Expected 2 disjoint caller roles');
    assert.match(i03.minimalRefactor, /Role 1 \(\d+ callers?\): \[/);
    assert.match(i03.minimalRefactor, /Role 2 \(\d+ callers?\): \[/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v0.3: diff mode celebrates resolved SOLID debt in JSON, Terminal, Markdown, and PR comments', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-resolved-'));
  try {
    runGit(dir, ['init', '-b', 'main']);
    runGit(dir, ['config', 'user.email', 'test@example.com']);
    runGit(dir, ['config', 'user.name', 'Test User']);

    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    // Base commit has BOTH a runtime cycle (SOLID-D01) and a throwing override (SOLID-L01)
    await fs.writeFile(path.join(dir, 'src/a.ts'), `import { b } from './b.js';\nexport const a = () => b();\n`);
    await fs.writeFile(path.join(dir, 'src/b.ts'), `import { a } from './a.js';\nexport const b = () => a();\n`);
    await fs.writeFile(
      path.join(dir, 'src/store.ts'),
      `export interface Store { read(id: string): string; write(id: string, v: string): void; }
export class ReadOnlyStore implements Store {
  read(id: string) { return id; }
  write() { throw new Error('Not implemented'); }
}
`,
    );
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-m', 'base with debt']);

    // PR commit breaks the cycle and fixes ReadOnlyStore by segregating the interface
    await fs.writeFile(path.join(dir, 'src/a.ts'), `import { b } from './b.js';\nexport const a = () => b();\n`);
    await fs.writeFile(path.join(dir, 'src/b.ts'), `export const b = () => 'clean';\n`);
    await fs.writeFile(
      path.join(dir, 'src/store.ts'),
      `export interface ReadableStore { read(id: string): string; }
export class ReadOnlyStore implements ReadableStore {
  read(id: string) { return id; }
}
`,
    );
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-m', 'resolve cycle and refused bequest']);

    const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
    assert.equal(result.summary.totalActive, 0, 'Clean refactor PR should have 0 active findings');
    assert.ok(result.summary.resolved >= 2, `Expected >=2 resolved findings, got ${result.summary.resolved}`);
    const resolvedIds = new Set(result.resolved.map((r) => r.ruleId));
    assert.ok(resolvedIds.has('SOLID-D01'), 'Expected resolved SOLID-D01');
    assert.ok(resolvedIds.has('SOLID-L01'), 'Expected resolved SOLID-L01');

    const term = formatReport('terminal', result);
    assert.match(term, /Resolved in this PR \(/);
    assert.match(term, /SOLID-D01/);

    const md = formatReport('markdown', result);
    assert.match(md, /### Resolved SOLID Debt \(/);
    assert.match(md, /\*\*Resolved:\*\* \d+/);
    assert.match(md, /docs\/RULES\.md#solid-d01/);

    // Verify PR commenter posts celebratory comment even when totalActive === 0
    const requests = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      requests.push({ url, method: init?.method ?? 'GET' });
      if (url.endsWith('/pulls/1')) return Response.json({ head: { sha: 'current-head' } });
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ id: 99 }), { status: 201, headers: { 'content-type': 'application/json' } });
    };
    try {
      const outcome = await postOrUpdatePrComment({
        token: 'tok',
        repo: 'org/repo',
        prNumber: '1',
        expectedHead: 'current-head',
        expectedLogin: 'github-actions[bot]',
        body: md,
        totalActive: 0,
        totalResolved: result.summary.resolved,
        commentOnClean: false,
      });
      assert.equal(outcome.action, 'created');
      assert.deepEqual(requests.map(r => r.method), ['GET', 'GET', 'POST']);
      assert.ok(requests.at(-1).url.endsWith('/issues/1/comments'));
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v0.3: Layer 2 runTwoPassReview skips clean PRs at $0 and runs Reviewer -> Hostile Verifier', async () => {
  let calls = 0;
  let verifierPrompt = '';
  const mockClient = {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    async callJson({ user }) {
      calls += 1;
      if (calls === 1) {
        return {
          candidates: [
            {
              ruleId: 'SOLID-S01',
              principle: 'S',
              impact: 'high',
              file: 'src/order.ts',
              line: 12,
              symbol: 'OrderService',
              message: 'OrderService mixes billing ledger updates and email rendering.',
              evidence: ['src/order.ts:12 billing and rendering share one actor.'],
              whyItHurts: 'Email copy changes force re-testing payment ledger logic.',
              minimalRefactor: 'Extract ReceiptRenderer.',
            },
            {
              ruleId: 'SOLID-D03',
              principle: 'D',
              impact: 'medium',
              file: 'src/order.ts',
              line: 40,
              symbol: 'OrderService.run',
              message: 'False positive candidate that hostile verifier should drop.',
              evidence: ['src/order.ts:40 delegation shares state.'],
              whyItHurts: 'Speculative.',
              minimalRefactor: 'Extract unnecessary interface.',
            },
            {
              ruleId: 'SOLID-O01',
              principle: 'O',
              impact: 'low',
              file: 'src/order.ts',
              line: 60,
              symbol: 'formatStatus',
              message: 'Minor advisory note.',
              evidence: ['src/order.ts:60 branches on status.'],
              whyItHurts: 'Low risk.',
              minimalRefactor: 'Keep as-is until a 5th state is added.',
            },
          ],
          dismissedSignals: [
            { ruleId: 'SOLID-S03', file: 'src/order.ts', line: 1, reason: 'Declarative schema table' },
          ],
        };
      }
      verifierPrompt = user;
      return {
        verdicts: [
          { index: 0, verdict: 'verified', reason: 'Two distinct actors with concrete test coupling.' },
          { index: 1, verdict: 'disproved', reason: 'YAGNI: single concrete implementation.' },
          { index: 2, verdict: 'verified', reason: 'Confirmed minor open/closed advisory.' },
        ],
      };
    },
  };

  // 1) Clean PR skips LLM at $0
  const cleanBase = {
    mode: 'diff',
    failOn: 'none',
    shouldFail: false,
    changedFiles: ['src/small.ts'],
    findings: [],
    suppressed: [],
    resolved: [],
    summary: { totalActive: 0, laws: 0, rules: 0, signals: 0, suppressed: 0, resolved: 0, byPrinciple: { S: 0, O: 0, L: 0, I: 0, D: 0 } },
    prepareContext: { recommendedReviewMode: 'skip-clean', changedContext: {} },
  };
  const skipped = await runTwoPassReview({ baseResult: cleanBase, llmClient: mockClient });
  assert.equal(calls, 0);
  assert.equal(skipped.llmReview.skipped, true);
  assert.match(formatReport('terminal', skipped), /skipped \(skip-clean\)/);

  // 2) Signal-bearing PR runs Pass 1 + Pass 2 Hostile Verifier over ALL candidates (including low)
  const activeBase = {
    ...cleanBase,
    failOn: 'warning',
    reviewPolicy: { schemaVersion: '1.0', disabledRuleIds: [], departures: [], inlineIgnores: {} },
    prepareContext: {
      recommendedReviewMode: 'single-pass',
      changedContext: { 'src/order.ts': {
        language: 'ts', codeLines: 120,
        diffExcerpt: `@@ -0,0 +1,120 @@\n${Array.from({ length: 120 }, (_, i) => `+ source line ${i + 1}`).join('\n')}`,
        sourceLines: Array.from({ length: 120 }, (_, i) => ({
          line: i + 1,
          text: i + 1 === 12 ? 'billing and rendering share one actor.' : i + 1 === 40 ? 'delegation shares state.' : i + 1 === 60 ? 'branches on status.' : `source line ${i + 1}`,
        })),
      } },
    },
  };
  const reviewed = await runTwoPassReview({ baseResult: activeBase, llmClient: mockClient });
  assert.equal(calls, 2);
  assert.match(verifierPrompt, /formatStatus/, 'Expected low-impact candidate to be sent to Hostile Verifier');
  assert.equal(reviewed.llmReview.passes, 2);
  assert.equal(reviewed.llmReview.verifiedCount, 2);
  assert.equal(reviewed.llmReview.disprovedCount, 1);
  assert.equal(reviewed.findings.length, 2, 'Should keep 2 verified candidates (high + low) and drop 1 disproved');
  assert.equal(reviewed.findings[0].source, 'llm');
  assert.equal(reviewed.findings[0].verdict, 'verified');
  assert.ok(
    reviewed.findings.every((f) => f.tier === 'signal' && f.verdict === 'verified'),
    'All LLM findings must remain strictly advisory (tier: signal) and verified',
  );
  assert.equal(reviewed.shouldFail, false, 'Advisory LLM findings must never flip shouldFail to true');

  const md = formatReport('markdown', reviewed);
  assert.match(md, /Layer 2 AI review/);
  assert.match(md, /_\(AI verified\)_/);
  assert.match(md, /Dismissed \/ Disproved Signals \(2\)/);

  const sarif = JSON.parse(formatReport('sarif', reviewed));
  assert.equal(sarif.runs[0].results.length, 2);
  assert.equal(sarif.runs[0].results[0].properties.source, 'llm');
  assert.match(sarif.runs[0].tool.driver.rules[0].helpUri, /docs\/RULES\.md#solid-/);
});

test('v0.3: provider config resolution, JSON extraction, and fetch adapters (Anthropic, OpenAI, Gemini)', async () => {
  assert.deepEqual(extractJsonObject('```json\n{"ok":true}\n```'), { ok: true });
  assert.deepEqual(extractJsonObject('Here you go: {"candidates":[]} thanks'), { candidates: [] });

  const cfgAuto = resolveProviderConfig({ env: { GEMINI_API_KEY: 'g-key' } });
  assert.equal(cfgAuto.provider, 'gemini');
  assert.equal(cfgAuto.apiKey, 'g-key');

  const cfgLocal = resolveProviderConfig({ env: { SOLID_LLM_BASE_URL: 'http://localhost:11434/v1' } });
  assert.equal(cfgLocal.provider, 'openai-compatible');
  assert.equal(cfgLocal.baseUrl, 'http://localhost:11434/v1');

  assert.throws(() => resolveProviderConfig({ env: {} }), /No LLM provider configured/);

  // Test Anthropic, OpenAI, and Gemini request/response shapes via mocked fetchImpl
  const anthropicClient = createLlmClient(
    { provider: 'anthropic', model: 'claude-test', apiKey: 'ak', baseUrl: null },
    async (url, init) => {
      assert.match(url, /api\.anthropic\.com\/v1\/messages$/);
      assert.equal(init.headers['x-api-key'], 'ak');
      return new Response(JSON.stringify({ content: [{ type: 'text', text: '{"candidates":[]}' }] }), { status: 200 });
    },
  );
  assert.deepEqual(await anthropicClient.callJson({ system: 's', user: 'u' }), { candidates: [] });

  const openaiClient = createLlmClient(
    { provider: 'openai', model: 'gpt-test', apiKey: 'ok', baseUrl: null },
    async (url, init) => {
      assert.match(url, /api\.openai\.com\/v1\/chat\/completions$/);
      assert.equal(init.headers.Authorization, 'Bearer ok');
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"verdicts":[{"index":0,"verdict":"verified"}]}' } }] }),
        { status: 200 },
      );
    },
  );
  assert.equal((await openaiClient.callJson({ system: 's', user: 'u' })).verdicts[0].verdict, 'verified');

  const geminiClient = createLlmClient(
    { provider: 'gemini', model: 'gemini-test', apiKey: 'gk', baseUrl: null },
    async (url, init) => {
      assert.match(url, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-test:generateContent$/);
      assert.equal(url.includes('key='), false, 'Gemini must never pass API key in URL query string');
      assert.equal(init.headers['x-goog-api-key'], 'gk');
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"candidates":[]}' }] } }] }),
        { status: 200 },
      );
    },
  );
  assert.deepEqual(await geminiClient.callJson({ system: 's', user: 'u' }), { candidates: [] });

  let generic400Calls = 0;
  const generic400Client = createLlmClient(
    { provider: 'openai', model: 'gpt-test', apiKey: 'ok', baseUrl: null },
    async () => {
      generic400Calls += 1;
      return new Response(JSON.stringify({ error: 'invalid account configuration' }), { status: 400 });
    },
  );
  await assert.rejects(() => generic400Client.callJson({ system: 's', user: 'u' }), /OpenAI-compatible API 400/);
  assert.equal(generic400Calls, 1, 'Unrelated 400 responses do not trigger a compatibility retry');

  let transientCalls = 0;
  const transientClient = createLlmClient(
    { provider: 'openai-compatible', model: 'offline', apiKey: null, baseUrl: 'http://127.0.0.1:1/v1' },
    async () => {
      transientCalls += 1;
      if (transientCalls === 1) return new Response('busy', { status: 429 });
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"candidates":[]}' } }] }), { status: 200 });
    },
  );
  assert.deepEqual(await transientClient.callJson({ system: 's', user: 'u' }), { candidates: [] });
  assert.equal(transientCalls, 2, 'Transient provider failures receive one bounded retry');
});

test('v0.3: explain command covers all 25 rules and rejects unknown IDs with exit code 2', () => {
  for (const ruleId of Object.keys(RULE_CATALOG)) {
    const info = explainRule(ruleId);
    assert.ok(info, `Missing guide for ${ruleId}`);
    assert.ok(info.why && info.fix && info.badExample && info.goodExample && info.exceptions);
    assert.ok(info.docUrl.endsWith(`#${ruleId.toLowerCase()}`));
  }

  const out = execFileSync(process.execPath, [CLI_PATH, 'explain', 'solid-d01'], { encoding: 'utf8' });
  assert.match(out, /SOLID-D01 — Circular Dependency/);
  assert.match(out, /Before \(problematic\):/);
  assert.match(out, /docs\/RULES\.md#solid-d01/);

  let exitCode = 0;
  try {
    execFileSync(process.execPath, [CLI_PATH, 'explain', 'SOLID-NOPE'], { stdio: 'pipe' });
  } catch (err) {
    exitCode = err.status;
  }
  assert.equal(exitCode, 2);
});

test('v0.3: dogfood self-check achieves 0 laws, 0 rules, AND 0 signals across all 25 rules', async () => {
  const result = await checkSolid({ repoRoot: REPO_ROOT, scanAll: true });
  assert.equal(result.summary.laws, 0, `Expected 0 laws, got ${JSON.stringify(result.findings)}`);
  assert.equal(result.summary.rules, 0, `Expected 0 rules, got ${JSON.stringify(result.findings)}`);
  assert.equal(result.summary.signals, 0, `Expected 0 signals, got ${JSON.stringify(result.findings)}`);
});
