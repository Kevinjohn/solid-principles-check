import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { partitionUnsupportedFiles } from '../src/core/prepare.mjs';
import { checkSolid, createLlmClient, formatReport, resolveProviderConfig, reviewSolid, runTwoPassReview } from '../src/index.mjs';

function baseResult({ mode = 'diff', changedFiles = ['src/a.ts'], policy = undefined, findings = [] } = {}) {
  const changedContext = Object.fromEntries(changedFiles.map((file) => [file, {
    language: 'typescript', codeLines: 5, classes: [], interfaces: [], functions: [], diffExcerpt: null,
    sourceLines: Array.from({ length: 5 }, (_, i) => ({ line: i + 1, text: `line ${i + 1} source marker` })),
  }]));
  return {
    mode, failOn: 'error', shouldFail: false, findings, suppressed: [], resolved: [], summary: { signals: 0, laws: 0, rules: 0 },
    changedFiles, reviewPolicy: policy ?? { schemaVersion: '1.0', disabledRuleIds: [], departures: [], inlineIgnores: {} },
    prepareContext: { recommendedReviewMode: 'single-pass', changedContext, deletedFiles: [] },
  };
}

const candidate = (file = 'src/a.ts') => ({
  ruleId: 'SOLID-S01', principle: 'S', impact: 'low', file, line: 2, endLine: 2,
  symbol: 'Thing.run', message: 'A real concern has separate actors.', evidence: [`${file}:2: line 2 source marker`],
  whyItHurts: 'Changing transport also risks persistence behavior.', minimalRefactor: 'Separate the two responsibilities.',
});

test('partitionUnsupportedFiles is exported and distinguishes code from ordinary assets', () => {
  assert.deepEqual(partitionUnsupportedFiles(['src/a.py', 'README.md', 'src/b.go']), {
    nonCodeChangedFiles: ['README.md'], unsupportedCodeFiles: ['src/a.py', 'src/b.go'],
  });
});

test('reviewSolid forwards policy clock options and awaits the mechanical-result callback before review setup', async () => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'review-integrity-'));
  try {
    await fs.mkdir(path.join(repoRoot, 'src'));
    await fs.writeFile(path.join(repoRoot, 'src', 'clean.ts'), 'export const value = 1;\n');
    let callbackResult;
    const result = await reviewSolid({
      repoRoot, scanAll: true, evaluatedAt: '2026-12-28T00:00:00.000Z', baseEvaluatedAt: '2026-12-27T00:00:00.000Z',
      allowMissingKey: true,
      async onMechanicalResult(mechanical) { callbackResult = mechanical; },
    });
    assert.ok(callbackResult);
    assert.equal(callbackResult.reportType, 'preparation');
    assert.equal(result.reportType, 'review');
    assert.equal(callbackResult.shouldFail, result.shouldFail);
    assert.equal(result.evaluatedAt, '2026-12-28T00:00:00.000Z');
    assert.equal(result.llmReview.reason, 'skip-clean');
  } finally {
    await fs.rm(repoRoot, { recursive: true, force: true });
  }
});

test('clean and unsupported-only changes skip automatically regardless of file count', async () => {
  const unsupported = partitionUnsupportedFiles(['src/new.py']);
  const clean = baseResult({ changedFiles: Array.from({ length: 16 }, (_, i) => `src/group${i}/a.ts`) });
  clean.prepareContext.recommendedReviewMode = 'skip-clean';
  clean.prepareContext.unsupportedCodeFiles = unsupported.unsupportedCodeFiles;
  let calls = 0;
  const result = await runTwoPassReview({ baseResult: clean, llmClient: { async callJson() { calls += 1; } } });
  assert.equal(result.llmReview.reason, 'skip-clean');
  assert.equal(calls, 0);
});

test('forced clean review shards; a pending verifier keeps its candidate out and marks incomplete', async () => {
  const files = ['src/alpha/a.ts', 'src/beta/b.ts', 'src/gamma/c.ts', 'src/delta/d.ts', 'src/epsilon/e.ts', 'src/zeta/f.ts'];
  const clean = baseResult({ changedFiles: files });
  clean.prepareContext.recommendedReviewMode = 'skip-clean';
  let reviewCalls = 0;
  let verifierStarted;
  const started = new Promise((resolve) => { verifierStarted = resolve; });
  let releaseVerifier;
  const pending = new Promise((resolve) => { releaseVerifier = resolve; });
  const client = { provider: 'offline', model: 'test', async callJson({ system, user }) {
    if (system.includes('adversarial code review verifier')) { verifierStarted(); return pending; }
    reviewCalls += 1;
    if (reviewCalls === 1) {
      const file = files.find((path) => user.includes(path));
      return { candidates: [candidate(file)], dismissedSignals: [] };
    }
    return { candidates: [], dismissedSignals: [] };
  } };
  const reviewing = runTwoPassReview({ baseResult: clean, llmClient: client, force: true });
  await Promise.race([started, reviewing.then(() => { throw new Error('Review completed before verifier started'); })]);
  assert.ok(reviewCalls >= 4);
  releaseVerifier({ verdicts: [] });
  const reviewed = await reviewing;
  assert.equal(reviewed.llmReview.incomplete, true);
  assert.equal(reviewed.llmReview.disprovedCount, 0);
  assert.equal(reviewed.findings.length, 0);
});

