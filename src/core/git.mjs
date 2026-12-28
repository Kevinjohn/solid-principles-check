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
  try {
    const out = runGit(targetDir, ['rev-parse', '--show-toplevel']);
    return path.resolve(out.trim());
  } catch (error) {
    if (/not a git repository/i.test(error.message)) return null;
    throw error;
  }
}

export function isShallowRepo(gitRoot) {
  const out = runGit(gitRoot, ['rev-parse', '--is-shallow-repository'], { allowFailure: true });
  return out !== null && out.trim() === 'true';
}

export function verifyCommitRef(gitRoot, ref) {
  const safeRef = validateRefName(ref);
  let resolved;
  try {
    resolved = runGit(gitRoot, ['rev-parse', '--verify', '--end-of-options', `${safeRef}^{commit}`]);
  } catch (error) {
    if (!/(?:Needed a single revision|unknown revision|not a valid object name|ambiguous argument)/i.test(error.message)) throw error;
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
  const upstream = runGit(gitRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { allowFailure: true });
  const defaultBranch = runGit(gitRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { allowFailure: true });
  const candidates = [upstream?.trim(), defaultBranch?.trim(), 'origin/main', 'origin/master', 'main', 'master'].filter(Boolean);
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      runGit(gitRoot, ['rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`]);
      return candidate;
    } catch (error) {
      if (!/(?:Needed a single revision|unknown revision|not a valid object name|ambiguous argument)/i.test(error.message)) throw error;
    }
  }
  throw new Error(
    'Could not auto-detect an upstream or default base branch. Pass --diff <base>..HEAD explicitly.',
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

export function listFilesAtRef(gitRoot, commitRef, ignorePatterns = [], targetPrefix = '', treeBlobs = undefined) {
  const tree = treeBlobs ?? getTreeBlobsAtRef(gitRoot, commitRef, targetPrefix);
  const files = [];
  for (const file of tree.keys()) {
    if (file && !matchesAnyGlob(file, ignorePatterns)) {
      files.push(file);
    }
  }
  files.sort();
  return files;
}

export function getTreeBlobsAtRef(gitRoot, commitRef, targetPrefix = '') {
  const safeRef = validateRefName(commitRef);
  const args = ['ls-tree', '-r', '-z', safeRef];
  if (targetPrefix) args.push('--', targetPrefix.replace(/\/$/, ''));
  const out = runGit(gitRoot, args, { allowFailure: false });
  const blobs = new Map();
  for (const record of out.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    const file = normalizePath(record.slice(tab + 1));
    if (type === 'blob' && mode.startsWith('100')) blobs.set(file, oid);
  }
  return blobs;
}

// Check sizes in bounded groups before reading blob contents. The body budget
// counts bytes actually returned by Git, including each header and delimiter.
export function readFilesAtRefBatch(gitRoot, commitRef, relPaths, maxFileBytes = DEFAULT_MAX_FILE_BYTES, treeBlobs = undefined) {
  const sources = new Map();
  let skippedLarge = 0;
  let skippedBinary = 0;
  const skippedLargeFiles = [];
  const skippedBinaryFiles = [];

  if (!commitRef || relPaths.length === 0) {
    return { sources, skippedLarge, skippedBinary, skippedLargeFiles, skippedBinaryFiles, missingFiles: [...relPaths] };
  }

  const safeRef = validateRefName(commitRef);
  const blobs = treeBlobs ?? getTreeBlobsAtRef(gitRoot, safeRef);
  const entries = relPaths.map((file) => [file, blobs.get(normalizePath(file))]).filter(([, oid]) => oid);
  const present = new Set(entries.map(([file]) => file));
  const missingFiles = relPaths.filter((file) => !present.has(file));
  const batchBytes = 16 * 1024 * 1024;
  const consume = (eligible) => {
    if (!eligible.length) return;
    const raw = runGit(gitRoot, ['cat-file', '--batch'], { input: `${eligible.map(([, oid]) => oid).join('\n')}\n`, encoding: null });
    let offset = 0;
    for (const [file, oid, expectedSize] of eligible) {
      const nl = raw.indexOf(0x0a, offset);
      if (nl < 0) throw new Error(`Malformed git cat-file --batch header for ${file}.`);
      const header = raw.subarray(offset, nl).toString('utf8');
      offset = nl + 1;
      const [returnedOid, type, sizeText] = header.split(' ');
      const size = Number(sizeText);
      if (returnedOid !== oid || type !== 'blob' || size !== expectedSize || raw[offset + size] !== 0x0a) {
        throw new Error(`Invalid git cat-file object response for ${file}.`);
      }
      const content = raw.subarray(offset, offset + size);
      offset += size + 1;
      if (content.includes(0)) { skippedBinary += 1; skippedBinaryFiles.push(file); }
      else sources.set(file, content.toString('utf8'));
    }
  };
  const maxObjects = 8192;
  for (let start = 0; start < entries.length; start += maxObjects) {
    const group = entries.slice(start, start + maxObjects);
    const input = group.map(([, oid]) => oid).join('\n') + '\n';
    const headers = runGit(gitRoot, ['cat-file', '--batch-check'], { input }).trimEnd().split('\n');
    let batch = [];
    let bytes = 0;
    for (const [i, [file, oid]] of group.entries()) {
      const header = headers[i] ?? '';
      const [returnedOid, type, count] = header.split(' ');
      const size = Number(count);
      if (returnedOid !== oid || type !== 'blob' || !Number.isSafeInteger(size) || size < 0) {
        throw new Error(`Invalid git cat-file size response for ${file}.`);
      }
      if (size > maxFileBytes) {
        skippedLargeFiles.push(file);
        skippedLarge++;
        continue;
      }
      const cost = header.length + size + 2;
      if (bytes + cost > batchBytes) {
        consume(batch);
        batch = [];
        bytes = 0;
      }
      batch.push([file, oid, size]);
      bytes += cost;
    }
    consume(batch);
  }

  return { sources, skippedLarge, skippedBinary, skippedLargeFiles, skippedBinaryFiles, missingFiles };
}
