import assert from 'node:assert/strict';
import test from 'node:test';
import { markdown } from '../skills/solid-pr-review/scripts/result.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const report = () => ({
  checkerCommit: 'c'.repeat(40), generation: 'generation-7',
  status: 'reviewed with limits', mode: 'single-pass', evidenceMode: 'bounded',
  diff: { baseCommit: base, headCommit: head, requestedBaseRef: 'main', headRef: 'topic', comparison: 'merge-base' },
  targetPrefix: '', summary: { carriedVerified: 1, carriedPending: 1, verified: 2, disproved: 1, pending: 1, unclear: 1 },
  mechanical: {
    analysisStatus: 'complete', exitCode: 1, failOn: 'warning', shouldFail: true,
    checks: [
      { id: 'SOLID-D01', status: 'reported', active: 1, departures: 0, resolved: 0 },
      { id: 'SOLID-L01', status: 'no reported delta or finding', active: 0, departures: 0, resolved: 0 },
    ],
    findings: [{ ruleId: 'SOLID-D01', file: 'src/effect.ts', line: 8, message: 'Eager module cycle includes this module.' }],
  },
  findings: [
    { id: 'candidate-open', ruleId: 'SOLID-D06', verdict: 'verified', harm: 'A disposed effect still updates state.',
      correction: 'Return a cleanup function that cancels the request before the effect is disposed.',
      citations: [{ file: 'src/effect.ts', line: 14, text: '  setState(result);' }], verifier: 'Reviewer B',
      observed: 'The request callback invokes setState after unmount.', note: 'No disposed guard or cleanup is present.' },
    { id: 'candidate-approved', ruleId: 'SOLID-S01', verdict: 'verified', departureId: 4,
      harm: 'This boundary owns the adapter.', correction: 'Move adapter creation to a factory.', citations: [], verifier: 'Reviewer B', note: 'Verified.' },
    { id: 'candidate-pending', ruleId: 'SOLID-O02', verdict: 'pending', harm: 'Extension may require editing this switch.',
      correction: 'Use a registry.', citations: [], verifier: 'Reviewer B', note: 'Awaiting evidence.' },
  ],
  dismissed: [{ id: 'candidate-disproved', ruleId: 'SOLID-I02', verdict: 'disproved', harm: 'Claim disproved.',
    correction: 'Unneeded.', citations: [], verifier: 'Reviewer B', note: 'Callers use the narrow interface.' }],
  questions: [{ id: 'SOLID-D03', group: 'effects', question: 'Is the module boundary intentional?', reason: 'No policy evidence.' }],
  groups: [{ name: 'effects', reviewer: 'Reviewer A', files: ['src/effect.ts'], filesRead: ['src/effect.ts'],
    items: [{ id: 'SOLID-D06', status: 'fail', reason: 'The callback survives disposal.' }] }],
  history: { previousReportHash: 'd'.repeat(64), records: [
    { state: 'unassessed', verdict: 'verified', previouslyVerified: true, key: 'old-verified',
      ruleId: 'SOLID-L03', file: 'src/old.ts', line: 5, reason: 'Not revisited.' },
    { state: 'unassessed', verdict: 'pending', previouslyVerified: false, key: 'old-pending',
      ruleId: 'SOLID-D05', file: 'src/other.ts', line: 9, reason: 'Still awaiting review.' },
  ] },
  omissions: [{ side: 'head', file: 'src/effect.ts', reason: 'bounded excerpt', required: true }],
});

