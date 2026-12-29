import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = path.join(REPO_ROOT, 'bin/solid-principles-check.mjs');

test('CLI rules command prints built-in SOLID rule catalog', () => {
  const out = execFileSync(process.execPath, [CLI_BIN, 'rules'], { encoding: 'utf8' });
  assert.deepEqual(out.match(/SOLID-[SOLDI]\d{2}/g), ['SOLID-S04', 'SOLID-L01', 'SOLID-L02', 'SOLID-D01', 'SOLID-D02']);
});

test('Dogfood: solid-principles-check passes its own check with zero active findings or departures', () => {
  const out = execFileSync(
    process.execPath,
    [CLI_BIN, 'check', '--target', REPO_ROOT, '--all', '--format', 'json', '--fail-on', 'warning'],
    { encoding: 'utf8' },
  );
  const report = JSON.parse(out);
  assert.equal(report.summary.laws, 0, `Unexpected law findings on self: ${JSON.stringify(report.findings)}`);
  assert.equal(report.summary.rules, 0, `Unexpected rule findings on self: ${JSON.stringify(report.findings)}`);
  assert.equal(report.summary.signals, 0);
  assert.equal(report.summary.suppressed, 0);
  assert.equal(report.shouldFail, false);
});
