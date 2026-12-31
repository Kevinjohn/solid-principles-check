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
import { checkPrimaryCitation } from '../skills/solid-pr-review/scripts/review.mjs';
import { digest, loadScope, primaryAnchor } from '../skills/solid-pr-review/scripts/scope.mjs';

const workflow = fileURLToPath(new URL('../skills/solid-pr-review/scripts/workflow.mjs', import.meta.url));
const checker = 'a'.repeat(40);
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const write = async (file, value) => fs.writeFile(file, JSON.stringify(value));

function completeReview(review) {
  for (const group of review.groups) {
    group.reviewer = 'reviewer';
    group.filesRead = [...group.files];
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

  // Truly balanced chunks: 16 -> [8, 8], 18 -> [9, 9].
  const sixteen = Array.from({ length: 16 }, (_, i) => `src/core/f${i}.ts`);
  assert.deepEqual(Object.values(groupSubsystems(sixteen)).map(g => g.length), [8, 8]);
  const eighteen = Array.from({ length: 18 }, (_, i) => `src/core/f${i}.ts`);
  assert.deepEqual(Object.values(groupSubsystems(eighteen)).map(g => g.length), [9, 9]);

  // Real directory named `src/core#1` must never collide with chunked `src/core` shards.
  const collisionInput = [...sixteen, 'src/core#1/real.ts'];
  const collisionGroups = groupSubsystems(collisionInput);
  assert.deepEqual(collisionGroups['src/core#1'], ['src/core#1/real.ts']);
  assert.deepEqual(Object.values(collisionGroups).flat().sort(), collisionInput.sort());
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
  completeReview(review);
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
  // Omitting a cited supporting/deleted file from filesRead must be rejected before queueing.
  await write(reviewFile, review);
  const missingRead = invoke('--resume', started.directory);
  assert.equal(missingRead.status, 2);
  assert.match(missingRead.stderr, /filesRead must cover every assigned group file and cited supporting file/);

  review.groups[0].filesRead.push('src/old_adapter.ts');
  await write(reviewFile, review);
  const queued = JSON.parse(invoke('--resume', started.directory).stdout);
  assert.equal(queued.stage, 'verify');

  const verifyFile = path.join(started.directory, 'verify.json');
  const verification = await read(verifyFile);
  assert.equal(verification.decisions[0].candidate.correction, undefined);
  assert.equal(verification.decisions[0].candidate.reviewer, undefined);
  Object.assign(verification.decisions[0], {
    verifier: 'independent-verifier',
    observed: 'Line 1\nLine 2',
    verdict: 'disproved',
    note: 'Disproved in fixture to verify single-line observed enforcement.',
  });
  await write(verifyFile, verification);
  const multilineObserved = invoke('--resume', started.directory);
  assert.equal(multilineObserved.status, 2);
  assert.match(multilineObserved.stderr, /single line/i);

  verification.decisions[0].observed = 'runLate writes module-level sharedState before awaiting and reads it after.';
  verification.decisions[0].note = 'Disproved in fixture to verify reconciled group status in report.md.';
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

  // Nested malformed review.json (`groups: [null]`) also throws a clean error instead of returning stage: review.
  await fs.rm(path.join(started.directory, 'verify.json'), { force: true });
  await write(reviewFile, { generation: validReview.generation, groups: [null] });
  const nestedBad = invoke('--resume', started.directory);
  assert.equal(nestedBad.status, 2);
  assert.match(nestedBad.stderr, /Malformed review\.json/);
  assert.doesNotMatch(nestedBad.stderr, /TypeError/);

  // Dangling symlink as --out fails cleanly instead of ENOENT crash, and --out inside local non-Git repoRoot or .git is blocked.
  const danglingOut = path.join(root, 'dangling-out');
  await fs.symlink(path.join(root, 'nonexistent-target'), danglingOut);
  const danglingRes = invoke('--bundle', remoteBundle, '--checker', checker, '--out', danglingOut);
  assert.equal(danglingRes.status, 2);
  assert.match(danglingRes.stderr, /broken symlink/i);

  const localBundle = path.join(root, 'local-bundle.json');
  await write(localBundle, prepared);
  const insideNonGitRepo = invoke('--bundle', localBundle, '--checker', checker, '--out', path.join(project, 'nested-out'));
  assert.equal(insideNonGitRepo.status, 2);
  assert.match(insideNonGitRepo.stderr, /outside the target/);

  const gitProject = path.join(root, 'git-project');
  await fs.mkdir(gitProject);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: gitProject });
  const insideGitDir = invoke('--bundle', remoteBundle, '--checker', checker, '--out', path.join(gitProject, '.git', 'reviews'));
  assert.equal(insideGitDir.status, 2);
  assert.match(insideGitDir.stderr, /outside the/);
});

