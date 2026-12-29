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
      { ruleId: 'SOLID-S04', principle: 'S', tier: 'signal', file: 'a.ts', line: 1, message: 'sig' },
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
