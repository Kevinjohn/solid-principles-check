import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getGitRoot,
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
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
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
  await Promise.all(
    relPaths.map(async (relPath) => {
      try {
        const st = await fs.lstat(path.join(rootDir, relPath));
        if (st.isFile()) existing.push(relPath);
      } catch {
        // Deleted in working tree while still in index.
      }
    }),
  );
  existing.sort();
  return existing;
}

export function parseNameStatusZ(raw) {
  const tokens = raw.split('\0');
  const changedFiles = [];
  const deletedFiles = [];
  const renameMap = new Map();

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
      }
      continue;
    }

    const filePath = normalizePath(tokens[i + 1] ?? '');
    i += 2;
    if (!filePath) continue;

    if (status === 'D') {
      deletedFiles.push(filePath);
    } else {
      changedFiles.push(filePath);
    }
  }

  return { changedFiles, deletedFiles, renameMap };
}

export function parseUnifiedZeroDiff(diffText) {
  const changedLinesByFile = new Map();
  let currentFile = null;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = normalizePath(line.slice('+++ b/'.length));
      if (!changedLinesByFile.has(currentFile)) {
        changedLinesByFile.set(currentFile, []);
      }
      continue;
    }

    if (line.startsWith('+++ /dev/null')) {
      currentFile = null;
      continue;
    }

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
    const [base, head] = diffSpec.split('...');
    return { baseRef: validateRefName(base), headRef: validateRefName(head || 'HEAD'), threeDot: true };
  }
  if (diffSpec.includes('..')) {
    const [base, head] = diffSpec.split('..');
    return { baseRef: validateRefName(base), headRef: validateRefName(head || 'HEAD'), threeDot: false };
  }
  return { baseRef: validateRefName(diffSpec), headRef: 'HEAD', threeDot: true };
}

function matchesTargetPrefix(relPath, targetPrefix) {
  if (!targetPrefix) return true;
  return relPath === targetPrefix.slice(0, -1) || relPath.startsWith(targetPrefix);
}