test('deletion-only full-source diff reports skip-no-source and skips oversized or generated deleted files cleanly', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-deleted-full-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args,
  ], { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(root, 'a_huge.ts'), Array.from({ length: 7000 }, (_, i) => `export const line_${i} = ${i} + "${'x'.repeat(55)}";`).join('\n') + '\n');
  await fs.writeFile(path.join(root, 'b_generated.ts'), '// @generated\nexport const gen = 1;\n');
  await fs.writeFile(path.join(root, 'c_empty.ts'), '   \n');
  await fs.writeFile(path.join(root, 'z_small.ts'), 'export function keepDeletedVisible() { return 1; }\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  await fs.rm(path.join(root, 'a_huge.ts'));
  await fs.rm(path.join(root, 'b_generated.ts'));
  await fs.rm(path.join(root, 'c_empty.ts'));
  await fs.rm(path.join(root, 'z_small.ts'));

  const prepared = await checkSolid({ repoRoot: root, includePrepareContext: true, fullSource: true });
  assert.equal(prepared.prepareContext.recommendedReviewMode, 'skip-no-source');
  assert.ok(prepared.prepareContext.deletedContext['z_small.ts'], 'oversized a_huge.ts must not starve smaller z_small.ts');
  assert.equal(prepared.prepareContext.deletedContext['a_huge.ts'], undefined);
  assert.equal(prepared.prepareContext.deletedContext['b_generated.ts'], undefined);
  assert.equal(prepared.prepareContext.deletedContext['c_empty.ts'], undefined);
  const reasons = prepared.prepareContext.omittedFiles.map(item => `${item.file}:${item.reason}`);
  assert.ok(reasons.includes('a_huge.ts:deleted-source-unavailable'));
  assert.ok(!reasons.includes('b_generated.ts:deleted-source-unavailable'));
  assert.ok(!reasons.includes('c_empty.ts:deleted-source-unavailable'));
});

test('full-source supporting context includes sibling .d.ts declarations, prioritizes imports over tests, and rejects --context', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-full-support-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.mkdir(path.join(root, 'tests'), { recursive: true });
  await fs.writeFile(path.join(root, 'src/db.js'), 'export function query() { return []; }\n');
  await fs.writeFile(path.join(root, 'src/db.d.ts'), 'export declare function query(): string[];\n');
  await fs.writeFile(path.join(root, 'src/service.ts'), "import { query } from './db.js';\nexport const run = () => query();\n");
  await fs.writeFile(path.join(root, 'src/caller.ts'), "import { run } from './service.js';\nexport const handle = () => run();\n");
  await fs.writeFile(path.join(root, 'tests/service.test.ts'), "import { run } from '../src/service.js';\nexport const t = () => run();\n");
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args,
  ], { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'base');
  await fs.writeFile(path.join(root, 'src/service.ts'), "import { query } from './db.js';\nexport const run = () => query().slice();\n");

  const prepared = await checkSolid({ repoRoot: root, includePrepareContext: true, fullSource: true });
  assert.ok(prepared.prepareContext.additionalContext['src/db.js']);
  assert.ok(prepared.prepareContext.additionalContext['src/db.d.ts'], 'sibling declarationPath must be included');
  assert.ok(prepared.prepareContext.additionalContext['src/caller.ts']);
  assert.ok(prepared.prepareContext.additionalContext['tests/service.test.ts']);

  await assert.rejects(
    checkSolid({
      repoRoot: root,
      includePrepareContext: true,
      fullSource: true,
      prepareContextRequest: { snapshotId: 'a'.repeat(64), ranges: [] },
    }),
    /Cannot combine fullSource with prepareContextRequest/,
  );
});

