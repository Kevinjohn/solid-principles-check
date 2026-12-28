import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkSolid,
  filterCheckResult,
  formatReport,
  parsePrincipleFilter,
  parseTierFilter,
  parseTopLimit,
  renderRulesMarkdown,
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
