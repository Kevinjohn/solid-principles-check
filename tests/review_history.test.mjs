import assert from 'node:assert/strict';
import test from 'node:test';
import { assemble, unclear, markdown } from '../skills/solid-pr-review/scripts/result.mjs';
import { validateResolutions } from '../skills/solid-pr-review/scripts/history.mjs';
import { digest } from '../skills/solid-pr-review/scripts/scope.mjs';
import { run } from '../skills/solid-pr-review/scripts/report.mjs';
import { readiness } from '../bin/gate.mjs';

const hash = letter => letter.repeat(64);
const sha = letter => letter.repeat(40);
const file = 'src/quote.ts';
const text = 'const gateway = new Gateway();';
const ruleId = 'SOLID-D03';

function fixture({ path = file, line = 2, source = text, verdict = 'verified', found = true,
  status = 'pass', project = '/project', base = 'a', head = 'b', snapshot = 'a',
  rename = {}, omissions = [], analysis = 'complete' } = {}) {
  const entry = { sourceKind: 'changed', changeRanges: [{ start: line, end: line }], sourceLines: [{ line, text: source }], structuralOmissions: {},
    omittedLines: 0, omittedChangeRanges: 0 };
  const context = { snapshotId: hash(snapshot), changedContext: { [path]: entry },
    renamedFiles: rename, omittedFiles: [], recommendedReviewMode: 'single-pass' };
  const group = { name: 'all', files: [path], reviewer: 'reviewer', items: [{ id: ruleId, status }] };
  const bundle = { repoRoot: project, targetPrefix: '', diff: { baseCommit: sha(base), headCommit: sha(head) },
    coverage: { omissions, unsupportedCodeFiles: [] }, analysisStatus: analysis, findings: [],
    suppressed: [], resolved: [], disabledRuleIds: [], reviewPolicy: { hasLayerPolicy: false },
    shouldFail: false, exitCode: 0, summary: {}, policyImpacts: [], failOn: 'none', expiredDepartures: [] };
  const scope = { bundle, context, groups: [group], checkerCommit: sha('c'), generation: hash(snapshot), departures: [] };
  const decisions = found ? [{ id: 'candidate', ruleId, verdict, citations: [{ file: path, line, text: source }],
    harm: 'Concrete coupling.', correction: 'Inject the gateway.', verifier: 'verifier', note: 'Checked.' }] : [];
  return { scope, review: { groups: [group] }, decisions };
}

function build(f, options = {}) {
  return assemble(f.scope, f.review, hash('d'), f.decisions, options);
}

function confirm(previous, current, overrides = {}) {
  const entry = previous.history.records[0];
  return { generation: current.scope.generation, previousReportHash: digest(previous),
    resolutions: [{ key: entry.key, reviewer: 'reviewer', reason: 'The current implementation uses an injected gateway.',
      citations: [{ file, line: 2, text: 'return gateway.quote();' }], ...overrides }] };
}

test('stable keys survive line shifts, changed review wording and a verified rename', () => {
  const first = build(fixture());
  const secondFixture = fixture({ line: 20, snapshot: 'b', head: 'c', base: 'b' });
  secondFixture.decisions[0].harm = 'A different description of the same risk.';
  const second = build(secondFixture, { previous: first });
  assert.equal(second.history.records[0].state, 'persisting');
  assert.match(markdown(second), /1 persisting, 0 resolved, 0 dismissed. Unassessed from earlier reviews: 0 verified/);
  assert.equal(second.findings[0].key, first.findings[0].key);
  const renamed = build(fixture({ path: 'src/new.ts', rename: { 'src/new.ts': file },
    snapshot: 'c', base: 'c', head: 'd' }), { previous: second });
  assert.equal(renamed.history.records[0].state, 'persisting');
  assert.equal(renamed.findings[0].key, first.findings[0].key);
  assert.match(renamed.history.records[0].file, /new.ts/);
});

test('missing, partial and unconfirmed reviews carry open findings across repeated runs', () => {
  const first = build(fixture());
  const partial = build(fixture({ found: false, snapshot: 'b', base: 'b', head: 'c',
    omissions: [{ file, reason: 'bounded' }] }), { previous: first });
  assert.equal(partial.history.records[0].state, 'unassessed');
  assert.match(partial.history.records[0].reason, /coverage/);
  const again = build(fixture({ path: 'src/other.ts', found: false, snapshot: 'c', base: 'b', head: 'd' }),
    { previous: partial });
  assert.equal(again.history.records[0].key, first.findings[0].key);
  assert.equal(again.history.records[0].state, 'unassessed');
  assert.deepEqual(readiness(again, true).reasons, ['unassessed-violations']);
  assert.match(again.history.records[0].reason, /missing|outside/);
});

