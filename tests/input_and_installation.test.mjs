import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSolid } from '../src/index.mjs';
import { ensureActionDependencies } from '../scripts/install-action-dependencies.mjs';

const cli = fileURLToPath(new URL('../bin/solid-principles-check.mjs', import.meta.url));

async function temporaryDirectory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-input-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function prepare(dir, context) {
  return spawnSync(process.execPath, [cli, 'prepare', '--target', dir, '--all', '--context', context], {
    encoding: 'utf8', timeout: 5000,
  });
}

test('context requests cannot be silently ignored by the API', async () => {
  for (const request of [null, {}, { snapshotId: 'stale', ranges: [] }]) {
    await assert.rejects(checkSolid({ repoRoot: '/nonexistent', prepareContextRequest: request }),
      /prepareContextRequest requires includePrepareContext/);
  }
});

test('CLI rejects non-files, oversized files and invalid JSON as context requests', async t => {
  const dir = await temporaryDirectory(t);
  const large = path.join(dir, 'large.json');
  const invalid = path.join(dir, 'invalid.json');
  await fs.writeFile(large, ' '.repeat(16_385));
  await fs.writeFile(invalid, '{');
  for (const [file, message] of [
    [dir, /regular file of at most 16384 bytes/],
    [large, /regular file of at most 16384 bytes/],
    [invalid, /must contain valid JSON/],
  ]) {
    const result = prepare(dir, file);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
  }
});

test('CLI rejects a FIFO without waiting for a writer', { skip: process.platform === 'win32' }, async t => {
  const dir = await temporaryDirectory(t);
  const fifo = path.join(dir, 'request');
  const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  assert.equal(created.status, 0, created.stderr);
  const result = prepare(dir, fifo);
  assert.equal(result.status, 2, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /regular file of at most 16384 bytes/);
});

test('a stale PID-only readiness file does not prevent installation or get removed', async t => {
  const dir = await temporaryDirectory(t);
  const stale = path.join(dir, `.solid-install.ready.tmp-${process.pid}`);
  await fs.writeFile(stale, 'stale');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { typescript: '6.0.3' } }));
  const result = await ensureActionDependencies({
    actionPath: dir,
    runInstaller: async (target, done) => {
      const pkg = path.join(target, 'node_modules', 'typescript');
      await fs.mkdir(pkg, { recursive: true });
      await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ version: '6.0.3' }));
      done(null, 0);
    },
  });
  assert.deepEqual(result, { status: 'installed', version: '6.0.3' });
  assert.equal(await fs.readFile(stale, 'utf8'), 'stale');
  assert.equal(await fs.readFile(path.join(dir, '.solid-install.ready'), 'utf8'), '6.0.3\n');
  assert.deepEqual((await fs.readdir(dir)).filter(name => name.startsWith('.solid-install.ready.tmp-')),
    [path.basename(stale)]);
});
