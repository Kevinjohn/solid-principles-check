import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_MS = 250;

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

function isSupportedTypeScriptVersion(version, range) {
  const parsed = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  const floor = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
  if (!parsed || !floor) return false;
  const [, major, minor, patch] = parsed.map(Number);
  const [, floorMajor, floorMinor, floorPatch] = floor.map(Number);
  if (major !== floorMajor || major !== 5) return false;
  return minor > floorMinor || (minor === floorMinor && patch >= floorPatch);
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
  const range = manifest.dependencies?.typescript;
  if (!isSupportedTypeScriptVersion(installed.version, range)) {
    throw new Error(`Installed TypeScript ${installed.version} does not satisfy the Action dependency ${range ?? '(missing)'}.`);
  }
  return installed.version;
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
      const ownerPid = Number(lockOwner.trim());
      if (Number.isInteger(ownerPid) && ownerPid > 0) {
        let ownerIsAlive = true;
        try { process.kill(ownerPid, 0); } catch (ownerError) { ownerIsAlive = ownerError.code === 'EPERM'; }
        if (!ownerIsAlive) {
          const stalePath = `${lockPath}.stale-${process.pid}`;
          await fs.rename(lockPath, stalePath).then(() => fs.rm(stalePath, { recursive: true, force: true })).catch(() => {});
          continue;
        }
      }
      try {
        await fs.access(readyPath);
        const version = await validateInstalledTypeScript(actionPath);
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
      await fs.access(readyPath);
      const version = await validateInstalledTypeScript(actionPath);
      return { status: 'ready', version };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await runPnpmInstall(actionPath, runInstaller);
    const version = await validateInstalledTypeScript(actionPath);
    await fs.writeFile(readyPath, `${version}\n`, { flag: 'w' });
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
