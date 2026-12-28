import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { matchesAnyGlob, normalizePath } from './glob.mjs';

const MAX_GIT_BUFFER = 128 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;

export function runGit(cwd, args, { allowFailure = false, input = undefined, encoding = 'utf8' } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      ...(encoding ? { encoding } : {}),
      input,
      maxBuffer: MAX_GIT_BUFFER,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (allowFailure) return null;
    const stderr = error.stderr ? String(error.stderr).trim() : error.message;
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`);
  }
}

export function validateRefName(ref) {
  if (typeof ref !== 'string' || !ref.trim()) {
    throw new Error('Git ref must be a non-empty string.');
  }
  const trimmed = ref.trim();
  if (trimmed.startsWith('-')) {
    throw new Error(`Invalid git ref "${trimmed}": refs must not start with "-".`);
  }
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new Error(`Invalid git ref "${trimmed}": refs must not contain whitespace or control characters.`);
  }
  return trimmed;
}

export function getGitRoot(targetDir) {
  const out = runGit(targetDir, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  return out ? path.resolve(out.trim()) : null;
}

export function isShallowRepo(gitRoot) {
  const out = runGit(gitRoot, ['rev-parse', '--is-shallow-repository'], { allowFailure: true });
  return out !== null && out.trim() === 'true';
}

export function verifyCommitRef(gitRoot, ref) {
  const safeRef = validateRefName(ref);
  const resolved = runGit(gitRoot, ['rev-parse', '--verify', '--end-of-options', `${safeRef}^{commit}`], {
    allowFailure: true,
  });
  if (!resolved) {
    if (isShallowRepo(gitRoot)) {
      throw new Error(
        `Git ref "${safeRef}" is not available in this shallow clone. Fetch full history (e.g. actions/checkout with "fetch-depth: 0") and retry.`,
      );
    }
    throw new Error(`Git commit ref "${safeRef}" could not be resolved.`);
  }
  return resolved.trim();
}

export function resolveAutoBaseRef(gitRoot) {
  const head = verifyCommitRef(gitRoot, 'HEAD');
  const candidates = ['origin/main', 'origin/master', 'main', 'master', 'HEAD~1'];
  for (const candidate of candidates) {
    const resolved = runGit(gitRoot, ['rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`], {
      allowFailure: true,
    });
    if (resolved && resolved.trim() !== head) {
      return candidate;
    }
  }
  throw new Error(
    'Could not auto-detect a base branch (tried origin/main, origin/master, main, master, HEAD~1). Pass --diff <base>..HEAD explicitly.',
  );
}

/**
 * Lists tracked + non-ignored untracked files in a git worktree so `.gitignore`'d
 * build output (dist/, build/, tmp/, .vitepress/dist/) is automatically excluded.
 */
export function listGitVisibleFiles(gitRoot, ignorePatterns = [], targetPrefix = '') {
  const args = ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];
  if (targetPrefix) {
    args.push('--', targetPrefix.replace(/\/$/, ''));
  }
  const out = runGit(gitRoot, args, { allowFailure: false });
  return [...new Set(out.split('\0').map((p) => normalizePath(p)))]
    .filter((file) => file && !matchesAnyGlob(file, ignorePatterns))
    .sort();
}

export function listFilesAtRef(gitRoot, commitRef, ignorePatterns = [], targetPrefix = '') {
  const safeRef = validateRefName(commitRef);
  const args = ['ls-tree', '-r', '-z', safeRef];
  if (targetPrefix) {
    args.push('--', targetPrefix.replace(/\/$/, ''));
  }
  const out = runGit(gitRoot, args, { allowFailure: false });
  const files = [];
  for (const record of out.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx === -1) continue;
    const mode = record.slice(0, record.indexOf(' '));
    if (!mode.startsWith('100')) continue;
    const file = normalizePath(record.slice(tabIdx + 1));
    if (file && !matchesAnyGlob(file, ignorePatterns)) {
      files.push(file);
    }
  }
  files.sort();
  return files;
}

/**
 * Reads many files at a git commit in ONE `git cat-file --batch` invocation,
 * skipping binary files (NUL byte) and blobs exceeding maxFileBytes.
 */
export function readFilesAtRefBatch(gitRoot, commitRef, relPaths, maxFileBytes = DEFAULT_MAX_FILE_BYTES) {
  const sources = new Map();
  let skippedLarge = 0;
  let skippedBinary = 0;

  if (!commitRef || relPaths.length === 0) {
    return { sources, skippedLarge, skippedBinary };
  }

  const safeRef = validateRefName(commitRef);
  const input = `${relPaths.map((p) => `${safeRef}:${normalizePath(p)}`).join('\n')}\n`;
  const buf = runGit(gitRoot, ['cat-file', '--batch'], {
    allowFailure: false,
    input,
    encoding: null,
  });

  let offset = 0;
  for (let i = 0; i < relPaths.length; i += 1) {
    if (offset >= buf.length) {
      throw new Error(`Unexpected end of git cat-file --batch stream at file ${relPaths[i]}.`);
    }
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) {
      throw new Error(`Malformed git cat-file --batch header for ${relPaths[i]}.`);
    }
    const header = buf.subarray(offset, nl).toString('utf8');
    offset = nl + 1;

    if (header.endsWith(' missing')) {
      continue;
    }

    const parts = header.split(' ');
    const size = Number(parts[parts.length - 1]);
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) {
      throw new Error(`Invalid git cat-file object header "${header}" for ${relPaths[i]}.`);
    }

    const contentBuf = buf.subarray(offset, offset + size);
    offset += size + 1;

    if (size > maxFileBytes) {
      skippedLarge += 1;
      continue;
    }
    if (contentBuf.includes(0)) {
      skippedBinary += 1;
      continue;
    }
    sources.set(relPaths[i], contentBuf.toString('utf8'));
  }

  return { sources, skippedLarge, skippedBinary };
}
