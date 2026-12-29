import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { mergeConfig } from '../src/core/config.mjs';
import { loadSnapshots } from '../src/core/snapshots.mjs';
import { listFilesAtRef, readFilesAtRefBatch, resolveScope } from '../src/core/diff.mjs';
import { getGitRoot, resolveAutoBaseRef } from '../src/core/git.mjs';
import { checkSolid } from '../src/index.mjs';

const registry = { canAnalyzeFile: (file) => /\.(?:[cm]?[jt]sx?)$/i.test(file) };
const CLI = fileURLToPath(new URL('../bin/solid-principles-check.mjs', import.meta.url));

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-snapshot-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'snapshot@example.invalid');
  git('config', 'user.name', 'Snapshot Test');
  return { root, git };
}

test('Git batches small sources by measured size and skips oversized blobs before reading', async t => {
  const { root, git } = await fixture(t);
  const names = Array.from({ length: 100 }, (_, i) => `file-${i}.ts`);
  for (const [i, file] of names.entries()) await fs.writeFile(path.join(root, file), `export const value = ${i};`);
  await fs.writeFile(path.join(root, 'huge.ts'), ' '.repeat(2 * 1024 * 1024 + 1));
  git('add', '.');
  git('commit', '-qm', 'batch');
  const trace = path.join(root, 'git-trace.jsonl');
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  let result;
  try {
    result = readFilesAtRefBatch(root, 'HEAD', [...names, 'huge.ts']);
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
  assert.deepEqual(result.skippedLargeFiles, ['huge.ts']);
  assert.equal(result.sources.size, 100);
  for (const [i, file] of names.entries()) assert.equal(result.sources.get(file), `export const value = ${i};`);
  const events = (await fs.readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const reads = events.filter(event => event.event === 'start' && event.argv.includes('cat-file'));
  assert.deepEqual(reads.map(event => event.argv.at(-1)), ['--batch']);
});

test('loadSnapshots reads policy and source from selected refs, independent of dirty local config', async (t) => {
  const { root, git } = await fixture(t);
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'solid.config.json'), JSON.stringify({ rules: { 'SOLID-S04': 'off' }, ignore: ['src/skip.ts'] }));
  await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
  await fs.writeFile(path.join(root, 'tsconfig.custom.json'), '{"compilerOptions":{"strict":true}}\n');
  await fs.writeFile(path.join(root, 'jsconfig.json'), '{"compilerOptions":{"checkJs":true}}\n');
  await fs.mkdir(path.join(root, 'compiler'), { recursive: true });
  await fs.writeFile(path.join(root, 'compiler', 'base.json'), '{"compilerOptions":{"strict":true}}\n');
  await fs.writeFile(path.join(root, 'tsconfig.json'), '{"extends":"./compiler/base.json"}\n');
  await fs.writeFile(path.join(root, 'src', 'keep.ts'), 'export const x = 1;\n');
  await fs.writeFile(path.join(root, 'src', 'skip.ts'), 'export const ignored = 1;\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(root, 'src', 'keep.ts'), 'export const x = 2;\n');
  git('add', '.'); git('commit', '-qm', 'head');
  const head = git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(root, 'solid.config.json'), '{invalid local json');
  await fs.writeFile(path.join(root, 'src', 'keep.ts'), 'export const dirty = true;\n');

  const result = await loadSnapshots({ resolvedRoot: root, diffSpec: `${base}..${head}`, registry });
  assert.equal(result.head.config.rules['SOLID-S04'], 'off');
  assert.equal(result.head.configPath, 'solid.config.json');
  assert.equal(result.head.sources.get('src/keep.ts'), 'export const x = 2;\n');
  assert.equal(result.base.sources.get('src/keep.ts'), 'export const x = 1;\n');
  assert.equal(result.head.sources.get('package.json'), '{"type":"module"}\n');
  assert.equal(result.head.sources.get('tsconfig.custom.json'), '{"compilerOptions":{"strict":true}}\n');
  assert.equal(result.base.sources.get('jsconfig.json'), '{"compilerOptions":{"checkJs":true}}\n');
  assert.equal(result.head.sources.get('compiler/base.json'), '{"compilerOptions":{"strict":true}}\n');
  assert.equal(result.base.sources.get('compiler/base.json'), '{"compilerOptions":{"strict":true}}\n');
  assert.equal(result.head.sources.has('src/skip.ts'), false);
  assert.ok(result.head.omissions.some((item) => item.file === 'src/skip.ts' && item.reason === 'ignored-by-policy' && !item.required));
  await assert.rejects(loadSnapshots({ resolvedRoot: root, diffSpec: `${base}..${head}..HEAD`, registry }), /Invalid diff range/);
});

