import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACTION_YML = path.join(REPO_ROOT, 'action.yml');

function extractRunBlock(text, stepId) {
  const lines = text.split(/\r?\n/);
  const idIndex = lines.findIndex((line) => line.trim() === `id: ${stepId}`);
  assert.notEqual(idIndex, -1, `action.yml has no step id ${stepId}`);
  const runIndex = lines.findIndex((line, index) => index > idIndex && /^\s+run: \|\s*$/.test(line));
  assert.notEqual(runIndex, -1, `step ${stepId} has no literal run block`);
  const indent = lines[runIndex].match(/^\s*/)[0].length + 2;
  const body = [];
  for (let index = runIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() && line.match(/^\s*/)[0].length < indent) break;
    body.push(line.slice(Math.min(indent, line.match(/^\s*/)[0].length)));
  }
  return body.join('\n');
}

const actionStep = extractRunBlock(await fs.readFile(ACTION_YML, 'utf8'), 'run');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function createRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-action-event-'));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'action-test@example.invalid');
  git(dir, 'config', 'user.name', 'Action Event Test');
  await fs.writeFile(path.join(dir, 'base.ts'), 'export const value = 1;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'base');
  const before = git(dir, 'rev-parse', 'HEAD');
  await fs.writeFile(path.join(dir, 'base.ts'), 'export const value = 2;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'update');
  const after = git(dir, 'rev-parse', 'HEAD');
  return { dir, before, after };
}

async function runActionStep(repoDir, overrides = {}) {
  const runnerTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-action-runner-'));
  const outputsFile = path.join(runnerTemp, 'outputs');
  const summaryFile = path.join(runnerTemp, 'summary');
  const env = {
    ...process.env,
    ACTION_PATH: REPO_ROOT,
    INPUT_TARGET: '.',
    INPUT_DIFF: '',
    INPUT_ALL: 'false',
    INPUT_CONFIG: '',
    INPUT_FAIL_ON: '',
    INPUT_SARIF_FILE: path.join(runnerTemp, 'report.sarif'),
    INPUT_LLM_REVIEW: 'false',
    INPUT_LLM_PROVIDER: 'auto',
    INPUT_LLM_MODEL: '',
    SOLID_LLM_API_KEY: '',
    SOLID_LLM_BASE_URL: '',
    SOLID_LLM_ALLOW_MISSING_KEY: 'false',
    PR_BASE_SHA: '',
    PR_HEAD_SHA: '',
    PUSH_BEFORE_SHA: '',
    PUSH_AFTER_SHA: '',
    EVENT_NAME: 'push',
    RUNNER_TEMP: runnerTemp,
    GITHUB_OUTPUT: outputsFile,
    GITHUB_STEP_SUMMARY: summaryFile,
    ...overrides,
  };
  const result = await new Promise((resolve, reject) => {
    const child = spawn('bash', ['-e', '-c', actionStep], { cwd: repoDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  const outputText = await fs.readFile(outputsFile, 'utf8').catch(() => '');
  const outputs = Object.fromEntries(outputText.trim().split('\n').filter(Boolean).map((line) => {
    const separator = line.indexOf('=');
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
  const prepared = outputs.signals_file ? JSON.parse(await fs.readFile(outputs.signals_file, 'utf8')) : null;
  const report = outputs.json_file ? JSON.parse(await fs.readFile(outputs.json_file, 'utf8').catch(() => 'null')) : null;
  await fs.rm(runnerTemp, { recursive: true, force: true });
  return { ...result, outputs, report, prepared };
}

test('composite step compares normal push before..after and reports exit 0', async () => {
  const repo = await createRepo();
  try {
    const run = await runActionStep(repo.dir, {
      EVENT_NAME: 'push',
      PUSH_BEFORE_SHA: repo.before,
      PUSH_AFTER_SHA: repo.after,
    });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.outputs.exit_code, '0');
    assert.equal(run.outputs.analysis_status, 'complete');
    const report = run.report;
    assert.deepEqual(report.changedFiles, ['base.ts']);
    assert.equal(report.diff.baseCommit, repo.before);
    assert.equal(report.diff.headCommit, repo.after);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('initial push without a prior SHA and manual event without explicit scope return exit 2', async () => {
  const repo = await createRepo();
  try {
    for (const env of [
      { EVENT_NAME: 'push', PUSH_BEFORE_SHA: '0'.repeat(40), PUSH_AFTER_SHA: repo.after },
      { EVENT_NAME: 'workflow_dispatch' },
    ]) {
      const run = await runActionStep(repo.dir, env);
      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.outputs.exit_code, '2');
      assert.match(run.stdout, /No comparison range is available/);
    }
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('pull request uses supplied base and head SHAs', async () => {
  const repo = await createRepo();
  try {
    const run = await runActionStep(repo.dir, {
      EVENT_NAME: 'pull_request',
      PR_BASE_SHA: repo.before,
      PR_HEAD_SHA: repo.after,
    });
    assert.equal(run.code, 0, run.stderr);
    const report = run.report;
    assert.equal(report.diff.baseCommit, repo.before);
    assert.equal(report.diff.headCommit, repo.after);
    assert.deepEqual(report.changedFiles, ['base.ts']);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('pull request with an unavailable comparison ref returns an analysis error', async () => {
  const repo = await createRepo();
  try {
    const run = await runActionStep(repo.dir, {
      EVENT_NAME: 'pull_request',
      PR_BASE_SHA: 'f'.repeat(40),
      PR_HEAD_SHA: repo.after,
    });
    assert.equal(run.code, 0);
    assert.equal(run.outputs.exit_code, '2');
    assert.equal(run.outputs.analysis_status, undefined);
    assert.match(run.stderr, /could not be resolved|not available/i);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('all mode scans while conflicting all and diff emits exit 2', async () => {
  const repo = await createRepo();
  try {
    const all = await runActionStep(repo.dir, { INPUT_ALL: 'true' });
    assert.equal(all.code, 0, all.stderr);
    const allReport = all.report;
    assert.equal(allReport.mode, 'all');
    assert.ok(allReport.changedFiles.includes('base.ts'));

    const conflict = await runActionStep(repo.dir, { INPUT_ALL: 'true', INPUT_DIFF: `${repo.before}..${repo.after}` });
    assert.equal(conflict.code, 0);
    assert.equal(conflict.outputs.exit_code, '2');
    assert.match(conflict.stdout, /Choose either all or a diff range/);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('threshold failure preserves report outputs and exit 1', async () => {
  const repo = await createRepo();
  try {
    await fs.writeFile(path.join(repo.dir, 'a.ts'), "import { b } from './b.js';\nexport const a = () => b();\n");
    await fs.writeFile(path.join(repo.dir, 'b.ts'), "import { a } from './a.js';\nexport const b = () => a();\n");
    git(repo.dir, 'add', '.');
    git(repo.dir, 'commit', '-m', 'introduce cycle');
    const head = git(repo.dir, 'rev-parse', 'HEAD');
    const run = await runActionStep(repo.dir, {
      EVENT_NAME: 'push', PUSH_BEFORE_SHA: repo.after, PUSH_AFTER_SHA: head, INPUT_FAIL_ON: 'error',
    });
    assert.equal(run.code, 0);
    assert.equal(run.outputs.exit_code, '1');
    assert.equal(run.outputs.should_fail, 'true');
    assert.ok(run.outputs.json_file);
    assert.ok(run.report.summary.laws > 0);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('bad config reports exit 2 without claiming analysis outputs', async () => {
  const repo = await createRepo();
  try {
    const badConfig = path.join(repo.dir, 'bad.json');
    await fs.writeFile(badConfig, '{ invalid json');
    const run = await runActionStep(repo.dir, {
      EVENT_NAME: 'push', PUSH_BEFORE_SHA: repo.before, PUSH_AFTER_SHA: repo.after,
      INPUT_CONFIG: badConfig,
    });
    assert.equal(run.code, 0);
    assert.equal(run.outputs.exit_code, '2');
    assert.equal(run.outputs.analysis_status, undefined);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('clean opt-in review skips provider calls and reports explicit skip status', async () => {
  const repo = await createRepo();
  try {
    const run = await runActionStep(repo.dir, {
      EVENT_NAME: 'push', PUSH_BEFORE_SHA: repo.before, PUSH_AFTER_SHA: repo.after,
      INPUT_LLM_REVIEW: 'true', SOLID_LLM_ALLOW_MISSING_KEY: 'true',
    });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.outputs.review_status, 'skip-clean');
    assert.equal(run.outputs.recommended_review_mode, 'skip-clean');
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('unsupported, mixed and supported changes agree across the Action, check, preparation and review', async () => {
  const repo = await createRepo();
  try {
    const retired = ['cs', 'go', 'java', 'kt', 'php', 'py', 'rb', 'rs', 'swift'].map(extension => 'other.' + extension);
    for (const name of retired) await fs.writeFile(path.join(repo.dir, name), 'sample\n');
    git(repo.dir, 'add', '.');
    git(repo.dir, 'commit', '-m', 'unsupported sources');
    const head = git(repo.dir, 'rev-parse', 'HEAD');
    for (const [from, to, unsupported, expected] of [
      [repo.before, repo.after, [], 'complete'],
      [repo.after, head, retired, 'unsupported'],
      [repo.before, head, retired, 'complete'],
    ]) {
      const run = await runActionStep(repo.dir, {
        EVENT_NAME: 'pull_request', PR_BASE_SHA: from, PR_HEAD_SHA: to,
        INPUT_FAIL_ON: 'error', INPUT_LLM_REVIEW: 'true', INPUT_LLM_PROVIDER: 'unavailable',
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.outputs.analysis_status, expected, run.stderr);
      assert.equal(run.outputs.exit_code, expected === 'unsupported' ? '2' : '0');
      assert.equal(run.outputs.review_status, expected === 'unsupported' ? 'skip-unsupported' : 'skip-clean');
      assert.equal(run.outputs.semantic_additions, '0');
      assert.equal(run.outputs.total_active, '0');
      assert.deepEqual(run.report.coverage.unsupportedCodeFiles.sort(), unsupported);
      assert.deepEqual(run.prepared.prepareContext.unsupportedCodeFiles.sort(), unsupported);
      assert.equal(run.prepared.prepareContext.recommendedReviewMode, run.outputs.review_status);
      assert.ok(Object.keys(run.prepared.prepareContext.changedContext).every(file => file.endsWith('.ts')));
    }
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});