test('valid explicit verdict verifies only a grounded, catalog-consistent candidate', async () => {
  const base = baseResult();
  let calls = 0;
  const reviewed = await runTwoPassReview({ baseResult: base, force: true, llmClient: { async callJson({ system }) {
    calls += 1;
    return system.includes('adversarial code review verifier')
      ? { verdicts: [{ index: 0, verdict: 'verified', reason: 'Concrete coupling is present.' }] }
      : { candidates: [candidate()], dismissedSignals: [] };
  } } });
  assert.equal(calls, 2);
  assert.equal(reviewed.llmReview.verifiedCount, 1);
  assert.equal(reviewed.findings[0].verdict, 'verified');
  assert.equal(reviewed.reportType, 'review');
});

test('external abort interrupts a pending provider request and preserves an incomplete mechanical result', async () => {
  const base = baseResult();
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  const controller = new AbortController();
  const reviewing = runTwoPassReview({ baseResult: base, force: true, signal: controller.signal, llmClient: { async callJson() { requestStarted(); return new Promise(() => {}); } } });
  await Promise.race([started, reviewing.then(() => { throw new Error('Review completed before request started'); })]);
  controller.abort(new Error('Cancelled by test'));
  const result = await reviewing;
  assert.equal(result.shouldFail, base.shouldFail);
  assert.equal(result.llmReview.incomplete, true);
  assert.equal(result.llmReview.failedShards[0].reason, 'deadline-or-abort');
});

test('serialized disabled-rule policy suppresses verified semantic findings', async () => {
  const base = baseResult({ policy: { schemaVersion: '1.0', disabledRuleIds: ['SOLID-S01'], inlineIgnores: {}, departures: [] } });
  const reviewed = await runTwoPassReview({ baseResult: base, force: true, llmClient: { async callJson({ system }) {
    return system.includes('adversarial code review verifier')
      ? { verdicts: [{ index: 0, verdict: 'verified', reason: 'Concrete coupling.' }] }
      : { candidates: [candidate()], dismissedSignals: [] };
  } } });
  assert.equal(reviewed.findings.length, 0);
  assert.equal(reviewed.suppressed[0].reason, 'rule-disabled');
});

test('serialized inline and configured departures suppress semantic findings with their reason', async () => {
  for (const policy of [
    { schemaVersion: '1.0', disabledRuleIds: [], inlineIgnores: { 'src/a.ts': [{ ruleId: 'SOLID-S01', line: 1, endLine: 1, reason: 'Existing facade is intentional.' }] }, departures: [] },
    { schemaVersion: '1.0', disabledRuleIds: [], inlineIgnores: {}, departures: [{ rule: 'SOLID-S01', path: 'src/**', symbol: 'Thing.run', reason: 'Tracked until migration.', id: 'D-1' }] },
  ]) {
    const base = baseResult({ policy });
    const reviewed = await runTwoPassReview({ baseResult: base, force: true, llmClient: { async callJson({ system }) {
      return system.includes('adversarial code review verifier')
        ? { verdicts: [{ index: 0, verdict: 'verified', reason: 'Concrete coupling.' }] }
        : { candidates: [candidate()], dismissedSignals: [] };
    } } });
    assert.equal(reviewed.findings.length, 0);
    assert.match(reviewed.suppressed[0].reason, /Existing facade|Tracked until migration/);
  }
});

test('unversioned policy and fabricated evidence cannot certify a candidate', async () => {
  for (const mutate of [
    (base) => { delete base.reviewPolicy; },
    (base) => { base.prepareContext.changedContext['src/a.ts'].sourceLines[1].text = 'different source'; },
  ]) {
    const base = baseResult();
    mutate(base);
    let calls = 0;
    const reviewed = await runTwoPassReview({ baseResult: base, force: true, llmClient: { async callJson() { calls += 1; return { candidates: [candidate()], dismissedSignals: [] }; } } });
    assert.equal(calls, base.reviewPolicy ? 1 : 0);
    assert.equal(reviewed.findings.length, 0);
    assert.equal(reviewed.llmReview.incomplete, true);
    assert.equal(reviewed.llmReview.verifiedCount, 0);
  }
});

