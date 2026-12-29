import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSolid } from '../src/index.mjs';
import { groupSubsystems } from '../src/core/prepare.mjs';
import { assemble, markdown, unclear } from '../skills/solid-pr-review/scripts/result.mjs';
import { digest, primaryAnchor } from '../skills/solid-pr-review/scripts/scope.mjs';

const workflow = fileURLToPath(new URL('../skills/solid-pr-review/scripts/workflow.mjs', import.meta.url));
const checker = 'a'.repeat(40);
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const write = async (file, value) => fs.writeFile(file, JSON.stringify(value));

function completeReview(review, { recordFilesRead = false } = {}) {
  for (const group of review.groups) {
    group.reviewer = 'reviewer';
    if (recordFilesRead) group.filesRead = [...group.files];
    for (const item of group.items) {
      item.status = 'pass';
      item.reason = 'Reviewed the complete supplied source and supporting context.';
    }
  }
}

test('groupSubsystems splits oversized flat directories and deep monorepo subtrees into balanced groups', () => {
  const flat = Array.from({ length: 101 }, (_, i) => `src/lib/file_${String(i).padStart(3, '0')}.ts`);
  const flatGroups = groupSubsystems(flat);
  const flatCounts = Object.values(flatGroups).map(list => list.length);
  assert.equal(Object.keys(flatGroups).length, 7);
  assert.ok(flatCounts.every(count => count <= 15));
  assert.deepEqual(Object.values(flatGroups).flat().sort(), flat.sort());

  const monorepo = [
    ...Array.from({ length: 12 }, (_, i) => `packages/api/src/controllers/c${i}.ts`),
    ...Array.from({ length: 12 }, (_, i) => `packages/api/src/services/s${i}.ts`),
  ];
  const monoGroups = groupSubsystems(monorepo);
  assert.deepEqual(Object.keys(monoGroups).sort(), ['packages/api/src/controllers', 'packages/api/src/services']);
  assert.equal(monoGroups['packages/api/src/controllers'].length, 12);
  assert.equal(monoGroups['packages/api/src/services'].length, 12);
});

