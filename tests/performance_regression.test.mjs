import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compareSnapshots } from '../src/core/comparison.mjs';
import { mergeConfig } from '../src/core/config.mjs';
import { createFinding } from '../src/core/ir.mjs';
import { buildPrepareContext } from '../src/core/prepare.mjs';
import { runSolidCheck } from '../src/core/runner.mjs';
import { checkSolid, DEFAULT_RULES } from '../src/index.mjs';

function snapshot({ config, source = 'export const value = 1;\n' }) {
  const file = { path: 'src/value.ts', classes: [], imports: [], isTest: false, isGenerated: false };
  return {
    config,
    ir: { files: [file], byPath: new Map([[file.path, file]]) },
    sources: new Map([[file.path, source]]),
    lines: new Map(),
  };
}

function scope(changedFiles = []) {
  return {
    rootForFiles: '', mode: 'diff', targetPrefix: '', changedFiles, deletedFiles: [],
    renameMap: new Map(), changedLinesByFile: new Map(), baseCommit: 'base',
  };
}

function finding() {
  return createFinding({
    ruleId: 'SOLID-S01', file: 'src/value.ts', line: 1, symbol: 'value',
    message: 'Fixture finding',
  });
}

test('custom rules always evaluate both snapshots, including docs-only and policy changes', () => {
  const config = mergeConfig({}, {});
  const base = snapshot({ config });
  let evaluations = 0;
  const rules = [{ id: 'SOLID-S01', evaluate: () => { evaluations++; return [finding()]; } }];

  const docs = compareSnapshots({ head: snapshot({ config }), base, rules, scope: scope(['README.md']), complete: true });
  assert.equal(evaluations, 2, 'custom rules are never assumed pure for reuse');
  assert.deepEqual(docs.items, []);
  assert.deepEqual(docs.resolved, []);

  const changedSource = snapshot({ config, source: 'export const value = 2;\n' });
  compareSnapshots({ head: changedSource, base, rules, scope: scope(['src/value.ts']), complete: true });
  assert.equal(evaluations, 4, 'a changed source evaluates both base and head');

  const changedPolicy = mergeConfig({}, { failOn: 'warning' });
  compareSnapshots({ head: snapshot({ config: changedPolicy }), base, rules, scope: scope(['solid.config.json']), complete: true });
  assert.equal(evaluations, 7, 'a policy change evaluates base, head-policy reference, and head');
});

test('reported duration includes an injected preparation delay', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-prepare-duration-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  await fs.writeFile(path.join(root, 'README.md'), 'fixture\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const options = {
    repoRoot: root, scanAll: true, includePrepareContext: true,
    registry: { canAnalyzeFile: () => false }, rules: [],
  };
  let preparationDuration = 0;
  const delayed = await runSolidCheck({
    ...options,
    prepareContextBuilder: input => {
      const start = performance.now();
      const deadline = start + 40;
      while (performance.now() < deadline) {}
      const context = buildPrepareContext(input);
      preparationDuration = performance.now() - start;
      return context;
    },
  });
  assert.ok(preparationDuration >= 35, `expected controlled preparation to take 40ms, got ${preparationDuration}ms`);
  assert.ok(delayed.durationMs >= preparationDuration,
    `reported total ${delayed.durationMs}ms should include measured preparation ${preparationDuration}ms`);
});

test('default checker reuses identical source snapshots on docs-only diffs without claiming new findings', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-identical-snapshots-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'a.ts'), "import './b.js'; export const a = 1;\n");
  await fs.writeFile(path.join(root, 'src', 'b.ts'), "import './a.js'; export const b = 1;\n");
  await fs.writeFile(path.join(root, 'README.md'), 'before\n');
  git('add', '.');
  git('commit', '-qm', 'baseline cycle');
  const base = git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(root, 'README.md'), 'documentation only\n');
  git('add', '.');
  git('commit', '-qm', 'docs');
  const head = git('rev-parse', 'HEAD');
  const result = await checkSolid({ repoRoot: root, diffSpec: `${base}...${head}`, includePrepareContext: true });
  assert.equal(result.analysisReuse, 'identical-base-inputs');
  assert.equal(result.analysisStatus, 'complete');
  assert.equal(result.analyzedFiles, 2);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.resolved, []);
  assert.equal(result.prepareContext.recommendedReviewMode, 'skip-clean');
});

test('default checker analyzes source edits and reports a newly introduced cycle', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-source-delta-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  await fs.writeFile(path.join(root, 'src', 'b.ts'), 'export const b = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'clean base');
  const base = git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(root, 'src', 'a.ts'), "import './b.js'; export const a = 1;\n");
  await fs.writeFile(path.join(root, 'src', 'b.ts'), "import './a.js'; export const b = 1;\n");
  git('add', '.');
  git('commit', '-qm', 'introduce cycle');
  const head = git('rev-parse', 'HEAD');
  const result = await checkSolid({ repoRoot: root, diffSpec: `${base}...${head}` });
  assert.equal(result.analysisReuse, undefined);
  assert.equal(result.analysisStatus, 'complete');
  assert.equal(result.summary.laws, 1);
  assert.deepEqual(result.findings.map(item => item.ruleId), ['SOLID-D01']);
});

test('a new non-code package target can change resolution without a source edit', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-new-target-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  await fs.mkdir(path.join(root, 'src/domain'), { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ imports: { '#asset': './README.md' } }));
  await fs.writeFile(path.join(root, 'src/domain/service.ts'), "import '#asset';\n");
  await fs.writeFile(path.join(root, 'README.md.ts'), "import './src/domain/service.js';\n");
  git('add', '.');
  git('commit', '-qm', 'implicit source extension');
  await fs.writeFile(path.join(root, 'README.md'), 'a newly selected asset\n');
  git('add', '.');
  git('commit', '-qm', 'explicit asset');
  const options = { repoRoot: root, diffSpec: 'HEAD~1..HEAD' };
  const full = await checkSolid({ ...options, rules: DEFAULT_RULES });
  const result = await checkSolid(options);
  assert.deepEqual(full.resolved.map(item => item.ruleId), ['SOLID-D01']);
  assert.deepEqual(result.resolved, full.resolved);
  assert.equal(result.analysisReuse, undefined);
});
