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
    INPUT_PREPARE: 'false',
    INPUT_SARIF_FILE: path.join(runnerTemp, 'report.sarif'),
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
  const summary = outputs.markdown_file ? await fs.readFile(summaryFile, 'utf8') : null;
  const markdown = outputs.markdown_file ? await fs.readFile(outputs.markdown_file, 'utf8') : null;
  const report = outputs.json_file ? JSON.parse(await fs.readFile(outputs.json_file, 'utf8').catch(() => 'null')) : null;
  const preparation = outputs.prepare_file ? JSON.parse(await fs.readFile(outputs.prepare_file, 'utf8')) : null;
  const prepareFile = outputs.prepare_file ?? '';
  const sarif = report ? await fs.readFile(env.INPUT_SARIF_FILE, 'utf8') : null;
  if (env.INPUT_PREPARE !== 'true') {
    for (const entry of await fs.readdir(runnerTemp, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const files = await fs.readdir(path.join(runnerTemp, entry.name));
        assert.ok(!files.includes('preparation.json'));
      }
    }
  }
  await fs.rm(runnerTemp, { recursive: true, force: true });
  return { ...result, outputs, report, summary, markdown, sarif, preparation, prepareFile, runnerTemp };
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
    assert.equal(run.outputs.prepare_file, undefined);
    const report = run.report;
    assert.deepEqual(report.changedFiles, ['base.ts']);
    assert.equal(report.diff.baseCommit, repo.before);
    assert.equal(report.diff.headCommit, repo.after);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('preparation opt-in keeps private source excerpts out of the three mechanical reports', async () => {
  const repo = await createRepo();
  try {
    await fs.writeFile(path.join(repo.dir, 'base.ts'), 'export const value = 2; // private handoff marker\n');
    git(repo.dir, 'add', '.');
    git(repo.dir, 'commit', '--amend', '--no-edit');
    const head = git(repo.dir, 'rev-parse', 'HEAD');
    const run = await runActionStep(repo.dir, {
      EVENT_NAME: 'push', PUSH_BEFORE_SHA: repo.before, PUSH_AFTER_SHA: head, INPUT_PREPARE: 'true',
    });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.outputs.exit_code, '0');
    assert.ok(run.prepareFile.startsWith(`${run.runnerTemp}/solid-principles-check-`));
    assert.equal(path.basename(run.prepareFile), 'preparation.json');
    assert.equal(run.preparation.reportType, 'preparation');
    assert.match(JSON.stringify(run.preparation), /private handoff marker/);
    for (const publicText of [run.stdout, run.stderr, JSON.stringify(run.report), run.summary, run.markdown, run.sarif]) {
      assert.doesNotMatch(publicText ?? '', /private handoff marker/);
    }
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('preparation bundle preserves breach and incomplete exit codes', async () => {
  const repo = await createRepo();
  try {
    await fs.writeFile(path.join(repo.dir, 'a.ts'), "import { b } from './b.js';\nexport const a = () => b();\n");
    await fs.writeFile(path.join(repo.dir, 'b.ts'), "import { a } from './a.js';\nexport const b = () => a();\n");
    git(repo.dir, 'add', '.');
    git(repo.dir, 'commit', '-m', 'introduce cycle');
    const breachHead = git(repo.dir, 'rev-parse', 'HEAD');
    const breach = await runActionStep(repo.dir, {
      EVENT_NAME: 'push', PUSH_BEFORE_SHA: repo.after, PUSH_AFTER_SHA: breachHead,
      INPUT_FAIL_ON: 'error', INPUT_PREPARE: 'true',
    });
    assert.equal(breach.outputs.exit_code, '1');
    assert.equal(breach.summary, breach.markdown);
    assert.match(breach.summary, /SOLID-D01/);
    assert.ok(breach.preparation);
    assert.equal(breach.preparation.exitCode, 1);

    await fs.writeFile(path.join(repo.dir, 'broken.ts'), "import { missing } from './not-present.js';\nexport const value = missing;\n");
    git(repo.dir, 'add', '.');
    git(repo.dir, 'commit', '-m', 'add incomplete source');
    const incompleteHead = git(repo.dir, 'rev-parse', 'HEAD');
    const incomplete = await runActionStep(repo.dir, {
      EVENT_NAME: 'push', PUSH_BEFORE_SHA: breachHead, PUSH_AFTER_SHA: incompleteHead, INPUT_PREPARE: 'true',
    });
    assert.equal(incomplete.outputs.exit_code, '2');
    assert.equal(incomplete.outputs.analysis_status, 'incomplete');
    assert.equal(incomplete.preparation.analysisStatus, 'incomplete');
    assert.equal(incomplete.preparation.exitCode, 2);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('a partial preparation write cannot publish a bundle path or log private data', async t => {
  const repo = await createRepo();
  t.after(() => fs.rm(repo.dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(repo.dir, 'bin'));
  await fs.writeFile(path.join(repo.dir, 'bin', 'solid-principles-check.mjs'), `
    import fs from 'node:fs';
    const index = process.argv.indexOf('--prepare-out');
    if (index < 0) throw new Error('Missing preparation argument');
    fs.writeFileSync(process.argv[index + 1], '{"private handoff marker":');
    process.exitCode = 2;
  `);
  const run = await runActionStep(repo.dir, {
    ACTION_PATH: repo.dir, INPUT_ALL: 'true', INPUT_PREPARE: 'true',
  });
  assert.equal(run.code, 0);
  assert.equal(run.outputs.exit_code, '2');
  assert.equal(run.outputs.prepare_file, undefined);
  assert.match(run.stdout, /Invalid preparation bundle/);
  assert.doesNotMatch(run.stdout + run.stderr, /private handoff marker/);
});

test('malformed prepare input returns exit 2 without generating a bundle', async () => {
  const repo = await createRepo();
  try {
    const run = await runActionStep(repo.dir, {
      EVENT_NAME: 'push', PUSH_BEFORE_SHA: repo.before, PUSH_AFTER_SHA: repo.after, INPUT_PREPARE: 'yes',
    });
    assert.equal(run.outputs.exit_code, '2');
    assert.equal(run.outputs.prepare_file, undefined);
    assert.match(run.stdout, /prepare must be either true or false/);
    assert.equal(run.report, null);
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
    assert.match(run.summary, /SOLID-D01/);
    assert.equal(run.summary, run.markdown);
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

test('unsupported, mixed and supported changes are reported without creating preparation bundles', async () => {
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
        INPUT_FAIL_ON: 'error',
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.outputs.analysis_status, expected, run.stderr);
      assert.equal(run.outputs.exit_code, expected === 'unsupported' ? '2' : '0');
      assert.deepEqual(run.report.coverage.unsupportedCodeFiles.sort(), unsupported);
      assert.equal(run.report.prepareContext, undefined);
      assert.equal(run.outputs.signals_file, undefined);
    }
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('manual explicit range requires both refs to be present in shallow history', async () => {
  const repo = await createRepo();
  try {
    const run = await runActionStep(repo.dir, { EVENT_NAME: 'workflow_dispatch', INPUT_DIFF: `${'f'.repeat(40)}..${repo.after}` });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.outputs.exit_code, '2');
    assert.match(run.stderr, /could not be resolved|not available/i);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('Action has no native review inputs, environment or command routing', async () => {
  const action = await fs.readFile(ACTION_YML, 'utf8');
  assert.doesNotMatch(action, /llm-review|llm-provider|llm-model|llm-api-key|llm-base-url|SOLID_LLM|review_status|semantic_additions|signals_file|SUBCMD=.*review/i);
  assert.match(action, /ARGS=\(check --target/);
});

test('composite step passes compiler inputs with spaces to the committed snapshot resolver', async () => {
  const repo = await createRepo();
  try {
    await fs.writeFile(path.join(repo.dir, 'tsconfig.json'), '{"extends":"@scope/options/tsconfig.json"}\n');
    git(repo.dir, 'add', 'tsconfig.json');
    git(repo.dir, 'commit', '-m', 'add inherited compiler preset');
    const base = git(repo.dir, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(repo.dir, 'base.ts'), 'export const value = 3;\n');
    git(repo.dir, 'add', 'base.ts');
    git(repo.dir, 'commit', '-m', 'change source under inherited preset');
    const head = git(repo.dir, 'rev-parse', 'HEAD');
    const event = {
      EVENT_NAME: 'push',
      PUSH_BEFORE_SHA: base,
      PUSH_AFTER_SHA: head,
    };

    const missing = await runActionStep(repo.dir, event);
    assert.equal(missing.code, 0, missing.stderr);
    assert.equal(missing.outputs.analysis_status, 'incomplete');
    assert.ok(missing.report.coverage.omissions.some(item =>
      item.side === 'head' && item.required && item.reason === 'invalid-compiler-config' && item.code === 6053,
    ));

    const compilerInputsPath = path.join(repo.dir, 'compiler inputs with spaces.json');
    const presetConfig = '{\n  // PRESET_ONLY_SENTINEL\n  "compilerOptions": { "module": "ESNext", "moduleResolution": "Bundler", },\n}\n';
    await fs.writeFile(compilerInputsPath, JSON.stringify({
      schemaVersion: 1,
      snapshots: Object.fromEntries([base, head].map(commitSha => [commitSha, {
        'node_modules/@scope/options/package.json': '{"name":"@scope/options"}',
        'node_modules/@scope/options/tsconfig.json': presetConfig,
      }])),
    }));

    const supplied = await runActionStep(repo.dir, { ...event, INPUT_COMPILER_INPUTS: compilerInputsPath });
    assert.equal(supplied.code, 0, supplied.stderr);
    assert.equal(supplied.outputs.analysis_status, 'complete');
    assert.match(supplied.report.coverage.head.compilerInputs.sha256, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(supplied.report).includes('PRESET_ONLY_SENTINEL'), false);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});

test('malformed all input returns exit 2 without running analysis', async () => {
  const repo = await createRepo();
  try {
    const run = await runActionStep(repo.dir, {
      EVENT_NAME: 'push', PUSH_BEFORE_SHA: repo.before, PUSH_AFTER_SHA: repo.after, INPUT_ALL: 'yes',
    });
    assert.equal(run.outputs.exit_code, '2');
    assert.equal(run.report, null);
    assert.match(run.stdout, /all must be either true or false/);
  } finally {
    await fs.rm(repo.dir, { recursive: true, force: true });
  }
});
