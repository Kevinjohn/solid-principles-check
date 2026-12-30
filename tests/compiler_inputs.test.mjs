import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSolid } from '../src/index.mjs';

const cli = fileURLToPath(new URL('../bin/solid-principles-check.mjs', import.meta.url));
const packageConfig = 'node_modules/@scope/options/tsconfig.json';
const packageManifest = 'node_modules/@scope/options/package.json';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function writeFiles(dir, files) {
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(dir, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
}

async function repository(extendsPath = '@scope/options/tsconfig.json') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-compiler-inputs-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  await writeFiles(dir, {
    'tsconfig.json': JSON.stringify({ extends: extendsPath, include: ['src/**/*.ts'] }),
    'src/a.ts': "import { Mode } from './b.js'; export const a = Mode.On;\n",
    'src/b.ts': "import { a } from './a.js'; export const b = a; export const enum Mode { On }\n",
  });
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['checkout', '-b', 'head']);
  await writeFiles(dir, { 'README.md': 'Preset coverage fixture\n' });
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'head']);
  const head = git(dir, ['rev-parse', 'HEAD']);
  return { dir, base, head };
}

async function withRepo(run, extendsPath) {
  const fixture = await repository(extendsPath);
  try { return await run(fixture); }
  finally { await fs.rm(fixture.dir, { recursive: true, force: true }); }
}

function compilerInputs(snapshots) {
  return { schemaVersion: 1, snapshots };
}

function cliRun(cwd, command, args) {
  return spawnSync(process.execPath, [cli, command, ...args], { cwd, encoding: 'utf8' });
}

test('check and prepare accept an absolute compiler-input file for explicit committed diffs', async () => {
  await withRepo(async ({ dir, base, head }) => {
    const preset = '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"},"description":"COMPILER_INPUT_PRIVATE_SENTINEL"}';
    const inputsPath = path.join(dir, 'inputs.json');
    await fs.writeFile(inputsPath, JSON.stringify(compilerInputs({
      [base]: { [packageManifest]: '{"name":"@scope/options"}', [packageConfig]: preset },
      [head]: { [packageManifest]: '{"name":"@scope/options"}', [packageConfig]: preset },
    })));

    const result = await checkSolid({ repoRoot: dir, diffSpec: `${base}..${head}`, compilerInputsPath: inputsPath });
    assert.equal(result.analysisStatus, 'complete');
    assert.equal(result.coverage.head.compilerInputs?.sha256?.length, 64);
    assert.match(result.coverage.head.compilerInputs.sha256, /^[a-f0-9]{64}$/);
    const expectedHash = createHash('sha256').update(JSON.stringify([[packageManifest, '{"name":"@scope/options"}'], [packageConfig, preset]])).digest('hex');
    assert.equal(result.coverage.head.compilerInputs.sha256, expectedHash, 'coverage hash should bind the supplied snapshot entries');
    assert.equal(JSON.stringify(result).includes('COMPILER_INPUT_PRIVATE_SENTINEL'), false, 'reports must not expose supplied compiler input data');

    for (const command of ['check', 'prepare']) {
      const run = cliRun(dir, command, ['--diff', `${base}..${head}`, '--compiler-inputs', inputsPath, ...(command === 'check' ? ['--format', 'json'] : [])]);
      assert.equal(run.status, 0, `${command} should accept --compiler-inputs: ${run.stderr}`);
      const report = JSON.parse(run.stdout);
      assert.match(report.coverage.head.compilerInputs.sha256, /^[a-f0-9]{64}$/);
      assert.equal(run.stdout.includes('COMPILER_INPUT_PRIVATE_SENTINEL'), false);
    }
  });
});

test('missing per-commit preset is incomplete and never borrows checkout package files', async () => {
  await withRepo(async ({ dir, base, head }) => {
    // Put the preset only in the checkout. The supplied snapshot intentionally has no head record.
    await writeFiles(dir, {
      [packageManifest]: '{"name":"@scope/options"}',
      [packageConfig]: '{"compilerOptions":{"module":"ESNext"}}',
    });
    const inputsPath = path.join(os.tmpdir(), `solid-inputs-${process.pid}.json`);
    await fs.writeFile(inputsPath, JSON.stringify(compilerInputs({
      [base]: { [packageManifest]: '{"name":"@scope/options"}', [packageConfig]: '{"compilerOptions":{"module":"ESNext"}}' },
    })));
    try {
      const result = await checkSolid({ repoRoot: dir, diffSpec: `${base}..${head}`, compilerInputsPath: inputsPath });
      assert.equal(result.analysisStatus, 'incomplete');
      assert.deepEqual([...new Set(result.coverage.omissions.map((item) => item.side).filter(Boolean))], ['head'], 'only the snapshot without a supplied record should be omitted');
      for (const command of ['check', 'prepare']) {
        const run = cliRun(dir, command, ['--diff', `${base}..${head}`, '--compiler-inputs', inputsPath, '--fail-on', 'error']);
        assert.equal(run.status, 2, `${command} should exit 2 for missing snapshot inputs`);
      }
    } finally { await fs.rm(inputsPath, { force: true }); }
  });
});