test('a candidate range cannot bridge source lines omitted from its request', async () => {
  const base = baseResult();
  base.prepareContext.changedContext['src/a.ts'].sourceLines = base.prepareContext.changedContext['src/a.ts'].sourceLines.filter((entry) => entry.line !== 3);
  let calls = 0;
  const reviewed = await runTwoPassReview({ baseResult: base, force: true, llmClient: { async callJson() {
    calls += 1;
    return { candidates: [{ ...candidate(), endLine: 4 }], dismissedSignals: [] };
  } } });
  assert.equal(calls, 1);
  assert.equal(reviewed.llmReview.incomplete, true);
  assert.equal(reviewed.llmReview.verifiedCount, 0);
});

test('verified semantic evidence merges into a matching mechanical issue without losing its explanation', async () => {
  const mechanical = { ruleId: 'SOLID-S01', principle: 'S', tier: 'signal', file: 'src/a.ts', line: 2, symbol: 'Thing.run', message: 'Mechanical finding.', whyItHurts: 'Existing explanation.', minimalRefactor: '' };
  const base = baseResult({ findings: [mechanical] });
  const reviewed = await runTwoPassReview({ baseResult: base, force: true, llmClient: { async callJson({ system }) {
    return system.includes('adversarial code review verifier')
      ? { verdicts: [{ index: 0, verdict: 'verified', reason: 'Confirmed.' }] }
      : { candidates: [candidate()], dismissedSignals: [] };
  } } });
  assert.equal(reviewed.findings.length, 1);
  assert.equal(mechanical.whyItHurts, 'Existing explanation.');
  assert.equal(reviewed.llmReview.mergedCount, 1);
  assert.equal(reviewed.llmReview.addedCount, 0);
  assert.match(reviewed.findings[0].whyItHurts, /Existing explanation/);
  assert.match(reviewed.findings[0].whyItHurts, /Changing transport/);
  assert.equal(reviewed.findings[0].reviewVerdict.status, 'verified');
  assert.equal(reviewed.llmReview.verifiedCount, 1);
});

test('distinct verified issues on the same line survive identity deduplication', async () => {
  const base = baseResult();
  const reviewed = await runTwoPassReview({ baseResult: base, force: true, llmClient: { async callJson({ system }) {
    return system.includes('adversarial code review verifier')
      ? { verdicts: [{ index: 0, verdict: 'verified', reason: 'Issue one.' }, { index: 1, verdict: 'verified', reason: 'Issue two.' }] }
      : { candidates: [candidate(), { ...candidate(), symbol: 'Thing.save', message: 'A separate actor relationship.' }], dismissedSignals: [] };
  } } });
  assert.equal(reviewed.findings.length, 2);
  assert.deepEqual(reviewed.findings.map((item) => item.symbol), ['Thing.run', 'Thing.save']);
  assert.equal(reviewed.llmReview.admittedCount, 2);
  assert.equal(reviewed.llmReview.verifiedCount + reviewed.llmReview.disprovedCount + reviewed.llmReview.pendingCount, 2);
});

test('unsupported and incomplete inputs skip before provider setup with distinct reasons', async t => {
  for (const [file, text, reason] of [['app.py', 'print(1)', 'skip-unsupported'], ['app.ts', 'const a = ;', 'skip-incomplete']]) {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'review-skip-'));
    t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
    await fs.writeFile(path.join(repoRoot, file), text);
    let calls = 0;
    const automatic = await reviewSolid({ repoRoot, scanAll: true, provider: 'unavailable' });
    const direct = await runTwoPassReview({ baseResult: automatic, llmClient: { async callJson() { calls += 1; } } });
    for (const report of [automatic, direct]) {
      assert.equal(report.llmReview.reason, reason);
      assert.equal(report.llmReview.incomplete, reason === 'skip-incomplete');
      assert.equal(report.llmReview.passes, 0);
    }
    assert.equal(calls, 0);
  }
});

test('missing policy fields prevent transmission even when the response would be empty', async () => {
  for (const key of ['departures', 'inlineIgnores', 'disabledRuleIds']) {
    const base = baseResult();
    delete base.reviewPolicy[key];
    let calls = 0;
    const result = await runTwoPassReview({ baseResult: base, llmClient: {
      async callJson() { calls += 1; return { candidates: [] }; },
    } });
    assert.equal(calls, 0);
    assert.equal(result.llmReview.incomplete, true);
    assert.equal(result.llmReview.reason, 'invalid-review-policy');
  }
});