test('only explicit current, passing same-file evidence can resolve a verified finding', () => {
  const first = build(fixture());
  const current = fixture({ found: false, source: 'return gateway.quote();', snapshot: 'b', base: 'b', head: 'c' });
  const resolutions = confirm(first, current);
  const resolved = build(current, { previous: first, resolutions });
  assert.equal(resolved.history.records[0].state, 'resolved');
  assert.match(markdown(resolved), /0 persisting, 1 resolved, 0 dismissed/);
  assert.equal(readiness(resolved, true).ready, true);
  assert.match(resolved.history.records[0].reason, /injected/);
  assert.equal(resolved.history.records[0].resolution.reviewer, 'reviewer');
  assert.equal(resolved.history.records[0].resolution.citations[0].text, 'return gateway.quote();');
  assert.match(resolved.history.previousReportHash, /^[a-f0-9]{64}$/);
  assert.equal(build(current, { previous: resolved }).history.records.length, 0);
  assert.throws(() => build(current, { previous: first, resolutions: confirm(first, current, { reviewer: 'other' }) }),
    /resolutions\[0\].*current group reviewer/);
  for (const change of [{ citations: [{ file, line: 2, text: 'wrong' }] },
    { citations: [{ file: 'src/other.ts', line: 2, text: 'return gateway.quote();' }] }]) {
    assert.throws(() => build(current, { previous: first, resolutions: confirm(first, current, change) }), /Resolution needs/);
  }
  assert.throws(() => build(current, { previous: first, resolutions: { ...resolutions, previousReportHash: hash('e') } }), /Stale/);
  current.review.groups[0].items[0].status = 'unclear';
  assert.throws(() => build(current, { previous: first, resolutions }), /Resolution needs/);
});

test('pending, omitted, unrelated and out-of-scope evidence cannot close findings', () => {
  const first = build(fixture({ verdict: 'pending' }));
  const current = fixture({ found: false, source: 'return gateway.quote();', snapshot: 'b', base: 'b', head: 'c' });
  assert.throws(() => build(current, { previous: first, resolutions: confirm(first, current) }), /Resolution needs/);
  const verified = build(fixture());
  for (const options of [{ project: '/another' }, { path: 'src/other.ts' }, { analysis: 'incomplete' },
    { omissions: [{ file, reason: 'omitted' }] }]) {
    const next = fixture({ found: false, source: 'return gateway.quote();', snapshot: 'b', base: 'b', head: 'c', ...options });
    assert.throws(() => build(next, { previous: verified, resolutions: confirm(verified, next) }), /Resolution needs/);
    assert.equal(build(next, { previous: verified }).history.records[0].state, 'unassessed');
  }
});

test('ambiguous anchors do not match or resolve and keys remain unique', () => {
  const first = build(fixture());
  const next = fixture({ snapshot: 'b', base: 'b', head: 'c' });
  next.decisions.push({ ...next.decisions[0], id: 'other', citations: [{ file, line: 9, text }] });
  const result = build(next, { previous: first });
  assert.deepEqual(result.history.records.map(r => r.state), ['new', 'new', 'unassessed']);
  assert.equal(new Set(result.history.records.map(r => r.key)).size, 3);
  assert.match(result.history.records[2].reason, /ambiguous/);
  assert.doesNotThrow(() => build(fixture({ found: false, snapshot: 'c', base: 'c', head: 'd' }), { previous: result }));
});

test('different project or unproven lineage cannot match even identical anchors', () => {
  const first = build(fixture());
  for (const opts of [{ project: '/other', snapshot: 'b', base: 'b', head: 'c' },
    { snapshot: 'b', base: 'x', head: 'c' }]) {
    const next = build(fixture(opts), { previous: first });
    assert.deepEqual(next.history.records.map(r => r.state), ['new', 'unassessed']);
    assert.notEqual(next.findings[0].key, first.findings[0].key);
  }
  const legacy = structuredClone(first);
  delete legacy.history;
  delete legacy.projectId;
  delete legacy.findings[0].key;
  const migrated = build(fixture({ snapshot: 'b', base: 'b', head: 'c' }), { previous: legacy });
  assert.equal(migrated.history.records[0].state, 'persisting');
  const unrelated = build(fixture({ snapshot: 'b', base: 'x', head: 'c' }), { previous: legacy });
  assert.deepEqual(unrelated.history.records.map(r => r.state), ['new', 'unassessed']);
});

