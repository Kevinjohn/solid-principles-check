import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSolid } from '../src/index.mjs';
import { readiness } from '../bin/gate.mjs';

const script = new URL('../skills/solid-pr-review/scripts/report.mjs', import.meta.url);
const sha = 'a'.repeat(40);
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const write = async (file, value) => fs.writeFile(file, JSON.stringify(value));

async function fixture(files, run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-review-workflow-'));
  try {
    const project = path.join(root, 'project');
    await fs.mkdir(project);
    const git = (...args) => execFileSync('git', [
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args,
    ], { cwd: project });
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    for (const [file, source] of Object.entries(files)) {
      const target = path.join(project, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, source);
    }
    git('add', '.');
    git('commit', '-qm', 'change');
    const bundle = path.join(root, 'bundle.json');
    await write(bundle, await checkSolid({ repoRoot: project, diffSpec: 'HEAD~1..HEAD', includePrepareContext: true }));
    const directory = path.join(root, 'run');
    const invoke = (command, departure) => spawnSync(process.execPath, [
      fileURLToPath(script), command, bundle, sha, directory, ...(departure ? [departure] : []),
    ], { encoding: 'utf8' });
    const ok = (command, departure) => {
      const result = invoke(command, departure);
      assert.equal(result.status, 0, result.stderr || result.stdout);
    };
    const rejected = (command, message, departure) => {
      const result = invoke(command, departure);
      assert.equal(result.status, 2, `Unexpected result: ${command}: ${result.stderr}`);
      assert.match(result.stderr, message);
    };
    await run({ root, project, bundle, directory, ok, rejected });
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
      item.reason = 'Reviewed the supplied source and its contracts.';
    }
  }
}

const riskSource = 'export function quote(amount: number) {\n  const gateway = new Gateway();\n  return gateway.quote(amount);\n}\n';

test('filesRead is required even when the reviewer reports no findings', async () => {
  await fixture({ 'a.js': 'export const a = 1;', 'b.js': 'export const b = 2;' }, async ({ directory, ok, rejected }) => {
    ok('init');
    const file = path.join(directory, 'review.json');
    const review = await read(file);
    const [group] = review.groups;
    assert.deepEqual(group.filesRead, []);
    completeReview(review);
    assert.deepEqual(group.files, ['a.js', 'b.js']);
    for (const paths of [undefined, [], ['a.js'], ['a.js', 'b.js', 'a.js'], ['a.js', 'b.js', 'other.js']]) {
      group.filesRead = paths;
      await write(file, review);
      rejected('queue', paths?.length === 1 ? /groups\[0\].*filesRead.*files\[1\]/ : /filesRead/);
    }
    group.filesRead = [...group.files];
    await write(file, review);
    ok('queue');
    delete group.filesRead;
    await write(file, review);
    rejected('build', /filesRead/);
  });
});

test('a mechanically clean production change reaches review and a benign assessment can finish', async () => {
  await fixture({ 'price.ts': riskSource }, async ({ bundle, directory, ok, rejected }) => {
    const prepared = await read(bundle);
    assert.equal(prepared.summary.totalActive, 0);
    assert.equal(prepared.prepareContext.recommendedReviewMode, 'single-pass');
    ok('init');
    rejected('init', /EEXIST/);
    const reviewPath = path.join(directory, 'review.json');
    const review = await read(reviewPath);
    assert.equal(review.groups.length, 1);
    assert.ok(review.groups[0].files.includes('price.ts'));
    assert.equal(review.groups[0].items.length, 12);
    rejected('queue', /reviewer identity/);
    completeReview(review);
    await write(reviewPath, review);
    ok('queue');
    ok('build');
    const result = await read(path.join(directory, 'result', 'findings.json'));
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.dismissed, []);
    assert.equal(result.correctness, undefined);
    assert.doesNotMatch(await fs.readFile(path.join(directory, 'result', 'report.md'), 'utf8'), /non-SOLID correctness/);
  });
});

