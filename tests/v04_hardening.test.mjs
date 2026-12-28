import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkSolid,
  createLlmClient,
  filterCheckResult,
  formatReport,
  parsePrincipleFilter,
  parseTierFilter,
  parseTopLimit,
  renderRulesMarkdown,
  runTwoPassReview,
} from '../src/index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin/solid-principles-check.mjs');

test('v0.4: ISP caller-role clustering tracks constructor-injected typed class fields (this.port.method())', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-isp-fields-'));
  try {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'src/ports.ts'),
      `export interface BillingPort {
  getInvoice(id: string): Promise<string>;
  listInvoices(): Promise<string[]>;
  getBalance(orgId: string): Promise<number>;
  getTaxRate(country: string): Promise<number>;
  getCurrency(orgId: string): Promise<string>;
  chargeCard(id: string): Promise<void>;
  refundCharge(id: string): Promise<void>;
  voidInvoice(id: string): Promise<void>;
  issueCreditNote(id: string): Promise<void>;
  exportLedgerCsv(): Promise<string>;
}
`,
    );

    // Parameter-property injection (`constructor(private billing: BillingPort)`)
    await fs.writeFile(
      path.join(dir, 'src/dashboardService.ts'),
      `import type { BillingPort } from './ports.js';
export class DashboardService {
  constructor(private readonly billing: BillingPort) {}
  async render(orgId: string, invoiceId: string) {
    const inv = await this.billing.getInvoice(invoiceId);
    const bal = await this.billing.getBalance(orgId);
    return { inv, bal };
  }
}
`,
    );

    // Explicit field + constructor assignment
    await fs.writeFile(
      path.join(dir, 'src/adminService.ts'),
      `import type { BillingPort } from './ports.js';
export class AdminBillingService {
  private readonly port: BillingPort;
  constructor(port: BillingPort) {
    this.port = port;
  }
  async reverse(id: string) {
    await this.port.refundCharge(id);
    await this.port.voidInvoice(id);
    return this.port.exportLedgerCsv();
  }
}
`,
    );

    const result = await checkSolid({ repoRoot: dir, scanAll: true });
    const i03 = result.findings.find((f) => f.ruleId === 'SOLID-I03' && f.symbol === 'BillingPort');
    assert.ok(i03, 'Expected SOLID-I03 for BillingPort');
    assert.equal(i03.metrics?.callerRoles?.length, 2, 'Expected 2 disjoint roles detected from class fields');
    assert.match(i03.minimalRefactor, /refundCharge/);
    assert.match(i03.minimalRefactor, /getBalance/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v0.4: Layer 2 executes real subsystem sharding and surfaces context truncation warnings', async () => {
  const seenPrompts = [];
  const mockClient = {
    provider: 'openai',
    model: 'gpt-4.1',
    async callJson({ system, user }) {
      assert.ok(system.length + user.length <= 15000, 'Every complete review or verification request stays within budget');
      seenPrompts.push({ system, user });
      if (system.includes('adversarial code review verifier')) {
        return { verdicts: [{ index: 0, verdict: 'verified', reason: 'Confirmed cross-actor coupling.' }] };
      }
      if (user.includes('src/billing')) {
        return {
          candidates: [
            {
              ruleId: 'SOLID-S01',
              principle: 'S',
              impact: 'high',
              file: 'src/billing/a.ts',
              line: 5,
              symbol: 'Billing',
              message: 'Billing mixes invoicing and webhooks.',
              evidence: ['src/billing/a.ts:5: five'],
              whyItHurts: 'Couples webhook retries to ledger commits.',
              minimalRefactor: 'Extract WebhookDispatcher.',
            },
          ],
          dismissedSignals: [],
        };
      }
      return { candidates: [], dismissedSignals: [] };
    },
  };

  const baseResult = {
    mode: 'diff',
    failOn: 'none',
    shouldFail: false,
    changedFiles: ['src/billing/a.ts', 'src/billing/b.ts', 'src/auth/c.ts'],
    findings: [],
    suppressed: [],
    resolved: [],
    summary: {
      totalActive: 0,
      laws: 0,
      rules: 0,
      signals: 0,
      suppressed: 0,
      resolved: 0,
      byPrinciple: { S: 0, O: 0, L: 0, I: 0, D: 0 },
    },
    reviewPolicy: { schemaVersion: '1.0', disabledRuleIds: [], departures: [], inlineIgnores: {} },
    prepareContext: {
      recommendedReviewMode: 'sharded-by-subsystem',
      changedContext: {
        'src/billing/a.ts': { language: 'ts', codeLines: 50, sourceLines: [{ line: 5, text: 'five' }], diffExcerpt: `@@ -1,0 +1,5 @@\n+one\n+two\n+three\n+four\n+five${'x'.repeat(7800)}` },
        'src/billing/b.ts': { language: 'ts', codeLines: 50, diffExcerpt: 'y'.repeat(7800) },
        'src/auth/c.ts': { language: 'ts', codeLines: 50, diffExcerpt: 'z'.repeat(200) },
      },
    },
  };

  // Fit one large file in each request while excluding the second billing file under the full request budget.
  const reviewed = await runTwoPassReview({
    baseResult,
    llmClient: mockClient,
    maxContextChars: 15000,
  });

  assert.equal(reviewed.llmReview.shards, 2, 'Expected 2 subsystem shards (src/billing and src/auth)');
  assert.equal(reviewed.llmReview.passes, 2, 'Expected Pass 1 shards + unified Pass 2 Hostile Verifier');
  assert.deepEqual(reviewed.llmReview.truncatedFiles, ['src/billing/b.ts']);
  assert.equal(reviewed.findings.length, 1);

  const term = formatReport('terminal', reviewed);
  assert.match(term, /2 shards/);
  assert.match(term, /warning: 1 file\(s\) omitted due to context budget/i);

  const md = formatReport('markdown', reviewed);
  assert.match(md, /across 2 subsystem shards/);
  assert.match(md, /1 file\(s\) exceeded the Layer 2 context budget/);
});