test('invalid previous reports and malformed command options are rejected', () => {
  const first = build(fixture());
  assert.throws(() => build(fixture(), { previous: {} }), /compatible previous/);
  const bad = structuredClone(first);
  bad.history.records[0].origin.snapshotId = 'bad';
  assert.throws(() => build(fixture(), { previous: bad }), /Invalid history origin/);
  const missing = structuredClone(first);
  missing.history.records = [];
  assert.throws(() => build(fixture(), { previous: missing }), /does not match findings/);
  assert.throws(() => run(['queue', 'bundle', sha('a'), 'run', '--previous', 'file']), /Usage/);
  assert.throws(() => run(['build', 'bundle', sha('a'), 'run', '--previous']), /Usage/);
});

test('unrelated omissions do not prevent resolution, but unchanged lines do', () => {
  const first = build(fixture());
  const current = fixture({ found: false, source: 'return gateway.quote();', snapshot: 'b', base: 'b', head: 'c',
    omissions: [{ file: 'tests/quote.test.ts', reason: 'unsupported language' }] });
  const resolutions = confirm(first, current);
  assert.equal(build(current, { previous: first, resolutions }).history.records[0].state, 'resolved');
  current.scope.context.changedContext[file].changeRanges = [{ start: 5, end: 5 }];
  assert.throws(() => build(current, { previous: first, resolutions }), /changed line/);
});

test('working-tree inventories and diffs retain known-project continuity', () => {
  for (const mode of ['all', 'diff']) {
    const first = fixture();
    const next = fixture({ snapshot: 'b', head: 'c' });
    first.scope.bundle.diff = mode === 'all' ? null : { baseCommit: sha('a'), headCommit: null };
    next.scope.bundle.diff = mode === 'all' ? null : { baseCommit: sha('a'), headCommit: null };
    const previous = build(first);
    const result = build(next, { previous });
    assert.equal(result.history.records[0].state, 'persisting');
    assert.equal(result.findings[0].key, previous.findings[0].key);
  }
});

test('out-of-hunk structural summaries do not hide a cited correction, but truncated source blocks it', () => {
  const prior = build(fixture());
  const fixed = fixture({ found: false, source: 'return gateway.quote();', snapshot: 'b', base: 'b', head: 'c' });
  const excerpt = fixed.scope.context.changedContext[file];
  excerpt.structuralOmissions = { functions: 2 };
  const resolutions = confirm(prior, fixed);
  const review = build(fixed, { previous: prior, resolutions });
  assert.equal(review.history.records[0].state, 'resolved');
  assert.equal(review.omissions.length, 1);
  excerpt.omittedLines = 1;
  assert.throws(() => build(fixed, { previous: prior, resolutions }), /Resolution needs/);
});

test('duplicate quotes stay open on repeated comparisons without recycling a key', () => {
  const pair = fixture();
  pair.decisions.push({ ...pair.decisions[0], id: 'other', citations: [{ file, line: 9, text }] });
  let prior = build(pair);
  const keys = prior.findings.map(item => item.key);
  for (let i = 0; i < 2; i++) {
    prior = build(structuredClone(pair), { previous: structuredClone(prior) });
    const records = prior.history.records;
    assert.equal(new Set(records.map(r => r.key)).size, records.length);
    assert.deepEqual(records.map(r => r.key), keys);
    assert.ok(records.every(entry => entry.state === 'persisting'));
  }
});

test('reviewing the same snapshot or quoting the same offending line cannot establish a fix', () => {
  const first = build(fixture());
  const current = fixture({ found: false, source: 'return gateway.quote();' });
  const resolutions = confirm(first, current);
  assert.throws(() => build(current, { previous: first, resolutions }), /Resolution needs/);
  const unchanged = fixture({ found: false, snapshot: 'c' });
  const stale = confirm(first, unchanged, { citations: [{ file, line: 2, text }] });
  assert.throws(() => build(unchanged, { previous: first, resolutions: stale }), /Resolution needs/);
  stale.resolutions[0].citations[0].unrelated = 'extra';
  assert.throws(() => build(unchanged, { previous: first, resolutions: stale }), /resolution citation/);
  const carried = build(current, { previous: first }).history.records[0];
  assert.equal(carried.harm, first.findings[0].harm);
  assert.equal(carried.correction, first.findings[0].correction);
});

test('significant spaces inside a source literal do not match a different call', () => {
  const prior = build(fixture({ source: "send('a  b')" }));
  const again = build(fixture({ source: "send('a b')", snapshot: 'c' }), { previous: prior });
  assert.deepEqual(again.history.records.map(entry => entry.state), ['new', 'unassessed']);
});