test('review candidates require exact evidence and independent verification', async () => {
  await fixture({ 'price.ts': riskSource }, async ({ directory, ok, rejected }) => {
    ok('init');
    const reviewPath = path.join(directory, 'review.json');
    const review = await read(reviewPath);
    completeReview(review);
    const item = review.groups[0].items.find(entry => entry.id === 'SOLID-D03');
    item.status = 'fail';
    item.reason = 'Construction couples the quote to a concrete gateway.';
    item.candidates = [{
      citations: [{ file: 'price.ts', line: 2, text: '  const gateway = new Gateway();' }],
      harm: 'The quote cannot substitute a gateway in tests.',
      correction: 'Pass the gateway as a dependency.',
    }];
    const save = () => write(reviewPath, review);
    const citation = item.candidates[0].citations.pop();
    await save();
    rejected('queue', /needs citations/);
    item.candidates[0].citations.push(citation);
    item.candidates[0].citations[0].text = '  const gateway = fake();';
    await save();
    rejected('queue', /Citation must match/);
    item.candidates[0].citations[0].text = '  const gateway = new Gateway();';
    item.candidates[0].citations[0].line = 99;
    await save();
    rejected('queue', /Citation must match/);
    item.candidates[0].citations[0].line = 2;
    await save();
    ok('queue');
    const verifyPath = path.join(directory, 'verify.json');
    const verification = await read(verifyPath);
    assert.equal(verification.decisions.length, 1);
    const decision = verification.decisions[0];
    assert.equal(decision.candidate.correction, undefined);
    assert.equal(decision.candidate.reviewer, undefined);
    assert.equal(decision.candidate.group, undefined);
    rejected('build', /verifier identity/);
    decision.candidate.harm = 'Altered claim';
    await write(verifyPath, verification);
    rejected('build', /evidence was changed/);
    decision.candidate.harm = item.candidates[0].harm;
    decision.verifier = 'reviewer';
    decision.verdict = 'verified';
    decision.note = 'Concrete construction prevents substitution.';
    await write(verifyPath, verification);
    rejected('build', /observed code behavior/);
    decision.observed = 'quote() constructs new Gateway() directly on line 2.';
    await write(verifyPath, verification);
    rejected('build', /independent of reviewers/);
    decision.verifier = 'independent';
    decision.verdict = '';
    await write(verifyPath, verification);
    rejected('build', /Invalid decision or missing candidate/);
    decision.verdict = 'verified';
    await write(verifyPath, verification);
    const hash = verification.reviewHash;
    verification.reviewHash = '0'.repeat(64);
    await write(verifyPath, verification);
    rejected('build', /Stale verification/);
    verification.reviewHash = hash;
    await write(verifyPath, verification);
    const reason = review.groups[0].items[0].reason;
    review.groups[0].items[0].reason += ' Updated.';
    await save();
    rejected('build', /Stale verification/);
    review.groups[0].items[0].reason = reason;
    await save();
    ok('build');
    const result = await read(path.join(directory, 'result', 'findings.json'));
    assert.equal(result.summary.verified, 1);
    assert.equal(result.findings.length, 1);
  });
});

test('sharded review requires every group and every assessment exactly once', async () => {
  const files = Object.fromEntries(Array.from({ length: 16 }, (_, index) =>
    [`src/part${index}/file.ts`, 'export const value = 1;\n']));
  await fixture(files, async ({ directory, ok, rejected }) => {
    ok('init');
    const reviewPath = path.join(directory, 'review.json');
    const review = await read(reviewPath);
    assert.ok(review.groups.length > 1);
    completeReview(review);
    const missing = review.groups.pop();
    await write(reviewPath, review);
    rejected('queue', /Missing or extra review group/);
    review.groups.push(missing);
    const item = missing.items.pop();
    await write(reviewPath, review);
    rejected('queue', /all twelve assessments/);
    missing.items.push(item, item);
    await write(reviewPath, review);
    rejected('queue', /all twelve assessments/);
    missing.items.pop();
    await write(reviewPath, review);
    ok('queue');
    ok('build');
  });
});

test('departures must match an operator-approved assessment and location', async () => {
  await fixture({ 'price.ts': riskSource }, async ({ root, directory, ok, rejected }) => {
    const departures = path.join(root, 'departures.json');
    await write(departures, [{
      id: 1, ruleId: 'SOLID-D03', file: 'price.ts', line: 2,
      reason: 'The application deliberately constructs this gateway at its boundary.',
    }]);
    ok('init', departures);
    const reviewPath = path.join(directory, 'review.json');
    const review = await read(reviewPath);
    completeReview(review);
    const item = review.groups[0].items.find(entry => entry.id === 'SOLID-D03');
    item.status = 'departure';
    item.candidates = [{
      citations: [{ file: 'price.ts', line: 2, text: '  const gateway = new Gateway();' }],
      harm: 'The quote cannot substitute a gateway in tests.',
      correction: 'Pass the gateway as a dependency.',
      departureId: 99,
    }];
    await write(reviewPath, review);
    rejected('queue', /Departure must match/, departures);
    item.candidates[0].departureId = 1;
    await write(reviewPath, review);
    ok('queue', departures);
    const verifyPath = path.join(directory, 'verify.json');
    const verification = await read(verifyPath);
    Object.assign(verification.decisions[0], {
      verifier: 'independent', observed: 'quote() instantiates new Gateway() directly.',
      verdict: 'verified', note: 'The cited construction is present.',
    });
    await write(verifyPath, verification);
    ok('build', departures);
    const result = await read(path.join(directory, 'result', 'findings.json'));
    assert.equal(result.findings[0].departureId, 1);
    assert.equal(readiness(result, true).ready, true);
  });
});

