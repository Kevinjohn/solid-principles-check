import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = path.join(REPO_ROOT, 'bin/solid-principles-check.mjs');

test('CLI rules command prints built-in SOLID rule catalog', () => {
  const out = execFileSync(process.execPath, [CLI_BIN, 'rules'], { encoding: 'utf8' });
  assert.ok(out.includes('SOLID-S01'));
  assert.ok(out.includes('SOLID-O02'));
  assert.ok(out.includes('SOLID-L01'));
  assert.ok(out.includes('SOLID-I01'));
  assert.ok(out.includes('SOLID-D02'));
});

test('Dogfood: solid-principles-check passes its own check with zero laws or rules', () => {
  const out = execFileSync(
    process.execPath,
    [CLI_BIN, 'check', '--target', REPO_ROOT, '--all', '--format', 'json', '--fail-on', 'warning'],
    { encoding: 'utf8' },
  );
  const report = JSON.parse(out);
  assert.equal(report.summary.laws, 0, `Unexpected law findings on self: ${JSON.stringify(report.findings)}`);
  assert.equal(report.summary.rules, 0, `Unexpected rule findings on self: ${JSON.stringify(report.findings)}`);
  assert.equal(report.shouldFail, false);
});