test('missing snapshot config uses defaults and explicit config and failOn overrides apply to both sides', async (t) => {
  const { root, git } = await fixture(t);
  await fs.writeFile(path.join(root, 'sample.ts'), 'export const value = 1;\n');
  git('add', '.'); git('commit', '-qm', 'without policy');
  const base = git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(root, 'sample.ts'), 'export const value = 2;\n');
  git('add', '.'); git('commit', '-qm', 'changed');
  const head = git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(root, 'custom.json'), JSON.stringify({ failOn: 'warning', ignore: ['sample.ts'] }));
  const defaultResult = await loadSnapshots({ resolvedRoot: root, diffSpec: `${base}..${head}`, failOnOverride: 'error', registry });
  assert.equal(defaultResult.head.config.failOn, 'error');
  assert.equal(defaultResult.base.config.failOn, 'error');
  assert.equal(defaultResult.head.configPath, null);
  const customResult = await loadSnapshots({ resolvedRoot: root, diffSpec: `${base}..${head}`, configPath: 'custom.json', registry });
  assert.equal(customResult.head.config.failOn, 'warning');
  assert.equal(customResult.base.config.failOn, 'warning');
  assert.equal(customResult.head.sources.has('sample.ts'), false);
  assert.equal(customResult.base.sources.has('sample.ts'), false);
});