test('unsupported changes retain their coverage limitation through review', async () => {
  await fixture({ 'worker.py': 'def run():\n    return 1\n' }, async ({ bundle, directory, ok }) => {
    const prepared = await read(bundle);
    assert.equal(prepared.analysisStatus, 'unsupported');
    assert.equal(prepared.prepareContext.recommendedReviewMode, 'skip-unsupported');
    ok('init');
    const review = await read(path.join(directory, 'review.json'));
    assert.deepEqual(review.groups, []);
    ok('queue');
    ok('build');
    const result = await read(path.join(directory, 'result', 'findings.json'));
    assert.deepEqual(result.findings, []);
    assert.ok(result.omissions.length);
  });
});

test('incomplete evidence, disabled policy and open questions survive publication', async () => {
  await fixture({
    'solid.config.json': JSON.stringify({ rules: { 'SOLID-S04': 'off' } }),
    'entry.ts': "import './gone.js';\nexport const ping = () => true;\n",
  }, async ({ bundle, directory, ok, rejected }) => {
    const prepared = await read(bundle);
    assert.equal(prepared.exitCode, 2);
    ok('init');
    const file = path.join(directory, 'review.json');
    const review = await read(file);
    completeReview(review);
    const item = review.groups[0].items.find(entry => entry.id === 'SOLID-D05');
    item.status = 'unclear';
    item.reason = 'The side effects of the missing dependency are unknown.';
    await write(file, review);
    rejected('queue', /unclear question/);
    item.question = 'Does the missing dependency initialize a process resource?';
    await write(file, review);
    ok('queue');
    ok('build');
    const report = await read(path.join(directory, 'result/findings.json'));
    assert.equal(report.status, 'reviewed with limits');
    assert.equal(report.mode, 'skip-incomplete');
    assert.equal(report.mechanical.analysisStatus, 'incomplete');
    assert.equal(report.mechanical.exitCode, 2);
    assert.equal(report.mechanical.checks.find(c => c.id === 'SOLID-S04').status, 'disabled');
    assert.equal(report.mechanical.checks.find(c => c.id === 'SOLID-D02').status, 'n/a');
    assert.equal(report.summary.unclear, 1);
    assert.ok(report.omissions.some(o => o.required && o.file === 'entry.ts'));
    assert.match(await fs.readFile(path.join(directory, 'result/unclear.md'), 'utf8'), /initialize a process resource/);
  });
});

test('expanded context binds the generation and supplies corroboration only', async () => {
  await fixture({ 'price.ts': riskSource }, async ({ project, bundle, directory, ok, rejected }) => {
    const initial = await read(bundle);
    ok('init');
    const file = path.join(directory, 'review.json');
    const review = await read(file);
    completeReview(review);
    await write(file, review);
    const expanded = await checkSolid({ repoRoot: project, diffSpec: 'HEAD~1..HEAD', includePrepareContext: true,
      prepareContextRequest: { snapshotId: initial.prepareContext.snapshotId,
        ranges: [{ file: 'price.ts', start: 1, end: 2, reason: 'Confirm the construction.' }] } });
    await write(bundle, expanded);
    rejected('queue', /Stale review generation/);
    await assert.rejects(fs.access(path.join(directory, 'result')), { code: 'ENOENT' });
  });
});

