import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

test('S04 requires both configured length and complexity thresholds', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-complexity-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'solid.config.json'), JSON.stringify({
    thresholds: { functionMaxLines: 5, functionMaxComplexity: 3 },
  }));
  await fs.writeFile(path.join(root, 'functions.ts'), `
export function longLinear(x: number) {
  const a = x + 1;
  const b = a + 1;
  const c = b + 1;
  const d = c + 1;
  return d;
}
export function shortBranch(x: number) { return x ? (x > 1 ? 1 : 2) : 0; }
export function longBranch(x: number) {
  if (x > 1) return 1;
  if (x > 2) return 2;
  const value = x + 1;
  const result = value * 2;
  return result;
}
`);
  const result = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'warning' });
  assert.deepEqual(result.findings.map(f => [f.ruleId, f.symbol]), [['SOLID-S04', 'longBranch']]);
  assert.ok(result.findings[0].metrics.codeLines >= 5);
  assert.ok(result.findings[0].metrics.complexity >= 3);
  assert.equal(result.shouldFail, false);
});