test('snapshot-specific options change the graph delta with identical sources', async () => {
  await withRepo(async ({ dir, base, head }) => {
    const config = isolatedModules => JSON.stringify({
      compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', isolatedModules },
    });
    const manifest = '{"name":"@scope/options"}';
    const inputsPath = path.join(dir, 'inputs.json');
    const compare = async (baseConfig, headConfig) => {
      await fs.writeFile(inputsPath, JSON.stringify(compilerInputs({
        [base]: { [packageManifest]: manifest, [packageConfig]: baseConfig },
        [head]: { [packageManifest]: manifest, [packageConfig]: headConfig },
      })));
      return checkSolid({ repoRoot: dir, diffSpec: `${base}..${head}`, compilerInputsPath: inputsPath });
    };

    const equalPresets = await compare(config(false), config(false));
    assert.equal(equalPresets.analysisStatus, 'complete');
    assert.equal(equalPresets.findings.some((finding) => finding.ruleId === 'SOLID-D01'), false, 'equal presets should produce no cycle delta');

    const changedPresets = await compare(config(false), config(true));
    assert.equal(changedPresets.analysisStatus, 'complete');
    assert.ok(changedPresets.findings.some((finding) => finding.ruleId === 'SOLID-D01'), 'isolatedModules should expose the committed const-enum cycle');
    assert.ok(changedPresets.changedFiles.includes('README.md'), 'the only committed change should be README.md');
  });
});

test('compiler input keys and project contents are restricted to preset package JSON and tsconfig files', async () => {
  await withRepo(async ({ dir, base, head }) => {
    const compilerInputsPath = path.join(dir, 'unreadable.json');
    await fs.writeFile(compilerInputsPath, 'INVALID_INPUT_SENTINEL');
    const invalid = cliRun(dir, 'check', ['--diff', `${base}..${head}`, '--compiler-inputs', compilerInputsPath]);
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /Invalid compiler inputs/);
    assert.doesNotMatch(invalid.stderr, /INVALID_INPUT_SENTINEL/);
    await fs.truncate(compilerInputsPath, 16 * 1024 * 1024 + 1);
    await assert.rejects(() => checkSolid({ repoRoot: dir, diffSpec: `${base}..${head}`, compilerInputsPath }), /16 MiB/);
    const malformedSnapshots = [
      { schemaVersion: 1, snapshots: { [head]: null } },
      { schemaVersion: 1, snapshots: [] },
    ];
    for (const data of malformedSnapshots) {
      const inputsPath = path.join(dir, 'malformed.json');
      await fs.writeFile(inputsPath, JSON.stringify(data));
      await assert.rejects(() => checkSolid({ repoRoot: dir, diffSpec: `${base}..${head}`, compilerInputsPath: inputsPath }), /compiler|input|snapshot/i);
    }
    const invalidEntries = [
      { 'tsconfig.json': '{}' },
      { 'node_modules/@scope/options/index.js': 'module.exports = {}' },
      { 'node_modules/@scope/options/../../outside.json': '{}' },
    ];
    for (const entry of invalidEntries) {
      const inputsPath = path.join(dir, 'invalid.json');
      await fs.writeFile(inputsPath, JSON.stringify(compilerInputs({ [head]: entry })));
      await assert.rejects(() => checkSolid({ repoRoot: dir, diffSpec: `${base}..${head}`, compilerInputsPath: inputsPath }), /compiler|input|path|snapshot|allow/i);
    }
  });
});

