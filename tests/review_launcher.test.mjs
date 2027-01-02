import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const workflow = fileURLToPath(new URL('../skills/solid-pr-review/scripts/workflow.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../bin/solid-principles-check.mjs', import.meta.url));
const checker = 'a'.repeat(40);
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const write = async (file, value) => fs.writeFile(file, JSON.stringify(value));

async function fixture(run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-launcher-test-'));
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const env = { ...process.env, SOLID_REVIEW_DIR: root, TMPDIR: root, TMP: root, TEMP: root };
  delete env.SOLID_CHECKER_SHA;
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args,
  ], { cwd: project, env, encoding: 'utf8' }).trim();
  const put = async (file, source) => {
    const target = path.join(project, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, source);
  };
  const invoke = (...args) => {
    const result = spawnSync(process.execPath, [workflow, ...args], { cwd: project, env, encoding: 'utf8' });
    if (result.error) throw result.error;
    return result;
  };
  const stage = (...args) => {
    const result = invoke(...args);
    assert.ok(result.stdout, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.ok(output.directory, result.stdout);
    assert.equal(result.status, output.analysisStatus === 'complete' ? 0 : 2, result.stderr || result.stdout);
    return { ...output, status: result.status };
  };
  try {
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    await run({ project, git, put, invoke, stage });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function completeReview(review) {
  for (const group of review.groups) {
    group.reviewer = 'reviewer';
    group.filesRead = [...group.files];
    for (const item of group.items) {
      item.status = 'pass';
      item.reason = 'Reviewed the supplied source and contracts.';
    }
  }
}

const source = 'export function quote(amount: number) {\n  const gateway = new Gateway();\n  return gateway.quote(amount);\n}\n';

function gate(project, findings, expectedExit, ...args) {
  const result = spawnSync(process.execPath, [cli, 'gate', '--review', findings, ...args], { cwd: project, encoding: 'utf8' });
  assert.equal(result.status, expectedExit, result.stderr + result.stdout);
  const output = JSON.parse(result.stdout);
  assert.equal(output.exitCode, expectedExit);
  assert.equal(output.ready, expectedExit === 0);
  return output;
}

test('gate requires a complete, unchanged review of the current branch and effective base', async () => {
  await fixture(async ({ project, git, put, stage }) => {
    git('switch', '-qc', 'feature');
    await put('entry.js', 'export const version = 1;\n');
    await put('solid.config.json', '{"ignore":["generated/**"]}');
    await put('generated/version.js', 'export const build = 2;\n');
    git('add', '.');
    git('commit', '-qm', 'change');
    const started = stage('--branch', '--checker', checker);
    const findings = path.join(started.directory, 'result/findings.json');
    gate(project, findings, 2);
    await assert.rejects(fs.access(path.dirname(findings)), { code: 'ENOENT' });
    const review = await read(started.record);
    completeReview(review);
    await write(started.record, review);
    const complete = stage('--resume', started.directory);
    assert.equal(complete.stage, 'complete');
    assert.ok((await read(findings)).omissions.some(o => o.reason === 'ignored-by-policy'));
    assert.equal(complete.historyMode, 'checkout');
    assert.equal(complete.readiness, 'not-checked');
    const result = gate(project, findings, 0);
    assert.equal(result.previousReportSupplied, false);
    gate(project, findings, 2, '--expected-previous-hash', 'none');
    assert.equal(result.revisionIssue, null);
    assert.equal(result.effectiveBase, git('rev-parse', 'main'));
    const md = await fs.readFile(complete.report, 'utf8');
    assert.match(md, /No earlier report supplied/);
    assert.doesNotMatch(md, /reviewed with limits/);
    assert.match(md, /0 limiting/);
    assert.equal(result.reviewedHead, git('rev-parse', 'HEAD'));
    assert.deepEqual(result.reasons, []);
    const base = git('rev-parse', 'main');
    gate(project, findings, 0, '--expected-base', base, '--expected-head', result.reviewedHead);
    git('branch', '-f', 'main', 'HEAD');
    assert.equal(gate(project, findings, 1).revisionIssue, 'base-changed');
    git('branch', '-f', 'main', base);
    await put('entry.js', 'export const version = 2;\n');
    git('commit', '-qam', 'update after review');
    assert.deepEqual(gate(project, findings, 1).reasons, ['stale-or-out-of-scope']);
    assert.equal((await read(findings)).diff.headCommit, result.reviewedHead);
  });
});

test('gate blocks an unclear assessment and rejects a rewritten result', async () => {
  await fixture(async ({ project, git, put, stage }) => {
    await put('price.ts', source);
    git('add', '.');
    git('commit', '-qm', 'change');
    const started = stage('--diff', 'HEAD^..HEAD', '--checker', checker);
    const review = await read(started.record);
    completeReview(review);
    Object.assign(review.groups[0].items[0], { status: 'unclear', question: 'Which caller owns this policy?' });
    await write(started.record, review);
    const { findings } = stage('--resume', started.directory);
    assert.deepEqual(gate(project, findings, 1).reasons, ['unclear']);
    const report = await read(findings);
    report.summary.unclear = 0;
    await write(findings, report);
    gate(project, findings, 2);
  });
});

test('a clean JavaScript assessment cannot clear an unreviewed language in the same diff', async () => {
  await fixture(async ({ project, git, put, stage }) => {
    await put('client.js', 'export const version = 1;\n');
    await put('worker.py', 'def run():\n    return 1\n');
    git('add', '.');
    git('commit', '-qm', 'client and worker');
    const started = stage('--diff', 'HEAD^...HEAD', '--checker', checker);
    const review = await read(started.record);
    completeReview(review);
    await write(started.record, review);
    const { findings } = stage('--resume', started.directory);
    const result = gate(project, findings, 1);
    assert.equal(result.coverageComplete, false);
    assert.deepEqual(result.reasons, ['incomplete-coverage']);
  });
});

test('clean working tree completes and a mechanically clean working change reaches review', async () => {
  await fixture(async ({ project, put, stage }) => {
    const target = ['--target', project, '--checker', checker];
    const clean = stage(...target);
    assert.equal(clean.stage, 'complete');
    assert.equal(clean.exitCode, 0);
    assert.deepEqual(clean.warnings, ['no-worktree-source-selected']);
    assert.equal(gate(project, clean.findings, 1).revisionIssue, 'non-branch-review');
    await put('price.ts', source);
    const started = stage(...target);
    assert.equal(started.stage, 'review');
    const bundle = await read(path.join(started.directory, 'bundle.json'));
    assert.deepEqual(bundle.findings, []);
    const imported = stage('--bundle', path.join(started.directory, 'bundle.json'), '--checker', checker);
    assert.equal(imported.stage, 'review');
    assert.notEqual(imported.directory, started.directory);
    const file = path.join(started.directory, 'review.json');
    const review = await read(file);
    assert.ok(review.groups.some(group => group.files.includes('price.ts')));
    completeReview(review);
    await write(file, review);
    const completed = stage('--resume', started.directory);
    assert.equal(completed.stage, 'complete');
    const result = await read(path.join(started.directory, 'result/findings.json'));
    assert.deepEqual(result.findings, []);
    assert.equal(result.summary.assessments, 12);
  });
});

test('branch review survives interruption and requires an independent verifier', async () => {
  await fixture(async ({ project, git, put, invoke, stage }) => {
    const base = git('rev-parse', 'HEAD');
    await put('price.ts', source);
    git('add', '.');
    git('commit', '-qm', 'change');
    const started = stage('--target', project, '--diff', base + '..HEAD', '--checker', checker);
    assert.equal(started.stage, 'review');
    const reviewFile = path.join(started.directory, 'review.json');
    const review = await read(reviewFile);
    assert.equal(stage('--resume', started.directory).stage, 'review');
    assert.equal(invoke('--resume', started.directory, '--branch').status, 2);
    completeReview(review);
    const item = review.groups[0].items.find(entry => entry.id === 'SOLID-D03');
    Object.assign(item, {
      status: 'fail', reason: 'Construction couples the quote to a concrete gateway.',
      candidates: [{
        citations: [{ file: 'price.ts', line: 2, text: '  const gateway = new Gateway();' }],
        harm: 'The quote cannot substitute a gateway in tests.',
        correction: 'Pass the gateway as a dependency.',
      }],
    });
    await write(reviewFile, review);
    const queued = stage('--resume', started.directory);
    assert.equal(queued.stage, 'verify');
    assert.ok(queued.missingFields.includes('decisions[0].verdict'));
    assert.deepEqual(stage('--resume', started.directory), queued);
    const verifyFile = path.join(started.directory, 'verify.json');
    const verification = await read(verifyFile);
    assert.equal(verification.decisions.length, 1);
    verification.decisions[0].verifier = 'independent';
    await write(verifyFile, verification);
    assert.equal(stage('--resume', started.directory).stage, 'verify');
    Object.assign(verification.decisions[0], {
      verifier: 'reviewer', observed: 'quote() creates new Gateway() on line 2.', verdict: 'verified', note: 'Construction prevents substitution.',
    });
    await write(verifyFile, verification);
    assert.equal(invoke('--resume', started.directory).status, 2, 'Reviewer cannot verify their own finding');
    verification.decisions[0].verifier = 'independent';
    await write(verifyFile, verification);
    const reason = review.groups[0].items[0].reason;
    review.groups[0].items[0].reason += ' Changed after queuing.';
    await write(reviewFile, review);
    assert.equal(invoke('--resume', started.directory).status, 2, 'Stale verification must be rejected');
    review.groups[0].items[0].reason = reason;
    await write(reviewFile, review);
    const complete = stage('--resume', started.directory);
    assert.equal(complete.stage, 'complete');
    assert.deepEqual(stage('--resume', started.directory), complete);
    const result = await read(path.join(started.directory, 'result/findings.json'));
    assert.deepEqual(result.findings.map(finding => finding.ruleId), ['SOLID-D03']);
    assert.equal(result.summary.verified, 1);
    assert.deepEqual(gate(project, complete.findings, 1).reasons, ['verified-violations']);
    await write(complete.findings, {});
    assert.match(invoke('--resume', started.directory).stderr, /Completed review changed/);
    assert.match(await fs.readFile(path.join(started.directory, 'result/report.md'), 'utf8'), /SOLID-D03/);
  });
});

test('required coverage gaps retain exit two through a completed review', async () => {
  await fixture(async ({ project, put, stage }) => {
    await put('entry.ts', "import './gone.js';\nexport const ping = () => true;\n");
    const started = stage('--target', project, '--checker', checker);
    const bundle = await read(path.join(started.directory, 'bundle.json'));
    assert.equal(bundle.exitCode, 2);
    if (started.stage === 'review') {
      const file = path.join(started.directory, 'review.json');
      const review = await read(file);
      completeReview(review);
      await write(file, review);
      const completed = stage('--resume', started.directory);
      assert.equal(completed.stage, 'complete');
      assert.equal(completed.exitCode, 2);
    } else {
      assert.equal(started.stage, 'complete');
      assert.equal(started.exitCode, 2);
    }
    const result = await read(path.join(started.directory, 'result/findings.json'));
    assert.ok(result.omissions.some(item => item.required));
  });
});

test('branch uses the default base even when the feature is already pushed, then rechecks a correction', async () => {
  await fixture(async ({ project, git, put, invoke, stage }) => {
    const base = git('rev-parse', 'HEAD');
    git('switch', '-qc', 'feature');
    git('update-ref', 'refs/remotes/origin/trunk', base);
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    await put('counter.js', 'let value;\nexport async function echo(n) { value = n; await tick(); return value; }\n');
    git('add', '.');
    git('commit', '-qm', 'share a variable');
    git('update-ref', 'refs/remotes/origin/feature', 'HEAD');
    git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
    git('branch', '--set-upstream-to=origin/feature');
    const longPin = 'b'.repeat(64);
    const args = ['--branch', '--target', project, '--checker', longPin];
    assert.equal(invoke(...args, '--all').status, 2);
    const first = stage(...args);
    assert.equal(first.base, base);
    assert.equal(first.stage, 'review');
    const review = await read(first.record);
    completeReview(review);
    const item = review.groups[0].items.find(i => i.id === 'SOLID-D06');
    Object.assign(item, { status: 'fail', reason: 'One shared value across awaits.',
      candidates: [{ citations: [{ file: 'counter.js', line: 1, text: 'let value;' }],
        harm: 'Concurrent calls return another argument.', correction: 'Return n directly.' }] });
    await write(first.record, review);
    const verify = stage('--resume', first.directory);
    const queue = await read(verify.record);
    Object.assign(queue.decisions[0], {
      verifier: 'second', observed: 'echo() assigns module-level let value before await tick() and reads it afterward.',
      verdict: 'verified', note: 'B replaces A before A resumes.',
    });
    await write(verify.record, queue);
    const previous = stage('--resume', first.directory).findings;
    const prior = await read(previous);
    assert.equal(prior.checkerCommit, longPin);
    assert.equal(prior.history.records[0].state, 'new');
    const fixed = 'export async function echo(n) { await tick(); return n; }';
    await put('counter.js', fixed + '\n');
    await put('gateway.ts', 'export function quote() { return new Gateway(); }\n');
    git('add', '.');
    git('commit', '-qm', 'keep the argument local and add gateway use');
    const next = stage(...args, '--previous', previous);
    const current = await read(next.record);
    completeReview(current);
    const newCandidate = current.groups[0].items.find(item => item.id === 'SOLID-D03');
    Object.assign(newCandidate, { status: 'fail', reason: 'The new call constructs a concrete gateway.',
      candidates: [{ citations: [{ file: 'gateway.ts', line: 1, text: 'export function quote() { return new Gateway(); }' }],
        harm: 'The caller cannot provide a test gateway.', correction: 'Pass the gateway to the function.' }] });
    await write(next.record, current);
    const confirmation = path.join(next.directory, 'resolutions.json');
    const form = await read(confirmation);
    // An invalid resolution citation must fail before queueing verify.json so fixing it can resume cleanly.
    form.resolutions.push({ key: prior.findings[0].key, reviewer: 'reviewer', reason: 'Bad citation.',
      citations: [{ file: 'counter.js', line: 1, text: 'not the actual line' }] });
    await write(confirmation, form);
    const badResume = invoke('--resume', next.directory);
    assert.equal(badResume.status, 2);
    assert.match(badResume.stderr, /resolutions\[0\].*Resolution needs an exact first citation/);
    assert.doesNotMatch(badResume.stderr, /not the actual line/);
    assert.equal(await fs.stat(path.join(next.directory, 'verify.json')).catch(() => null), null);
    form.resolutions.length = 0;
    const resolution = { key: prior.findings[0].key, reviewer: 'reviewer', reason: 'The result uses the local parameter.',
      citations: [{ file: 'counter.js', line: 1, text: fixed }] };
    form.resolutions.push(resolution);
    await write(confirmation, form);
    const queued = stage('--resume', next.directory);
    assert.equal(queued.stage, 'verify');
    const queuedResolutions = path.join(next.directory, 'resolutions.json');
    const displacedResolutions = path.join(next.directory, 'resolutions.interrupted.json');
    const originalResolutions = await read(queuedResolutions);
    await fs.rename(queuedResolutions, displacedResolutions);
    assert.match(invoke('--resume', next.directory).stderr, /Restore the original resolutions\.json/);
    await write(queuedResolutions, originalResolutions);
    await fs.rm(displacedResolutions);
    assert.equal(stage('--resume', next.directory).stage, 'verify');
    const currentVerification = await read(queued.record);
    const construction = currentVerification.decisions.find(decision => decision.candidate.ruleId === 'SOLID-D03');
    assert.ok(construction);
    Object.assign(construction, {
      verifier: 'independent', observed: 'quote() constructs new Gateway() directly on line 1.',
      verdict: 'verified', note: 'New construction evidence.',
    });
    await write(queued.record, currentVerification);
    const savedReason = resolution.reason;
    resolution.reason += ' edited after queue';
    await write(confirmation, form);
    assert.match(invoke('--resume', next.directory).stderr, /resolution record changed or is missing/);
    resolution.reason = savedReason;
    await write(confirmation, form);
    const original = path.join(next.directory, 'previous.json');
    await write(original, {});
    assert.match(invoke('--resume', next.directory).stderr, /Previous report changed/);
    await write(original, prior);
    const final = stage('--resume', next.directory);
    assert.equal(final.stage, 'complete');
    assert.equal(gate(project, final.findings, 1).previousReportSupplied, true);
    assert.deepEqual(gate(project, final.findings, 1).reasons, ['verified-violations']);
    const result = await read(final.findings);
    const resolved = result.history.records.find(entry => entry.key === prior.findings[0].key);
    assert.equal(resolved?.state, 'resolved');
    assert.equal(resolved?.key, prior.findings[0].key);
    assert.match(await fs.readFile(final.report, 'utf8'), /uses the local parameter/);
  });
});

test('snapshot-only deleted target launches and dangling origin default falls back to local main', async () => {
  await fixture(async ({ project, git, put, invoke, stage }) => {
    await put('src/index.ts', 'export const value = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'add target');
    const base = git('rev-parse', 'HEAD');
    git('switch', '-qc', 'feature');
    git('rm', '-qr', 'src');
    git('commit', '-qm', 'remove target');
    const deleted = stage('--target', path.join(project, 'src'), '--diff', base + '..HEAD', '--checker', checker);
    assert.equal(deleted.stage, 'complete');
    assert.equal(deleted.base, base);
    assert.equal(deleted.exitCode, 0);
    const deletedBranch = stage('--branch', '--target', path.join(project, 'src'), '--checker', checker);
    assert.equal(deletedBranch.readiness, 'not-applicable');
    assert.equal(deletedBranch.stage, 'complete');

    await put('counter.js', 'export const changed = true;\n');
    git('add', '.');
    git('commit', '-qm', 'feature change');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/missing');
    const branch = stage('--branch', '--target', project, '--checker', checker);
    assert.equal(branch.base, base);
    assert.equal(branch.stage, 'review');
  });
});

test('failed start removes only its private staging directory', async () => {
  await fixture(async ({ project, put }) => {
    await put('private.ts', 'export const sensitiveValue = 42;\n');
    const temp = path.join(path.dirname(project), 'launcher-temp');
    await fs.mkdir(temp);
    const departures = path.join(path.dirname(project), 'bad-departures.json');
    await write(departures, {});
    const env = { ...process.env, SOLID_REVIEW_DIR: temp, TMPDIR: temp, TMP: temp, TEMP: temp };
    const failed = spawnSync(process.execPath, [workflow, '--target', project, '--all', '--checker', checker,
      '--departures', departures], { cwd: project, env, encoding: 'utf8' });
    assert.equal(failed.status, 2);
    assert.match(failed.stderr, /Expected an array of advisory departures/);
    assert.equal(failed.stdout, '');
    assert.deepEqual((await fs.readdir(temp)).filter(name => name.startsWith('solid-review-')), []);
    assert.equal(await fs.readFile(departures, 'utf8'), '{}');
  });
});

test('private review storage stays outside the whole Git project when the target is nested', async () => {
  await fixture(async ({ project, put, stage }) => {
    await put('src/index.js', 'export const ok = true;');
    const temp = path.join(project, 'tmp');
    await fs.mkdir(temp);
    const inside = path.join(project, 'uncreated-review-dir');
    const attempt = spawnSync(process.execPath, [workflow, '--target', path.join(project, 'src'), '--all', '--checker', checker, '--out', inside],
      { cwd: project, env: { ...process.env, SOLID_REVIEW_DIR: temp }, encoding: 'utf8' });
    assert.equal(attempt.status, 2);
    assert.match(attempt.stderr, /outside the target/);
    assert.equal(await fs.stat(inside).catch(() => null), null, 'rejected --out inside target must not create directory');
    const original = stage('--target', project, '--all', '--checker', checker);
    const input = path.join(original.directory, 'bundle.json');
    await write(input, { ...await read(input), repoRoot: '/other/checkout' });
    const imported = spawnSync(process.execPath, [workflow, '--bundle', input, '--checker', checker],
      { cwd: project, env: { ...process.env, SOLID_REVIEW_DIR: temp }, encoding: 'utf8' });
    assert.equal(imported.status, 2);
    assert.match(imported.stderr, /outside the local Git/);
    assert.deepEqual(await fs.readdir(temp), []);
  });
});

test('empty range, tests-only changes and unfinished assessments have different diagnostics', async () => {
  await fixture(async ({ project, git, put, stage }) => {
    await put('entry.test.js', 'export const test = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'tests only');
    const empty = stage('--diff', 'HEAD...HEAD', '--checker', checker);
    assert.deepEqual(empty.warnings, ['empty-commit-range']);
    assert.match(await fs.readFile(empty.report, 'utf8'), /effective base and head are identical/);
    assert.deepEqual(gate(project, empty.findings, 0).warnings, empty.warnings);
    const tests = stage('--diff', 'HEAD^..HEAD', '--checker', checker);
    assert.equal(tests.comparison, 'direct');
    assert.equal(tests.requestedBase, 'HEAD^');
    assert.deepEqual(tests.warnings, []);
    assert.deepEqual(gate(project, tests.findings, 0).warnings, []);
    await put('entry.js', 'export const price = 2;\n');
    const started = stage('--checker', checker);
    const blank = stage('--resume', started.directory);
    assert.ok(blank.missingFields.includes('groups[0].reviewer'));
    const review = await read(started.record);
    completeReview(review);
    review.groups[0].items[1].reason = '';
    await write(started.record, review);
    assert.deepEqual(stage('--resume', started.directory).missingFields, ['groups[0].items[1].reason']);
    completeReview(review);
    review.groups[0].filesRead = [];
    await write(started.record, review);
    assert.deepEqual(stage('--resume', started.directory).missingFields, ['groups[0].filesRead']);
  });
});

test('only informational policy exclusions are exempt from coverage limits', async () => {
  const { limitsCoverage } = await import('../skills/solid-pr-review/scripts/diagnostics.mjs');
  const legacy = { stage: 'selection', reason: 'ignored-by-policy' };
  assert.equal(limitsCoverage(legacy), false);
  assert.equal(limitsCoverage({ ...legacy, required: true }), true);
  assert.equal(limitsCoverage({ ...legacy, stage: 'resolution' }), true);
  assert.equal(limitsCoverage({ reason: 'unresolved-local-import', required: true }), true);
});

test('independent PR tips block a partial review and self-comparison while accepting equivalent comparisons', async () => {
  await fixture(async ({ project, git, put, stage }) => {
    git('switch', '-qc', 'feature');
    const base = git('rev-parse', 'HEAD');
    await put('production.js', 'export const answer = 42;');
    git('add', '.');
    git('commit', '-qm', 'production change');
    const middle = git('rev-parse', 'HEAD');
    await put('entry.test.js', 'export const test = 1;');
    git('add', '.');
    git('commit', '-qm', 'tests');
    const head = git('rev-parse', 'HEAD');
    const pair = (a, b) => ['--expected-base', a, '--expected-head', b];
    for (const diff of ['HEAD...HEAD', 'HEAD^...HEAD']) {
      const { findings } = stage('--diff', diff, '--checker', checker);
      gate(project, findings, 0);
      assert.equal(gate(project, findings, 1, ...pair(base, head)).revisionIssue, 'unexpected-base');
    }
    const { findings } = stage('--diff', middle + '..HEAD', '--checker', checker);
    gate(project, findings, 0, ...pair(middle, head));
    assert.equal(gate(project, findings, 1, ...pair(middle, middle)).revisionIssue, 'unexpected-head');
    gate(project, findings, 2, '--expected-base', base);
    gate(project, findings, 2, '--expected-head', head);
    gate(project, findings, 2, '--expected-base', base, ...pair(middle, head));
    gate(project, findings, 2, ...pair('HEAD^', head));
    gate(project, findings, 2, ...pair('f'.repeat(40), head));
    const otherTip = git('commit-tree', 'HEAD^{tree}', '-p', middle, '-m', 'another base tip');
    gate(project, findings, 0, ...pair(otherTip, head));
  });
});

test('expected PR comparison needs complete history and one merge base', async () => {
  await fixture(async ({ project, git, stage }) => {
    const commit = (name, ...parents) => git('commit-tree', 'HEAD^{tree}',
      ...parents.flatMap(parent => ['-p', parent]), '-m', name);
    const a = commit('a', 'HEAD');
    const b = commit('b', 'HEAD');
    const base = commit('base', a, b);
    const head = commit('head', b, a);
    git('switch', '-q', '--detach', head);
    const { findings } = stage('--diff', a + '..HEAD', '--checker', checker);
    gate(project, findings, 0, '--expected-base', a, '--expected-head', head);
    gate(project, findings, 2, '--expected-base', base, '--expected-head', head);
    await fs.writeFile(path.join(project, '.git/shallow'), b + '\n');
    gate(project, findings, 2, '--expected-base', a, '--expected-head', head);
    gate(project, findings, 0);
  });
});

test('portable history checks the exact predecessor, PR, repository and local checkout even for clean reports', async () => {
  await fixture(async ({ project, git, put, stage, invoke }) => {
    const base = git('rev-parse', 'HEAD');
    git('switch', '-qc', 'feature');
    await put('price.ts', source);
    git('add', '.');
    git('commit', '-qm', 'production');
    const identity = ['--repository-id', 'example/42', '--review-id', 'pr-7'];
    const expected = ['--expected-base', base, '--expected-head', git('rev-parse', 'HEAD')];
    const first = [...identity, ...expected, '--expected-previous-hash', 'none'];
    const start = ['--branch', '--checker', checker];
    const approve = async state => {
      const review = await read(state.record);
      completeReview(review);
      await write(state.record, review);
      return stage('--resume', state.directory).findings;
    };
    const initial = stage(...start, ...identity);
    assert.equal(initial.historyMode, 'portable');
    assert.equal(initial.readiness, 'not-checked');
    const a = await approve(initial);
    const resultA = gate(project, a, 0, ...first);
    assert.equal(resultA.historyEligible, true);
    assert.match(resultA.reportHash, /^[0-9a-f]{64}$/);
    gate(project, a, 2);
    gate(project, a, 2, ...identity, ...expected);
    gate(project, a, 2, ...first, '--review-id', 'pr-7');
    for (const index of [1, 3]) {
      const wrong = [...first];
      wrong[index] = 'another';
      assert.equal(gate(project, a, 1, ...wrong).historyIssue, 'review-identity-mismatch');
      assert.match(invoke(...start, ...wrong.slice(0, 4), '--previous', a).stderr, /identity differs/);
    }
    const bundle = path.join(initial.directory, 'bundle.json');
    const invalidBundle = path.join(path.dirname(project), 'invalid.json');
    await write(invalidBundle, { ...await read(bundle), exitCode: 2 });
    assert.equal(invoke('--bundle', invalidBundle, '--checker', checker, ...identity).status, 2);
    assert.equal(invoke('--bundle', bundle, '--checker', checker).status, 2);
    assert.equal(stage('--bundle', bundle, '--checker', checker, ...identity).stage, 'review');
    const clone = path.join(path.dirname(project), 'second');
    git('clone', '-q', project, clone);
    assert.equal(gate(clone, a, 1, ...first).revisionIssue, 'checkout-mismatch');
    const run = (...args) => stage('--diff', base + '...HEAD', '--target', clone, '--checker', checker, ...identity, ...args);
    const b = run('--previous', a);
    const review = await read(b.record);
    completeReview(review);
    Object.assign(review.groups[0].items.find(item => item.id === 'SOLID-D03'), {
      status: 'fail', reason: 'Concrete construction.',
      candidates: [{ citations: [{ file: 'price.ts', line: 2, text: '  const gateway = new Gateway();' }],
        harm: 'No substitution.', correction: 'Inject it.' }],
    });
    await write(b.record, review);
    const queued = stage('--resume', b.directory);
    const verification = await read(queued.record);
    Object.assign(verification.decisions[0], {
      verifier: 'independent', observed: 'quote constructs Gateway.', verdict: 'verified', note: 'No injection.',
    });
    await write(queued.record, verification);
    const verified = stage('--resume', b.directory).findings;
    const prior = hash => [...identity, ...expected, '--expected-previous-hash', hash];
    const resultB = gate(clone, verified, 1, ...prior(resultA.reportHash));
    assert.equal(resultB.historyEligible, true);
    assert.deepEqual(resultB.reasons, ['verified-violations']);
    const current = prior(resultB.reportHash);
    for (const args of [[], ['--previous', a]]) {
      const stale = await approve(run(...args));
      const rejected = gate(clone, stale, 1, ...current);
      assert.deepEqual(rejected.reasons, ['unexpected-previous-report']);
      assert.equal(rejected.historyEligible, false);
      assert.equal(rejected.reportHash, null);
    }
    const carried = await approve(stage(...start, ...identity, '--previous', verified));
    assert.deepEqual(gate(project, carried, 1, ...current).reasons, ['unassessed-violations']);
    assert.equal(invoke(...start, '--previous', verified).status, 2);
    assert.equal(invoke(...start, '--repository-id', 'example').status, 2);
    assert.equal(invoke('--all', '--checker', checker, ...identity).status, 2);
  });
});

test('documented gate commands resolve a linked skill for both history modes', { skip: process.platform === 'win32' }, async () => {
  await fixture(async ({ project, git, put, stage }) => {
    const skill = path.join(path.dirname(project), 'linked skill');
    await fs.symlink(path.dirname(path.dirname(workflow)), skill);
    const doc = await fs.readFile(path.join(skill, 'audit-trail.md'), 'utf8');
    const commands = doc.split('## Check branch readiness')[1].split('```sh\n')[1].split('\n```')[0];
    const [setup, ...gates] = commands.split(/(?=^node "\$cli" gate )/m);
    assert.equal(gates.length, 2);
    const [local, portable] = gates;
    const missing = spawnSync('sh', ['-c', setup], { cwd: project, encoding: 'utf8', env: { ...process.env, skill: '' } });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /trusted skill directory/);
    git('switch', '-qc', 'feature');
    await put('entry.js', 'export const version = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'change');
    const base = git('rev-parse', 'main');
    const head = git('rev-parse', 'HEAD');
    assert.equal(stage('--all', '--checker', checker).readiness, 'not-applicable');
    for (const [command, ids] of [[local, []], [portable, ['--repository-id', 'org/repo', '--review-id', '42']]]) {
      const { directory, record } = stage('--branch', '--checker', checker, ...ids);
      const review = await read(record);
      completeReview(review);
      await write(record, review);
      const complete = stage('--resume', directory);
      assert.equal(complete.historyMode, ids.length ? 'portable' : 'checkout');
      const result = spawnSync('sh', ['-c', setup + command], { cwd: project, encoding: 'utf8',
        env: { ...process.env, skill, directory, repository: 'org/repo', pr: '42', base, head, previousHash: 'none' } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).ready, true);
    }
  });
});

test('context labels surviving deletion boundaries separately from removed base text', async () => {
  await fixture(async ({ put, git, stage }) => {
    const file = 'store.ts';
    await put(file, 'export function read() {\n  audit();\n  return value;\n}\n');
    git('add', '.');
    git('commit', '-qm', 'base source');
    await put(file, 'export function read() {\n  return value;\n}\n');
    git('commit', '-qam', 'remove audit');
    const started = stage('--checker', checker, '--diff', 'HEAD~1..HEAD');
    const lines = (await fs.readFile(started.context, 'utf8')).split('\n');
    assert.ok(lines.includes('BASE 2:   audit();'));
    assert.ok(lines.some(line => /^2 \[BOUNDARY(?:\/AFF)?\]:   return value;$/.test(line)));
    assert.ok(!lines.some(line => /^BASE .*\[BOUNDARY/.test(line)));
    assert.ok(lines.some(line => line.includes('BOUNDARY surviving head lines beside deletions')));
  });
});

test('identical heads distinguish a lost contract from existing behaviour without making base text citable', async () => {
  await fixture(async ({ put, git, stage, invoke }) => {
    const file = 'store.ts';
    const code = line => 'export function get(key, tx) {\n' + line + '\n}\n';
    const lost = '  return tx.read(key)';
    const old = '  return globalStore.read(key)';
    const head = old + ';';
    for (const line of [lost, old, head]) {
      await put(file, code(line));
      git('add', '.');
      git('commit', '-qm', 'snapshot');
    }
    const start = (...args) => stage('--checker', checker, '--diff', 'HEAD~2..HEAD', ...args);
    const first = start();
    const second = stage('--checker', checker, '--diff', 'HEAD~1..HEAD');
    const bundle = s => read(path.join(s.directory, 'bundle.json'));
    const context = (await bundle(first)).prepareContext;
    assert.deepEqual(context.changedContext[file].sourceLines, (await bundle(second)).prepareContext.changedContext[file].sourceLines);
    const md = await fs.readFile(first.context, 'utf8');
    assert.ok(md.includes('BASE 2: ' + lost) && md.includes('2 [CHG]: ' + head));
    assert.ok(md.includes(first.base) && md.includes(first.head) && md.includes('disabledRuleIds'));
    assert.ok((await fs.readFile(second.context, 'utf8')).includes('BASE 2: ' + old));
    const bounded = start('--bounded');
    const limited = await bundle(bounded);
    assert.ok(!JSON.stringify(limited).includes(lost));
    assert.equal(limited.prepareContext.changedContext[file].baseHunks, undefined);
    assert.doesNotMatch(await fs.readFile(bounded.context, 'utf8'), /BASE 2/);
    limited.prepareContext.changedContext[file].baseHunks = context.changedContext[file].baseHunks;
    const invalid = path.join(first.directory, 'invalid.json');
    await write(invalid, limited);
    assert.match(invoke('--checker', checker, '--bundle', invalid).stderr, /Invalid base hunks/);

    const review = await read(first.record);
    completeReview(review);
    const item = review.groups[0].items.find(i => i.id === 'SOLID-L03');
    const citations = [{ file, line: 2, text: lost }];
    Object.assign(item, { status: 'fail', candidates: [{ citations, harm: 'Lost isolation', correction: 'Use tx' }] });
    for (const index of [0, 1]) {
      await write(first.record, review);
      const rejected = invoke('--resume', first.directory);
      assert.equal(rejected.status, 2);
      assert.ok(rejected.stderr.includes('groups[0]') && rejected.stderr.includes('SOLID-L03 candidates[0].citations[' + index + ']'));
      assert.match(rejected.stderr, /Copy line 2 including indentation/);
      assert.ok(!rejected.stderr.includes(lost) && !rejected.stderr.includes(head));
      citations.unshift({ file, line: 2, text: head });
    }
    citations.splice(1);
    await write(first.record, review);
    assert.equal(stage('--resume', first.directory).stage, 'verify');
  });
});

test('full local comparisons restrict base hunks by path, source, size and mode, and index large support', async () => {
  await fixture(async ({ put, git, stage }) => {
    const start = (...args) => stage('--checker', checker, ...args);
    const helpers = "import { help } from './helper.js';\nexport function use() {\n";
    const tail = '  return help();\n}\n';
    await put('src/file.ts', helpers + '  audit();\n' + tail);
    await put('src/helper.ts', '// supporting-only\n'.repeat(310) + 'export function help() {}\n');
    await put('src/big.ts', ('// ' + 'private'.repeat(20) + '\n').repeat(360) + 'export const n = 1;\n// smaller\n');
    await put('.gitattributes', 'src/opaque.ts -diff\n');
    await put('src/opaque.ts', 'export const opaque = 1;\n');
    await put('src/secret.ts', '// @generated\nexport const hidden = 7;\n');
    await put('outside.ts', 'export const outside = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    await put('src/file.ts', helpers + tail);
    const work = start();
    assert.match(await fs.readFile(work.context, 'utf8'), /Deleted after 2 surviving head lines\nBASE 3:   audit/);
    git('mv', 'src/file.ts', 'src/moved.ts');
    await put('src/big.ts', 'export const n = 1;\n');
    await put('src/opaque.ts', 'export const opaque = 2;\n');
    await put('src/secret.ts', 'export const visible = 1;\n');
    await put('outside.ts', 'export const outside = 2;\n');
    git('add', '.');
    git('commit', '-qm', 'rename and remove');
    const branch = start('--target', 'src', '--diff', 'HEAD~1..HEAD');
    const md = await fs.readFile(branch.context, 'utf8');
    assert.match(md, /Renames: .*moved.ts.*file.ts/);
    assert.match(md, /BASE 3:   audit/);
    assert.doesNotMatch(md, /privateprivate|hidden = 7|outside = 1|supporting-only/);
    assert.match(md, /Base hunks omitted or unavailable: 1/);
    assert.match(md, /BASE 362: \/\/ smaller/);
    assert.match(md, /opaque.ts \(changed, omittedLines=0\)\n\nNo line diff supplied/);
    assert.match(md, /src\/helper.ts.*311 lines/);
    assert.match(await fs.readFile(branch.supporting, 'utf8'), /supporting-only/);
    const entries = (await read(path.join(branch.directory, 'bundle.json'))).prepareContext.changedContext;
    assert.equal(entries['src/big.ts'].baseHunks.omitted, 1);
    assert.equal(entries['src/secret.ts'].baseHunks.omitted, 1);
    assert.equal(entries['src/moved.ts'].baseHunks.hunks[0].baseStart, 3);
    assert.doesNotMatch(await fs.readFile(start('--all').context, 'utf8'), /BASE 3/);
  });
});

test('base hunks respect the aggregate cap and both snapshots’ ignore policies on renames', async () => {
  await fixture(async ({ put, git, stage }) => {
    const paths = Array.from({ length: 6 }, (_, i) => 'file' + i + '.ts');
    for (const file of paths) await put(file, ('// ' + 'a'.repeat(150) + '\n').repeat(300) + 'export const a = 1;\n');
    const common = 'export const unchanged = "kept to identify this rename in git";\n';
    for (const name of ['first', 'second']) await put(name + '.ts', common + '// private-' + name + '\n');
    await put('solid.config.json', '{"ignore":["first.ts"]}');
    git('add', '.');
    git('commit', '-qm', 'base');
    for (const file of paths) await put(file, 'export const a = 2;\n');
    for (const name of ['first', 'second']) {
      git('mv', name + '.ts', 'new-' + name + '.ts');
      await put('new-' + name + '.ts', common + '// public-' + name + '\n');
    }
    await put('solid.config.json', '{"ignore":["second.ts"]}');
    git('add', '.');
    git('commit', '-qm', 'rename');
    const state = stage('--checker', checker, '--diff', 'HEAD~1..HEAD');
    const { changedContext } = (await read(path.join(state.directory, 'bundle.json'))).prepareContext;
    assert.equal(paths.reduce((n, file) => n + changedContext[file].baseHunks.omitted, 0), 1);
    for (const name of ['first', 'second']) {
      const entry = changedContext['new-' + name + '.ts'];
      assert.equal(entry.renamedFrom, name + '.ts');
      assert.deepEqual(entry.baseHunks, { hunks: [], omitted: 1 });
    }
    assert.doesNotMatch(await fs.readFile(state.context, 'utf8'), /private-first|private-second/);
  });
});

test('imported base hunks use valid head coordinates and enforce the local UTF-8 budgets', async () => {
  await fixture(async ({ put, git, stage, invoke }) => {
    await put('a.ts', '// old header\nexport const a = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'original');
    await put('a.ts', 'export const a = 1;\n');
    const local = stage('--checker', checker);
    const bundle = await read(path.join(local.directory, 'bundle.json'));
    const file = path.join(local.directory, 'import.json');
    const entries = bundle.prepareContext.changedContext;
    const hunk = entries['a.ts'].baseHunks.hunks[0];
    assert.equal(hunk.headStart, 0);
    assert.equal(hunk.headCount, 0);
    const submit = async (expected, reason) => {
      await write(file, bundle);
      const result = invoke('--checker', checker, '--bundle', file);
      assert.equal(result.status, expected, result.stderr);
      if (reason) assert.match(result.stderr, reason);
    };
    await submit(0);
    const hunks = entries['a.ts'].baseHunks.hunks;
    const entry = entries['a.ts'];
    const boundaries = entry.deletionRanges;
    entry.deletionRanges = [];
    await submit(2, /Invalid base hunks/);
    entry.deletionRanges = boundaries;
    const original = entry.sourceLines;
    entry.sourceLines = [...original, { line: 2, text: '   ' }, { line: 3, text: 'export const b = 2;' }];
    hunk.headStart = 3;
    await submit(2, /Invalid base hunks/);
    entry.deletionRanges = [{ start: 1, end: 3 }];
    hunk.headStart = 2;
    await submit(0);
    entry.sourceLines = [{ line: 1, text: '  ' }];
    entry.deletionRanges = [];
    hunk.headStart = 0;
    await submit(0);
    entry.sourceLines = original;
    entry.deletionRanges = boundaries;
    entry.changeRanges = [{ start: 1, end: 1 }];
    await submit(2, /Invalid base hunks/);
    entry.changeRanges = [];
    boundaries.push({ start: 1, end: 1 });
    hunks.push({ ...hunk, baseStart: 3, headStart: 1 });
    await submit(0);
    hunks[1].baseStart = 2;
    await submit(2, /Invalid base hunks/);
    hunks[1].baseStart = 3;
    hunks[1].headStart = 0;
    await submit(2, /Invalid base hunks/);
    hunks.pop();
    boundaries.pop();
    for (const [headStart, headCount] of [[0, 1], [1, 1], [1, 2], [2, 0], [4, 3]]) {
      Object.assign(hunk, { headStart, headCount });
      await submit(2, /Invalid base hunks/);
    }
    Object.assign(hunk, { headStart: 0, headCount: 0, lines: [''] });
    const room = 50_000 - Buffer.byteLength(JSON.stringify(hunk));
    hunk.lines[0] = 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
    await submit(0);
    hunk.lines[0] += 'x';
    await submit(2, /comparison byte limit/);
    hunk.lines[0] = hunk.lines[0].slice(0, -1);
    for (const name of ['b.ts', 'c.ts', 'd.ts', 'e.ts']) entries[name] = entries['a.ts'];
    await submit(0);
    entries['f.ts'] = entries['a.ts'];
    await submit(2, /comparison byte limit/);
  });
});

test('D01 blocks a new eager cycle and never reports an unchanged startup cycle as resolved', async () => {
  await fixture(async ({ project, git, put, stage }) => {
    git('switch', '-qc', 'feature');
    await put('b.cjs', "require('./a.cjs');");
    const compare = async source => {
      await put('a.cjs', source);
      git('add', '.');
      git('commit', '-qm', 'load b');
      const started = stage('--diff', 'HEAD^..HEAD', '--checker', checker, '--fail-on', 'error');
      const review = await read(started.record);
      completeReview(review);
      await write(started.record, review);
      const { findings } = stage('--resume', started.directory);
      return { findings, mechanical: (await read(findings)).mechanical };
    };
    const added = await compare("module.exports = new class { b = require('./b.cjs'); };");
    assert.deepEqual(added.mechanical.findings.map(f => f.ruleId), ['SOLID-D01']);
    assert.deepEqual(gate(project, added.findings, 1).reasons, ['mechanical-threshold']);
    const kept = await compare("class A { b = require('./b.cjs'); } module.exports = new A();");
    assert.deepEqual(kept.mechanical.findings, []);
    assert.deepEqual(kept.mechanical.resolved, []);
    const removed = await compare("class A { b = require('./b.cjs'); } module.exports = A;");
    assert.deepEqual(removed.mechanical.resolved.map(f => f.ruleId), ['SOLID-D01']);
  });
});
