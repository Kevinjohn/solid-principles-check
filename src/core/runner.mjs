import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { applyDepartures } from './departures.mjs';
import { listFilesAtRef, readFilesAtRefBatch, resolveScope } from './diff.mjs';
import { createStructuralIR } from './ir.mjs';
import { buildPrepareContext } from './prepare.mjs';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const DISK_CONCURRENCY = 32;
const AUXILIARY_CONFIG_BASENAMES = new Set([
  'tsconfig.json',
  'jsconfig.json',
  'package.json',
  'solid.config.json',
  'go.mod',
  'composer.json',
]);

function shouldLoadFile(relPath, registry) {
  const base = path.posix.basename(relPath);
  if (AUXILIARY_CONFIG_BASENAMES.has(base)) return true;
  return registry.canAnalyzeFile(relPath);
}

async function loadWorktreeSources(rootDir, relPaths, maxFileBytes = MAX_FILE_BYTES) {
  const sources = new Map();
  let skippedLarge = 0;
  let skippedBinary = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < relPaths.length) {
      const idx = cursor;
      cursor += 1;
      const relPath = relPaths[idx];
      const fullPath = path.join(rootDir, relPath);

      const stat = await fs.stat(fullPath);
      if (stat.size > maxFileBytes) {
        skippedLarge += 1;
        continue;
      }

      const buf = await fs.readFile(fullPath);
      if (buf.includes(0)) {
        skippedBinary += 1;
        continue;
      }
      sources.set(relPath, buf.toString('utf8'));
    }
  }

  const workers = Array.from({ length: Math.min(DISK_CONCURRENCY, Math.max(1, relPaths.length)) }, () => worker());
  await Promise.all(workers);
  return { sources, skippedLarge, skippedBinary };
}

async function analyzeSnapshot(rootDir, files, sourceMap, registry) {
  const grouped = new Map();
  for (const relPath of files) {
    if (!sourceMap.has(relPath) || !registry.canAnalyzeFile(relPath)) continue;
    const adapter = registry.resolveForFile(relPath);
    if (!grouped.has(adapter.id)) {
      grouped.set(adapter.id, { adapter, files: [] });
    }
    grouped.get(adapter.id).files.push(relPath);
  }

  const allFileIRs = [];
  for (const { adapter, files: adapterFiles } of grouped.values()) {
    const ir = await adapter.analyze({
      repoRoot: rootDir,
      files: adapterFiles,
      allRepoFiles: files,
      sourceMap,
    });
    allFileIRs.push(...ir.files);
  }

  return createStructuralIR(allFileIRs);
}

function shouldFailRun(activeFindings, failOn) {
  if (failOn === 'none') return false;
  if (failOn === 'error') return activeFindings.some((f) => f.tier === 'law');
  if (failOn === 'warning') return activeFindings.some((f) => f.tier === 'law' || f.tier === 'rule');
  return false;
}

function summarizeFindings(active, suppressed, resolved) {
  const byPrinciple = { S: 0, O: 0, L: 0, I: 0, D: 0 };
  let laws = 0;
  let rules = 0;
  let signals = 0;

  for (const item of active) {
    byPrinciple[item.principle] = (byPrinciple[item.principle] ?? 0) + 1;
    if (item.tier === 'law') laws += 1;
    else if (item.tier === 'rule') rules += 1;
    else signals += 1;
  }

  return {
    totalActive: active.length,
    laws,
    rules,
    signals,
    suppressed: suppressed.length,
    resolved: resolved.length,
    byPrinciple,
  };
}

function remapBaseFingerprint(finding, reverseRenameMap) {
  const mappedFile = reverseRenameMap.get(finding.file) ?? finding.file;
  if (mappedFile === finding.file) return finding.id;
  const parts = finding.id.split('::');
  parts[1] = mappedFile;
  return parts.join('::');
}

function buildBaselineStats(baseFindings, reverseRenameMap) {
  const stats = new Map();
  for (const finding of baseFindings) {
    const key = remapBaseFingerprint(finding, reverseRenameMap);
    const entry = stats.get(key) ?? { count: 0, maxMetric: -Infinity };
    entry.count += 1;
    if (typeof finding.worseningMetric === 'number' && finding.worseningMetric > entry.maxMetric) {
      entry.maxMetric = finding.worseningMetric;
    }
    stats.set(key, entry);
  }
  return stats;
}

function assignUniqueOccurrenceIds(findings) {
  const counts = new Map();
  return findings.map((f) => {
    const seen = (counts.get(f.id) ?? 0) + 1;
    counts.set(f.id, seen);
    return seen === 1 ? f : { ...f, id: `${f.id}#${seen}` };
  });
}

