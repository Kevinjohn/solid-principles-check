#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const projectRoot = path.resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Usage: node installed-consumer.mjs <fresh package-installed project root>');
const nodeMajor = Number(process.versions.node.split('.')[0]);
const toolPath = [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter);
const gitExecutable = toolPath.split(path.delimiter).map((directory) => path.join(directory, 'git')).find(existsSync);
if (!gitExecutable) throw new Error('Git executable is required for the isolated history fixture');
if (![20, 22, 24].includes(nodeMajor)) throw new Error(`This harness supports Node 20, 22, or 24, found ${process.version}`);

function run(command, args, { cwd, env = { ...process.env, PATH: toolPath }, timeout = 30_000, allowed = [0] } = {}) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout });
  if (result.error) throw result.error;
  assert.ok(allowed.includes(result.status), `${command} ${args.join(' ')} exited ${result.status}\n${result.stderr}\n${result.stdout}`);
  return result;
}

function packageRootFromEntry(entry) {
  let directory = path.dirname(realpathSync(entry));
  while (directory !== path.dirname(directory)) {
    const manifestPath = path.join(directory, 'package.json');
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (manifest.name === 'solid-principles-check') return { directory, manifest };
    } catch { /* Continue to the parent package directory. */ }
    directory = path.dirname(directory);
  }
  throw new Error(`Could not locate installed package root from ${entry}`);
}

const consumerManifest = path.join(projectRoot, 'package.json');
const consumerRequire = createRequire(consumerManifest);
const packageEntry = consumerRequire.resolve('solid-principles-check');
const { directory: installedPackageRoot, manifest } = packageRootFromEntry(packageEntry);
const binary = path.join(projectRoot, 'node_modules', '.bin', 'solid-principles-check');
assert.ok(await fs.stat(binary).then(() => true, () => false), `Missing local binary shim ${binary}`);
const packageRequire = createRequire(path.join(installedPackageRoot, 'package.json'));
const typescript = packageRequire('typescript');
const pnpmVersion = run('pnpm', ['--version'], { cwd: projectRoot }).stdout.trim();
assert.equal(typescript.version, manifest.dependencies.typescript);
const sourceManifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
assert.equal('pnpm@' + pnpmVersion, sourceManifest.packageManager);
assert.equal(manifest.version, sourceManifest.version);
assert.ok(installedPackageRoot.startsWith(realpathSync(projectRoot) + path.sep));
for (const file of ['action.yml', 'pnpm-lock.yaml', 'vision.md', 'docs/USAGE.md', 'skills/solid-pr-review/languages/ts-js.md', 'docs/RULES.md', 'skills/solid-pr-review/SKILL.md', 'skills/solid-pr-review/rubrics.md',
  'skills/solid-pr-review/audit-trail.md', 'skills/solid-pr-review/bounded.md',
  'skills/solid-pr-review/cookbook.md', 'skills/solid-pr-review/checklist.json']) {
  await fs.access(path.join(installedPackageRoot, file));
}
const exported = await import(packageEntry);
assert.equal(typeof exported.checkSolid, 'function');
assert.equal(typeof exported.formatReport, 'function');