test('a change in another file cannot resolve an unchanged inventory finding', () => {
  const prior = fixture();
  const next = fixture({ snapshot: 'b', found: false });
  for (const f of [prior, next]) {
    f.scope.bundle.diff = null;
    const excerpt = f.scope.context.changedContext[file];
    excerpt.sourceKind = 'snapshot';
    excerpt.sourceLines.push({ line: 3, text: 'return gateway.quote();' });
  }
  const previous = build(prior);
  const resolutions = confirm(previous, next, { citations: [{ file, line: 3, text: 'return gateway.quote();' }] });
  assert.throws(() => build(next, { previous, resolutions }), /Resolution needs/);
});

test('approved caller evidence can support a resolution but cannot serve as its primary proof', () => {
  const prior = build(fixture());
  const current = fixture({ found: false, source: 'return gateway.quote();', snapshot: 'b', base: 'b', head: 'c' });
  const caller = { file: 'src/caller.ts', line: 42, text: 'const gateway = injected;' };
  current.scope.context.additionalContext = { [caller.file]: { sourceLines: [{ line: caller.line, text: caller.text }] } };
  const resolutions = confirm(prior, current);
  const citations = resolutions.resolutions[0].citations;
  citations.push(caller);
  current.review.groups[0].filesRead = [file];
  assert.throws(() => build(current, { previous: prior, resolutions }), /filesRead/);
  current.review.groups[0].filesRead.push(caller.file);
  assert.deepEqual(build(current, { previous: prior, resolutions }).history.records[0].resolution.citations, citations);
  caller.text = 'invented';
  assert.throws(() => build(current, { previous: prior, resolutions }), /Citation must match/);
  caller.text = 'const gateway = injected;';
  citations.reverse();
  assert.throws(() => build(current, { previous: prior, resolutions }), /Resolution needs/);
});

test('ambiguous matches across snapshots stop growing on an exact replay', () => {
  const prior = build(fixture());
  const pair = fixture({ snapshot: 'b' });
  pair.decisions.push({ ...pair.decisions[0], id: 'other', citations: [{ file, line: 9, text }] });
  const changed = build(pair, { previous: prior });
  const again = build(structuredClone(pair), { previous: changed });
  assert.deepEqual(again.history.records.map(r => r.key), changed.history.records.map(r => r.key));
  assert.deepEqual(again.history.records.map(r => r.state), ['persisting', 'persisting', 'unassessed']);
});

test('cumulative and inventory fixes need fresh evidence even if the excerpt changed', () => {
  for (const inventory of [false, true]) {
    const before = fixture();
    const after = fixture({ snapshot: 'b', head: 'c', found: false });
    const stale = { file, line: 3, text: 'export const version = 1;' };
    const guard = { file, line: 1, text: 'if (gateway) return gateway.quote();' };
    for (const f of [before, after]) {
      const excerpt = f.scope.context.changedContext[file];
      excerpt.sourceLines.push({ line: 3, text: stale.text });
      excerpt.changeRanges = [{ start: 1, end: 4 }];
      if (inventory) {
        f.scope.bundle.diff = null;
        excerpt.sourceKind = 'snapshot';
      }
    }
    const previous = build(before);
    const lines = after.scope.context.changedContext[file].sourceLines;
    lines.push({ line: 4, text: '// unrelated' });
    const resolve = citation => build(after, { previous, resolutions: confirm(previous, after, { citations: [citation] }) });
    assert.throws(() => resolve(stale), /Resolution needs/);
    lines.unshift({ line: 1, text: guard.text });
    assert.equal(resolve(guard).history.records[0].state, 'resolved');
    before.scope.context.changedContext[file].omittedLines = 1;
    const limited = build(before);
    assert.throws(() => build(after, { previous: limited,
      resolutions: confirm(limited, after, { citations: [guard] }) }), /Resolution needs/);
  }
});

test('a cumulative deletion needs a new boundary, even when the endpoint survives', () => {
  const before = fixture();
  const after = fixture({ found: false, snapshot: 'c', head: 'c', source: 'return gateway.quote();' });
  const endpoint = { line: 3, text: 'return gateway.quote();' };
  const old = before.scope.context.changedContext[file];
  old.sourceLines.push(endpoint);
  const current = after.scope.context.changedContext[file];
  current.changeRanges = [];
  current.deletionRanges = [{ start: 2, end: 2 }];
  const resolve = () => {
    const previous = build(before);
    return build(after, { previous, resolutions: confirm(previous, after) });
  };
  assert.equal(resolve().history.records[0].state, 'resolved');
  old.deletionRanges = [{ start: 3, end: 3 }];
  assert.throws(resolve, /Resolution needs/);
});