test('result formatting escapes pipes once, reconciles surviving departures, and preserves complete local status', () => {
  const hash = letter => letter.repeat(64);
  const sha = letter => letter.repeat(40);
  const file = 'src/service.ts';
  const textA = 'const mode = a | b;';
  const textB = 'const cache = {};';
  const context = {
    snapshotId: hash('a'), evidenceMode: 'full-local',
    changedContext: { [file]: { sourceKind: 'snapshot', changeRanges: [],
      sourceLines: [{ line: 1, text: textA }, { line: 2, text: textB }],
      structuralOmissions: {}, omittedLines: 0, omittedChangeRanges: 0 } },
    renamedFiles: {}, omittedFiles: [], recommendedReviewMode: 'single-pass',
  };
  const group = {
    name: 'all', files: [file], reviewer: 'reviewer',
    items: [{ id: 'SOLID-D06', status: 'fail', reason: 'A | B check.' }],
  };
  const bundle = {
    repoRoot: '/project', targetPrefix: '', diff: null,
    coverage: {
      omissions: [{ file: 'tests/a.test.mjs', side: 'head', stage: 'selection', reason: 'ignored-by-policy', required: false }],
      unsupportedCodeFiles: [],
    },
    analysisStatus: 'complete', findings: [], suppressed: [], resolved: [], disabledRuleIds: [],
    reviewPolicy: { hasLayerPolicy: false }, shouldFail: false, exitCode: 0, summary: {},
    policyImpacts: [], failOn: 'none', expiredDepartures: [],
  };
  const scope = {
    bundle, context, groups: [group], checkerCommit: sha('c'), generation: hash('a'),
    departures: [{ id: 7, ruleId: 'SOLID-D06', file, line: 1, reason: 'Approved' }],
  };
  const decisions = [
    { id: 'c1', ruleId: 'SOLID-D06', group: 'all', verdict: 'verified', departureId: 7,
      citations: [{ file, line: 1, text: textA }], harm: 'Uses a | b', correction: 'Fix a | b',
      verifier: 'v', observed: 'Reads a | b', note: 'Confirmed' },
    { id: 'c2', ruleId: 'SOLID-D06', group: 'all', verdict: 'disproved',
      citations: [{ file, line: 2, text: textB }], harm: 'Unused cache', correction: 'Remove',
      verifier: 'v', observed: 'Local constant', note: 'False positive' },
  ];
  const result = assemble(scope, { groups: [group] }, hash('d'), decisions);
  assert.equal(result.status, 'reviewed complete local snapshot');
  const md = markdown(result);
  assert.match(md, /\| SOLID-D06 \| fail \| departure \(1 verified, 1 disproved\) \|/);
  assert.match(md, /Uses a \\\| b/);
  assert.doesNotMatch(md, /\\\\\|/);
  assert.match(md, /head \/ ignored-by-policy \(1 entry; see findings\.json\)/);
  assert.doesNotMatch(md, /tests\/a\.test\.mjs/);
});