test('dismissals and pending candidates keep the mechanical threshold and active law', async () => {
  await fixture({
    'solid.config.json': '{"failOn":"error"}',
    'price.ts': riskSource + "import './caller.js';\n",
    'caller.ts': "import './price.js';\n",
  }, async ({ bundle, directory, ok }) => {
    const prepared = await read(bundle);
    assert.equal(prepared.exitCode, 1);
    ok('init');
    const file = path.join(directory, 'review.json');
    const review = await read(file);
    completeReview(review);
    const item = review.groups[0].items.find(entry => entry.id === 'SOLID-D03');
    item.status = 'fail';
    item.candidates = ['Requires a live server', 'Forces costly per-call setup'].map(harm => ({
      harm, correction: 'Pass the gateway in.',
      citations: [{ file: 'price.ts', line: 2, text: '  const gateway = new Gateway();' }],
    }));
    await write(file, review);
    ok('queue');
    const verifyPath = path.join(directory, 'verify.json');
    const verification = await read(verifyPath);
    Object.assign(verification.decisions[0], { verifier: 'second', observed: 'new Gateway() is constructed without visible network I/O.', verdict: 'disproved', note: 'No network call is shown.' });
    Object.assign(verification.decisions[1], { verifier: 'second', observed: 'new Gateway() runs on every quote() call.', verdict: 'pending', note: 'Need construction cost.' });
    await write(verifyPath, verification);
    ok('build');
    const result = await read(path.join(directory, 'result/findings.json'));
    assert.equal(result.mechanical.exitCode, 1);
    assert.deepEqual(result.mechanical.findings, prepared.findings);
    assert.equal(result.mechanical.checks.find(c => c.id === 'SOLID-D01').active, 1);
    assert.deepEqual(result.findings.map(item => item.verdict), ['pending']);
    assert.deepEqual(readiness(result, true).reasons, ['mechanical-threshold', 'pending']);
    assert.equal(result.dismissed.length, 1);
    assert.match(await fs.readFile(path.join(directory, 'result/unclear.md'), 'utf8'), /construction cost/);
  });
});

test('departure approvals must be unique, citable, and actually used', async () => {
  await fixture({ 'price.ts': riskSource }, async ({ root, project, bundle, directory, ok, rejected }) => {
    await fs.writeFile(path.join(project, 'price.ts'), riskSource.replace('new Gateway()', 'new LiveGateway()'));
    await write(bundle, await checkSolid({ repoRoot: project, includePrepareContext: true }));
    const approvals = path.join(root, 'departures.json');
    const approval = { id: 7, ruleId: 'SOLID-D03', file: 'price.ts', line: 2, reason: 'Temporary adapter.' };
    await write(approvals, [approval, { ...approval, id: 8 }]);
    rejected('init', /duplicate or out-of-scope/, approvals);
    await write(approvals, [{ ...approval, line: 1 }]);
    const entry = (await read(bundle)).prepareContext.changedContext['price.ts'];
    assert.ok(entry.sourceLines.some(row => row.line === 1), 'the ineligible line is visible context');
    rejected('init', /duplicate or out-of-scope/, approvals);
    await write(approvals, [approval]);
    ok('init', approvals);
    const file = path.join(directory, 'review.json');
    const review = await read(file);
    completeReview(review);
    await write(file, review);
    rejected('queue', /Unused advisory departures: 7/, approvals);
    await assert.rejects(fs.access(path.join(directory, 'verify.json')), { code: 'ENOENT' });
    rejected('build', /Unused advisory departures: 7/, approvals);
  });
});