test('a finding in another file does not prevent a file-specific passing review', () => {
  const previous = build(fixture());
  const other = 'src/other.ts';
  for (const sharded of [false, true]) {
    const next = fixture({ path: other, snapshot: 'b', base: 'b', head: 'c', status: 'fail' });
    const fixed = fixture({ found: false, source: 'return gateway.quote();' });
    next.scope.context.changedContext[file] = fixed.scope.context.changedContext[file];
    const group = next.review.groups[0];
    group.items[0].candidates = next.decisions;
    if (sharded) {
      const separate = { ...fixed.review.groups[0], name: 'fixed' };
      next.review.groups.push(separate);
      next.scope.groups.push(separate);
    } else group.files.push(file);
    const resolutions = confirm(previous, next);
    const result = build(next, { previous, resolutions });
    assert.deepEqual(result.history.records.map(item => item.state), ['new', 'resolved']);
    assert.equal(result.findings[0].citations[0].file, other);
    if (!sharded) {
      group.items[0].candidates = [{ citations: [{ file, line: 2, text: 'return gateway.quote();' }] }];
      assert.throws(() => build(next, { previous, resolutions }), /Resolution needs/);
    }
  }
});

test('only an independently disproved matching pending claim leaves follow-up', () => {
  const previous = build(fixture({ verdict: 'pending' }));
  const next = fixture({ verdict: 'disproved' });
  const result = build(next, { previous });
  assert.equal(result.dismissed[0].key, previous.findings[0].key);
  assert.equal(result.history.records[0].state, 'dismissed');
  assert.equal(build(fixture({ found: false }), { previous: result }).history.records.length, 0);
  next.decisions[0].harm = 'A different problem.';
  const open = build(next, { previous });
  assert.equal(open.history.records[0].state, 'unassessed');
  assert.match(unclear(open), /Concrete coupling/);
  assert.doesNotMatch(unclear(open), /No open questions/);
  assert.equal(open.status, 'reviewed with limits');
});

test('older reports with duplicate unassessed entries retain their active keys without further growth', () => {
  const pair = fixture();
  pair.decisions.push({ ...pair.decisions[0], id: 'other', citations: [{ file, line: 9, text }] });
  pair.scope.context.changedContext[file].sourceLines.push({ line: 9, text });
  let previous = build(pair);
  previous.history.records.push(...previous.history.records.map((entry, i) => ({
    ...entry, key: ruleId + '-' + String(i).repeat(24), state: 'unassessed',
  })));
  const keys = previous.history.records.map(r => r.key);
  for (let i = 0; i < 3; i++) {
    previous = build(structuredClone(pair), { previous });
    assert.deepEqual(previous.history.records.map(r => r.key), keys);
    assert.deepEqual(previous.history.records.map(r => r.state), ['persisting', 'persisting', 'unassessed', 'unassessed']);
  }
});

test('a dismissal at another occurrence cannot close a pending claim after an edit', () => {
  const before = fixture({ verdict: 'pending' });
  before.scope.context.changedContext[file].sourceLines.push({ line: 9, text });
  const next = fixture({ verdict: 'disproved', line: 9, snapshot: 'b', head: 'c' });
  next.scope.context.changedContext[file].sourceLines.push({ line: 2, text }, { line: 11, text: '// unrelated' });
  const report = build(next, { previous: build(before) });
  assert.equal(report.history.records[0].state, 'unassessed');
  assert.equal(report.dismissed[0].key, undefined);
  assert.match(unclear(report), /Carried pending/);
});

test('a duplicate anchor on an identical or edited snapshot cannot steal an earlier finding key', () => {
  const first = fixture({ line: 2, source: 'reset();' });
  first.scope.context.changedContext[file].sourceLines.push({ line: 5, text: 'reset();' });
  const prior = build(first);

  // Identical snapshot, different occurrence (line 5 instead of line 2).
  const sameSnap = fixture({ line: 5, source: 'reset();' });
  sameSnap.scope.context.changedContext[file].sourceLines.unshift({ line: 2, text: 'reset();' });
  const sameResult = build(sameSnap, { previous: prior });
  assert.deepEqual(sameResult.history.records.map(r => r.state), ['new', 'unassessed']);
  assert.notEqual(sameResult.findings[0].key, prior.findings[0].key);
  assert.equal(sameResult.history.records[1].key, prior.findings[0].key);

  // Edited snapshot where both occurrences still exist in sourceLines.
  const editedSnap = fixture({ line: 5, source: 'reset();', snapshot: 'b', base: 'b', head: 'c' });
  editedSnap.scope.context.changedContext[file].sourceLines.unshift({ line: 2, text: 'reset();' });
  const editedResult = build(editedSnap, { previous: prior });
  assert.deepEqual(editedResult.history.records.map(r => r.state), ['new', 'unassessed']);
  assert.notEqual(editedResult.findings[0].key, prior.findings[0].key);
  assert.match(editedResult.history.records[1].reason, /ambiguous/);
});

