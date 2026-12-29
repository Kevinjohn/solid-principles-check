import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/solid-principles-check.mjs', import.meta.url));

test('prepare expands only requested direct production context from the same Git snapshot', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-context-'));
  const repo = path.join(temp, 'repo');
  const request = path.join(temp, 'request.json');
  const write = async (file, text) => {
    await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await fs.writeFile(path.join(repo, file), text);
  };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(temp, 'no-hooks'), ...args], { cwd: repo });
  const run = (...args) => spawnSync(process.execPath, [cli, 'prepare', '--target', path.join(repo, 'src'), ...args], { encoding: 'utf8' });
  const parse = result => {
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  try {
    await write('src/contract.ts', 'export interface Contract { quote(value: number): number }\n');
    await write('src/service.ts', "import type { Contract } from './contract.js';\nexport function quote(c: Contract) { return c.quote(1); }\n");
    await write('src/caller.ts', "import { quote } from './service.js';\nexport const run = quote;\n");
    await write('src/service.test.ts', "import { quote } from './service.js';\nexport const test = quote;\n");
    await write('src/generated.ts', "// @generated\nimport { quote } from './service.js';\nexport const x = quote;\n");
    await write('src/ignored.ts', "import { quote } from './service.js';\nexport const x = quote;\n");
    await write('solid.config.json', '{"ignore":["src/ignored.ts"]}\n');
    await write('other.ts', "import { quote } from './src/service.js';\nexport const x = quote;\n");
    await write('src/unrelated.ts', 'export const unrelated = 1;\n');
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'base');
    await write('src/service.ts', "import type { Contract } from './contract.js';\nexport function quote(c: Contract) { return c.quote(2); }\n");
    const initial = parse(run());
    assert.equal(initial.summary.totalActive, 0);
    assert.equal(initial.prepareContext.recommendedReviewMode, 'single-pass');
    const { snapshotId, availableContext } = initial.prepareContext;
    assert.deepEqual(availableContext.map(entry => [entry.file, entry.relation]), [
      ['src/service.ts', 'changed'], ['src/caller.ts', 'caller'], ['src/contract.ts', 'import'],
    ]);
    assert.equal(initial.prepareContext.additionalContext, undefined);
    const range = { file: 'src/contract.ts', start: 1, end: 1, reason: 'Confirm the required quote contract.' };
    const save = async body => fs.writeFile(request, JSON.stringify(body));
    await save({ snapshotId, ranges: [range, { ...range, file: 'src/caller.ts', reason: 'Check the caller.' }] });
    const expanded = parse(run('--context', request));
    assert.deepEqual(expanded.prepareContext.additionalContext['src/contract.ts'].sourceLines,
      [{ line: 1, text: 'export interface Contract { quote(value: number): number }' }]);
    assert.equal(expanded.prepareContext.additionalContext['src/caller.ts'].sourceLines[0].line, 1);
    assert.deepEqual(expanded.findings, initial.findings);
    for (const body of [
      { snapshotId: 'stale', ranges: [range] },
      { snapshotId, ranges: [{ ...range, reason: '  ' }] },
      { snapshotId, ranges: [{ ...range, start: 0 }] },
      { snapshotId, ranges: [{ ...range, end: 2 }] },
      { snapshotId, ranges: [range, range] },
      ...['src/service.test.ts', 'src/generated.ts', 'src/ignored.ts', 'other.ts', 'src/unrelated.ts', '../other.ts'].map(file =>
        ({ snapshotId, ranges: [{ ...range, file }] })),
    ]) {
      await save(body);
      const result = run('--context', request);
      assert.equal(result.status, 2, JSON.stringify(body));
      assert.match(result.stderr, /Invalid context request/);
      assert.equal(result.stdout, '');
    }
    await save({ snapshotId, ranges: [range] });
    await write('src/caller.ts', "import { quote } from './service.js';\nexport const run = () => quote;\n");
    assert.match(run('--context', request).stderr, /snapshotId does not match/);
    await write('src/caller.ts', "import { quote } from './service.js';\nexport const run = quote;\n");
    await write('solid.config.json', '{"ignore":["src/ignored.ts"],"failOn":"warning"}\n');
    assert.match(run('--context', request).stderr, /snapshotId does not match/);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