function filterFindingsByDelta(ruleFindings, changedFileSet, baseStats, mode) {
  if (mode === 'all') return ruleFindings;

  const headByKey = new Map();
  for (const f of ruleFindings) {
    if (!changedFileSet.has(f.file)) continue;
    if (!headByKey.has(f.id)) headByKey.set(f.id, []);
    headByKey.get(f.id).push(f);
  }

  const kept = [];
  for (const [key, items] of headByKey.entries()) {
    const base = baseStats.get(key);
    if (!base) {
      kept.push(...items);
      continue;
    }
    if (items.length > base.count) {
      kept.push(...items.slice(base.count));
      continue;
    }
    for (const item of items) {
      if (typeof item.worseningMetric === 'number' && base.maxMetric !== -Infinity && item.worseningMetric > base.maxMetric) {
        kept.push({ ...item, delta: 'worsened' });
      }
    }
  }
  return kept;
}

function sortFindings(findings) {
  const tierOrder = { law: 0, rule: 1, signal: 2 };
  return [...findings].sort((a, b) => {
    if (tierOrder[a.tier] !== tierOrder[b.tier]) return tierOrder[a.tier] - tierOrder[b.tier];
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) return a.line - b.line;
    return a.ruleId.localeCompare(b.ruleId);
  });
}

function evaluateFullSnapshot(ir, enabledRules, config, repoRoot) {
  if (ir.files.length === 0) return [];
  const ctx = {
    repoRoot,
    mode: 'all',
    config,
    headIR: ir,
    baseIR: createStructuralIR([]),
    changedFiles: ir.files.map((f) => f.path),
    changedFileSet: new Set(ir.files.map((f) => f.path)),
    deletedFiles: [],
    renameMap: new Map(),
    reverseRenameMap: new Map(),
    changedLinesByFile: new Map(),
  };
  const all = [];
  for (const rule of enabledRules) {
    all.push(...rule.evaluate(ctx));
  }
  return all;
}

function computeResolvedFindings({ baseAllFindings, headAllFindings, changedFileSet, deletedFileSet, reverseRenameMap, headIR }) {
  const headKeyCounts = new Map();
  for (const f of headAllFindings) {
    headKeyCounts.set(f.id, (headKeyCounts.get(f.id) ?? 0) + 1);
  }

  const seenResolved = new Set();
  const resolved = [];
  for (const baseFinding of baseAllFindings) {
    const mappedFile = reverseRenameMap.get(baseFinding.file) ?? baseFinding.file;
    const isTouched =
      changedFileSet.has(mappedFile) ||
      deletedFileSet.has(baseFinding.file) ||
      (baseFinding.ruleId === 'SOLID-D01' &&
        (baseFinding.metrics?.cycleMembers ?? []).some((m) => {
          const mapped = reverseRenameMap.get(m) ?? m;
          return changedFileSet.has(mapped) || deletedFileSet.has(m);
        }));
    if (!isTouched) continue;

    const remappedKey = remapBaseFingerprint(baseFinding, reverseRenameMap);
    if ((headKeyCounts.get(remappedKey) ?? 0) > 0) continue;
    if (seenResolved.has(remappedKey)) continue;
    seenResolved.add(remappedKey);

    // Ensure the finding wasn't simply suppressed by adding a departure on head.
    const fileIR = headIR.byPath.get(mappedFile);
    const hasIgnore = fileIR?.inlineIgnores?.some(
      (d) => d.ruleId === '*' || d.ruleId === baseFinding.ruleId,
    );
    if (hasIgnore) continue;

    resolved.push({
      ruleId: baseFinding.ruleId,
      principle: baseFinding.principle,
      tier: baseFinding.tier,
      file: mappedFile,
      line: baseFinding.line,
      symbol: baseFinding.symbol,
      message: baseFinding.message,
    });
  }

  return sortFindings(resolved);
}

async function loadEffectiveConfig({ resolvedRoot, configPath, failOnOverride, scope, headSources, preliminary }) {
  if (!scope.headCommit || configPath) return preliminary;
  const snapshotConfigRel = scope.targetPrefix ? `${scope.targetPrefix}solid.config.json` : 'solid.config.json';
  const snapshotConfigText = headSources.get(snapshotConfigRel) ?? headSources.get('solid.config.json') ?? null;
  if (snapshotConfigText === null) return preliminary;
  return loadConfig(
    resolvedRoot,
    null,
    { ...(failOnOverride !== undefined && failOnOverride !== '' ? { failOn: failOnOverride } : {}) },
    snapshotConfigText,
  );
}