test('a previously verified finding cannot vanish through a pending downgrade and still accepts a cited fix', () => {
  const first = build(fixture({ verdict: 'verified' }));
  const downgraded = build(fixture({ verdict: 'pending' }), { previous: first });
  assert.equal(downgraded.history.records[0].state, 'persisting');
  assert.equal(downgraded.history.records[0].verdict, 'pending');
  assert.equal(downgraded.history.records[0].previouslyVerified, true);

  // Attempt to dismiss the downgraded claim on run 3 must NOT erase the previously verified finding.
  const attempted = build(fixture({ verdict: 'disproved' }), { previous: downgraded });
  assert.equal(attempted.history.records[0].state, 'unassessed');
  assert.equal(attempted.history.records[0].key, first.findings[0].key);
  assert.equal(attempted.history.records[0].previouslyVerified, true);
  assert.equal(attempted.dismissed[0].key, undefined);
  assert.match(attempted.history.records[0].reason, /Previously verified/);

  // Run 4 still retains the finding; it never vanishes.
  const carried = build(fixture({ found: false }), { previous: attempted });
  assert.equal(carried.history.records.length, 1);
  assert.equal(carried.history.records[0].key, first.findings[0].key);
  assert.equal(carried.history.records[0].state, 'unassessed');

  // An actual cited fix on a newer snapshot resolves the downgraded previously-verified finding.
  const fixed = fixture({ found: false, source: 'return gateway.quote();', snapshot: 'b', base: 'b', head: 'c' });
  const resolved = build(fixed, { previous: downgraded, resolutions: confirm(downgraded, fixed) });
  assert.equal(resolved.history.records[0].state, 'resolved');
  assert.match(markdown(resolved), /0 persisting, 1 resolved, 0 dismissed/);
  assert.equal(resolved.history.records[0].key, first.findings[0].key);
});

test('an intermediate incomplete review preserves complete comparison evidence for a later inventory fix', () => {
  const makeInv = (opts = {}) => {
    const f = fixture(opts);
    f.scope.bundle.diff = null;
    f.scope.context.changedContext[file].sourceKind = 'snapshot';
    return f;
  };
  const first = build(makeInv({ snapshot: 'a' }));
  const incomplete = build(makeInv({ snapshot: 'a', analysis: 'incomplete' }), { previous: first });
  assert.equal(incomplete.history.records[0].state, 'persisting');
  assert.equal(incomplete.history.records[0].evidenceHash, first.history.records[0].evidenceHash);
  assert.ok(incomplete.history.sources[incomplete.history.records[0].evidenceHash]);

  const fixed = makeInv({ found: false, source: 'return gateway.quote();', snapshot: 'b' });
  const resolved = build(fixed, { previous: incomplete, resolutions: confirm(incomplete, fixed) });
  assert.equal(resolved.history.records[0].state, 'resolved');
  assert.match(markdown(resolved), /0 persisting, 1 resolved, 0 dismissed/);
  assert.equal(resolved.history.records[0].key, first.findings[0].key);

  // An intermediate incomplete run where a new line was ALREADY added must not manufacture fix credit on run 3.
  const firstWithExtra = makeInv({ snapshot: 'a' });
  const baseline = build(firstWithExtra);
  const editedIncomplete = makeInv({ snapshot: 'b', analysis: 'incomplete' });
  editedIncomplete.scope.context.changedContext[file].sourceLines.push({ line: 3, text: 'return gateway.quote();' });
  const mid = build(editedIncomplete, { previous: baseline });
  const unchangedLater = makeInv({ found: false, snapshot: 'c', source: 'return gateway.quote();' });
  assert.throws(
    () => build(unchangedLater, { previous: mid, resolutions: confirm(mid, unchangedLater) }),
    /Resolution needs/,
  );
});

