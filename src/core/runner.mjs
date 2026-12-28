import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { applyDepartures } from './departures.mjs';
import { listFilesAtRef, readFilesAtRefBatch, resolveScope } from './diff.mjs';
import { matchesAnyGlob } from './glob.mjs';
import { createStructuralIR } from './ir.mjs';
import { buildPrepareContext } from './prepare.mjs';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const DISK_CONCURRENCY = 32;
const AUXILIARY_CONFIG_BASENAMES = new Set(['package.json', 'solid.config.json']);
const TS_CONFIG_BASENAME_RE = /^(?:ts|js)config(?:\.[^/]+)?\.json$/i;

function shouldLoadFile(relPath, registry) {
  const base = path.posix.basename(relPath);
  if (AUXILIARY_CONFIG_BASENAMES.has(base) || TS_CONFIG_BASENAME_RE.test(base)) return true;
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

function remapDetailKey(ruleId, detailKey, reverseRenameMap) {
  if (!detailKey) return detailKey;
  if (ruleId === 'SOLID-D02' && detailKey.includes('->')) {
    const [from, to] = detailKey.split('->');
    return `${reverseRenameMap.get(from) ?? from}->${reverseRenameMap.get(to) ?? to}`;
  }
  if (ruleId === 'SOLID-D04' && detailKey.startsWith('sdp:')) {
    const target = detailKey.slice(4);
    return `sdp:${reverseRenameMap.get(target) ?? target}`;
  }
  return detailKey;
}

function remapBaseFingerprint(finding, reverseRenameMap) {
  const parts = finding.id.split('::');
  const mappedFile = reverseRenameMap.get(parts[1]) ?? parts[1];
  parts[1] = mappedFile;
  if (parts[2] === finding.file) parts[2] = mappedFile;
  parts[3] = remapDetailKey(finding.ruleId, parts[3], reverseRenameMap);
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

function overlapsChangedHunk(finding, hunks) {
  if (!hunks || hunks.length === 0) return false;
  const start = finding.line || 1;
  const end = finding.endLine || start;
  return hunks.some((h) => start <= h.end && end >= h.start);
}

function pickNewOccurrences(items, baseCount, hunks) {
  const needed = items.length - baseCount;
  if (!hunks || hunks.length === 0) {
    return items.slice(baseCount);
  }
  const onChanged = [];
  const untouched = [];
  for (const item of items) {
    if (overlapsChangedHunk(item, hunks)) onChanged.push(item);
    else untouched.push(item);
  }
  if (onChanged.length >= needed) {
    return onChanged.slice(0, needed);
  }
  return [...onChanged, ...untouched.slice(untouched.length - (needed - onChanged.length))];
}

function filterFindingsByDelta(ruleFindings, changedFileSet, baseStats, changedLinesByFile, mode) {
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
      const hunks = changedLinesByFile?.get(items[0].file);
      kept.push(...pickNewOccurrences(items, base.count, hunks));
      continue;
    }
    for (const item of items) {
      const minDelta = item.worseningMinDelta ?? 1;
      if (
        typeof item.worseningMetric === 'number' &&
        base.maxMetric !== -Infinity &&
        item.worseningMetric >= base.maxMetric + minDelta
      ) {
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

function isBaseCycleStillPresent(baseCycleMembers, headCycleSets, reverseRenameMap) {
  const mappedMembers = baseCycleMembers.map((m) => reverseRenameMap.get(m) ?? m);
  const minOverlap = mappedMembers.length <= 1 ? 1 : 2;
  for (const headSet of headCycleSets) {
    let overlap = 0;
    for (const m of mappedMembers) {
      if (headSet.has(m)) overlap += 1;
    }
    if (overlap >= minOverlap) return true;
  }
  return false;
}

function buildResolvedLookups(baseActiveFindings, headRawFindings, reverseRenameMap) {
  const headKeyCounts = new Map();
  const headCountByFileRule = new Map();
  const baseCountByFileRule = new Map();
  const headCycleSets = [];

  for (const f of headRawFindings) {
    headKeyCounts.set(f.id, (headKeyCounts.get(f.id) ?? 0) + 1);
    if (f.ruleId === 'SOLID-D01') {
      if (Array.isArray(f.metrics?.cycleMembers)) {
        headCycleSets.push(new Set(f.metrics.cycleMembers));
      }
      continue;
    }
    const frKey = `${f.file}::${f.ruleId}`;
    headCountByFileRule.set(frKey, (headCountByFileRule.get(frKey) ?? 0) + 1);
  }

  for (const f of baseActiveFindings) {
    if (f.ruleId === 'SOLID-D01') continue;
    const mappedFile = reverseRenameMap.get(f.file) ?? f.file;
    const frKey = `${mappedFile}::${f.ruleId}`;
    baseCountByFileRule.set(frKey, (baseCountByFileRule.get(frKey) ?? 0) + 1);
  }

  return { headKeyCounts, headCountByFileRule, baseCountByFileRule, headCycleSets };
}

function isResolvedEligible(baseFinding, mappedFile, changedFileSet, deletedFileSet, headCycleSets, reverseRenameMap) {
  if (baseFinding.ruleId === 'SOLID-D01') {
    const members = baseFinding.metrics?.cycleMembers ?? [baseFinding.file];
    const hasSurvivingMember = members.some((m) => !deletedFileSet.has(m));
    const isCycleTouched = members.some((m) => {
      const mapped = reverseRenameMap.get(m) ?? m;
      return changedFileSet.has(mapped) || deletedFileSet.has(m);
    });
    return hasSurvivingMember && isCycleTouched && !isBaseCycleStillPresent(members, headCycleSets, reverseRenameMap);
  }

  if (deletedFileSet.has(baseFinding.file)) return false;
  return changedFileSet.has(mappedFile);
}

function computeResolvedFindings({
  baseActiveFindings,
  headRawFindings,
  changedFileSet,
  deletedFileSet,
  reverseRenameMap,
}) {
  const { headKeyCounts, headCountByFileRule, baseCountByFileRule, headCycleSets } = buildResolvedLookups(
    baseActiveFindings,
    headRawFindings,
    reverseRenameMap,
  );

  const seenResolved = new Set();
  const celebratedByFileRule = new Map();
  const resolved = [];
  for (const baseFinding of baseActiveFindings) {
    const mappedFile = reverseRenameMap.get(baseFinding.file) ?? baseFinding.file;
    if (
      !isResolvedEligible(baseFinding, mappedFile, changedFileSet, deletedFileSet, headCycleSets, reverseRenameMap)
    ) {
      continue;
    }

    const frKey = `${mappedFile}::${baseFinding.ruleId}`;
    if (baseFinding.ruleId !== 'SOLID-D01') {
      const netReduction = (baseCountByFileRule.get(frKey) ?? 0) - (headCountByFileRule.get(frKey) ?? 0);
      if (netReduction <= 0 || (celebratedByFileRule.get(frKey) ?? 0) >= netReduction) continue;
    }

    const remappedKey = remapBaseFingerprint(baseFinding, reverseRenameMap);
    if ((headKeyCounts.get(remappedKey) ?? 0) > 0 || seenResolved.has(remappedKey)) continue;
    seenResolved.add(remappedKey);

    if (baseFinding.ruleId !== 'SOLID-D01') {
      celebratedByFileRule.set(frKey, (celebratedByFileRule.get(frKey) ?? 0) + 1);
    }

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

function applyEffectiveIgnoreToScope(scope, ignorePatterns) {
  const allFiles = scope.allFiles.filter((f) => !matchesAnyGlob(f, ignorePatterns));
  const allSet = new Set(allFiles);
  const changedFiles = scope.changedFiles.filter((f) => allSet.has(f));
  const deletedFiles = scope.deletedFiles.filter((f) => !matchesAnyGlob(f, ignorePatterns));
  const renameMap = new Map();
  for (const [newPath, oldPath] of scope.renameMap.entries()) {
    if (allSet.has(newPath)) renameMap.set(newPath, oldPath);
  }
  return { ...scope, allFiles, changedFiles, deletedFiles, renameMap };
}

function evaluateRulesAndDelta({ scope, config, headIR, baseIR, enabledRules }) {
  const reverseRenameMap = new Map([...scope.renameMap.entries()].map(([n, o]) => [o, n]));
  const changedFileSet = new Set(scope.changedFiles);
  const deletedFileSet = new Set(scope.deletedFiles);

  const baseAllRaw =
    scope.mode === 'diff' ? evaluateFullSnapshot(baseIR, enabledRules, config, scope.rootForFiles) : [];
  const baseActiveFindings =
    scope.mode === 'diff' ? applyDepartures(baseAllRaw, baseIR.byPath, config.departures).active : [];

  const ownDeltaIds = new Set(enabledRules.filter((r) => r.handlesOwnDelta).map((r) => r.id));
  const baseStats = buildBaselineStats(
    baseAllRaw.filter((f) => !ownDeltaIds.has(f.ruleId)),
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
      ...(rule.handlesOwnDelta
        ? results
        : filterFindingsByDelta(results, changedFileSet, baseStats, scope.changedLinesByFile, scope.mode)),
    );
  }

  const headRawFindings =
    scope.mode === 'diff' && baseActiveFindings.length > 0
      ? evaluateFullSnapshot(headIR, enabledRules, config, scope.rootForFiles)
      : [];
  const resolved =
    scope.mode === 'diff' && baseActiveFindings.length > 0
      ? computeResolvedFindings({
          baseActiveFindings,
          headRawFindings,
          changedFileSet,
          deletedFileSet,
          reverseRenameMap,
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
  const rawScope = await resolveScope({
    repoRoot: resolvedRoot,
    diffSpec,
    scanAll,
    ignorePatterns: preliminary.config.ignore,
  });

  const headFilesToLoad = rawScope.allFiles.filter((f) => shouldLoadFile(f, registry));
  const headLoadResult = rawScope.headCommit
    ? readFilesAtRefBatch(rawScope.gitRoot, rawScope.headCommit, headFilesToLoad, MAX_FILE_BYTES)
    : await loadWorktreeSources(rawScope.rootForFiles, headFilesToLoad, MAX_FILE_BYTES);

  const { config, configPath: loadedConfigPath } = await loadEffectiveConfig({
    resolvedRoot,
    configPath,
    failOnOverride,
    scope: rawScope,
    headSources: headLoadResult.sources,
    preliminary,
  });
  const scope = applyEffectiveIgnoreToScope(rawScope, config.ignore);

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

  Object.defineProperty(result, '_departureContext', {
    value: { fileIRMap: headIR.byPath, configDepartures: config.departures },
    enumerable: false,
  });

  return result;
}
