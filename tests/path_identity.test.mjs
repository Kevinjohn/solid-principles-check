import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkSolid } from '../src/index.mjs';
import { resolveScope } from '../src/core/diff.mjs';
import { readFilesAtRefBatch } from '../src/core/git.mjs';
import { createSnapshotProject } from '../src/adapters/ts-js/project.mjs';

test('POSIX Git path identities survive snapshots, TypeScript dependencies, API and CLI reports', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX backslash filenames are not available on Windows');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-path-identity-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Path fixture', '-c', 'user.email=paths@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${path.join(root, 'no-hooks')}`,
    ...args,
  ], { cwd: root, encoding: 'utf8' }).trim();
  const write = async (file, content) => {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  };
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };

  git('init', '-q', '--initial-branch=main');
  const names = ['quote".ts', 'tab\t.ts', 'line\nbreak.ts', 'literal\\slash.ts', 'ordinary.ts'];
  for (const file of names) await write(file, 'export {}\n');
  await write('literal/slash.ts', 'export const identity = "directory";\n');
  await write('literal~5Cslash.ts', 'export const identity = "escape-marker";\n');
  const base = commit('baseline');
  for (const [index, file] of names.entries()) {
    await write(file, `import { value } from './dep.js';\nexport interface Port${index} { run(): void; }\nexport class Refusal${index} implements Port${index} {\n  run() { throw new Error('Unsupported'); }\n}\nexport const dependency${index} = value;\n`);
  }
  await write('dep.ts', 'export const value = true;\n');
  await write('consumer.ts', "import { Refusal3 } from './literal\\\\slash.js';\nexport const make = () => new Refusal3();\n");
  const head = commit('introduce contracts and imports');
  const requested = [...names.slice(0, 2), 'missing.ts', ...names.slice(2)];
  const blobs = readFilesAtRefBatch(root, head, requested);
  assert.deepEqual(blobs.missingFiles, ['missing.ts']);
  assert.equal(blobs.sources.size, names.length);
  for (const file of names) assert.equal(blobs.sources.get(file), await fs.readFile(path.join(root, file), 'utf8'));
  const collisionControls = readFilesAtRefBatch(root, head, ['literal\\slash.ts', 'literal/slash.ts', 'literal~5Cslash.ts']);
  assert.equal(collisionControls.sources.get('literal\\slash.ts').includes('Port3'), true);
  assert.equal(collisionControls.sources.get('literal/slash.ts'), 'export const identity = "directory";\n');
  assert.equal(collisionControls.sources.get('literal~5Cslash.ts'), 'export const identity = "escape-marker";\n');

  const scope = await resolveScope({ repoRoot: root, diffSpec: `${base}..${head}` });
  for (const file of names) assert.deepEqual(scope.changedLinesByFile.get(file), [{ start: 1, end: 6 }], JSON.stringify(file));
  assert.ok(scope.changedLinesByFile.has('consumer.ts'));
  const report = await checkSolid({ repoRoot: root, diffSpec: `${base}..${head}`, failOn: 'error' });
  for (const file of names) {
    assert.ok(report.findings.some(({ file: found, ruleId, line }) => found === file && ruleId === 'SOLID-L01' && line === 4), JSON.stringify({ file, findings: report.findings, coverage: report.coverage }));
    assert.ok(report.coverage.head.analyzed.includes(file), JSON.stringify({ file, coverage: report.coverage.head }));
  }
  assert.equal(report.analysisStatus, 'complete', JSON.stringify(report.coverage.omissions));
  assert.equal(report.exitCode, 1);
  assert.ok(!report.coverage.omissions.some(({ file }) => names.includes(file)));

  const cli = spawnSync(process.execPath, [path.resolve('bin/solid-principles-check.mjs'), 'check', '--target', root, '--diff', `${base}..${head}`, '--fail-on', 'error', '--format', 'json'], { encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stderr);
  const cliReport = JSON.parse(cli.stdout);
  for (const file of names) assert.ok(cliReport.findings.some(({ file: found, ruleId, line }) => found === file && ruleId === 'SOLID-L01' && line === 4), JSON.stringify(file));
});

test('snapshot project keeps TypeScript resolution precedence and real config identities', () => {
  const resolution = createSnapshotProject({
    files: ['index.ts'],
    sources: new Map([
      ['index.ts', 'export {}'],
      ['lib/index.ts', 'export {}'],
      ['lib/package.json', '{"main":"entry.js"}'],
      ['lib/entry.ts', 'export {}'],
    ]),
  });
  assert.equal(resolution.resolveModule('index.ts', './lib'), 'lib/entry.ts');

  if (process.platform !== 'win32') {
    const marker = String.fromCodePoint(0xe000);
    const escaped = createSnapshotProject({
      files: ['index.ts'],
      sources: new Map([
        ['index.ts', 'export {}'],
        ['x\\y.ts', 'export {}'],
        ['x\\\\y.ts', 'export {}'],
      ]),
    });
    assert.equal(escaped.resolveModule('index.ts', `./x${marker}y.js`), null);
    assert.equal(escaped.resolveModule('index.ts', `./x${marker}${marker}y.js`), null);
  }

  const alias = createSnapshotProject({
    files: ['index.ts'],
    configPath: 'tsconfig.json',
    partitioned: true,
    sources: new Map([
      ['tsconfig.json', '{"compilerOptions":{"baseUrl":".","paths":{"~/*":["./lib/*"]},"moduleSuffixes":[".native",""]}}'],
      ['index.ts', 'import { value } from "~/impl"; export { value };'],
      ['lib/impl.native.ts', 'export const value = "native";'],
      ['lib/impl.ts', 'export const value = "default";'],
    ]),
  });
  assert.equal(alias.resolveModule('index.ts', '~/impl'), 'lib/impl.native.ts');

  for (const directory of ['p~kg', 'p\\kg']) {
    const configPath = `${directory}/tsconfig.json`;
    const sourcePath = `${directory}/index.ts`;
    const project = createSnapshotProject({
      files: [sourcePath],
      configPath,
      partitioned: true,
      sources: new Map([
        [configPath, '{"compilerOptions":{"target":"ES2022"}}'],
        [sourcePath, 'export const value = 1;'],
      ]),
    });
    assert.ok(project.files.includes(sourcePath));
    assert.equal(project.projectDiagnostics.length, 0);
  }

  const extended = createSnapshotProject({
    files: ['index.ts'],
    configPath: 'tsconfig.json',
    partitioned: true,
    sources: new Map([
      ['tsconfig.json', '{"extends":"./~cfg/base.json"}'],
      ['~cfg/base.json', '{"compilerOptions":{"target":"ES2022"}}'],
      ['index.ts', 'export const value = 1;'],
    ]),
  });
  assert.equal(extended.projectDiagnostics.length, 0);
});