test('v0.4: live HTTP server verifies openai-compatible omits response_format, 400 fallback, and JSON repair retry', async () => {
  const requests = [];
  let mode = 'compat-and-repair';

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(raw);
      requests.push(parsed);

      if (mode === 'compat-and-repair') {
        assert.equal(parsed.response_format, undefined, 'openai-compatible must not send response_format');
        if (requests.length === 1) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'Sorry, here is prose without JSON!' } }] }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '{"candidates":[]}' } }] }));
        return;
      }

      if (mode === 'openai-400-fallback') {
        if (parsed.response_format) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'response_format not supported' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  try {
    const compatClient = createLlmClient({
      provider: 'openai-compatible',
      model: 'llama3.3',
      apiKey: null,
      baseUrl,
    });
    const repaired = await compatClient.callJson({ system: 'sys', user: 'usr' });
    assert.deepEqual(repaired, { candidates: [] });
    assert.equal(requests.length, 2, 'Should retry once when first response is non-JSON');

    mode = 'openai-400-fallback';
    requests.length = 0;
    const openaiClient = createLlmClient({
      provider: 'openai',
      model: 'gpt-4.1',
      apiKey: 'sk-test',
      baseUrl,
    });
    const fallbackRes = await openaiClient.callJson({ system: 'sys', user: 'usr' });
    assert.deepEqual(fallbackRes, { ok: true });
    assert.equal(requests.length, 2, 'Should retry without response_format after HTTP 400');
    assert.ok(requests[0].response_format);
    assert.equal(requests[1].response_format, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('v0.4: CLI --tier, --principle, and --top filters preserve CI shouldFail and reject invalid args', () => {
  assert.deepEqual(parseTierFilter('law,rule'), ['law', 'rule']);
  assert.deepEqual(parsePrincipleFilter('s, d'), ['S', 'D']);
  assert.equal(parseTopLimit('5'), 5);
  assert.throws(() => parseTierFilter('bogus'));
  assert.throws(() => parsePrincipleFilter('Z'));
  assert.throws(() => parseTopLimit('0'));

  const synthetic = {
    mode: 'all',
    failOn: 'error',
    shouldFail: true,
    findings: [
      { ruleId: 'SOLID-S01', principle: 'S', tier: 'signal', file: 'a.ts', line: 1, message: 'sig' },
      { ruleId: 'SOLID-D01', principle: 'D', tier: 'law', file: 'b.ts', line: 2, message: 'cycle' },
      { ruleId: 'SOLID-L01', principle: 'L', tier: 'law', file: 'c.ts', line: 3, message: 'throw' },
    ],
    suppressed: [],
    resolved: [],
    summary: { totalActive: 3, laws: 2, rules: 0, signals: 1, suppressed: 0, resolved: 0, byPrinciple: { S: 1, O: 0, L: 1, I: 0, D: 1 } },
  };

  // --top 1 truncates display but does NOT hide shouldFail=true on matching laws
  const topOne = filterCheckResult(synthetic, { tiers: ['law'], principles: null, top: 1 });
  assert.equal(topOne.findings.length, 1);
  assert.equal(topOne.summary.laws, 2);
  assert.equal(topOne.shouldFail, true);
  assert.match(formatReport('terminal', topOne), /Filter active \(tier=law top=1\): showing 1 of 2 matching/);

  // Invalid CLI filter exits 2
  let status = 0;
  try {
    execFileSync(process.execPath, [CLI_PATH, 'check', '--all', '--tier', 'nope'], { stdio: 'pipe' });
  } catch (err) {
    status = err.status;
  }
  assert.equal(status, 2);
});

test('v0.4: docs/RULES.md is strictly synchronized with src/core/explain.mjs (zero drift)', async () => {
  const actual = await fs.readFile(path.join(REPO_ROOT, 'docs/RULES.md'), 'utf8');
  const expected = renderRulesMarkdown();
  assert.equal(actual, expected, 'docs/RULES.md is out of sync — run `pnpm run docs:rules`');
});