test('rename plus recreate, duplicate-anchor deletion, and forged resolved entries stay safe', () => {
  // 1. Rename a.ts -> b.ts and recreate a.ts: validateResolutions and assemble agree on target file (b.ts).
  const first = build(fixture({ path: 'src/a.ts' }));
  const next = fixture({ path: 'src/b.ts', found: false, source: 'return gateway.quote();', snapshot: 'b', base: 'b', head: 'c',
    rename: { 'src/b.ts': 'src/a.ts' } });
  next.scope.context.changedContext['src/a.ts'] = {
    sourceKind: 'changed', changeRanges: [{ start: 2, end: 2 }],
    sourceLines: [{ line: 2, text }], structuralOmissions: {}, omittedLines: 0, omittedChangeRanges: 0,
  };
  next.scope.groups[0].files.push('src/a.ts');
  next.review.groups[0].files.push('src/a.ts');
  const wrongTargetRes = confirm(first, next, { citations: [{ file: 'src/a.ts', line: 2, text }] });
  assert.throws(() => validateResolutions(wrongTargetRes, first, next.scope, next.review, []), /Resolution needs/);
  const rightTargetRes = confirm(first, next, { citations: [{ file: 'src/b.ts', line: 2, text: 'return gateway.quote();' }] });
  validateResolutions(rightTargetRes, first, next.scope, next.review, []);
  const built = build(next, { previous: first, resolutions: rightTargetRes });
  assert.equal(built.history.records[0].state, 'resolved');

  // 2. Deleting one of two identical lines prevents the surviving line from stealing the original key.
  const dupFirst = fixture({ line: 2, source: 'reset();' });
  dupFirst.scope.context.changedContext[file].sourceLines.push({ line: 5, text: 'reset();' });
  const dupPrior = build(dupFirst);
  const singleRemaining = fixture({ line: 5, source: 'reset();', snapshot: 'b', base: 'b', head: 'c' });
  const dupAfter = build(singleRemaining, { previous: dupPrior });
  assert.deepEqual(dupAfter.history.records.map(r => r.state), ['new', 'unassessed']);
  assert.notEqual(dupAfter.findings[0].key, dupPrior.findings[0].key);

  // 3. Forged never-verified resolved entry in a previous report is rejected.
  const forged = structuredClone(first);
  forged.history.records[0].state = 'resolved';
  forged.history.records[0].verdict = 'pending';
  delete forged.history.records[0].previouslyVerified;
  assert.throws(() => build(fixture({ found: false }), { previous: forged }), /Invalid previous resolution/);
});

test('legacy selection exclusions preserve history evidence, required omissions still limit it', () => {
  const omission = { file, side: 'base', stage: 'selection', reason: 'ignored-by-policy' };
  for (const required of [undefined, false, true]) {
    const report = build(fixture({ omissions: [{ ...omission, required }] }));
    const record = report.history.records[0];
    assert.equal(Boolean(report.history.sources[record.evidenceHash]), required !== true);
  }
});

function approved(f) {
  const [candidate] = f.decisions;
  const { file, line } = candidate.citations[0];
  f.scope.departures.push({ id: 1, ruleId, file, line, reason: 'Approved only at this site.' });
  candidate.departureId = 1;
  f.review.groups[0].items[0].status = 'departure';
  return f;
}

test('an approved refund construction cannot absorb the original buy blocker', () => {
  const first = build(fixture());
  const next = approved(fixture({ line: 6, head: 'c', snapshot: 'b' }));
  next.scope.context.changedContext[file].sourceLines.unshift({ line: 2, text: text + ' // buy' });
  next.decisions[0].harm = 'Coupling in refund.';
  const result = build(next, { previous: first });
  assert.deepEqual(result.history.records.map(r => r.state), ['new', 'unassessed']);
  assert.equal(result.history.records[1].key, first.findings[0].key);
  assert.deepEqual(readiness(result, true).reasons, ['unassessed-violations']);
  const repeated = build(next, { previous: result });
  assert.equal(repeated.summary.carriedVerified, 1);
  assert.equal(repeated.findings[0].key, result.findings[0].key);
});

test('an intervening move or pending review cannot transfer approval eligibility', () => {
  const first = build(fixture());
  for (const verdict of ['verified', 'pending']) {
    const moved = build(fixture({ line: 6, head: 'c', snapshot: 'b', verdict }), { previous: first });
    assert.equal(moved.findings[0].key, first.findings[0].key);
    const approvedLater = build(approved(fixture({ line: 6, head: 'd', snapshot: 'c' })), { previous: moved });
    assert.deepEqual(readiness(approvedLater, true).reasons, ['unassessed-violations']);
  }
  const disproved = build(approved(fixture({ line: 6, head: 'c', snapshot: 'b', verdict: 'disproved' })), { previous: first });
  assert.deepEqual(readiness(disproved, true).reasons, ['unassessed-violations']);
});

test('a same-site approval still covers the matching finding', () => {
  const first = build(fixture());
  const second = build(approved(fixture({ head: 'c', snapshot: 'b' })), { previous: first });
  assert.equal(second.findings[0].key, first.findings[0].key);
  assert.equal(readiness(second, true).ready, true);
});

