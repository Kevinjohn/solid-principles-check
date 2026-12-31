import { spawnSync } from 'node:child_process';
import { posix } from 'node:path';
import { collectWorktreeCompilerPresets, isDependencyInput } from './compiler_inputs.mjs';

const PROJECT_CONFIG_RE = /(?:^|\/)(?:ts|js)config(?:\.[^/]+)?\.json$/i;

function readCommitConfigs(repoRoot, commit) {
  const listed = spawnSync('git', ['-C', repoRoot, 'ls-tree', '-r', '-z', '--name-only', commit], { encoding: 'utf8' });
  if (listed.status !== 0) return new Map();
  const sources = new Map();
  const allFiles = new Set(listed.stdout.split('\0').filter(Boolean));
  const queue = [...allFiles].filter(file => !file.split('/').includes('node_modules') && PROJECT_CONFIG_RE.test(file));
  const visited = new Set(queue);
  while (queue.length) {
    const file = queue.shift();
    const shown = spawnSync('git', ['-C', repoRoot, 'show', `${commit}:${file}`], { encoding: 'utf8' });
    if (shown.status !== 0) continue;
    sources.set(file, shown.stdout);
    const matches = shown.stdout.matchAll(/"extends"\s*:\s*(\[[\s\S]*?\]|"[^"]+")/g);
    for (const match of matches) {
      for (const spec of [...match[1].matchAll(/"([^"]+)"/g)].map(m => m[1])) {
        if (!/^\.\.?\//.test(spec)) continue;
        const dir = posix.dirname(file);
        const rel = (dir === '.' ? spec : `${dir}/${spec}`).replace(/\\/g, '/');
        const normalized = posix.relative('/', posix.resolve('/', rel));
        for (const cand of [normalized, `${normalized}.json`]) {
          if (allFiles.has(cand) && !visited.has(cand)) {
            visited.add(cand);
            queue.push(cand);
          }
        }
      }
    }
  }
  return sources;
}

function touchedManifestOrLockfile(repoRoot, baseCommit, headCommit) {
  const git = (...args) => spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });
  const diffNames = git('diff', '-z', '--no-renames', '--name-only', baseCommit, headCommit);
  const worktreeStatus = git('status', '--porcelain', '-z', '--untracked-files=all');
  if (diffNames.status !== 0 || worktreeStatus.status !== 0) return true;
  const touched = diffNames.stdout.split('\0').filter(Boolean);
  const entries = worktreeStatus.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const code = entry.slice(0, 2);
    touched.push(entry.slice(3));
    if (code.includes('R') || code.includes('C')) {
      if (i + 1 < entries.length) touched.push(entries[++i]);
    }
  }
  return touched.some(isDependencyInput);
}

export async function branchCompilerInputs(repoRoot, diff) {
  const git = (...args) => spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });
  const parts = String(diff ?? '').split('...');
  if (parts.length !== 2 || !parts[0] || parts[0].startsWith('-')) return null;
  const base = git('rev-parse', '--verify', '--end-of-options', parts[0] + '^{commit}');
  const head = git('rev-parse', '--verify', 'HEAD^{commit}');
  if (base.status !== 0 || head.status !== 0) return null;
  const headCommit = head.stdout.trim();
  // Git returns the complete canonical object ID. Do not resolve aliases or abbreviations.
  if (parts[1] !== 'HEAD' && parts[1] !== headCommit) return null;
  const merge = git('merge-base', '--all', base.stdout.trim(), headCommit);
  if (merge.status !== 0 || merge.stdout.trim().includes('\n')) return null;
  const baseCommit = merge.stdout.trim();
  if (touchedManifestOrLockfile(repoRoot, baseCommit, headCommit)) return null;
  const basePresets = await collectWorktreeCompilerPresets(repoRoot, readCommitConfigs(repoRoot, baseCommit));
  const headPresets = await collectWorktreeCompilerPresets(repoRoot, readCommitConfigs(repoRoot, headCommit));
  if (!basePresets && !headPresets) return null;
  return {
    schemaVersion: 1,
    snapshots: { [baseCommit]: basePresets ?? {}, [headCommit]: headPresets ?? {} },
  };
}
