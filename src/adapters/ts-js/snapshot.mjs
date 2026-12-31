import path from 'node:path';
import { matchesAnyGlob } from '../../core/glob.mjs';
import { branchCompilerInputs } from './branch_inputs.mjs';
import { collectWorktreeCompilerPresets, compilerInputMetadata, isDependencyInput, readCompilerInputs } from './compiler_inputs.mjs';

function canReuseWorktreePresetsForBase(scope, inputs) {
  if (inputs || scope.mode !== 'diff' || scope.headCommit || !scope.baseCommit) return false;
  return ![...scope.changedFiles, ...scope.deletedFiles].some(isDependencyInput);
}

// TypeScript accepts comments, trailing commas, and arrays of base configs.
// Follow only local names present in this snapshot, one frontier per read.
async function readExtendedConfigs(readFiles, files, sources, omissions, presets) {
  let frontier = [...sources.keys()].filter(file => /^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(path.posix.basename(file)));
  if (!frontier.length) return;
  const { default: ts } = await import('typescript');
  const visited = new Set(frontier);
  while (frontier.length) {
    const next = new Set();
    for (const file of frontier) {
      if (!sources.has(file)) continue;
      const parsed = ts.parseConfigFileTextToJson(file, sources.get(file));
      if (parsed.error || !parsed.config || typeof parsed.config !== 'object') {
        omissions.push({file, stage: 'project-config', reason: 'invalid-project-config', required: true});
        continue;
      }
      for (const base of [parsed.config.extends].flat()) {
        if (typeof base !== 'string' || !/^\.\.?\//.test(base)) continue;
        const rel = path.posix.join(path.posix.dirname(file), base);
        const target = files.has(rel) || rel.endsWith('.json') ? rel : rel + '.json';
        if (visited.has(target)) continue;
        visited.add(target);
        if (!files.has(target) && presets?.has(target)) continue;
        if (!files.has(target)) {
          omissions.push({file: target, stage: 'project-config', reason: 'extended-config-missing', required: true});
        } else next.add(target);
      }
    }
    frontier = [...next];
    const missing = frontier.filter(file => !sources.has(file));
    if (!missing.length) continue;
    const loaded = await readFiles(missing);
    for (const [file, text] of loaded.sources) sources.set(file, text);
    for (const file of missing) {
      if (!sources.has(file)) omissions.push({file, stage: 'read', reason: 'extended-config-source-missing', required: true});
    }
  }
}

function supportFiles(ignoredFiles, ignore, defaultCount) {
  // Declaration files participate in the project checker even when they are
  // excluded as standalone review targets. Respect all other ignore patterns.
  const sourceIgnore = ignore.filter((pattern, index) =>
    index >= defaultCount || !['**/*.d.ts', '**/*.d.mts', '**/*.d.cts'].includes(pattern));
  return ignoredFiles.filter(file => /\.d\.[cm]?ts$/i.test(file) && !matchesAnyGlob(file, sourceIgnore));
}

async function prepareSnapshot({ scope, commit, includedFiles, sources, omissions, inputs, readFiles }) {
  let metadata = compilerInputMetadata(inputs?.[commit]);
  await readExtendedConfigs(readFiles, includedFiles, sources, omissions, metadata.compilerPresets);
  if (!inputs && (!commit || canReuseWorktreePresetsForBase(scope, inputs))) {
    const worktreePresets = await collectWorktreeCompilerPresets(scope.rootForFiles, sources);
    if (worktreePresets) {
      metadata = compilerInputMetadata(worktreePresets);
      omissions = omissions.filter((item) => !(
        item.reason === 'extended-config-missing' &&
        (metadata.compilerPresets?.has(item.file) || metadata.compilerPresets?.has(item.file.replace(/\.json$/, '/tsconfig.json')))
      ));
    }
  }
  return { metadata, omissions };
}

export const project = Object.freeze({
  isMetadata: name => /^(?:package\.json|(?:ts|js)config(?:\.[^/]+)?\.json)$/i.test(name),
  supportFiles,
  prepareSnapshot,
  readCompilerInputs,
  branchCompilerInputs,
});
