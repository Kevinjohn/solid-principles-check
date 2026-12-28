import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMarkdownReport } from '../src/reporters/markdown.mjs';
import { formatTerminalReport } from '../src/reporters/terminal.mjs';

function result(overrides = {}) {
  return {
    mode: 'diff',
    diff: { baseRef: 'main', headRef: 'feature', baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40) },
    changedFiles: ['src/api.ts'],
    targetPrefix: '',
    failOn: 'error',
    shouldFail: true,
    exitCode: 1,
    analysisStatus: 'complete',
    summary: { laws: 1, rules: 1, signals: 1, suppressed: 1, resolved: 1 },
    findings: [
      {
        ruleId: 'SOLID-I03', principle: 'I', tier: 'signal', file: 'src/api.ts', line: 12, endLine: 30,
        symbol: 'Api', message: 'This interface serves separate caller roles.',
        evidence: ['Reader caller calls [read, list].', 'Writer caller calls [create, update].'],
        whyItHurts: 'Changes to one caller role can break unrelated users.',
        minimalRefactor: 'Split Reader and Writer contracts.',
        metrics: { callerRoles: [{ methods: ['read', 'list'], callerCount: 2 }, { methods: ['create', 'update'], callerCount: 1 }], totalCallSites: 3 },
      },
      {
        ruleId: 'SOLID-L01', principle: 'L', tier: 'law', file: 'src/api.ts', line: 4, endLine: 8,
        symbol: 'Store.write', message: 'Required write operation unconditionally refuses work.',
        evidence: ['Store.write throws for every call.'], whyItHurts: 'The required operation cannot be used.',
        minimalRefactor: 'Implement write or do not claim the contract.',
      },
      {
        ruleId: 'SOLID-D02', principle: 'D', tier: 'rule', file: 'src/api.ts', line: 35, endLine: 36,
        symbol: 'api->infra', message: 'An outer layer imports an inner policy.',
        evidence: ['src/api.ts:35 imports the infrastructure adapter.'],
        minimalRefactor: 'Invert the dependency through a port.',
        delta: 'reactivated', previousDeparture: { reason: 'One-release exception expired.' },
      },
    ],
    resolved: [{ ruleId: 'SOLID-S04', principle: 'S', tier: 'signal', file: 'src/old.ts', line: 9, endLine: 13, message: 'Large function was split.', baseCommit: 'a'.repeat(40), headFile: 'src/new.ts' }],
    suppressed: [{ ruleId: 'SOLID-D04', principle: 'D', tier: 'signal', file: 'src/api.ts', line: 38, departure: { reason: 'Temporary adapter boundary.' } }],
    policyImpacts: [{ ruleId: 'SOLID-D02', principle: 'D', tier: 'rule', file: 'src/api.ts', line: 35, change: 'introduced', message: 'New layer rule affected this dependency.' }],
    coverage: {
      omissions: [
        { file: 'src/broken.ts', side: 'head', stage: 'parse', reason: 'parse-error', diagnostics: ['Unexpected token at line 2.'] },
        { file: 'src/api.ts', side: 'head', stage: 'policy', reason: 'invalid-inline-ignore', line: 41, message: 'Unknown rule identifier.' },
      ],
      unsupportedCodeFiles: ['src/native.py'],
      nonCodeChangedFiles: ['README.md'],
    },
    llmReview: { provider: 'offline', model: 'test', incomplete: true, passes: 2, verifiedCount: 1, disprovedCount: 0,
      failedShards: [{ name: 'packages/catalog', reason: 'request failed' }], truncatedFiles: ['src/large.ts'], omittedFiles: ['src/oversize.ts'] },
    ...overrides,
  };
}