export function getDiffExcerpt(scope, relPath, maxLines = 120) {
  if (scope.mode !== 'diff' || !scope.gitDiffArgs || !scope.gitRoot) return null;
  const out = runGit(
    scope.gitRoot,
    ['diff', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', ...scope.gitDiffArgs, '--', relPath],
    { allowFailure: true },
  );
  if (!out) return null;
  const lines = out.split(/\r?\n/);
  if (lines.length <= maxLines) return out;
  return `${lines.slice(0, maxLines).join('\n')}\n... [truncated ${lines.length - maxLines} lines]`;
}

export async function resolveScope({ repoRoot, diffSpec = null, scanAll = false, ignorePatterns = [] }) {
  const resolvedTarget = await fs.realpath(path.resolve(repoRoot));
  const rawGitRoot = getGitRoot(resolvedTarget);
  const gitRoot = rawGitRoot ? await fs.realpath(rawGitRoot) : null;

  if (diffSpec && !gitRoot) {
    throw new Error(`--diff "${diffSpec}" requires a Git repository, but "${resolvedTarget}" is not inside a Git work tree.`);
  }

  const rawTargetRel = gitRoot ? normalizePath(path.relative(gitRoot, resolvedTarget)) : '';
  const targetPrefix = rawTargetRel && rawTargetRel !== '.' ? `${rawTargetRel.replace(/\/$/, '')}/` : '';
  const rootForFiles = gitRoot ?? resolvedTarget;

  if (scanAll || !gitRoot) {
    const allFiles = gitRoot
      ? await filterExistingFiles(gitRoot, listGitVisibleFiles(gitRoot, ignorePatterns, targetPrefix))
      : await listRepoFiles(rootForFiles, ignorePatterns, targetPrefix);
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
      untrackedFiles: [],
    };
  }

  if (diffSpec) {
    const parsed = parseDiffSpec(diffSpec, gitRoot);
    const rawBaseCommit = verifyCommitRef(gitRoot, parsed.baseRef);
    const headCommit = verifyCommitRef(gitRoot, parsed.headRef);

    let baseCommit = rawBaseCommit;
    if (parsed.threeDot) {
      const mergeBase = runGit(gitRoot, ['merge-base', rawBaseCommit, headCommit], { allowFailure: true });
      if (!mergeBase) {
        if (isShallowRepo(gitRoot)) {
          throw new Error(
            `Cannot compute merge-base between "${parsed.baseRef}" and "${parsed.headRef}" in this shallow clone. Fetch full history (fetch-depth: 0) and retry.`,
          );
        }
        throw new Error(`No common ancestor (merge-base) found between "${parsed.baseRef}" and "${parsed.headRef}".`);
      }
      baseCommit = mergeBase.trim();
    }

    const diffArgs = [baseCommit, headCommit];
    const pathspecArgs = targetPrefix ? ['--', targetPrefix.slice(0, -1)] : [];

    const nameStatusRaw = runGit(gitRoot, ['diff', '--name-status', '-M', '-z', ...diffArgs, ...pathspecArgs], {
      allowFailure: false,
    });
    const { changedFiles: rawChanged, deletedFiles: rawDeleted, renameMap: rawRenames } =
      parseNameStatusZ(nameStatusRaw);

    const patchRaw = runGit(
      gitRoot,
      ['diff', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', '-M', ...diffArgs, ...pathspecArgs],
      { allowFailure: false },
    );
    const changedLinesByFile = parseUnifiedZeroDiff(patchRaw);

    const allFiles = listFilesAtRef(gitRoot, headCommit, ignorePatterns, targetPrefix);
    const allFileSet = new Set(allFiles);

    const changedFiles = [...new Set(rawChanged)]
      .filter((f) => matchesTargetPrefix(f, targetPrefix) && !matchesAnyGlob(f, ignorePatterns) && allFileSet.has(f))
      .sort();

    const deletedFiles = [...new Set(rawDeleted)]
      .filter((f) => matchesTargetPrefix(f, targetPrefix) && !matchesAnyGlob(f, ignorePatterns))
      .sort();

    const renameMap = new Map();
    for (const [newPath, oldPath] of rawRenames.entries()) {
      if (allFileSet.has(newPath)) {
        renameMap.set(newPath, oldPath);
      }
    }

    return {
      mode: 'diff',
      gitRoot,
      rootForFiles: gitRoot,
      targetPrefix,
      baseRef: parsed.baseRef,
      headRef: parsed.headRef,
      baseCommit,
      headCommit,
      gitDiffArgs: diffArgs,
      allFiles,
      changedFiles,
      deletedFiles,
      renameMap,
      changedLinesByFile,
      untrackedFiles: [],
    };
  }

  // Default working-tree mode: compare staged + unstaged + untracked changes against HEAD.
  const headCommitCheck = runGit(gitRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
  const allFiles = await filterExistingFiles(gitRoot, listGitVisibleFiles(gitRoot, ignorePatterns, targetPrefix));
  const allFileSet = new Set(allFiles);

  if (!headCommitCheck) {
    return {
      mode: 'all',
      gitRoot,
      rootForFiles: gitRoot,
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
      untrackedFiles: [],
    };
  }

  const baseCommit = headCommitCheck.trim();
  const pathspecArgs = targetPrefix ? ['--', targetPrefix.slice(0, -1)] : [];

  const nameStatusRaw = runGit(gitRoot, ['diff', '--name-status', '-M', '-z', baseCommit, ...pathspecArgs], {
    allowFailure: false,
  });
  const { changedFiles: rawChanged, deletedFiles: rawDeleted, renameMap: rawRenames } =
    parseNameStatusZ(nameStatusRaw);

  const patchRaw = runGit(
    gitRoot,
    ['diff', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', '-M', baseCommit, ...pathspecArgs],
    { allowFailure: false },
  );
  const changedLinesByFile = parseUnifiedZeroDiff(patchRaw);

  const untrackedRaw = runGit(gitRoot, ['ls-files', '--others', '--exclude-standard', '-z', ...pathspecArgs], {
    allowFailure: false,
  });
  const untrackedFiles = untrackedRaw
    .split('\0')
    .map((p) => normalizePath(p))
    .filter((f) => f && matchesTargetPrefix(f, targetPrefix) && !matchesAnyGlob(f, ignorePatterns) && allFileSet.has(f));

  const changedSet = new Set(
    rawChanged.filter(
      (f) => matchesTargetPrefix(f, targetPrefix) && !matchesAnyGlob(f, ignorePatterns) && allFileSet.has(f),
    ),
  );
  for (const file of untrackedFiles) {
    changedSet.add(file);
  }

  const deletedFiles = [...new Set(rawDeleted)]
    .filter((f) => matchesTargetPrefix(f, targetPrefix) && !matchesAnyGlob(f, ignorePatterns))
    .sort();

  const renameMap = new Map();
  for (const [newPath, oldPath] of rawRenames.entries()) {
    if (allFileSet.has(newPath)) {
      renameMap.set(newPath, oldPath);
    }
  }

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
    renameMap,
    changedLinesByFile,
    untrackedFiles,
  };
}
