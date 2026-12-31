import { dependencyDirectory } from '../profiles/default.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  getGitRoot,
  getTreeBlobsAtRef,
  isShallowRepo,
  listFilesAtRef,
  listGitVisibleFiles,
  readFilesAtRefBatch,
  resolveAutoBaseRef,
  runGit,
  validateRefName,
  verifyCommitRef,
} from './git.mjs';
import { matchesAnyGlob, normalizePath } from './glob.mjs';

export { listFilesAtRef, readFilesAtRefBatch };

export async function listRepoFiles(rootDir, ignorePatterns = [], targetPrefix = '') {
  const collected = [];
  const startDir = targetPrefix ? path.join(rootDir, targetPrefix) : rootDir;

  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = normalizePath(path.relative(rootDir, fullPath));
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === dependencyDirectory) continue;
        if (matchesAnyGlob(`${relPath}/`, ignorePatterns) || matchesAnyGlob(relPath, ignorePatterns)) {
          continue;
        }
        await walk(fullPath);
      } else if (entry.isFile()) {
        if (matchesAnyGlob(relPath, ignorePatterns)) continue;
        collected.push(relPath);
      }
    }
  }

  await walk(startDir);
  collected.sort();
  return collected;
}

async function filterExistingFiles(rootDir, relPaths) {
  const existing = [];
  let cursor = 0;
  async function worker() {
    while (cursor < relPaths.length) {
      const relPath = relPaths[cursor++];
      try {
        const st = await fs.lstat(path.join(rootDir, relPath));
        if (st.isFile()) existing.push(relPath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw new Error(`Failed to inspect worktree file ${relPath}: ${error.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(32, relPaths.length) }, worker));
  existing.sort();
  return existing;
}

export function parseNameStatusZ(raw) {
  const tokens = raw.split('\0');
  const changedFiles = [];
  const deletedFiles = [];
  const renameMap = new Map();
  const changes = [];

  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    if (!status) {
      i += 1;
      continue;
    }

    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = normalizePath(tokens[i + 1] ?? '');
      const newPath = normalizePath(tokens[i + 2] ?? '');
      i += 3;
      if (newPath) {
        changedFiles.push(newPath);
        if (status.startsWith('R') && oldPath) {
          renameMap.set(newPath, oldPath);
        }
        changes.push({ status, oldPath, newPath, diffPath: newPath });
      }
      continue;
    }

    const filePath = normalizePath(tokens[i + 1] ?? '');
    i += 2;
    if (!filePath) continue;

    if (status === 'D') {
      deletedFiles.push(filePath);
      changes.push({ status, oldPath: filePath, newPath: null, diffPath: filePath });
    } else {
      changedFiles.push(filePath);
      changes.push({ status, oldPath: null, newPath: filePath, diffPath: filePath });
    }
  }

  return { changedFiles, deletedFiles, renameMap, changes };
}

export function parseUnifiedZeroDiff(diffText) {
  const changedLinesByFile = new Map();
  let currentFile = null;
  let expectingPlusHeader = false;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('--- a/') || line === '--- /dev/null') {
      expectingPlusHeader = true;
      continue;
    }

    if (expectingPlusHeader && line.startsWith('+++ b/')) {
      expectingPlusHeader = false;
      currentFile = normalizePath(line.slice('+++ b/'.length));
      if (!changedLinesByFile.has(currentFile)) {
        changedLinesByFile.set(currentFile, []);
      }
      continue;
    }

    if (expectingPlusHeader && line.startsWith('+++ /dev/null')) {
      expectingPlusHeader = false;
      currentFile = null;
      continue;
    }

    expectingPlusHeader = false;

    if (currentFile && line.startsWith('@@ ')) {
      const match = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (!match) continue;
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      if (count > 0) {
        changedLinesByFile.get(currentFile).push({
          start,
          end: start + count - 1,
        });
      }
    }
  }

  return changedLinesByFile;
}

function parseDiffSpec(diffSpec, gitRoot) {
  if (diffSpec === 'auto') {
    const base = resolveAutoBaseRef(gitRoot);
    return { baseRef: base, headRef: 'HEAD', threeDot: true };
  }
  if (diffSpec.includes('...')) {
    if ((diffSpec.match(/\.\.\./g) ?? []).length !== 1) throw new Error(`Invalid diff range "${diffSpec}". Expected one base...head range.`);
    const [base, head] = diffSpec.split('...');
    return { baseRef: validateRefName(base), headRef: validateRefName(head || 'HEAD'), threeDot: true };
  }
  if (diffSpec.includes('..')) {
    if ((diffSpec.match(/\.\./g) ?? []).length !== 1) throw new Error(`Invalid diff range "${diffSpec}". Expected one base..head range.`);
    const [base, head] = diffSpec.split('..');
    return { baseRef: validateRefName(base), headRef: validateRefName(head || 'HEAD'), threeDot: false };
  }
  return { baseRef: validateRefName(diffSpec), headRef: 'HEAD', threeDot: true };
}

function matchesTargetPrefix(relPath, targetPrefix) {
  if (!targetPrefix) return true;
  return relPath === targetPrefix.slice(0, -1) || relPath.startsWith(targetPrefix);
}

function filterRenameMap(rawRenames, allFileSet) {
  const renameMap = new Map();
  for (const [newPath, oldPath] of rawRenames.entries()) {
    if (allFileSet.has(newPath)) {
      renameMap.set(newPath, oldPath);
    }
  }
  return renameMap;
}

function readDiffHunks(gitRoot, diffArgs, changedPaths) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [
      '-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short',
      '--inter-hunk-context=0', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', '-M', ...diffArgs,
      ...(changedPaths.pathspecArgs ?? []),
    ], { cwd: gitRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    const changedLinesByFile = new Map();
    const deletionBoundariesByFile = new Map();
    const replacementsByFile = new Map();
    const baseRangesByFile = new Map();
    let pathIndex = -1;
    let currentFile = null;
    let previousHeader = null;
    let carry = '';
    let stderr = '';
    const maxHeaderBytes = 8192;
    const consumeLine = (line) => {
      if (line.startsWith('diff --git ')) {
        // A typechange is one name-status entry but Git emits separate
        // deletion and creation patches with the same header.
        if (changedPaths.changes[pathIndex]?.status === 'T' && line === previousHeader) return;
        pathIndex += 1;
        previousHeader = line;
        currentFile = changedPaths.changes[pathIndex]?.diffPath ?? null;
        if (currentFile && !changedLinesByFile.has(currentFile)) changedLinesByFile.set(currentFile, []);
        return;
      }
      if (!currentFile || !line.startsWith('@@ ')) return;
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) return;
      const oldCount = match[2] === undefined ? 1 : Number(match[2]);
      const start = Number(match[3]);
      const count = match[4] === undefined ? 1 : Number(match[4]);
      const status = changedPaths.changes[pathIndex]?.status;
      if (oldCount && (status === 'M' || status?.startsWith('R'))) {
        if (!baseRangesByFile.has(currentFile)) baseRangesByFile.set(currentFile, []);
        baseRangesByFile.get(currentFile).push({ baseStart: Number(match[1]), oldCount, headStart: start, headCount: count });
      }
      if (oldCount && count) {
        if (!replacementsByFile.has(currentFile)) replacementsByFile.set(currentFile, []);
        replacementsByFile.get(currentFile).push({ start, count });
      }
      if (count > 0) changedLinesByFile.get(currentFile).push({ start, end: start + count - 1 });
      // A zero-length head range identifies a deletion between surviving lines.
      // Keep that boundary separate from additions until head line counts are known.
      else if (oldCount > 0 && changedPaths.changes[pathIndex]?.status !== 'T') {
        if (!deletionBoundariesByFile.has(currentFile)) deletionBoundariesByFile.set(currentFile, []);
        deletionBoundariesByFile.get(currentFile).push(start);
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      carry += chunk;
      let end = carry.indexOf('\n');
      while (end !== -1) {
        consumeLine(carry.slice(0, end).replace(/\r$/, ''));
        carry = carry.slice(end + 1);
        end = carry.indexOf('\n');
      }
      if (carry.length > maxHeaderBytes) carry = carry.slice(0, maxHeaderBytes);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 65536) stderr += chunk.toString('utf8').slice(0, 65536 - stderr.length);
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (carry) consumeLine(carry.replace(/\r$/, ''));
      if (code !== 0) {
        reject(new Error(`git diff failed${signal ? ` (${signal})` : ''}: ${stderr.trim() || `exit ${code}`}`));
      } else {
        resolve({ changedLinesByFile, deletionBoundariesByFile, replacementsByFile, baseRangesByFile });
      }
    });
  });
}

async function collectDiffMetadata(gitRoot, diffArgs, targetPrefix) {
  const pathspecArgs = targetPrefix ? ['--', targetPrefix.slice(0, -1)] : [];
  const nameStatusRaw = runGit(gitRoot, ['diff', '--no-color', '--name-status', '-M', '-z', ...diffArgs, ...pathspecArgs], {
    allowFailure: false,
  });
  const parsed = parseNameStatusZ(nameStatusRaw);
  const hunks = await readDiffHunks(gitRoot, diffArgs, { ...parsed, pathspecArgs });
  return { ...parsed, ...hunks, pathspecArgs };
}

async function resolveExplicitDiffScope({ gitRoot, diffSpec, targetPrefix, ignorePatterns }) {
  const parsed = parseDiffSpec(diffSpec, gitRoot);
  const rawBaseCommit = verifyCommitRef(gitRoot, parsed.baseRef);
  const headCommit = verifyCommitRef(gitRoot, parsed.headRef);

  let baseCommit = rawBaseCommit;
  if (parsed.threeDot) {
    const mergeBase = runGit(gitRoot, ['merge-base', rawBaseCommit, headCommit], { allowFailure: true });
    if (!mergeBase) {
      const hint = isShallowRepo(gitRoot)
        ? ' in this shallow clone. Fetch full history (fetch-depth: 0) and retry.'
        : '.';
      throw new Error(`No common ancestor (merge-base) found between "${parsed.baseRef}" and "${parsed.headRef}"${hint}`);
    }
    baseCommit = mergeBase.trim();
  }

  const diffArgs = [baseCommit, headCommit];
  const meta = await collectDiffMetadata(gitRoot, diffArgs, targetPrefix);
  const headTree = getTreeBlobsAtRef(gitRoot, headCommit, targetPrefix);
  const allFiles = listFilesAtRef(gitRoot, headCommit, ignorePatterns, targetPrefix, headTree);
  const allFileSet = new Set(allFiles);

  const changedFiles = [...new Set(meta.changedFiles)]
    .filter((f) => matchesTargetPrefix(f, targetPrefix) && !matchesAnyGlob(f, ignorePatterns) && allFileSet.has(f))
    .sort();
  const deletedFiles = [...new Set(meta.deletedFiles)]
    .filter((f) => matchesTargetPrefix(f, targetPrefix) && !matchesAnyGlob(f, ignorePatterns))
    .sort();

  return {
    mode: 'diff',
    gitRoot,
    rootForFiles: gitRoot,
    targetPrefix,
    requestedBaseRef: diffSpec === 'auto' ? 'auto' : parsed.baseRef,
    comparison: parsed.threeDot ? 'merge-base' : 'direct',
    baseRef: parsed.baseRef,
    headRef: parsed.headRef,
    baseCommit,
    headCommit,
    headTree,
    gitDiffArgs: diffArgs,
    allFiles,
    changedFiles,
    deletedFiles,
    renameMap: filterRenameMap(meta.renameMap, allFileSet),
    changedLinesByFile: meta.changedLinesByFile,
    deletionBoundariesByFile: meta.deletionBoundariesByFile,
    replacementsByFile: meta.replacementsByFile,
    baseRangesByFile: meta.baseRangesByFile,
    untrackedFiles: [],
  };
}

async function resolveWorktreeDiffScope({ gitRoot, targetPrefix, ignorePatterns }) {
  let headCommitCheck;
  try {
    headCommitCheck = runGit(gitRoot, ['rev-parse', '--verify', '--end-of-options', 'HEAD']);
  } catch (error) {
    if (!/Needed a single revision/i.test(error.message)) throw error;
    headCommitCheck = null;
  }
  const allFiles = await filterExistingFiles(gitRoot, listGitVisibleFiles(gitRoot, ignorePatterns, targetPrefix));
  const allFileSet = new Set(allFiles);

  if (!headCommitCheck) {
    return buildFullScanScope({ gitRoot, rootForFiles: gitRoot, targetPrefix, allFiles });
  }

  const baseCommit = headCommitCheck.trim();
  const meta = await collectDiffMetadata(gitRoot, [baseCommit], targetPrefix);

  const untrackedRaw = runGit(gitRoot, ['ls-files', '--others', '--exclude-standard', '-z', ...meta.pathspecArgs], {
    allowFailure: false,
  });
  const untrackedFiles = untrackedRaw
    .split('\0')
    .map((p) => normalizePath(p))
    .filter((f) => f && matchesTargetPrefix(f, targetPrefix) && !matchesAnyGlob(f, ignorePatterns) && allFileSet.has(f));

  const changedSet = new Set(
    meta.changedFiles.filter(
      (f) => matchesTargetPrefix(f, targetPrefix) && !matchesAnyGlob(f, ignorePatterns) && allFileSet.has(f),
    ),
  );
  for (const file of untrackedFiles) changedSet.add(file);

  const deletedFiles = [...new Set(meta.deletedFiles)]
    .filter((f) => matchesTargetPrefix(f, targetPrefix) && !matchesAnyGlob(f, ignorePatterns))
    .sort();

  return {
    mode: 'diff',
    gitRoot,
    rootForFiles: gitRoot,
    targetPrefix,
    baseRef: 'HEAD',
    headRef: 'WORKTREE',
    baseCommit,
    headCommit: null,
    gitDiffArgs: [baseCommit],
    allFiles,
    changedFiles: [...changedSet].sort(),
    deletedFiles,
    renameMap: filterRenameMap(meta.renameMap, allFileSet),
    changedLinesByFile: meta.changedLinesByFile,
    deletionBoundariesByFile: meta.deletionBoundariesByFile,
    replacementsByFile: meta.replacementsByFile,
    baseRangesByFile: meta.baseRangesByFile,
    untrackedFiles,
  };
}

function buildFullScanScope({ gitRoot, rootForFiles, targetPrefix, allFiles }) {
  return {
    mode: 'all',
    gitRoot,
    rootForFiles,
    targetPrefix,
    baseRef: null,
    headRef: 'WORKTREE',
    baseCommit: null,
    headCommit: null,
    gitDiffArgs: null,
    allFiles,
    changedFiles: allFiles,
    deletedFiles: [],
    renameMap: new Map(),
    changedLinesByFile: new Map(),
    deletionBoundariesByFile: new Map(),
    replacementsByFile: new Map(),
    untrackedFiles: [],
  };
}

export async function resolveScope({ repoRoot, diffSpec = null, scanAll = false, ignorePatterns = [], knownGitRoot }) {
  const resolvedTarget = await fs.realpath(path.resolve(repoRoot));
  const rawGitRoot = knownGitRoot === undefined ? getGitRoot(resolvedTarget) : knownGitRoot;
  const gitRoot = rawGitRoot ? await fs.realpath(rawGitRoot) : null;

  if (diffSpec && !gitRoot) {
    throw new Error(`--diff "${diffSpec}" requires a Git repository, but "${resolvedTarget}" is not inside a Git work tree.`);
  }
  if (!gitRoot && !scanAll) {
    throw new Error(`"${resolvedTarget}" is not inside a Git repository. Pass --all to explicitly scan this directory.`);
  }

  const rawTargetRel = gitRoot ? normalizePath(path.relative(gitRoot, resolvedTarget)) : '';
  const targetPrefix = rawTargetRel && rawTargetRel !== '.' ? `${rawTargetRel.replace(/\/$/, '')}/` : '';
  const rootForFiles = gitRoot ?? resolvedTarget;

  if (scanAll || !gitRoot) {
    const allFiles = gitRoot
      ? await filterExistingFiles(gitRoot, listGitVisibleFiles(gitRoot, ignorePatterns, targetPrefix))
      : await listRepoFiles(rootForFiles, ignorePatterns, targetPrefix);
    return buildFullScanScope({ gitRoot, rootForFiles, targetPrefix, allFiles });
  }

  const trimmedDiffSpec = typeof diffSpec === 'string' ? diffSpec.trim() : null;
  if (trimmedDiffSpec === 'HEAD' || trimmedDiffSpec === 'WORKTREE') {
    return resolveWorktreeDiffScope({ gitRoot, targetPrefix, ignorePatterns });
  }

  if (diffSpec) {
    return resolveExplicitDiffScope({ gitRoot, diffSpec, targetPrefix, ignorePatterns });
  }

  return resolveWorktreeDiffScope({ gitRoot, targetPrefix, ignorePatterns });
}