test('Markdown preserves evidence, tiers, complete ranges, repository revisions, and partial coverage', () => {
  const previous = process.env.GITHUB_REPOSITORY;
  process.env.GITHUB_REPOSITORY = 'example/project';
  try {
    const markdown = formatMarkdownReport(result());
    assert.ok(markdown.indexOf('SOLID-L01') < markdown.indexOf('SOLID-D02'));
    assert.ok(markdown.indexOf('SOLID-D02') < markdown.indexOf('SOLID-I03'));
    assert.match(markdown, /src\/api\.ts:4-8/);
    assert.match(markdown, /blob\/b{40}\/src\/api\.ts#L4-L8/);
    assert.match(markdown, /blob\/a{40}\/src\/old\.ts#L9-L13/);
    assert.match(markdown, /Reader caller calls/);
    assert.match(markdown, /Caller role 2/);
    assert.match(markdown, /Why it matters/);
    assert.match(markdown, /Suggested change/);
    assert.match(markdown, /invalid-inline-ignore/);
    assert.match(markdown, /Unexpected token at line 2/);
    assert.match(markdown, /Unsupported code.*src\/native\.py/);
    assert.match(markdown, /Non-code change.*README\.md/);
    assert.match(markdown, /Failed review shard `packages\/catalog`/);
    assert.match(markdown, /Clipped from review context: `src\/large\.ts`/);
    assert.match(markdown, /Omitted from review context: `src\/oversize\.ts`/);
    assert.match(markdown, /### Policy impacts/);
    assert.match(markdown, /reactivated after an exception ended/);
    assert.match(markdown, /One-release exception expired/);
    assert.match(markdown, /Requested comparison.*effective commits/);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = previous;
  }
});

test('bounded Markdown keeps active laws before many resolutions and counts every omitted block', () => {
  const manyResolved = Array.from({ length: 1200 }, (_, index) => ({
    ruleId: 'SOLID-S04', principle: 'S', tier: 'signal', file: `src/old-${index}.ts`, line: 1, endLine: 2,
    message: `Resolved finding number ${index}.`, baseCommit: 'a'.repeat(40),
  }));
  const markdown = formatMarkdownReport(result({ resolved: manyResolved, findings: [result().findings[1]], policyImpacts: [], coverage: { omissions: [], unsupportedCodeFiles: [], nonCodeChangedFiles: [] }, suppressed: [], llmReview: null,
    reportUrls: { json: 'file:///tmp/report.json', sarif: 'https://example.test/reports/check.sarif' } }));
  assert.ok(markdown.length <= 60000);
  assert.match(markdown, /SOLID-L01/);
  assert.match(markdown, /Resolved SOLID Debt \(1200\)/);
  assert.match(markdown, /Comment detail omitted to stay within 60000 characters/);
  assert.match(markdown, /\d+ resolved block\(s\)/);
  const omitted = Number(markdown.match(/(\d+) resolved block\(s\)/)?.[1]);
  const included = (markdown.match(/This finding was present at the base revision/g) ?? []).length;
  assert.equal(included + omitted, 1200);
  assert.ok(!markdown.includes('<details>'));
  assert.match(markdown, /\[SARIF report\]\(<https:\/\/example\.test\/reports\/check\.sarif>\)/);
  assert.doesNotMatch(markdown, /file:\/\/tmp\/report\.json/);
});

test('filtered and partial results never claim a clean report', () => {
  const filtered = formatMarkdownReport(result({ findings: [], filters: { shownCount: 0, totalMatching: 12, hiddenBlockers: 2 }, shouldFail: true }));
  assert.match(filtered, /No claim about overall cleanliness/);
  assert.doesNotMatch(filtered, /No active SOLID findings were detected/);
  const partial = formatTerminalReport(result({ findings: [], analysisStatus: 'incomplete', exitCode: 2, shouldFail: false }), { color: false });
  assert.match(partial, /Analysis is incomplete/);
  assert.doesNotMatch(partial, /No active SOLID findings detected in scope/);
});

test('Markdown preserves punctuation in paths and omits repository links for invalid slugs', () => {
  const previous = process.env.GITHUB_REPOSITORY;
  process.env.GITHUB_REPOSITORY = 'invalid/repository/extra';
  try {
    const markdown = formatMarkdownReport(result({
      findings: [{ ruleId: 'SOLID-L01', principle: 'L', tier: 'law', file: 'src/a`b|c.ts', line: 7, message: 'A contract failure.' }],
      resolved: [], policyImpacts: [], suppressed: [], llmReview: null,
      coverage: { omissions: [], unsupportedCodeFiles: [], nonCodeChangedFiles: [] },
    }));
    assert.ok(markdown.includes('src/a`b&#124;c.ts:7'));
    assert.ok(!markdown.includes('https://github.com/invalid/repository/extra/blob/'));
  } finally {
    if (previous === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = previous;
  }
});

test('terminal report keeps textual tiers, ranges, caller evidence, coverage and review failures without color', () => {
  const output = formatTerminalReport(result(), { color: false });
  assert.match(output, /\[LAW\].*SOLID-L01.*src\/api\.ts:4-8/);
  assert.match(output, /\[RULE\].*SOLID-D02/);
  assert.match(output, /\[SIGNAL\].*SOLID-I03.*src\/api\.ts:12-30/);
  assert.match(output, /Reader caller calls/);
  assert.match(output, /parse-error/);
  assert.match(output, /Unsupported code: src\/native\.py/);
  assert.match(output, /Failed shard packages\/catalog/);
  assert.match(output, /Clipped from review context: src\/large\.ts/);
  assert.doesNotMatch(output, /\x1b\[/);
  const skipped = formatTerminalReport(result({ llmReview: { skipped: true, reason: 'skip-clean', provider: 'offline' } }), { color: false });
  assert.match(skipped, /skipped \(skip-clean\) — \$0/);
});