test('missing transitive preset config remains incomplete and worktree-only heads are rejected', async () => {
  await withRepo(async ({ dir, base, head }) => {
    const inputsPath = path.join(dir, 'inputs.json');
    await fs.writeFile(inputsPath, JSON.stringify(compilerInputs({
      [base]: { [packageManifest]: '{"name":"@scope/options"}', [packageConfig]: '{"extends":"./shared/base.json"}' },
      [head]: { [packageManifest]: '{"name":"@scope/options"}', [packageConfig]: '{"extends":"./shared/base.json"}' },
    })));
    const missing = await checkSolid({ repoRoot: dir, diffSpec: `${base}..${head}`, compilerInputsPath: inputsPath });
    assert.equal(missing.analysisStatus, 'incomplete');
    assert.deepEqual([...new Set(missing.coverage.omissions.map((item) => item.side).filter(Boolean))].sort(), ['base', 'head'], 'missing transitive configs should be reported for both snapshots');

    await fs.writeFile(path.join(dir, 'src/b.ts'), 'export const uncommitted = true;\n');
    await assert.rejects(() => checkSolid({ repoRoot: dir, compilerInputsPath: inputsPath }), /diff|commit|worktree|compiler/i);

    const nonGit = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-nongit-inputs-'));
    try {
      await writeFiles(nonGit, { 'src/main.ts': 'export const value = 1;\n' });
      await assert.rejects(() => checkSolid({ repoRoot: nonGit, diffSpec: `${base}..${head}`, compilerInputsPath: inputsPath }), /git|repository|commit|compiler/i);
    } finally { await fs.rm(nonGit, { recursive: true, force: true }); }
  });
});

test('relative extends into supplied node_modules is available only during config parsing', async () => {
  await withRepo(async ({ dir, base, head }) => {
    const compilerInputsPath = path.join(dir, 'inputs.json');
    const files = { [packageConfig]: '{"extends":"./base.json"}', 'node_modules/@scope/options/base.json': '{}' };
    await fs.writeFile(compilerInputsPath, JSON.stringify(compilerInputs({ [base]: files, [head]: files })));
    const report = await checkSolid({ repoRoot: dir, diffSpec: `${base}..${head}`, compilerInputsPath });
    assert.equal(report.analysisStatus, 'complete');
    assert.deepEqual(report.coverage.head.analyzed, ['src/a.ts', 'src/b.ts']);
  }, './' + packageConfig);
});

test('a broken shared preset affects only targets that use its project', async () => {
  await withRepo(async ({ dir }) => {
    await writeFiles(dir, {
      'client/tsconfig.json': '{"extends":"@scope/options/tsconfig.json"}',
      'client/src/app.ts': 'export const ok = true;',
      'server/tsconfig.json': '{}',
      'server/src/app.ts': 'export const ok = true;',
      'tsconfig.json': '{}',
    });
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'split projects']);
    const first = git(dir, ['rev-parse', 'HEAD']);
    await writeFiles(dir, { 'client/src/app.ts': 'export const ok = false;' });
    git(dir, ['commit', '-am', 'change client']);
    const second = git(dir, ['rev-parse', 'HEAD']);
    const compilerInputsPath = path.join(dir, 'inputs.json');
    const files = { [packageConfig]: '{"extends":"@scope/missing/config.json"}' };
    await fs.writeFile(compilerInputsPath, JSON.stringify(compilerInputs({ [first]: files, [second]: files })));
    const check = name => checkSolid({
      repoRoot: path.join(dir, name, 'src'), diffSpec: `${first}..${second}`, compilerInputsPath, failOn: 'error',
    });
    const client = await check('client');
    assert.equal(client.exitCode, 2);
    assert.deepEqual(client.coverage.omissions.filter(x => x.required && x.file === packageConfig &&
      x.projectConfig === 'client/tsconfig.json' && x.code === 6053).map(x => x.side).sort(), ['base', 'head']);
    const server = await check('server');
    assert.equal(server.analysisStatus, 'complete');
  });
});