test('a round trip cannot hide an intervening blocker under the first approval', () => {
  const first = build(approved(fixture()));
  const away = build(fixture({ line: 6, head: 'c', snapshot: 'b' }), { previous: first });
  const back = build(fixture({ head: 'd', snapshot: 'c' }), { previous: away });
  const repeated = build(approved(fixture({ head: 'e', snapshot: 'd' })), { previous: back });
  assert.deepEqual(readiness(repeated, true).reasons, ['unassessed-violations']);
});

test('a disproved departure cannot dismiss a pending claim through a rename', () => {
  const first = build(fixture({ verdict: 'pending' }));
  const next = approved(fixture({ path: 'src/new.ts', rename: { 'src/new.ts': file },
    snapshot: 'b', base: 'b', head: 'c', verdict: 'disproved' }));
  assert.deepEqual(readiness(build(next, { previous: first }), true).reasons, ['pending']);
  const same = build(approved(fixture({ verdict: 'disproved' })), { previous: first });
  assert.equal(readiness(same, true).ready, true);
});

test('portable rechecks survive a different checkout and rebase, but require new evidence to resolve', () => {
  const scoped = options => {
    const f = fixture(options);
    f.scope.bundle.reviewIdentity = hash('d');
    f.scope.context.evidenceMode = 'full-local';
    return f;
  };
  const previous = build(scoped({}));
  const moved = { project: '/different/checkout', base: 'c', head: 'd', snapshot: 'e' };
  const persisting = build(scoped(moved), { previous });
  assert.equal(persisting.findings[0].key, previous.findings[0].key);
  const gap = build(scoped({ ...moved, found: false }), { previous });
  assert.equal(gap.summary.carriedVerified, 1);
  const noFix = scoped({ ...moved, found: false });
  assert.throws(() => build(noFix, { previous, resolutions: confirm(previous, noFix) }), /Resolution needs/);
  const corrected = scoped({ ...moved, found: false, source: 'return gateway.quote();' });
  const fixed = build(corrected, { previous, resolutions: confirm(previous, corrected) });
  assert.equal(fixed.history.records[0].state, 'resolved');
  const standalone = build(fixture({ found: false }));
  assert.throws(() => build(corrected, { previous: standalone }), /identity differs/);
  assert.throws(() => build(fixture({ found: false }), { previous }), /identity differs/);
});

test('a deletion introduced only by rebasing cannot credit an unchanged surviving line', () => {
  const before = fixture();
  const after = fixture({ found: false, snapshot: 'c', base: 'd', head: 'e', source: 'return gateway.quote();' });
  before.scope.bundle.reviewIdentity = after.scope.bundle.reviewIdentity = hash('d');
  before.scope.context.evidenceMode = after.scope.context.evidenceMode = 'full-local';
  before.scope.context.changedContext[file].sourceLines.push(
    { line: 3, text: 'return gateway.quote();' }, { line: 4, text: '}' });
  const current = after.scope.context.changedContext[file];
  current.sourceLines.push({ line: 3, text: '}' }, { line: 4, text: '// unrelated' });
  current.changeRanges = [{ start: 4, end: 4 }];
  current.deletionRanges = [{ start: 2, end: 3 }];
  const previous = build(before);
  assert.throws(() => build(after, { previous, resolutions: confirm(previous, after) }), /Resolution needs/);
  after.scope.bundle.diff.baseCommit = previous.diff.headCommit;
  assert.equal(build(after, { previous, resolutions: confirm(previous, after) }).history.records[0].state, 'resolved');
});

test('rebase credit requires complete files on both sides even for untruncated bounded hunks', () => {
  for (const side of ['before', 'after']) {
    const before = fixture();
    const after = fixture({ found: false, snapshot: 'c', base: 'd', head: 'e', source: 'return gateway.quote();' });
    before.scope.bundle.reviewIdentity = after.scope.bundle.reviewIdentity = hash('d');
    before.scope.context.evidenceMode = side === 'before' ? 'bounded' : 'full-local';
    after.scope.context.evidenceMode = side === 'after' ? 'bounded' : 'full-local';
    const previous = build(before);
    assert.throws(() => build(after, { previous, resolutions: confirm(previous, after) }), /Resolution needs/);
    const gap = build(after, { previous });
    assert.equal(gap.summary.carriedVerified, 1);
    if (side === 'before') {
      // The intermediate full review did not re-establish the original finding.
      assert.throws(() => build(after, { previous: gap, resolutions: confirm(gap, after) }), /Resolution needs/);
    }
  }
});