test('loadSnapshots keeps deleted paths and uses repository scope for a nested target', async (t) => {
  const { root, git } = await fixture(t);
  await fs.mkdir(path.join(root, 'packages', 'app'), { recursive: true });
  await fs.mkdir(path.join(root, 'packages', 'other'), { recursive: true });
  await fs.writeFile(path.join(root, 'packages', 'app', 'gone.ts'), 'export const gone = true;\n');
  await fs.writeFile(path.join(root, 'outside.ts'), 'export const outside = true;\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  await fs.rm(path.join(root, 'packages', 'app', 'gone.ts'));
  git('add', '-A'); git('commit', '-qm', 'delete');
  const head = git('rev-parse', 'HEAD');
  const result = await loadSnapshots({ resolvedRoot: path.join(root, 'packages', 'app'), diffSpec: `${base}..${head}`, registry });
  assert.equal(result.scope.rootForFiles, await fs.realpath(root));
  assert.equal(result.scope.targetPrefix, 'packages/app/');
  assert.ok(result.scope.deletedFiles.includes('packages/app/gone.ts'));
  assert.ok(result.head.files.includes('outside.ts'), 'root policy and dependency context remain available');
});

test('explicit refs accept a nested target removed from the current worktree when it exists in the base', async (t) => {
  const { root, git } = await fixture(t);
  await fs.mkdir(path.join(root, 'packages', 'retired'), { recursive: true });
  await fs.writeFile(path.join(root, 'packages', 'retired', 'entry.ts'), 'export const entry = true;\n');
  git('add', '.'); git('commit', '-qm', 'package exists');
  const base = git('rev-parse', 'HEAD');
  await fs.rm(path.join(root, 'packages', 'retired'), { recursive: true });
  git('add', '-A'); git('commit', '-qm', 'package removed');
  const head = git('rev-parse', 'HEAD');
  const result = await loadSnapshots({ resolvedRoot: path.join(root, 'packages', 'retired'), diffSpec: `${base}..${head}`, registry });
  assert.equal(result.scope.targetPrefix, 'packages/retired/');
  assert.ok(result.base.files.includes('packages/retired/entry.ts'));
  assert.equal(result.head.files.some((file) => file.startsWith('packages/retired/')), false);
});

test('nested package layer config is scoped and default dependency ignores are effective', async (t) => {
  const { root, git } = await fixture(t);
  await fs.mkdir(path.join(root, 'packages', 'app'), { recursive: true });
  await fs.mkdir(path.join(root, 'packages', 'other'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules', 'dep'), { recursive: true });
  await fs.writeFile(path.join(root, 'solid.config.json'), JSON.stringify({ layers: [{ name: 'infra', include: ['infra/**'] }] }));
  await fs.writeFile(path.join(root, 'packages', 'app', 'solid.config.json'), JSON.stringify({ layers: [{ name: 'domain', include: ['src/**'], disallowTypes: ['infra'] }] }));
  await fs.writeFile(path.join(root, 'packages', 'other', 'solid.config.json'), JSON.stringify({ layers: [{ name: 'service', include: ['src/**'], disallow: ['domain'] }] }));
  await fs.writeFile(path.join(root, 'packages', 'app', 'src.ts'), 'export const ok = true;\n');
  await fs.writeFile(path.join(root, 'node_modules', 'dep', 'index.js'), 'module.exports = {};\n');
  git('add', '.'); git('commit', '-qm', 'head');
  const result = await loadSnapshots({ resolvedRoot: root, diffSpec: null, scanAll: true, registry });
  assert.ok(result.head.config.layers.some((layer) => layer.scopeRoot === 'packages/app' && layer.include[0] === 'src/**' && layer.disallowTypes.includes('infra')));
  assert.ok(result.head.config.layers.some((layer) => layer.scopeRoot === 'packages/other' && layer.disallow.includes('domain')));
  assert.equal(result.head.sources.has('node_modules/dep/index.js'), false);
  assert.ok(result.head.omissions.some((item) => item.file === 'node_modules/dep/index.js' && item.reason === 'ignored-by-policy'));
});

test('nested policies preserve declaration contracts and root unignores', async (t) => {
  const { root, git } = await fixture(t);
  const write = async (file, contents) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  };
  await write('solid.config.json', JSON.stringify({ ignore: ['!packages/a/dist/handwritten.js'] }));
  await write('packages/a/solid.config.json', JSON.stringify({
    layers: [{ name: 'local', include: ['src/**'], scopeRoot: 'internal' }],
    ignore: ['generated/**'],
  }));
  await write('packages/a/contracts.d.ts', 'export interface Port { run(value: string): number; }');
  await write('packages/a/implementation.ts', [
    "import type { Port } from './contracts';",
    'export class Refusal implements Port { run(value: string): number { throw new Error("Not implemented"); } }',
    'export class Mismatch implements Port {',
    '  // @ts-expect-error incompatible contract',
    '  run(value: number): number { return value; }',
    '}',
  ].join('\n'));
  await write('packages/a/dist/handwritten.js', 'export const retained = true;');
  await write('packages/a/generated/ignored.ts', 'export const ignored = true;');
  git('add', '.'); git('commit', '-qm', 'nested policy');
  const snapshot = await loadSnapshots({ resolvedRoot: root, scanAll: true, registry });
  assert.ok(snapshot.head.sources.has('packages/a/contracts.d.ts'));
  assert.ok(snapshot.head.sources.has('packages/a/dist/handwritten.js'));
  assert.equal(snapshot.head.sources.has('packages/a/generated/ignored.ts'), false);
  assert.equal(snapshot.head.config.layers[0].scopeRoot, 'packages/a/internal');
  const report = await checkSolid({ repoRoot: root, scanAll: true });
  assert.equal(report.analysisStatus, 'complete');
  assert.ok(report.findings.some(item => item.ruleId === 'SOLID-L01' && item.symbol === 'Refusal.run'));
  assert.ok(report.findings.some(item => item.ruleId === 'SOLID-L02' && item.symbol === 'Mismatch.run'), JSON.stringify(report.findings));
});

test('explicit config ignores apply before reading snapshot metadata', async (t) => {
  const { root, git } = await fixture(t);
  git('commit', '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  await fs.mkdir(path.join(root, 'ignored'), { recursive: true });
  await fs.writeFile(path.join(root, 'ignored', 'package.json'), Buffer.alloc(2 * 1024 * 1024 + 1, 0));
  await fs.writeFile(path.join(root, 'ignored', 'tsconfig.json'), Buffer.from([0]));
  await fs.writeFile(path.join(root, 'sample.ts'), 'export const value = 1;');
  await fs.writeFile(path.join(root, 'custom.json'), JSON.stringify({ ignore: ['ignored/**'] }));
  git('add', '.'); git('commit', '-qm', 'metadata');
  const result = await loadSnapshots({ resolvedRoot: root, scanAll: true, configPath: 'custom.json', registry });
  assert.equal(result.head.omissions.some(item => item.required && item.file.startsWith('ignored/')), false);
  const committed = await loadSnapshots({ resolvedRoot: root, diffSpec: `${base}..HEAD`, configPath: 'custom.json', registry });
  assert.equal(committed.head.omissions.some(item => item.required && item.file.startsWith('ignored/')), false);
  const report = await checkSolid({ repoRoot: root, scanAll: true, configPath: 'custom.json' });
  assert.equal(report.analysisStatus, 'complete');
});

test('nested package policy errors instead of dropping repository-wide settings', async (t) => {
  const { root, git } = await fixture(t);
  await fs.mkdir(path.join(root, 'packages', 'app'), { recursive: true });
  await fs.writeFile(path.join(root, 'packages', 'app', 'solid.config.json'), JSON.stringify({ rules: { 'SOLID-S04': 'off' } }));
  await fs.writeFile(path.join(root, 'packages', 'app', 'index.ts'), 'export const value = true;\n');
  git('add', '.'); git('commit', '-qm', 'nested unsupported policy');
  await assert.rejects(loadSnapshots({ resolvedRoot: root, diffSpec: null, scanAll: true, registry }), /nested policy does not support rules/);
});

test('duplicate departure identities across root and nested policy fail explicitly', async (t) => {
  const { root, git } = await fixture(t);
  await fs.mkdir(path.join(root, 'packages', 'app'), { recursive: true });
  const departure = { id: 'shared', rule: 'SOLID-S04', path: '**/*.ts', reason: 'known debt' };
  await fs.writeFile(path.join(root, 'solid.config.json'), JSON.stringify({ departures: [departure] }));
  await fs.writeFile(path.join(root, 'packages', 'app', 'solid.config.json'), JSON.stringify({ departures: [departure] }));
  await fs.writeFile(path.join(root, 'packages', 'app', 'index.ts'), 'export const value = true;\n');
  git('add', '.'); git('commit', '-qm', 'duplicate nested departure');
  await assert.rejects(loadSnapshots({ resolvedRoot: root, diffSpec: null, scanAll: true, registry }), /Duplicate departure policy id/);
});

test('unreadable selected root config cannot silently fall back to default policy', async (t) => {
  const { root, git } = await fixture(t);
  await fs.writeFile(path.join(root, 'solid.config.json'), `${' '.repeat(2 * 1024 * 1024)}{}`);
  await fs.writeFile(path.join(root, 'index.ts'), 'export const value = true;\n');
  git('add', '.'); git('commit', '-qm', 'oversized config');
  await assert.rejects(loadSnapshots({ resolvedRoot: root, diffSpec: 'HEAD', registry }), /Failed to load required worktree config/);
});

test('config rejects unknown layer properties and retains validated departure expiry', () => {
  assert.throws(() => mergeConfig({ layers: [{ name: 'x', include: ['src/**'], disalow: ['y'] }] }), /unknown key/);
  assert.throws(() => mergeConfig({ layers: [{ name: 'all', include: ['src/**'] }, { name: 'domain', include: ['src/domain/**'] }] }), /overlap/);
  const config = mergeConfig({ departures: [{ id: 'one', rule: 'SOLID-S04', path: 'src/**', reason: 'known debt', owner: 'team', expiresAt: '2027-01-01T00:00:00Z' }] });
  assert.equal(config.departures[0].expiresAt, '2027-01-01T00:00:00Z');
  assert.equal(config.departures[0].owner, 'team');
});

test('ignore exceptions can include a legitimate default-excluded build source but never dependencies', async (t) => {
  const { root, git } = await fixture(t);
  await fs.mkdir(path.join(root, 'build'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules', 'dep'), { recursive: true });
  await fs.writeFile(path.join(root, 'solid.config.json'), JSON.stringify({ ignore: ['!build/owned.ts'] }));
  await fs.writeFile(path.join(root, 'build', 'owned.ts'), 'export const owned = true;\n');
  await fs.writeFile(path.join(root, 'node_modules', 'dep', 'index.js'), 'module.exports = {};\n');
  git('add', '.'); git('commit', '-qm', 'head');
  const result = await loadSnapshots({ resolvedRoot: root, diffSpec: null, scanAll: true, registry });
  assert.equal(result.head.sources.has('build/owned.ts'), true);
  assert.equal(result.head.sources.has('node_modules/dep/index.js'), false);
  assert.throws(() => mergeConfig({ ignore: ['src/[ab].ts'] }), /unsupported ignore glob/);
  assert.throws(() => mergeConfig({ ignore: ['!node_modules/**'] }), /cannot be re-included/);
});

test('Git snapshot reads preserve unusual POSIX path identities without shifting blobs', async (t) => {
  const { root, git } = await fixture(t);
  const names = ['quote".ts', 'tab\t.ts', 'line\nbreak.ts', 'literal\\slash.ts', 'normal.ts'];
  for (const [index, name] of names.entries()) {
    await fs.writeFile(path.join(root, name), `export const value${index} = ${index};\n`);
  }
  git('add', '-A'); git('commit', '-qm', 'initial unusual names');
  const base = git('rev-parse', 'HEAD');
  for (const name of names) await fs.appendFile(path.join(root, name), 'export const added = true;\n');
  git('add', '-A'); git('commit', '-qm', 'unusual names');
  const commit = git('rev-parse', 'HEAD');
  const files = listFilesAtRef(root, commit);
  assert.deepEqual(new Set(files), new Set(names));
  const result = readFilesAtRefBatch(root, commit, names);
  for (const [index, name] of names.entries()) assert.equal(result.sources.get(name), `export const value${index} = ${index};\nexport const added = true;\n`);
  assert.deepEqual(readFilesAtRefBatch(root, commit, [...names, 'not-present.ts']).missingFiles, ['not-present.ts']);
  const snapshot = await loadSnapshots({ resolvedRoot: root, diffSpec: `${base}..${commit}`, registry });
  for (const name of names) assert.deepEqual(snapshot.scope.changedLinesByFile.get(name), [{ start: 2, end: 2 }], JSON.stringify(name));
});

test('required large and binary source omissions retain path, reason, and required status', async (t) => {
  const { root, git } = await fixture(t);
  await fs.writeFile(path.join(root, 'too-large.ts'), `export const value = "${'x'.repeat(2 * 1024 * 1024)}";\n`);
  await fs.writeFile(path.join(root, 'binary.ts'), Buffer.from([0x65, 0x78, 0x70, 0, 0x72]));
  git('add', '-A'); git('commit', '-qm', 'large and binary');
  const result = await loadSnapshots({ resolvedRoot: root, diffSpec: 'HEAD', registry });
  assert.ok(result.head.omissions.some((item) => item.file === 'too-large.ts' && item.reason === 'large-file' && item.required === true));
  assert.ok(result.head.omissions.some((item) => item.file === 'binary.ts' && item.reason === 'binary-file' && item.required === true));
  assert.equal(result.head.skippedLarge, 1);
  assert.equal(result.head.skippedBinary, 1);
});

test('bounded object batches retain every ordinary source over the batch size', async (t) => {
  const { root, git } = await fixture(t);
  const files = Array.from({ length: 12 }, (_, index) => `small-${index}.ts`);
  const source = `export const payload = "${'x'.repeat(1_600_000)}";\n`;
  for (const file of files) await fs.writeFile(path.join(root, file), source);
  git('add', '-A'); git('commit', '-qm', 'more than one source batch');
  const base = git('rev-parse', 'HEAD');
  const result = readFilesAtRefBatch(root, base, files);
  assert.equal(Buffer.byteLength(source) * files.length > 16 * 1024 * 1024, true);
  assert.equal(result.sources.size, files.length);
  assert.deepEqual(result.skippedLargeFiles, []);
  assert.deepEqual(result.skippedBinaryFiles, []);
  for (const file of files) await fs.appendFile(path.join(root, file), 'export const after = true;\n');
  git('add', '-A'); git('commit', '-qm', 'stream aggregate patch');
  const head = git('rev-parse', 'HEAD');
  const snapshot = await loadSnapshots({ resolvedRoot: root, diffSpec: `${base}..${head}`, registry });
  assert.equal(snapshot.scope.changedFiles.length, files.length);
  for (const file of files) assert.deepEqual(snapshot.scope.changedLinesByFile.get(file), [{ start: 2, end: 2 }]);
});

test('CLI retains exact finding location and failing exit for an unusual POSIX path', async (t) => {
  const { root } = await fixture(t);
  const file = 'odd\tline\nbreak.ts';
  const source = [
    'export interface Port { run(): void; }',
    'export class Broken implements Port {',
    '  run(): void {',
    '    throw new Error("Not implemented");',
    '  }',
    '}',
  ].join('\n');
  await fs.writeFile(path.join(root, file), source);
  const result = spawnSync(process.execPath, [CLI, 'check', '--target', root, '--all', '--format', 'json', '--fail-on', 'error'], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.findings.some((finding) => finding.ruleId === 'SOLID-L01' && finding.file === file && finding.line === 3));
});

test('public API preserves a literal POSIX backslash source and its finding location', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows filenames cannot contain a literal backslash.');
  const { root, git } = await fixture(t);
  const file = 'odd\\tail.ts';
  await fs.writeFile(path.join(root, file), [
    'export interface Port { run(): void; }',
    'export class Refusal implements Port {',
    '  run() { throw new Error("Unsupported"); }',
    '}',
  ].join('\n'));
  git('add', '.'); git('commit', '-qm', 'literal backslash path');

  const result = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
  assert.equal(result.analysisStatus, 'complete');
  assert.equal(result.exitCode, 1);
  assert.ok(result.findings.some((item) => item.ruleId === 'SOLID-L01' && item.file === file && item.line === 3));
  assert.equal(result.coverage.omissions.some((item) => item.file === file), false);
  assert.equal(result.coverage.head.analyzed.includes(file), true);
});

test('only an actual non-repository permits explicit full scan fallback', async (t) => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-no-git-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  assert.equal(getGitRoot(outside), null);
  await assert.rejects(resolveScope({ repoRoot: outside }), /Pass --all/);
  await fs.writeFile(path.join(outside, 'sample.ts'), 'export const value = true;\n');
  const all = await resolveScope({ repoRoot: outside, scanAll: true });
  assert.deepEqual(all.allFiles, ['sample.ts']);

  const broken = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-broken-git-'));
  t.after(() => fs.rm(broken, { recursive: true, force: true }));
  await fs.writeFile(path.join(broken, '.git'), 'not a gitdir');
  assert.throws(() => getGitRoot(broken), /git .* failed/);
  await assert.rejects(() => resolveScope({ repoRoot: broken, scanAll: true }), /git .* failed/);
});

test('auto base honors a custom remote default branch even when it equals HEAD', async (t) => {
  const { root, git } = await fixture(t);
  await fs.writeFile(path.join(root, 'sample.ts'), 'export const value = true;\n');
  git('add', '.'); git('commit', '-qm', 'default branch tip');
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/trunk', head);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  assert.equal(resolveAutoBaseRef(root), 'origin/trunk');
});