function evaluateRulesAndDelta({ scope, config, headIR, baseIR, enabledRules }) {
  const reverseRenameMap = new Map([...scope.renameMap.entries()].map(([n, o]) => [o, n]));
  const changedFileSet = new Set(scope.changedFiles);
  const deletedFileSet = new Set(scope.deletedFiles);

  const baseAllFindings =
    scope.mode === 'diff' ? evaluateFullSnapshot(baseIR, enabledRules, config, scope.rootForFiles) : [];
  const baseStats = buildBaselineStats(
    baseAllFindings.filter((f) => !enabledRules.find((r) => r.id === f.ruleId)?.handlesOwnDelta),
    reverseRenameMap,
  );

  const ruleContext = {
    repoRoot: scope.rootForFiles,
    mode: scope.mode,
    config,
    headIR,
    baseIR,
    changedFiles: scope.changedFiles,
    changedFileSet,
    deletedFiles: scope.deletedFiles,
    renameMap: scope.renameMap,
    reverseRenameMap,
    changedLinesByFile: scope.changedLinesByFile,
  };

  const rawFindings = [];
  for (const rule of enabledRules) {
    const results = rule.evaluate(ruleContext);
    rawFindings.push(
      ...(rule.handlesOwnDelta ? results : filterFindingsByDelta(results, changedFileSet, baseStats, scope.mode)),
    );
  }

  const headAllFindings =
    scope.mode === 'diff' && baseAllFindings.length > 0
      ? evaluateFullSnapshot(headIR, enabledRules, config, scope.rootForFiles)
      : [];
  const resolved =
    scope.mode === 'diff' && baseAllFindings.length > 0
      ? computeResolvedFindings({
          baseAllFindings,
          headAllFindings,
          changedFileSet,
          deletedFileSet,
          reverseRenameMap,
          headIR,
        })
      : [];

  return { rawFindings, resolved };
}

/**
 * Pure SOLID check runner. All adapters and rules are injected by the composition root.
 */
export async function runSolidCheck({
  repoRoot,
  diffSpec = null,
  scanAll = false,
  configPath = null,
  failOnOverride = undefined,
  includePrepareContext = false,
  registry,
  rules,
}) {
  const startedAt = performance.now();
  const resolvedRoot = path.resolve(repoRoot);
  const cliOverrides = failOnOverride !== undefined && failOnOverride !== '' ? { failOn: failOnOverride } : {};

  const preliminary = await loadConfig(resolvedRoot, configPath, cliOverrides);
  const scope = await resolveScope({
    repoRoot: resolvedRoot,
    diffSpec,
    scanAll,
    ignorePatterns: preliminary.config.ignore,
  });

  const headFilesToLoad = scope.allFiles.filter((f) => shouldLoadFile(f, registry));
  const headLoadResult = scope.headCommit
    ? readFilesAtRefBatch(scope.gitRoot, scope.headCommit, headFilesToLoad, MAX_FILE_BYTES)
    : await loadWorktreeSources(scope.rootForFiles, headFilesToLoad, MAX_FILE_BYTES);

  const { config, configPath: loadedConfigPath } = await loadEffectiveConfig({
    resolvedRoot,
    configPath,
    failOnOverride,
    scope,
    headSources: headLoadResult.sources,
    preliminary,
  });

  const headIR = await analyzeSnapshot(scope.rootForFiles, scope.allFiles, headLoadResult.sources, registry);
  let baseIR = createStructuralIR([]);
  if (scope.mode === 'diff' && scope.baseCommit && scope.gitRoot) {
    const baseAllFiles = listFilesAtRef(scope.gitRoot, scope.baseCommit, config.ignore, scope.targetPrefix);
    const baseFilesToLoad = baseAllFiles.filter((f) => shouldLoadFile(f, registry));
    const baseLoadResult = readFilesAtRefBatch(scope.gitRoot, scope.baseCommit, baseFilesToLoad, MAX_FILE_BYTES);
    baseIR = await analyzeSnapshot(scope.gitRoot, baseAllFiles, baseLoadResult.sources, registry);
  }

  const enabledRules = rules.filter((rule) => config.rules[rule.id] !== 'off');
  const { rawFindings, resolved } = evaluateRulesAndDelta({ scope, config, headIR, baseIR, enabledRules });

  const uniquedFindings = assignUniqueOccurrenceIds(sortFindings(rawFindings));
  const { active, suppressed } = applyDepartures(uniquedFindings, headIR.byPath, config.departures);
  const summary = summarizeFindings(active, suppressed, resolved);
  const shouldFail = shouldFailRun(active, config.failOn);
  const unsupportedChangedFiles = scope.changedFiles.filter((f) => !headIR.byPath.has(f));

  const result = {
    schemaVersion: '1.0',
    tool: 'solid-principles-check',
    durationMs: Math.round(performance.now() - startedAt),
    repoRoot: scope.rootForFiles,
    targetPrefix: scope.targetPrefix,
    configPath: loadedConfigPath,
    mode: scope.mode,
    diff:
      scope.mode === 'diff'
        ? {
            baseRef: scope.baseRef,
            headRef: scope.headRef,
            baseCommit: scope.baseCommit,
            headCommit: scope.headCommit,
          }
        : null,
    discoveredFiles: scope.allFiles.length,
    analyzedFiles: headIR.files.length,
    skippedLargeFiles: headLoadResult.skippedLarge,
    skippedBinaryFiles: headLoadResult.skippedBinary,
    changedFiles: scope.changedFiles,
    deletedFiles: scope.deletedFiles,
    renamedFiles: Object.fromEntries(scope.renameMap.entries()),
    failOn: config.failOn,
    shouldFail,
    summary,
    findings: active,
    suppressed,
    resolved,
  };

  if (includePrepareContext) {
    result.prepareContext = buildPrepareContext({
      scope,
      headIR,
      unsupportedChangedFiles,
      summary,
    });
  }

  return result;
}