const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-consumer-history-'));
const fixtureEnv = {
  PATH: toolPath,
  HOME: fixtureRoot,
  LC_ALL: 'C',
  NO_COLOR: '1',
  GIT_CONFIG_NOSYSTEM: '1',
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
};
const git = (...args) => run(gitExecutable, [
  '-c', 'user.name=Consumer smoke fixture', '-c', 'user.email=fixture@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${path.join(fixtureRoot, 'no-hooks')}`,
  ...args,
], { cwd: fixtureRoot, env: fixtureEnv }).stdout.trim();
const put = async (relativePath, contents) => {
  const file = path.join(fixtureRoot, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${contents}\n`);
};
const commit = (message) => {
  git('add', '-f', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};
const cli = (...args) => run(binary, args, { cwd: fixtureRoot, env: fixtureEnv, allowed: [0, 1, 2] });
const reportFrom = (result) => JSON.parse(result.stdout);

console.log(`Node ${process.version}`);
console.log(`TypeScript ${typescript.version}`);
console.log(`pnpm ${pnpmVersion}`);
console.log(`Package ${manifest.name}@${manifest.version}`);
console.log(`Installed package entry ${packageEntry}`);

try {
  await test('installed exports and binary exercise consumer CLI journeys', async () => {
    const rules = cli('rules');
    assert.equal(rules.status, 0);
    for (const id of ['SOLID-S04', 'SOLID-L01', 'SOLID-L02', 'SOLID-D01', 'SOLID-D02']) {
      assert.match(rules.stdout, new RegExp(`\\b${id}\\b`));
    }
    const explain = cli('explain', 'SOLID-D02');
    assert.equal(explain.status, 0);
    assert.match(explain.stdout, /Layer/);
    assert.ok(explain.stdout.includes('https://github.com/Kevinjohn/solid-principles-check/blob/main/docs/RULES.md#solid-d02'),
      'The offline explanation must link to its rule section');
    const sourceGuide = await fs.readFile(new URL('../docs/RULES.md', import.meta.url), 'utf8');
    assert.equal(sourceGuide, await fs.readFile(path.join(installedPackageRoot, 'docs/RULES.md'), 'utf8'));

    const initialized = cli('init', '--target', fixtureRoot);
    assert.equal(initialized.status, 0);
    assert.equal(JSON.parse(await fs.readFile(path.join(fixtureRoot, 'solid.config.json'), 'utf8')).failOn, 'none');
    await fs.rm(path.join(fixtureRoot, 'solid.config.json'));

    git('init', '-q');
    await put('solid.config.json', JSON.stringify({
      failOn: 'error',
      layers: [
        { name: 'domain', include: ['src/domain/**'], disallow: ['infra'] },
        { name: 'infra', include: ['src/infra/**'] },
      ],
    }));
    await put('src/infra/store.ts', 'export function read(){ return "ok" }');
    await put('src/domain/use.ts', 'export function use(){ return "clean" }');
    const base = commit('consumer base');

    const full = cli('check', '--all', '--format', 'json');
    assert.equal(full.status, 0);
    assert.equal(reportFrom(full).analysisStatus, 'complete');
    assert.equal(reportFrom(full).mode, 'all');
    const direct = await exported.checkSolid({ repoRoot: fixtureRoot, scanAll: true });
    assert.equal(direct.analysisStatus, 'complete');

    await put('src/domain/use.ts', 'import { read } from "../infra/store.js"; export function use(){ return read() }');
    const worktreeJson = path.join(fixtureRoot, 'worktree.json');
    const worktree = cli('check', '--format', 'json', '--json-out', worktreeJson);
    assert.equal(worktree.status, 1);
    assert.deepEqual(reportFrom(worktree).findings.map(item => item.ruleId), ['SOLID-D02']);
    await fs.rm(worktreeJson);
    assert.equal(reportFrom(worktree).mode, 'diff');
    assert.ok(reportFrom(worktree).changedFiles.includes('src/domain/use.ts'));

    const breach = commit('add layer breach');
    const breachBase = base;
    const filteredJson = path.join(fixtureRoot, 'filtered.json');
    const sarifFile = path.join(fixtureRoot, 'report.sarif');
    const ordinary = cli('check', '--diff', `${breachBase}..${breach}`, '--fail-on', 'error', '--tier', 'signal',
      '--format', 'json', '--json-out', filteredJson, '--sarif-out', sarifFile);
    assert.equal(ordinary.status, 1, 'filtered view must retain the D02 threshold');
    const completeJson = JSON.parse(await fs.readFile(filteredJson, 'utf8'));
    const sarif = JSON.parse(await fs.readFile(sarifFile, 'utf8'));
    assert.ok(completeJson.findings.some((finding) => finding.ruleId === 'SOLID-D02'));
    assert.equal(sarif.runs[0].tool.driver.version, manifest.version);
    assert.ok(sarif.runs[0].results.some((finding) => finding.ruleId === 'SOLID-D02'));
    assert.equal(completeJson.prepareContext, undefined, 'ordinary JSON must not include source-bearing context');
    assert.equal(completeJson.reviewPolicy, undefined);
    await fs.rm(filteredJson);
    await fs.rm(sarifFile);

    const prepared = cli('prepare', '--diff', `${breachBase}..${breach}`, '--fail-on', 'error');
    assert.equal(prepared.status, 0, 'prepare returns success for a complete threshold breach');
    const sourceBundle = reportFrom(prepared);
    assert.ok(sourceBundle.prepareContext.changedContext['src/domain/use.ts'].sourceLines.length > 0);
    assert.equal(sourceBundle.shouldFail, true);

    await put('README.md', 'documentation only');
    const docsCommit = commit('docs-only change');
    const docsBase = git('rev-parse', `${docsCommit}^`);
    const docs = cli('check', '--diff', `${docsBase}..${docsCommit}`, '--fail-on', 'error', '--format', 'json');
    assert.equal(docs.status, 0, `${docs.stderr}\n${docs.stdout}`);
    assert.equal(reportFrom(docs).findings.length, 0);
    assert.equal(reportFrom(docs).analysisStatus, 'complete');

    await put('src/domain/ordinary.ts', 'export function double(value: number) { return value * 2; }');
    const ordinaryCommit = commit('change ordinary production code');
    const ordinaryDiff = `${docsCommit}..${ordinaryCommit}`;
    const ordinaryCheck = cli('check', '--diff', ordinaryDiff, '--format', 'json');
    assert.equal(ordinaryCheck.status, 0);
    assert.deepEqual(reportFrom(ordinaryCheck).findings, []);
    const ordinaryPrepared = cli('prepare', '--diff', ordinaryDiff);
    assert.equal(ordinaryPrepared.status, 0);
    const ordinaryBundle = reportFrom(ordinaryPrepared);
    assert.equal(ordinaryBundle.prepareContext.changedProductionCodeCount, 1);
    assert.equal(ordinaryBundle.prepareContext.recommendedReviewMode, 'single-pass');
    assert.ok(ordinaryBundle.prepareContext.changedContext['src/domain/ordinary.ts'].sourceLines.length > 0);

    await put('src/domain/total.ts', [
      'let total = 0;',
      'export async function collect(n: number, wait: Promise<void>) {',
      '  total = n;',
      '  await wait;',
      '  return total;',
      '}',
    ].join('\n'));
    const riskCommit = commit('change concurrent collection');
    const risk = cli('prepare', '--diff', ordinaryCommit + '..' + riskCommit);
    assert.equal(risk.status, 0);
    const preparation = reportFrom(risk);
    assert.deepEqual(preparation.findings, []);
    const workflow = path.join(installedPackageRoot, 'skills/solid-pr-review/scripts/workflow.mjs');
    for (const pin of [[], ['--checker', 'invalid']]) {
      const rejected = run(process.execPath, [workflow, '--target', fixtureRoot, '--all', ...pin], {
        cwd: fixtureRoot, env: fixtureEnv, allowed: [2],
      });
      assert.match(rejected.stderr, /checker|pin|commit/i, 'Installed workflow must require a trusted checker pin');
    }
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-installed-report-'));
    try {
      const bundle = path.join(work, 'change.json');
      const step = (...args) => JSON.parse(run(process.execPath, [workflow, ...args], {
        cwd: work, env: { ...fixtureEnv, SOLID_REVIEW_DIR: work, TMPDIR: work, TMP: work, TEMP: work },
      }).stdout);
      await fs.writeFile(bundle, risk.stdout);
      const started = step('--bundle', bundle, '--checker', 'a'.repeat(40));
      assert.equal(started.stage, 'review');
      const folder = started.directory;
      const json = name => JSON.parse(readFileSync(path.join(folder, name), 'utf8'));
      const review = json('review.json');
      const [group] = review.groups;
      group.reviewer = 'concurrency-reviewer';
      group.filesRead = [...group.files];
      for (const item of group.items) {
        item.status = 'n/a';
        item.reason = 'Single function with no variation, dependency construction or client contract.';
      }
      const file = 'src/domain/total.ts';
      Object.assign(group.items.find(item => item.id === 'SOLID-D06'), {
        status: 'fail', reason: 'Shared value survives a yield.',
        candidates: [{
          citations: preparation.prepareContext.changedContext[file].sourceLines.slice(0, 5).map(row => ({ file, ...row })),
          harm: 'Overlapping calls can return another caller’s total.',
          correction: 'Keep the argument local across the wait.',
        }],
      });
      await fs.writeFile(path.join(folder, 'review.json'), JSON.stringify(review));
      assert.equal(step('--resume', folder).stage, 'verify');
      const verification = json('verify.json');
      Object.assign(verification.decisions[0], {
        verifier: 'concurrency-verifier',
        observed: 'collect() writes module-level total before awaiting wait, then returns total.',
        verdict: 'verified',
        note: 'A writes 1 then suspends. B writes 2 before A resumes and reads 2.',
      });
      await fs.writeFile(path.join(folder, 'verify.json'), JSON.stringify(verification));
      assert.equal(step('--resume', folder).stage, 'complete');
      const output = json('result/findings.json');
      assert.deepEqual(output.findings.map(item => item.ruleId), ['SOLID-D06']);
      assert.equal(output.mechanical.checks.length, 5);
      assert.equal(output.mechanical.exitCode, 0);
      assert.equal(output.summary.assessments, 12);
      const gate = cli('gate', '--review', path.join(folder, 'result/findings.json'));
      assert.equal(gate.status, 1, gate.stderr);
      assert.deepEqual(reportFrom(gate).reasons, ['verified-violations']);
      assert.match(readFileSync(path.join(folder, 'result/report.md'), 'utf8'), /SOLID-D06/);
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }

    await put('src/broken.ts', 'export function broken( {');
    commit('add malformed TypeScript');
    const partialJson = path.join(fixtureRoot, 'partial.json');
    const partial = cli('check', '--all', '--fail-on', 'error', '--format', 'json', '--json-out', partialJson);
    assert.equal(partial.status, 2);
    const partialReport = JSON.parse(await fs.readFile(partialJson, 'utf8'));
    assert.equal(partialReport.analysisStatus, 'incomplete');
    assert.equal(partialReport.exitCode, 2);
    assert.ok(partialReport.coverage.omissions.some((item) => item.file === 'src/broken.ts'));
  });
} finally {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}