test('workflow --branch supplies matching workspace node_modules presets and skips when manifests changed', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-branch-presets-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const outDir = path.join(root, 'reviews');
  await fs.mkdir(project);
  const env = { ...process.env };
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
  await put('.gitignore', 'node_modules/\n');
  await put('package.json', '{"name":"mono","private":true}\n');
  await put('apps/api/package.json', '{"name":"api","type":"module"}\n');
  await put('apps/api/tsconfig.json', '{"extends":"./config/base"}\n');
  await put('apps/api/config/base.json', '{"extends":"@adonisjs/tsconfig/tsconfig.app.json"}\n');
  await put('apps/api/src/a.ts', 'export const a = 1;\n');
  await put('apps/api/node_modules/@adonisjs/tsconfig/package.json', '{"name":"@adonisjs/tsconfig"}\n');
  await put('apps/api/node_modules/@adonisjs/tsconfig/tsconfig.app.json', '{"compilerOptions":{"module":"NodeNext"}}\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('switch', '-qc', 'feat');
  await put('apps/api/src/a.ts', 'export const a = 2;\n');
  git('add', '.');
  git('commit', '-qm', 'feature edit');

  const invoke = (...args) => spawnSync(process.execPath, [workflow, ...args], { cwd: project, env, encoding: 'utf8' });
  const clean = invoke('--branch', '--target', project, '--checker', checker, '--out', outDir);
  assert.equal(clean.status, 0, clean.stderr);
  const cleanState = JSON.parse(clean.stdout);
  assert.equal(cleanState.analysisStatus, 'complete');

  assert.equal(cleanState.compilerInputSource, 'checkout');
  const compare = (range, ...extra) => {
    const result = invoke('--diff', range, '--checker', checker, '--out', outDir, ...extra);
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  };
  const equivalent = compare('main...HEAD');
  assert.equal(equivalent.compilerInputSource, 'checkout');
  assert.equal(equivalent.analysisStatus, 'complete');
  const bundle = state => read(path.join(state.directory, 'bundle.json'));
  assert.deepEqual((await bundle(equivalent)).coverage, (await bundle(cleanState)).coverage);
  const pinnedRange = cleanState.base + '...' + cleanState.head;
  const pinned = compare(pinnedRange);
  assert.equal(pinned.compilerInputSource, 'checkout');
  assert.equal(pinned.requestedHead, cleanState.head);
  assert.equal(pinned.requestedBase, cleanState.base);
  assert.equal(pinned.analysisStatus, 'complete');
  assert.deepEqual((await bundle(pinned)).coverage, (await bundle(cleanState)).coverage);
  for (const diff of ['main..HEAD', 'main...feat', 'HEAD...main', 'main...' + cleanState.head.slice(0, 12),
    'main..' + cleanState.head, 'HEAD...' + cleanState.base]) {
    assert.equal(compare(diff).compilerInputSource, 'none');
  }
  for (const alias of ['HEAD', 'WORKTREE']) assert.equal(compare(alias).compilerInputSource, 'local');
  const empty = path.join(root, 'explicit.json');
  await write(empty, { schemaVersion: 1, snapshots: { [cleanState.base]: {}, [cleanState.head]: {} } });
  assert.equal(compare(pinnedRange, '--compiler-inputs', empty).compilerInputSource, 'explicit');
  const explicit = compare('main...HEAD', '--compiler-inputs', empty);
  assert.equal(explicit.compilerInputSource, 'explicit');
  assert.equal(explicit.analysisStatus, 'incomplete');

  const { branchCompilerInputs } = await import('../src/adapters/ts-js/branch_inputs.mjs');
  const reuse = () => branchCompilerInputs(project, 'main...HEAD');
  const upper = cleanState.head.toUpperCase();
  if (upper !== cleanState.head) assert.equal(await branchCompilerInputs(project, 'main...' + upper), null);
  await put('nested/package.json', '{}');
  assert.equal(await branchCompilerInputs(project, pinnedRange), null);
  assert.equal(await reuse(), null);
  await fs.unlink(path.join(project, 'nested/package.json'));
  assert.ok(await reuse());
  git('mv', 'package.json', 'old.json');
  assert.equal(await reuse(), null);
  git('commit', '-qm', 'rename manifest');
  assert.equal(await reuse(), null);
  git('mv', 'old.json', 'package.json');
  git('commit', '-qm', 'restore manifest');
  assert.ok(await reuse());
  await put('pnpm-lock.yaml', 'lockfileVersion: 9');
  assert.equal(await reuse(), null);
  await fs.unlink(path.join(project, 'pnpm-lock.yaml'));

  // If package.json changed on the branch, auto-presets must NOT be borrowed.
  await put('apps/api/package.json', '{"name":"api","type":"module","version":"1.0.1"}\n');
  git('add', '.');
  git('commit', '-qm', 'bump manifest');
  const dirty = invoke('--branch', '--target', project, '--checker', checker, '--out', outDir);
  assert.equal(dirty.status, 2);
  assert.equal(compare('main...' + git('rev-parse', 'HEAD')).compilerInputSource, 'none');
  const dirtyState = JSON.parse(dirty.stdout);
  assert.equal(dirtyState.analysisStatus, 'incomplete');
});

test('unresolved relative import targeting an ignored path reports excludedByIgnorePolicy guidance', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-ignored-target-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'scripts/build'), { recursive: true });
  await fs.writeFile(path.join(root, 'scripts/build/budget.mjs'), 'export const budget = 1;\n');
  await fs.writeFile(path.join(root, 'vite.config.ts'), "import { budget } from './scripts/build/budget.mjs';\nexport default budget;\n");
  const report = await checkSolid({ repoRoot: root, scanAll: true });
  assert.equal(report.analysisStatus, 'incomplete');
  const omission = report.coverage.omissions.find(item => item.reason === 'unresolved-local-import');
  assert.equal(omission?.excludedByIgnorePolicy, 'scripts/build/budget.mjs');
});