test('separates breaches, verified approvals, dismissed claims, uncertainty and coverage', () => {
  const value = report();
  value.omissions = [{ reason: 'supporting context omitted', count: 100 }];
  const output = markdown(value);
  const outcome = output.slice(0, output.indexOf('## Mechanical result'));
  assert.ok(outcome.includes(base) && outcome.includes(head));
  assert.match(outcome, /1 active, complete, exit 1.*threshold .warning. breached/i);
  assert.match(outcome, /1 verified open, 1 approved, 1 pending, 1 unclear, 1 disproved/);
  assert.match(outcome, /carried open: 1 verified, 1 pending/);
  assert.match(outcome, /1 limiting omission record/);
  assert.match(output, /supporting context omitted .100 files./);
  assert.ok(outcome.includes('[Follow-up questions](unclear.md)'));
  assert.match(outcome, /Address the mechanical threshold breach/);
  assert.match(outcome, /Address 1 carried verified finding/);
  assert.match(outcome, /Resolve the pending or unclear questions/);
  assert.match(outcome, /Check the \[coverage limits\]/);
  assert.match(output, /### candidate-disproved \/ disproved/);
});

test('links the first open finding to its correction and preserves literal source in detail', () => {
  const value = report();
  Object.assign(value.mechanical, { failOn: 'none', shouldFail: false, exitCode: 0 });
  value.findings[0].correction = 'Cancel <request> before disposal.';
  value.findings[0].citations[0].text = '| raw *source*';
  const output = markdown(value);
  const outcome = output.slice(0, output.indexOf('## Mechanical result'));
  assert.ok(outcome.includes('**SOLID-D06** at `src/effect.ts:14`'));
  assert.ok(outcome.includes('A disposed effect still updates state. Cancel \\<request\\> before disposal.'));
  assert.ok(output.includes('`| raw *source*`'));
});

function skipped(mode) {
  const value = report();
  Object.assign(value, { mode, status: mode, groups: [], findings: [], questions: [], dismissed: [], omissions: [] });
  value.summary = { verified: 0, disproved: 0, pending: 0, unclear: 0, carriedPending: 0, carriedVerified: 0 };
  value.history.records = [];
  Object.assign(value.mechanical, { shouldFail: false, exitCode: 0, findings: [], checks: [] });
  return value;
}

test('keeps the observed threshold result visible when analysis is incomplete', () => {
  const value = skipped('skip-incomplete');
  const result = value.mechanical;
  Object.assign(result, { analysisStatus: 'incomplete', exitCode: 2 });
  assert.match(markdown(value), /Threshold `warning` untriggered.*incomplete analysis/);
  result.shouldFail = true;
  result.findings = report().mechanical.findings;
  const outcome = markdown(value).split('## Mechanical result')[0];
  assert.match(outcome, /Threshold `warning` breached.*incomplete analysis/);
  assert.match(outcome, /Address the mechanical threshold breach/);
  assert.match(outcome, /Check the \[coverage limits\]/);
});

test('puts an empty-range warning before branch-readiness guidance', () => {
  const value = skipped('skip-no-source');
  value.diff.baseCommit = value.diff.headCommit;
  const output = markdown(value);
  const warning = output.indexOf('effective base and head are identical');
  assert.ok(warning >= 0 && warning < output.indexOf('## Outcome'));
});

test('distinguishes unsupported and no-source skip guidance', () => {
  const unsupported = markdown(skipped('skip-unsupported'));
  assert.match(unsupported, /Use a language-specific review for the unsupported changes/);
  assert.doesNotMatch(unsupported, /No surviving source was available/);
  const value = skipped('skip-no-source');
  value.evidenceMode = 'full-local';
  const outcome = markdown(value).split('## Mechanical result')[0];
  assert.match(outcome, /No surviving source was available for assessment/);
  assert.match(outcome, /Evidence mode is `full-local`/);
  assert.doesNotMatch(outcome, /Full snapshot-consistent local source was supplied/);
});

test('identifies the first finding when several verified findings are open', () => {
  const value = report();
  value.findings.push({ ...value.findings[0], id: 'candidate-second', ruleId: 'SOLID-D05', harm: 'A second verified harm.' });
  value.summary.verified++;
  const outcome = markdown(value).split('## Mechanical result')[0];
  assert.match(outcome, /First of 2 verified open findings — \*\*SOLID-D06\*\*/);
});
