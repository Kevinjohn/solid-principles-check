import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formatMarkdownReport } from '../src/reporters/markdown.mjs';
import { formatSarifReport } from '../src/reporters/sarif.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Markdown keeps known suppressed rules linked and labels missing or invalid rows safely', () => {
  const report = {
    findings: [],
    resolved: [],
    policyImpacts: [],
    summary: { laws: 0, rules: 0, signals: 0, suppressed: 3, resolved: 0 },
    suppressed: [
      { ruleId: 'SOLID-L01', file: 'src/legacy.ts', line: 8, departure: { reason: 'Known control.' } },
      { file: 'src/unknown.ts', line: 3, departure: { reason: 'Identifier omitted.' } },
      null,
    ],
  };
  const markdown = formatMarkdownReport(report);
  assert.match(markdown, /\[`SOLID-L01`\]/);
  assert.match(markdown, /`unknown rule` · suppressed · `src\/unknown\.ts:3`/);
  assert.match(markdown, /Unavailable suppressed report item \(invalid entry\)/);
  assert.doesNotMatch(markdown, /\[``\]\(/);
});

test('SARIF retains effective advisory tier and the known installed package version', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const report = {
    findings: [{ ruleId: 'SOLID-D01', principle: 'D', tier: 'signal', file: 'src/a.ts', line: 2, message: 'Advisory.' }],
    analysisStatus: 'complete', shouldFail: false, exitCode: 0,
  };
  const sarif = JSON.parse(formatSarifReport(report));
  assert.equal(sarif.runs[0].tool.driver.version, pkg.version);
  assert.equal(sarif.runs[0].results[0].level, 'note');
  assert.equal(sarif.runs[0].results[0].properties.tier, 'signal');
  assert.equal(sarif.runs[0].tool.driver.rules.find((rule) => rule.id === 'SOLID-D01').defaultConfiguration.level, 'error');
});

test('SARIF uses unknown version when bundled source has no adjacent package metadata', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-sarif-version-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const copiedSource = path.join(root, 'src');
  await fs.cp(path.join(ROOT, 'src'), copiedSource, { recursive: true });
  assert.equal(existsSync(path.join(root, 'package.json')), false);

  const copiedReporter = await import(`${pathToFileURL(path.join(copiedSource, 'reporters', 'sarif.mjs')).href}?isolated=${Date.now()}`);
  const sarif = JSON.parse(copiedReporter.formatSarifReport({
    findings: [], analysisStatus: 'complete', shouldFail: false, exitCode: 0,
  }));
  assert.equal(sarif.runs[0].tool.driver.version, 'unknown');
});