test('local full-source workflow supplies >200-line files, snapshot-consistent callers/tests, deleted source, and filesRead', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-local-full-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const outDir = path.join(root, 'durable-reviews');
  await fs.mkdir(project);
  const env = { ...process.env, XDG_STATE_HOME: path.join(root, 'xdg-state') };
  delete env.SOLID_CHECKER_SHA;
  delete env.SOLID_REVIEW_DIR;
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args,
  ], { cwd: project, env, encoding: 'utf8' }).trim();
  const put = async (rel, text) => {
    const dest = path.join(project, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, text);
  };

  git('init', '-q', '-b', 'main');
  await put('src/contract.ts', 'export interface Store { read(): string }\n');
  await put('src/old_adapter.ts', 'export function legacyReset() { return 1; }\n');
  await put('src/caller.ts', "import { runLate } from './long_service.js';\nexport const invoke = () => runLate();\n");
  await put('tests/long_service.test.ts', "import { runLate } from '../src/long_service.js';\nexport const check = () => runLate();\n");
  await put('src/long_service.ts', 'export function runLate() { return "ok"; }\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');

  const padding = Array.from({ length: 195 }, (_, i) => `export const pad_${i} = ${i};`).join('\n');
  const targetLine = '  sharedState = value;';
  const longSource = [
    "import type { Store } from './contract.js';",
    'let sharedState = "";',
    padding,
    'export async function runLate(value = "x", store?: Store) {',
    targetLine,
    '  await Promise.resolve();',
    '  return store ? store.read() : sharedState;',
    '}',
    '',
  ].join('\n');
  await put('src/long_service.ts', longSource);
  await fs.rm(path.join(project, 'src/old_adapter.ts'));
  git('add', '-A');
  git('commit', '-qm', 'long change and deletion');
  const head = git('rev-parse', 'HEAD');

  // Mutate the working tree AFTER the commit to prove committed diff stays snapshot-consistent.
  await put('src/long_service.ts', 'export const mutatedWorktree = true;\n');

  const invoke = (...args) => {
    const res = spawnSync(process.execPath, [workflow, ...args], { cwd: project, env, encoding: 'utf8' });
    if (res.error) throw res.error;
    return res;
  };
  const startedRes = invoke('--target', project, '--diff', `${base}...${head}`, '--checker', checker, '--out', outDir);
  assert.equal(startedRes.status, 0, startedRes.stderr);
  const started = JSON.parse(startedRes.stdout);
  assert.equal(started.stage, 'review');
  assert.equal(started.evidenceMode, 'full-local');
  assert.ok(started.directory.startsWith(await fs.realpath(outDir)));

  const bundle = await read(path.join(started.directory, 'bundle.json'));
  const entry = bundle.prepareContext.changedContext['src/long_service.ts'];
  assert.equal(entry.omittedLines, 0);
  assert.ok(entry.sourceLines.length >= 200);
  const lateRow = entry.sourceLines.find(row => row.text === targetLine);
  assert.ok(lateRow && lateRow.line > 195, 'line past 120 must be supplied and citable');
  assert.ok(bundle.prepareContext.additionalContext['src/contract.ts'], 'direct import included');
  assert.ok(bundle.prepareContext.additionalContext['src/caller.ts'], 'direct caller included');
  assert.ok(bundle.prepareContext.additionalContext['tests/long_service.test.ts'], 'direct test included');
  assert.ok(bundle.prepareContext.deletedContext['src/old_adapter.ts'], 'deleted base source included');

  const reviewFile = path.join(started.directory, 'review.json');
  const review = await read(reviewFile);
  completeReview(review, { recordFilesRead: true });
  review.groups[0].filesRead.push('src/caller.ts', 'tests/long_service.test.ts');
  const d06 = review.groups[0].items.find(i => i.id === 'SOLID-D06');
  Object.assign(d06, {
    status: 'fail',
    reason: 'Module-level sharedState is overwritten across await.',
    candidates: [{
      citations: [
        { file: 'src/long_service.ts', line: lateRow.line, text: targetLine },
        { file: 'src/caller.ts', line: 2, text: 'export const invoke = () => runLate();' },
        { file: 'src/old_adapter.ts', line: 1, text: 'export function legacyReset() { return 1; }' },
      ],
      harm: 'Concurrent calls to runLate overwrite sharedState across the await.',
      correction: 'Keep state local to each invocation.',
    }],
  });
  await write(reviewFile, review);
  const queued = JSON.parse(invoke('--resume', started.directory).stdout);
  assert.equal(queued.stage, 'verify');

  const verifyFile = path.join(started.directory, 'verify.json');
  const verification = await read(verifyFile);
  assert.equal(verification.decisions[0].candidate.correction, undefined);
  assert.equal(verification.decisions[0].candidate.reviewer, undefined);
  Object.assign(verification.decisions[0], {
    verifier: 'independent-verifier',
    observed: 'runLate writes module-level sharedState before awaiting and reads it after.',
    verdict: 'disproved',
    note: 'Disproved in fixture to verify reconciled group status in report.md.',
  });
  await write(verifyFile, verification);

  const completed = JSON.parse(invoke('--resume', started.directory).stdout);
  assert.equal(completed.stage, 'complete');
  const reportText = await fs.readFile(completed.report, 'utf8');
  assert.match(reportText, /Full snapshot-consistent local source was supplied/);
  assert.match(reportText, /\| SOLID-D06 \| fail \| pass \(disproved in verification\) \|/);
  assert.match(reportText, /`src\/long_service\.ts:/, 'paths render cleanly in code spans without backslash-escaped underscores');
  assert.doesNotMatch(reportText, /long\\_service/);
  assert.match(reportText, /Files read:/);

  // Confirm that default storage (without --out) uses XDG_STATE_HOME cleanly outside the repo.
  const defaultRun = invoke('--target', project, '--diff', `${base}...${head}`, '--checker', checker);
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  const defaultState = JSON.parse(defaultRun.stdout);
  assert.ok(defaultState.directory.startsWith(path.join(await fs.realpath(path.join(root, 'xdg-state')), 'solid-principles-check', 'reviews')));
});

test('full-source preparation still supplies readable files and context when unrelated files are incomplete', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-local-incomplete-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'broken.ts'), "import './missing.js';\nexport const x = 1;\n");
  await fs.writeFile(path.join(root, 'dep.ts'), 'export const dep = 1;\n');
  await fs.writeFile(path.join(root, 'good.ts'), "import { dep } from './dep.js';\nexport const good = () => dep;\n");
  const prepared = await checkSolid({ repoRoot: root, scanAll: true, includePrepareContext: true, fullSource: true });
  assert.equal(prepared.analysisStatus, 'incomplete');
  assert.equal(prepared.exitCode, 2);
  assert.equal(prepared.prepareContext.evidenceMode, 'full-local');
  assert.equal(prepared.prepareContext.changedContext['good.ts'].omittedLines, 0);
  assert.equal(prepared.prepareContext.changedContext['dep.ts'].omittedLines, 0);
});

test('carried unassessed verified findings appear in summary and unclear.md', () => {
  const hash = letter => letter.repeat(64);
  const sha = letter => letter.repeat(40);
  const makeScope = (snapshot, found) => {
    const file = 'src/context_service.ts';
    const text = 'const gw = new Gateway();';
    const context = {
      snapshotId: hash(snapshot), evidenceMode: 'full-local',
      changedContext: { [file]: { sourceKind: 'snapshot', changeRanges: [], sourceLines: [{ line: 2, text }],
        structuralOmissions: {}, omittedLines: 0, omittedChangeRanges: 0 } },
      renamedFiles: {}, omittedFiles: [], recommendedReviewMode: 'single-pass',
    };
    const group = { name: 'all', files: [file], reviewer: 'reviewer', items: [{ id: 'SOLID-D03', status: found ? 'fail' : 'pass', reason: 'Checked.' }] };
    const bundle = {
      repoRoot: '/project', targetPrefix: '', diff: null,
      coverage: { omissions: [], unsupportedCodeFiles: [] }, analysisStatus: 'complete',
      findings: [], suppressed: [], resolved: [], disabledRuleIds: [],
      reviewPolicy: { hasLayerPolicy: false }, shouldFail: false, exitCode: 0, summary: {},
      policyImpacts: [], failOn: 'none', expiredDepartures: [],
    };
    const scope = { bundle, context, groups: [group], checkerCommit: sha('c'), generation: hash(snapshot), departures: [] };
    const decisions = found ? [{ id: 'cand', ruleId: 'SOLID-D03', group: 'all', verdict: 'verified',
      citations: [{ file, line: 2, text }], harm: 'Direct gateway construction.', correction: 'Inject gateway.',
      verifier: 'verifier', observed: 'Constructs Gateway directly.', note: 'Confirmed.' }] : [];
    return { scope, review: { groups: [group] }, decisions };
  };
  const first = makeScope('a', true);
  const prior = assemble(first.scope, first.review, hash('d'), first.decisions);
  const second = makeScope('b', false);
  const next = assemble(second.scope, second.review, hash('e'), second.decisions, { previous: prior });
  assert.equal(next.summary.carriedVerified, 1);
  assert.equal(next.status, 'reviewed with limits');
  assert.match(unclear(next), /Carried verified/);
  assert.doesNotMatch(unclear(next), /No open questions recorded/);
  assert.match(markdown(next), /carried open: 1 verified, 0 pending/);
  assert.match(markdown(next), /`src\/context_service\.ts:2`/);
});

test('primaryAnchor prefers changed/snapshot over bindingLines, and non-required omissions do not block resolution', () => {
  const editedImport = {
    sourceKind: 'changed',
    changeRanges: [{ start: 1, end: 2 }],
    bindingLines: [1],
    sourceLines: [{ line: 1, text: "import { db } from './ports/db.js';" }],
  };
  assert.equal(primaryAnchor(editedImport, 1), 'changed');
  assert.equal(primaryAnchor({ ...editedImport, sourceKind: 'snapshot', changeRanges: [] }, 1), 'snapshot');
  assert.equal(primaryAnchor({ ...editedImport, changeRanges: [{ start: 5, end: 5 }] }, 1), 'affected');

  const hash = letter => letter.repeat(64);
  const sha = letter => letter.repeat(40);
  const file = 'src/service.ts';
  const makeScope = (snapshot, found, source, { omissions = [], renamedFiles = {}, filePath = file, base = 'a', head = 'b' } = {}) => {
    const context = {
      snapshotId: hash(snapshot), evidenceMode: 'full-local',
      changedContext: { [filePath]: { sourceKind: 'changed', changeRanges: [{ start: 1, end: 1 }],
        bindingLines: [1], sourceLines: [{ line: 1, text: source }],
        structuralOmissions: {}, omittedLines: 0, omittedChangeRanges: 0 } },
      renamedFiles, omittedFiles: [], recommendedReviewMode: 'single-pass',
    };
    const group = { name: 'all', files: [filePath], reviewer: 'reviewer', items: [{ id: 'SOLID-D03', status: found ? 'fail' : 'pass', reason: 'Checked.' }] };
    const bundle = {
      repoRoot: '/project', targetPrefix: '', diff: { baseCommit: sha(base), headCommit: sha(head) },
      coverage: { omissions, unsupportedCodeFiles: [] }, analysisStatus: 'complete',
      findings: [], suppressed: [], resolved: [], disabledRuleIds: [],
      reviewPolicy: { hasLayerPolicy: false }, shouldFail: false, exitCode: 0, summary: {},
      policyImpacts: [], failOn: 'none', expiredDepartures: [],
    };
    const scope = { bundle, context, groups: [group], checkerCommit: sha('c'), generation: hash(snapshot), departures: [] };
    const decisions = found ? [{ id: 'cand', ruleId: 'SOLID-D03', group: 'all', verdict: 'verified',
      citations: [{ file: filePath, line: 1, text: source }], harm: 'Direct infra import.', correction: 'Import port.',
      verifier: 'verifier', observed: 'Imports concrete infra module.', note: 'Confirmed.' }] : [];
    return { scope, review: { groups: [group] }, decisions };
  };

  // Run 1 has an informational non-required omission (installed-package-import) on the file.
  const first = makeScope('a', true, "import { db } from './infra/db.js';", {
    omissions: [{ file, side: 'head', stage: 'resolution', reason: 'installed-package-import', required: false, line: 2, specifier: './node_modules/pkg' }],
  });
  const prior = assemble(first.scope, first.review, hash('d'), first.decisions);
  assert.ok(Object.keys(prior.history.sources).length === 1, 'informational omissions must not suppress history.sources');

  // Run 2 edits line 1 (which is both changed and in bindingLines) and resolves the finding.
  const fixedLine = "import { db } from './ports/db.js';";
  const second = makeScope('b', false, fixedLine, {
    base: 'b', head: 'c',
    omissions: [{ file, side: 'head', stage: 'resolution', reason: 'installed-package-import', required: false, line: 2, specifier: './node_modules/pkg' }],
  });
  const resolutions = {
    generation: second.scope.generation,
    previousReportHash: digest(prior),
    resolutions: [{ key: prior.findings[0].key, reviewer: 'reviewer', reason: 'Switched to port.', citations: [{ file, line: 1, text: fixedLine }] }],
  };
  const resolved = assemble(second.scope, second.review, hash('e'), [], { previous: prior, resolutions });
  assert.equal(resolved.history.records[0].state, 'resolved');

  // Renamed file that is present in changedContext gets the accurate unassessed reason (not "missing or outside").
  const renamedUnassessed = makeScope('b', false, fixedLine, {
    filePath: 'src/renamed_service.ts',
    base: 'b', head: 'c',
    renamedFiles: { 'src/renamed_service.ts': file },
  });
  const unassessed = assemble(renamedUnassessed.scope, renamedUnassessed.review, hash('f'), [], { previous: prior });
  assert.equal(unassessed.history.records[0].state, 'unassessed');
  assert.doesNotMatch(unassessed.history.records[0].reason, /missing or outside/);
  assert.match(unassessed.history.records[0].reason, /No explicit passing review/);
});

test('bounded prepare preserves surrounding context around deletion-only hunks past line 120', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-deletion-context-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args,
  ], { cwd: root, encoding: 'utf8' });
  const padding = Array.from({ length: 132 }, (_, i) => `export const p_${i} = ${i};`).join('\n');
  const before = [
    padding,
    'export async function lateWork() {',
    '  let state = 0;',
    '  state = 1;',
    '  const removedLine = true;',
    '  await Promise.resolve();',
    '  return state;',
    '}',
    '',
  ].join('\n');
  const after = before.replace('  const removedLine = true;\n', '');
  git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(root, 'late.ts'), before);
  git('add', '.');
  git('commit', '-qm', 'base');
  await fs.writeFile(path.join(root, 'late.ts'), after);

  const bounded = await checkSolid({ repoRoot: root, includePrepareContext: true });
  const entry = bounded.prepareContext.changedContext['late.ts'];
  const lines = new Set(entry.sourceLines.map(r => r.line));
  assert.ok(lines.has(133), 'enclosing function header included');
  assert.ok(lines.has(134), 'adjacent state declaration included');
  assert.ok(lines.has(136), 'adjacent await line included');
});

test('workflow --bundle allows remote ancestor repoRoot and --resume rejects malformed records cleanly', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-bundle-ancestor-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const storage = path.join(root, 'reviews');
  await fs.mkdir(project);
  const env = { ...process.env, SOLID_REVIEW_DIR: storage };
  delete env.SOLID_CHECKER_SHA;
  await fs.writeFile(path.join(project, 'a.ts'), 'export const a = 1;\n');
  const prepared = await checkSolid({ repoRoot: project, scanAll: true, includePrepareContext: true });
  const remoteBundle = path.join(root, 'remote-bundle.json');
  // Remote runner repoRoot is an ancestor of local storage (and not a local Git repo).
  await write(remoteBundle, { ...prepared, repoRoot: path.dirname(root) });

  const invoke = (...args) => spawnSync(process.execPath, [workflow, ...args], { cwd: root, env, encoding: 'utf8' });
  const startedRes = invoke('--bundle', remoteBundle, '--checker', checker);
  assert.equal(startedRes.status, 0, startedRes.stderr);
  const started = JSON.parse(startedRes.stdout);
  assert.equal(started.stage, 'review');

  // Malformed review.json produces a clean error instead of a raw TypeError.
  const reviewFile = path.join(started.directory, 'review.json');
  const validReview = await read(reviewFile);
  await write(reviewFile, { generation: validReview.generation });
  const badReview = invoke('--resume', started.directory);
  assert.equal(badReview.status, 2);
  assert.match(badReview.stderr, /Malformed review\.json/);
  assert.doesNotMatch(badReview.stderr, /TypeError/);

  // Malformed verify.json produces a clean error instead of a raw TypeError.
  await write(reviewFile, validReview);
  await write(path.join(started.directory, 'verify.json'), { generation: validReview.generation });
  const badVerify = invoke('--resume', started.directory);
  assert.equal(badVerify.status, 2);
  assert.match(badVerify.stderr, /Malformed verify\.json/);
  assert.doesNotMatch(badVerify.stderr, /TypeError/);
});
