import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureActionDependencies } from '../scripts/install-action-dependencies.mjs';

async function makeActionPath() {
  const actionPath = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-action-install-'));
  await fs.writeFile(path.join(actionPath, 'package.json'), JSON.stringify({
    name: 'solid-principles-check',
    version: '0.5.0',
    packageManager: 'pnpm@10.21.0',
    dependencies: { typescript: '5.9.3' },
  }));
  await fs.writeFile(path.join(actionPath, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n  .:\n    dependencies:\n      typescript:\n        specifier: 5.9.3\n        version: 5.9.3\n\npackages:\n  typescript@5.9.3:\n    resolution: {integrity: sha512-jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw==}\n    engines: {node: '>=14.17'}\n    hasBin: true\n\nsnapshots:\n  typescript@5.9.3: {}\n`);
  return actionPath;
}

async function installTypeScript(actionPath, version = '5.9.3') {
  const packagePath = path.join(actionPath, 'node_modules', 'typescript');
  await fs.mkdir(packagePath, { recursive: true });
  await fs.writeFile(path.join(packagePath, 'package.json'), JSON.stringify({ name: 'typescript', version }));
}

test('installer validates an installed version and rejects a mismatch', async (t) => {
  const actionPath = await makeActionPath();
  t.after(() => fs.rm(actionPath, { recursive: true, force: true }));
  let installs = 0;
  const runInstaller = async (target, done) => { installs += 1; await installTypeScript(target); done(null, 0); };

  const first = await ensureActionDependencies({ actionPath, runInstaller });
  assert.deepEqual(first, { status: 'installed', version: '5.9.3' });
  assert.equal(installs, 1);
  assert.equal(await fs.readFile(path.join(actionPath, '.solid-install.ready'), 'utf8'), '5.9.3\n');
  assert.deepEqual(await ensureActionDependencies({ actionPath, runInstaller }), { status: 'ready', version: '5.9.3' });
  assert.equal(installs, 1);

  for (const version of ['5.8.3', '5.9.3-beta.1', '6.0.0']) {
    await installTypeScript(actionPath, version);
    await assert.rejects(ensureActionDependencies({ actionPath, runInstaller }), /does not match the exact Action dependency/);
  }
});

test('a ready marker must exactly match the installed TypeScript version', async (t) => {
  const actionPath = await makeActionPath();
  t.after(() => fs.rm(actionPath, { recursive: true, force: true }));
  await installTypeScript(actionPath);
  await fs.writeFile(path.join(actionPath, '.solid-install.ready'), '5.9.2\n');
  await assert.rejects(ensureActionDependencies({ actionPath }), /ready marker 5\.9\.2 does not match installed TypeScript 5\.9\.3/);
});

test('a waiter times out without installing or using partial package metadata', async (t) => {
  const actionPath = await makeActionPath();
  t.after(() => fs.rm(actionPath, { recursive: true, force: true }));
  await fs.mkdir(path.join(actionPath, '.solid-install.lock'));
  await fs.writeFile(path.join(actionPath, '.solid-install.lock', 'owner'), `${process.pid}\n`);
  await installTypeScript(actionPath);
  let installs = 0;
  await assert.rejects(ensureActionDependencies({ actionPath, timeoutMs: 20, pollMs: 2, runInstaller: async (_target, done) => { installs += 1; done(null, 0); } }), /Timed out waiting/);
  assert.equal(installs, 0);
});

test('interrupted owner lock is recovered and a failed install can be retried', async (t) => {
  const actionPath = await makeActionPath();
  t.after(() => fs.rm(actionPath, { recursive: true, force: true }));
  const lockPath = path.join(actionPath, '.solid-install.lock');
  await fs.mkdir(lockPath);
  await fs.writeFile(path.join(lockPath, 'owner'), '2147483000\n');
  await assert.rejects(ensureActionDependencies({ actionPath, timeoutMs: 50, pollMs: 1, runInstaller: async (_target, done) => done(null, 1) }), /failed with exit code 1/);
  assert.equal(await fs.access(lockPath).then(() => true, () => false), false);
  const retried = await ensureActionDependencies({ actionPath, runInstaller: async (target, done) => { await installTypeScript(target); done(null, 0); } });
  assert.deepEqual(retried, { status: 'installed', version: '5.9.3' });
});

test('a lock without a valid owner fails closed and never starts another install', async (t) => {
  const actionPath = await makeActionPath();
  t.after(() => fs.rm(actionPath, { recursive: true, force: true }));
  const lockPath = path.join(actionPath, '.solid-install.lock');
  await fs.mkdir(lockPath);
  await fs.writeFile(path.join(lockPath, 'owner'), 'not-a-process\n');
  let installs = 0;
  await assert.rejects(ensureActionDependencies({
    actionPath,
    timeoutMs: 20,
    pollMs: 2,
    runInstaller: async (_target, done) => { installs += 1; done(null, 0); },
  }), /Timed out waiting/);
  assert.equal(installs, 0);
  assert.equal(await fs.readFile(path.join(lockPath, 'owner'), 'utf8'), 'not-a-process\n');
});

test('two installers serialize and only the owner runs pnpm', async (t) => {
  const actionPath = await makeActionPath();
  t.after(() => fs.rm(actionPath, { recursive: true, force: true }));
  let releaseInstall;
  const held = new Promise((resolve) => { releaseInstall = resolve; });
  const actualSetTimeout = globalThis.setTimeout;
  let confirmWaiter;
  const waiterObserved = new Promise((resolve) => { confirmWaiter = resolve; });
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay === 2) confirmWaiter();
    return actualSetTimeout(callback, delay, ...args);
  };
  t.after(() => { globalThis.setTimeout = actualSetTimeout; });
  let installs = 0;
  let installerStarted;
  const started = new Promise((resolve) => { installerStarted = resolve; });
  const runInstaller = async (target, done) => {
    installs += 1;
    installerStarted();
    await held;
    await installTypeScript(target);
    done(null, 0);
  };

  const owner = ensureActionDependencies({ actionPath, runInstaller, timeoutMs: 500, pollMs: 2 });
  await started;
  const waiter = ensureActionDependencies({ actionPath, runInstaller, timeoutMs: 500, pollMs: 2 });
  await waiterObserved;
  assert.equal(installs, 1);
  releaseInstall();
  assert.deepEqual(await owner, { status: 'installed', version: '5.9.3' });
  assert.deepEqual(await waiter, { status: 'ready', version: '5.9.3' });
  assert.equal(installs, 1);
});


test('Action pnpm pin matches packageManager and comments default off', async () => {
  const packageJson = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const actionYaml = await fs.readFile(new URL('../action.yml', import.meta.url), 'utf8');
  const setupMatch = /pnpm\/action-setup@[a-f0-9]{40}\n\s+with:\n\s+version: ([^\n]+)/.exec(actionYaml);
  assert.ok(setupMatch, 'Action must pin pnpm explicitly so consumer packageManager fields cannot override it');
  assert.match(actionYaml, /package_json_file: .*steps\.checker\.outputs\.manifest/);
  assert.equal(`pnpm@${setupMatch[1]}`, packageJson.packageManager);
  assert.equal(packageJson.dependencies.typescript, '5.9.3');
  const lockfile = await fs.readFile(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8');
  assert.match(lockfile, /typescript:\n\s+specifier: 5\.9\.3\n\s+version: 5\.9\.3/);
  assert.match(lockfile, /typescript@5\.9\.3:/);
  assert.match(actionYaml, /  comment:\n(?:.*\n){2}    default: 'false'/);
});