test('local --all and working-tree scans resolve installed node_modules tsconfig presets safely', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-worktree-presets-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-outside-secret-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'secret.json'), '{"compilerOptions":{"strict":true}}');

  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test User']);

  // Create a pnpm-style symlinked preset with transitive relative extends and non-hoisted bare extends.
  await writeFiles(repo, {
    'package.json': '{"name":"demo","type":"module"}\n',
    'tsconfig.json': JSON.stringify({ extends: './configs/local-base.json', include: ['src/**/*.ts'] }),
    'configs/local-base.json': JSON.stringify({ extends: '@adonisjs/tsconfig/tsconfig.package.json' }),
    'examples/app/tsconfig.json': JSON.stringify({ extends: '@adonisjs/tsconfig/tsconfig.package.json' }),
    'examples/app/main.ts': 'export const app = 1;\n',
    'src/a.ts': "import { Mode } from './b.js'; export const a = Mode.On;\n",
    'src/b.ts': "import { a } from './a.js'; export const b = a; export const enum Mode { On }\n",
    'node_modules/.pnpm/@adonisjs+tsconfig@2.0.0/node_modules/@adonisjs/tsconfig/package.json': JSON.stringify({
      name: '@adonisjs/tsconfig',
      exports: { './tsconfig.package.json': './tsconfig.package.json' },
    }),
    'node_modules/.pnpm/@adonisjs+tsconfig@2.0.0/node_modules/@adonisjs/tsconfig/tsconfig.package.json': JSON.stringify({
      extends: ['./tsconfig.base.json', '@transitive/base/tsconfig.json'],
      compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
    }),
    'node_modules/.pnpm/@adonisjs+tsconfig@2.0.0/node_modules/@adonisjs/tsconfig/tsconfig.base.json': JSON.stringify({
      compilerOptions: { isolatedModules: true },
    }),
    'node_modules/.pnpm/@adonisjs+tsconfig@2.0.0/node_modules/@transitive/base/package.json': '{"name":"@transitive/base"}',
    'node_modules/.pnpm/@adonisjs+tsconfig@2.0.0/node_modules/@transitive/base/tsconfig.json': '{"compilerOptions":{"strict":true}}',
  });
  await fs.mkdir(path.join(repo, 'node_modules/@adonisjs'), { recursive: true });
  await fs.symlink(
    '../.pnpm/@adonisjs+tsconfig@2.0.0/node_modules/@adonisjs/tsconfig',
    path.join(repo, 'node_modules/@adonisjs/tsconfig'),
  );
  git(repo, ['add', 'package.json', 'tsconfig.json', 'configs', 'examples', 'src']);
  git(repo, ['commit', '-m', 'base']);

  // 1. Full scan (--all) resolves local-base -> @adonisjs/tsconfig -> ./tsconfig.base.json + non-hoisted @transitive/base
  //    and deduplicates hoisted presets across root + examples/app.
  const full = await checkSolid({ repoRoot: repo, scanAll: true });
  assert.equal(full.analysisStatus, 'complete');
  assert.equal(full.exitCode, 0);
  assert.ok(full.findings.some(f => f.ruleId === 'SOLID-D01'), 'isolatedModules from transitive preset exposes const-enum cycle');
  const presetPaths = full.coverage.head.compilerInputs?.paths ?? [];
  assert.ok(presetPaths.includes('node_modules/@adonisjs/tsconfig/tsconfig.package.json'));
  assert.ok(presetPaths.includes('node_modules/@adonisjs/tsconfig/tsconfig.base.json'));
  assert.ok(!presetPaths.some(p => p.startsWith('examples/')), 'hoisted presets should mount once at root node_modules');

  // 2. Working-tree diff with unchanged package.json resolves presets on BOTH head and base.
  await fs.writeFile(path.join(repo, 'src/c.ts'), 'export const c = 1;\n');
  const worktreeCleanManifest = await checkSolid({ repoRoot: repo });
  assert.equal(worktreeCleanManifest.analysisStatus, 'complete');
  assert.equal(worktreeCleanManifest.coverage.head.compilerInputs?.sha256, worktreeCleanManifest.coverage.base.compilerInputs?.sha256);

  // 3. Working-tree diff with modified package.json must NOT borrow worktree node_modules for base (HEAD).
  await fs.writeFile(path.join(repo, 'package.json'), '{"name":"demo","type":"module","version":"1.0.1"}\n');
  const worktreeDirtyManifest = await checkSolid({ repoRoot: repo });
  assert.equal(worktreeDirtyManifest.analysisStatus, 'incomplete');
  assert.deepEqual([...new Set(worktreeDirtyManifest.coverage.omissions.filter(o => o.required).map(o => o.side))], ['base']);

  // 4. Symlink inside node_modules pointing OUTSIDE repoRoot must be rejected (never read).
  await fs.mkdir(path.join(repo, 'node_modules/evil'), { recursive: true });
  await fs.symlink(path.join(outside, 'secret.json'), path.join(repo, 'node_modules/evil/tsconfig.json'));
  await fs.writeFile(path.join(repo, 'tsconfig.json'), JSON.stringify({ extends: 'evil/tsconfig.json', include: ['src/**/*.ts'] }));
  const escaped = await checkSolid({ repoRoot: repo, scanAll: true });
  assert.equal(escaped.analysisStatus, 'incomplete');
  assert.ok(!(escaped.coverage.head.compilerInputs?.paths ?? []).some(p => p.includes('evil')));
});
