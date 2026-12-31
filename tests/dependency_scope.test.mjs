import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';
import { isTestFilePath } from '../src/adapters/ts-js/paths.mjs';

async function analyze(t, files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-packages-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
  return checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
}

test('relative installed dependencies retain their importing code and disclose their scope', async t => {
  const result = await analyze(t, {
    'examples/browser.js': "import './node_modules/uuid/dist/index.js';\nimport '../node_modules/@scope/transitive/lib.js';\nimport './other.js';",
    'examples/other.js': "import './browser.js';",
  });
  assert.equal(result.analysisStatus, 'complete');
  assert.deepEqual(result.coverage.omissions.filter(x => x.reason === 'installed-package-import')
    .map(x => [x.specifier, x.required]), [
      ['./node_modules/uuid/dist/index.js', false],
      ['../node_modules/@scope/transitive/lib.js', false],
    ]);
  assert.equal(result.exitCode, 1);
  assert.ok(result.findings.some(x => x.ruleId === 'SOLID-D01'));
});

test('missing local paths and possible workspace links remain required', async t => {
  const specifiers = [
    './node_modules/../lost.js', './not_node_modules/pkg/lib.js', '../node_modules/pkg/lib.js',
    './node_modules/p/node_modules/@scope/local/lib.js', './node_modules/foo.js', './node_modules/@scope/local/lib.js', './missing.js',
  ];
  const result = await analyze(t, {
    'app.js': specifiers.map(value => `import '${value}';`).join('\n'),
    'packages/local/package.json': '{"name":"@scope/local"}',
  });
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.coverage.omissions.filter(x => x.required && x.reason === 'unresolved-local-import')
    .map(x => x.specifier).sort(), specifiers.sort());
});

test('declaration tests follow the test policy without suppressing ordinary production imports', async t => {
  for (const file of ['index.test-d.ts', 'index.test-d.mts', 'index.test-d.cts']) {
    assert.equal(isTestFilePath(file), true);
  }
  for (const file of ['test-d.ts', 'latest-d.ts', 'index.test-d.js']) assert.equal(isTestFilePath(file), false);
  const result = await analyze(t, {
    'index.test-d.ts': "import './absent.js';",
    'test-d.ts': "import './absent.js';",
  });
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.coverage.omissions.filter(x => x.required).map(x => x.file), ['test-d.ts']);
  assert.ok(result.coverage.omissions.some(x => x.reason === 'test' && x.file === 'index.test-d.ts'));
});

test('the compiler accepts ES2025 target and library options from project files', async t => {
  const result = await analyze(t, {
    'tsconfig.json': '{"compilerOptions":{"target":"es2025","lib":["es2025"]}}',
    'app.ts': 'export const value = 42;',
  });
  assert.equal(result.analysisStatus, 'complete');
  assert.equal(result.analyzedFiles, 1);
});

test('resolution coverage distinguishes missing local edges from installed packages', async t => {
  const result = await analyze(t, {
    'src/fanout.js': "import './first.js'; import './second.js'; import './lost.js'; import '../node_modules/lib/main.js';",
    'src/first.js': 'export const first = 1;',
    'src/second.js': 'export const second = 2;',
  });
  const omissions = result.coverage.omissions;
  assert.deepEqual(omissions.filter(x => x.required).map(x => x.specifier), ['./lost.js']);
  assert.ok(omissions.some(x => x.reason === 'installed-package-import' && x.specifier === '../node_modules/lib/main.js'));
});
