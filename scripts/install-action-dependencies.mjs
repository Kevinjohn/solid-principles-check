import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_MS = 250;
const EXPECTED_TYPESCRIPT_VERSION = '6.0.3';

function runPnpmInstall(actionPath, runInstaller) {
  return new Promise((resolve, reject) => {
    runInstaller(actionPath, (error, code) => {
      if (error) reject(error);
      else if (code !== 0) reject(new Error(`pnpm production install failed with exit code ${code}`));
      else resolve();
    });
  });
}

function defaultInstaller(actionPath, callback) {
  const child = spawn('pnpm', ['install', '--prod', '--frozen-lockfile', '--ignore-scripts'], {
    cwd: actionPath,
    stdio: 'inherit',
  });
  child.once('error', callback);
  child.once('close', (code) => callback(null, code));
}

function isSupportedTypeScriptVersion(version, expected) {
  return /^\d+\.\d+\.\d+$/.test(version) && version === expected && expected === EXPECTED_TYPESCRIPT_VERSION;
}

async function validateInstalledTypeScript(actionPath) {
  const packagePath = path.join(actionPath, 'node_modules', 'typescript', 'package.json');
  let installed;
  try {
    installed = JSON.parse(await fs.readFile(packagePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('TypeScript is missing after the pnpm production install. Check registry access and the shipped lockfile.');
    throw new Error(`Could not read the installed TypeScript package: ${error.message}`);
  }
  const manifest = JSON.parse(await fs.readFile(path.join(actionPath, 'package.json'), 'utf8'));
  const expected = manifest.dependencies?.typescript;
  if (!isSupportedTypeScriptVersion(installed.version, expected)) {
    throw new Error(`Installed TypeScript ${installed.version} does not match the exact Action dependency ${expected ?? '(missing)'}.`);
  }
  return installed.version;
}

async function validateReadyState(actionPath, readyPath) {
  const markerVersion = (await fs.readFile(readyPath, 'utf8')).trim();
  const installedVersion = await validateInstalledTypeScript(actionPath);
  if (markerVersion !== installedVersion) {
    throw new Error(`Action dependency ready marker ${markerVersion || '(empty)'} does not match installed TypeScript ${installedVersion}.`);
  }
  return installedVersion;
}

async function reclaimDeadOwnerLock(lockPath, ownerText) {
  const currentOwner = await fs.readFile(path.join(lockPath, 'owner'), 'utf8').catch(() => null);
  if (currentOwner !== ownerText) return false;
  const stalePath = `${lockPath}.stale-${process.pid}-${Date.now()}`;
  try {
    await fs.rename(lockPath, stalePath);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  const movedOwner = await fs.readFile(path.join(stalePath, 'owner'), 'utf8').catch(() => null);
  if (movedOwner !== ownerText) {
    const lockExists = await fs.access(lockPath).then(() => true, () => false);
    if (!lockExists) await fs.rename(stalePath, lockPath).catch(() => {});
    return false;
  }
  await fs.rm(stalePath, { recursive: true, force: true });
  return true;
}

export async function ensureActionDependencies({
  actionPath,
  runInstaller = defaultInstaller,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollMs = DEFAULT_POLL_MS,
} = {}) {
  if (!actionPath) throw new TypeError('actionPath is required');
  const lockPath = path.join(actionPath, '.solid-install.lock');
  const readyPath = path.join(actionPath, '.solid-install.ready');
  const startedAt = Date.now();
  let ownsLock = false;

  while (!ownsLock) {
    try {
      await fs.mkdir(lockPath);
      ownsLock = true;
      await fs.writeFile(path.join(lockPath, 'owner'), `${process.pid}\n`, { flag: 'wx' });
    } catch (error) {
      if (ownsLock) await fs.rm(lockPath, { recursive: true, force: true });
      if (error.code !== 'EEXIST') throw error;
      const lockOwner = await fs.readFile(path.join(lockPath, 'owner'), 'utf8').catch(() => '');
      const ownerPid = Number(lockOwner.trim().split(/\s+/, 1)[0]);
      if (Number.isInteger(ownerPid) && ownerPid > 0) {
        let ownerIsAlive = true;
        try { process.kill(ownerPid, 0); } catch (ownerError) { ownerIsAlive = ownerError.code === 'EPERM'; }
        if (!ownerIsAlive) {
          await reclaimDeadOwnerLock(lockPath, lockOwner);
          continue;
        }
      }
      try {
        const version = await validateReadyState(actionPath, readyPath);
        return { status: 'ready', version };
      } catch (readyError) {
        if (readyError.code !== 'ENOENT' && !String(readyError.message).startsWith('Could not read')) throw readyError;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`Timed out waiting ${timeoutMs}ms for the Action dependency install lock.`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  try {
    try {
      const version = await validateReadyState(actionPath, readyPath);
      return { status: 'ready', version };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await runPnpmInstall(actionPath, runInstaller);
    const version = await validateInstalledTypeScript(actionPath);
    const temporaryReadyPath = `${readyPath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
    const readyHandle = await fs.open(temporaryReadyPath, 'wx');
    try {
      try {
        await readyHandle.writeFile(`${version}\n`);
      } finally {
        await readyHandle.close();
      }
      await fs.rename(temporaryReadyPath, readyPath);
    } finally {
      await fs.rm(temporaryReadyPath, { force: true });
    }
    return { status: 'installed', version };
  } finally {
    await fs.rm(lockPath, { recursive: true, force: true });
  }
}

async function runCli() {
  const actionPath = process.env.ACTION_PATH;
  try {
    await ensureActionDependencies({ actionPath });
  } catch (error) {
    process.stderr.write(`::error::solid-principles-check dependency setup failed: ${error.message}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runCli();
}