test('full-source --target src keeps cross-file contractMembers intact, includes outer callers/tests, and writes context.md', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-full-target-src-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const outDir = path.join(root, 'reviews');
  await fs.mkdir(path.join(project, 'src'), { recursive: true });
  await fs.mkdir(path.join(project, 'tests'), { recursive: true });
  await fs.writeFile(path.join(project, 'src/types.ts'), 'export interface Store { insert(id: string, trx?: object): Promise<void>; }\n');
  await fs.writeFile(path.join(project, 'src/memory.ts'), "import type { Store } from './types.js';\nexport class MemoryStore implements Store { async insert(_id: string) {} }\n");
  await fs.writeFile(path.join(project, 'index.ts'), "export { MemoryStore } from './src/memory.js';\n");
  await fs.writeFile(path.join(project, 'tests/memory.spec.ts'), "import { MemoryStore } from '../src/memory.js';\nexport const s = new MemoryStore();\n");
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project });

  const env = { ...process.env };
  delete env.SOLID_CHECKER_SHA;
  delete env.SOLID_REVIEW_DIR;
  const startedRes = spawnSync(process.execPath, [
    workflow, '--all', '--target', path.join(project, 'src'), '--checker', checker, '--out', outDir,
  ], { cwd: project, env, encoding: 'utf8' });
  assert.equal(startedRes.status, 0, startedRes.stderr);
  const started = JSON.parse(startedRes.stdout);
  assert.equal(started.stage, 'review');
  assert.ok(started.context && started.context.endsWith('context.md'));

  const bundle = await read(path.join(started.directory, 'bundle.json'));
  const mem = bundle.prepareContext.changedContext['src/memory.ts'];
  assert.deepEqual(mem.structuralOmissions, {}, 'cross-file contract members must not produce structuralOmissions in full-local');
  assert.equal(mem.diffExcerpt, undefined, 'snapshot full-local should not duplicate full source into diffExcerpt');
  assert.ok(bundle.prepareContext.additionalContext['index.ts'], 'outer caller index.ts included when --target src');
  assert.ok(bundle.prepareContext.additionalContext['tests/memory.spec.ts'], 'outer test included when --target src');

  const ctxMd = await fs.readFile(started.context, 'utf8');
  assert.match(ctxMd, /### src\/memory\.ts/);
  assert.match(ctxMd, /### index\.ts \(supporting\)/);
  assert.match(ctxMd, /### tests\/memory\.spec\.ts \(supporting\)/);
});

test('scope validates malformed bundle context shapes and primary citations reject deletedContext lines', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-bundle-validate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'a.ts'), 'export const a = 1;\n');
  const base = await checkSolid({ repoRoot: project, scanAll: true, includePrepareContext: true, fullSource: true });
  const checkRejected = async (mutator, pattern) => {
    const mutated = structuredClone(base);
    mutator(mutated);
    const file = path.join(root, 'bad.json');
    await write(file, mutated);
    assert.throws(() => loadScope(file, checker), pattern);
  };
  await checkRejected(b => { b.prepareContext.evidenceMode = 'bogus'; }, /Expected a compatible preparation bundle/);
  await checkRejected(b => { b.prepareContext.changedContext['a.ts'].sourceLines = []; }, /changedContext/);
  await checkRejected(b => { b.prepareContext.additionalContext = { 'b.ts': { sourceLines: [{ line: 1, text: 'x' }] } }; }, /additionalContext/);
  await checkRejected(b => { b.prepareContext.deletedContext = { 'd.ts': { sourceLines: 'nope' } }; }, /deletedContext/);

  const ctx = {
    changedContext: { 'a.ts': { sourceLines: [{ line: 1, text: 'export const a = 1;' }] } },
    deletedContext: { 'a.ts': { sourceLines: [{ line: 1, text: 'export const old = 0;' }] } },
  };
  assert.throws(
    () => checkPrimaryCitation(ctx, { file: 'a.ts', line: 1, text: 'export const old = 0;' }),
    /Citation must match/,
  );
});