test('a grounded quote cannot admit fabricated evidence or an invalid dismissal alongside it', async () => {
  const valid = candidate();
  for (const extra of ['src/a.ts:2 fabricated quote', 'src/b.ts:2 line 2 source marker', 'src/a.ts:8 not supplied']) {
    let calls = 0;
    const result = await runTwoPassReview({ baseResult: baseResult(), llmClient: {
      async callJson() {
        calls += 1;
        return { candidates: [{ ...valid, evidence: [...valid.evidence, extra] }],
          dismissedSignals: [{ line: 2, file: valid.file, reason: 'Missing rule' }, { ...valid, line: 11, reason: 'Wrong line' }] };
      },
    } });
    assert.equal(calls, 1);
    assert.equal(result.llmReview.rejectedCount, 1);
    assert.equal(result.llmReview.incomplete, true);
    assert.deepEqual(result.llmReview.dismissedSignals, []);
  }
});

test('the first oversized source and oversized request metadata never reach the provider', async () => {
  for (const key of ['source', 'metadata']) {
    const base = baseResult();
    if (key === 'source') base.prepareContext.changedContext['src/a.ts'].sourceLines[0].text = 'x'.repeat(8000);
    else base.diff = { range: 'x'.repeat(8000) };
    let calls = 0;
    const result = await runTwoPassReview({ baseResult: base, maxContextChars: 4000, llmClient: {
      async callJson() { calls += 1; return { candidates: [] }; },
    } });
    assert.equal(calls, 0);
    assert.equal(result.llmReview.passes, 0);
    assert.equal(result.llmReview.incomplete, true);
    assert.deepEqual(result.llmReview.omissions, [{ file: 'src/a.ts', stage: 'review', reason: 'request-budget' }]);
    for (const format of ['terminal', 'markdown']) assert.match(formatReport(format, result), /request-budget/);
  }
});

test('preparation and sharded requests agree on eligible root files, generated sources and tests', async t => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'review-groups-'));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  await fs.mkdir(path.join(repoRoot, 'src', 'service'), { recursive: true });
  const expected = ['a.ts', 'b.ts', ...Array.from({ length: 14 }, (_, i) => 'src/service/f' + i + '.ts')];
  for (const file of expected) await fs.writeFile(path.join(repoRoot, file), 'export const x = 1;\n');
  await fs.writeFile(path.join(repoRoot, 'a.ts'), "import './b';\n");
  await fs.writeFile(path.join(repoRoot, 'b.ts'), "import './a';\n");
  await fs.writeFile(path.join(repoRoot, 'ignored.test.ts'), 'export const testFile = 0;\n');
  await fs.writeFile(path.join(repoRoot, 'machine.ts'), '// @generated\nexport const generated = true;\n');
  const base = await checkSolid({ repoRoot, scanAll: true, includePrepareContext: true });
  assert.equal(base.prepareContext.recommendedReviewMode, 'sharded-by-subsystem');
  assert.deepEqual(Object.keys(base.prepareContext.changedContext).sort(), expected.sort());
  const sent = [];
  const result = await runTwoPassReview({ baseResult: base, llmClient: {
    async callJson({ user }) {
      const payload = JSON.parse(user.split('<untrusted_pr_diff>\n')[1].split('\n</untrusted_pr_diff>')[0]);
      sent.push(payload.changedFiles.map(item => item.file).sort());
      return { candidates: [] };
    },
  } });
  assert.equal(result.llmReview.incomplete, false);
  assert.deepEqual(sent.sort(), Object.values(base.prepareContext.subsystems).map(group => group.sort()).sort());
  assert.deepEqual(base.prepareContext.subsystems['.'], ['a.ts', 'b.ts']);
});

test('exact source omission ranges survive preparation and appear in both review reports', async t => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'review-clipped-'));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(repoRoot, 'long.ts'), 'void 1;\n'.repeat(150));
  const result = await reviewSolid({ repoRoot, scanAll: true, forceLlm: true, llmClient: {
    async callJson() { return { candidates: [] }; },
  } });
  const omission = result.llmReview.omissions[0];
  assert.equal(omission.count, 30);
  assert.deepEqual(omission.ranges, [{ start: 121, end: 150 }]);
  assert.equal(omission.stage, 'source');
  for (const format of ['terminal', 'markdown']) assert.match(formatReport(format, result), /source-lines-omitted/);
});