test('sorting object keys preserves evidence, changing a value or citation order does not', async () => {
  await fixture({ 'src/price.ts': riskSource, 'a.ts': 'export const a = 1;' }, async ({ directory, bundle, ok, rejected }) => {
    const ordered = value => JSON.parse(JSON.stringify(value, (_, row) =>
      row && typeof row === 'object' && !Array.isArray(row)
        ? Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]])) : row));
    ok('init');
    const file = path.join(directory, 'review.json');
    const review = await read(file);
    completeReview(review);
    const item = review.groups[0].items.find(i => i.id === 'SOLID-D03');
    item.status = 'fail';
    item.candidates.push({
      citations: [
        { file: 'src/price.ts', line: 2, text: '  const gateway = new Gateway();' },
        { file: 'src/price.ts', line: 3, text: '  return gateway.quote(amount);' },
      ],
      harm: "Caller can't replace the gateway. See src/price.ts:2, line = 2;",
      correction: 'Pass the gateway in. <tag> [link](https://example.invalid)',
    });
    await write(file, review);
    ok('queue');
    await write(bundle, ordered(await read(bundle)));
    await write(file, ordered(review));
    const verify = path.join(directory, 'verify.json');
    const queue = ordered(await read(verify));
    const decision = queue.decisions[0];
    Object.assign(decision, { verifier: 'second', observed: 'quote() instantiates new Gateway() on line 2.', verdict: 'pending', note: 'See src/price.ts:2, line = 2;' });
    decision.candidate.citations.reverse();
    await write(verify, queue);
    rejected('build', /Verification evidence was changed/);
    decision.candidate.citations.reverse();
    decision.candidate.harm += ' modified';
    await write(verify, queue);
    rejected('build', /Verification evidence was changed/);
    decision.candidate.harm = item.candidates[0].harm;
    await write(verify, ordered(queue));
    ok('build');
    const text = await fs.readFile(path.join(directory, 'result/report.md'), 'utf8');
    assert.ok(text.includes(item.candidates[0].harm));
    assert.ok(text.includes('`src/price.ts:2` `   const gateway = new Gateway(); `') ||
      text.includes('`src/price.ts:2` `   const gateway = new Gateway();`') ||
      text.includes('`src/price.ts:2` `  const gateway = new Gateway(); `'));
    assert.ok(!text.includes('<tag>') && !text.includes('[link]('));
    assert.ok((await fs.readFile(path.join(directory, 'result/unclear.md'), 'utf8')).includes(decision.note));
  });
});

test('a failed report rename removes the staged private files and allows retry', async () => {
  await fixture({ 'a.ts': 'export const a = 1;' }, async ({ directory, bundle, ok }) => {
    ok('init');
    const file = path.join(directory, 'review.json');
    const review = await read(file);
    completeReview(review);
    await write(file, review);
    ok('queue');
    const failure = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      fs.renameSync = () => { throw new Error('injected rename failure'); };
      syncBuiltinESMExports();
      const { run } = await import(process.argv[1]);
      run(['build', ...process.argv.slice(2)]);
    `, script.href, bundle, sha, directory], { encoding: 'utf8' });
    assert.notEqual(failure.status, 0);
    assert.match(failure.stderr, /Error: injected rename failure/);
    assert.deepEqual((await fs.readdir(directory)).sort(), ['review.json', 'verify.json']);
    ok('build');
  });
});

test('only confirmed correctness findings appear separately from SOLID results', async () => {
  const text = 'export const frame = data => "data:" + data + "\\n\\n";';
  await fixture({ 'events.js': text }, async ({ directory, ok, rejected }) => {
    ok('init');
    const file = path.join(directory, 'review.json');
    const review = await read(file);
    completeReview(review);
    const [group] = review.groups;
    const citation = { file: 'events.js', line: 1, text };
    group.correctness = ['Multiline data loses its second line.', 'Uncertain claim', 'Rejected claim']
      .map(harm => ({ citations: [citation], harm, correction: 'Prefix each data line.' }));
    group.correctness[0].departureId = 1;
    await write(file, review);
    rejected('queue', /Departure/);
    delete group.correctness[0].departureId;
    await write(file, review);
    ok('queue');
    const verifyFile = path.join(directory, 'verify.json');
    const verification = await read(verifyFile);
    assert.equal(verification.decisions.length, 3);
    verification.decisions.forEach((decision, i) => {
      assert.equal(decision.candidate.ruleId, null);
      assert.equal(decision.candidate.correction, undefined);
      Object.assign(decision, { verifier: 'reviewer', observed: 'Only the first line has a data prefix.',
        verdict: ['verified', 'pending', 'disproved'][i], note: 'A receiver ignores unprefixed continuation lines.' });
    });
    await write(verifyFile, verification);
    rejected('build', /independent/);
    for (const decision of verification.decisions) decision.verifier = 'second';
    await write(verifyFile, verification);
    ok('build');
    const result = await read(path.join(directory, 'result', 'findings.json'));
    assert.equal(result.groups[0].correctness, undefined);
    assert.deepEqual(result.correctness.map(item => item.harm), [group.correctness[0].harm]);
    assert.deepEqual(result.history.records, []);
    assert.equal(result.summary.assessments, 12);
    assert.equal(result.summary.verified, 0);
    assert.equal(readiness(result, true).ready, true);
    const md = await fs.readFile(path.join(directory, 'result', 'report.md'), 'utf8');
    assert.match(md, /## Confirmed non-SOLID correctness findings[^]*Multiline data[^]*Prefix each data line[^]*events.js:1/);
    assert.doesNotMatch(md, /Uncertain claim|Rejected claim/);
  });
});