test('native provider conflicts fail before requests and HTTP errors omit response bodies', async () => {
  const baseUrl = 'http://localhost:9000/v1';
  const env = { SOLID_LLM_BASE_URL: baseUrl, SOLID_LLM_PROVIDER: 'gemini' };
  assert.throws(() => resolveProviderConfig({ env }), /conflicting/);
  assert.throws(() => resolveProviderConfig({ provider: 'openai', baseUrl, env: {} }), /conflicting/);
  assert.throws(() => resolveProviderConfig({ provider: 'gemini', apiKey: 'sk-ant-dummy', env: {} }), /conflict/);
  assert.throws(() => resolveProviderConfig({ baseUrl: baseUrl + '?token=sample', env: {} }), /base URL/);
  const config = resolveProviderConfig({ provider: 'openai-compatible', baseUrl, env });
  const client = createLlmClient(config, async () => new Response('private response body', { status: 400 }));
  assert.equal(client.origin, 'http://localhost:9000');
  await assert.rejects(client.callJson({ system: 'prompt', user: 'data' }), error =>
    error.status === 400 && !error.message.includes('private response body'));
});

test('only an exact verdict set can dispose of an admitted candidate after serialization', async () => {
  const valid = { index: 0, verdict: 'disproved', reason: 'One actor owns both operations.' };
  for (const verdicts of [undefined, [], [valid, valid], [{ ...valid, index: 1 }],
    [{ ...valid, verdict: 'unsure' }], [{ ...valid, reason: '' }], [valid]]) {
    let calls = 0;
    const base = JSON.parse(JSON.stringify(baseResult()));
    const result = await runTwoPassReview({ baseResult: base, llmClient: {
      async callJson() { return ++calls === 1 ? { candidates: [candidate()] } : { verdicts }; },
    } });
    const successful = verdicts?.length === 1 && verdicts[0] === valid;
    const review = JSON.parse(JSON.stringify(result.llmReview));
    assert.equal(calls, 2);
    assert.equal(review.incomplete, !successful);
    assert.equal(review.disprovedCount, Number(successful));
    assert.equal(review.pendingCount, Number(!successful));
    assert.equal(review.dismissedSignals.length, Number(successful));
    if (successful) assert.match(review.dismissedSignals[0].reason, /One actor owns/);
  }
});

test('each reviewer is limited to the exact paths in its own shard', async () => {
  const files = ['src/one/file.ts', 'src/two/file.ts'];
  const base = baseResult({ changedFiles: files });
  base.prepareContext.recommendedReviewMode = 'sharded-by-subsystem';
  let calls = 0;
  const result = await runTwoPassReview({ baseResult: base, llmClient: {
    async callJson({ user }) {
      calls += 1;
      const outside = files.find(file => !user.includes(file));
      return { candidates: [candidate(outside)] };
    },
  } });
  assert.equal(calls, 2);
  assert.equal(result.llmReview.rejectedCount, 2);
  assert.equal(result.llmReview.incomplete, true);
  assert.equal(result.llmReview.verifierShards, 0);
});

test('missing or empty packaged rubrics stop optional review before transmission and preserve the gate', async t => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-missing-rubric-'));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(repoRoot, 'a.ts'), "import './b';");
  await fs.writeFile(path.join(repoRoot, 'b.ts'), "import './a';");
  const readFile = fs.readFile;
  let mode = 'missing';
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (file instanceof URL && file.pathname.endsWith('/solid-pr-review/rubrics.md')) {
      if (mode === 'empty') return '   ';
      throw Object.assign(new Error('private read detail'), { code: mode === 'missing' ? 'ENOENT' : 'EACCES' });
    }
    return readFile(file, ...args);
  });
  const calls = [];
  const llmClient = { async callJson(request) { calls.push(request); return { candidates: [] }; } };
  const options = { repoRoot, scanAll: true, forceLlm: true, failOn: 'error', llmClient };
  for (mode of ['missing', 'denied', 'empty']) {
    const report = await reviewSolid(options);
    assert.equal(report.exitCode, 1);
    assert.ok(report.findings.some(item => item.ruleId === 'SOLID-D01'));
    assert.equal(report.llmReview.reason, 'rubrics-unavailable');
    assert.equal(report.llmReview.incomplete, true);
    assert.equal(report.llmReview.skipped, true);
    assert.equal(calls.length, 0);
    for (const format of ['json', 'markdown', 'terminal']) {
      const rendered = formatReport(format, report);
      assert.match(rendered, /rubrics-unavailable/);
      assert.doesNotMatch(rendered, /private read detail/);
    }
  }
  const supplied = await reviewSolid({ ...options, rubricsText: 'Explicit review method' });
  assert.equal(supplied.llmReview.incomplete, false);
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /Explicit review method/);
});
