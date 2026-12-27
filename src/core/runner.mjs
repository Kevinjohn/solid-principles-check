import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { applyDepartures } from './departures.mjs';
import { getDiffExcerpt, listFilesAtRef, readFilesAtRefBatch, resolveScope } from './diff.mjs';
import { createStructuralIR } from './ir.mjs';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const DISK_CONCURRENCY = 32;
const AUXILIARY_CONFIG_BASENAMES = new Set(['tsconfig.json', 'jsconfig.json', 'package.json', 'solid.config.json']);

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
    if (!sourceMap.has(relPath)) continue;
    if (!registry.canAnalyzeFile(relPath)) continue;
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
  if (failOn === 'error') {
    return activeFindings.some((f) => f.tier === 'law');
  }
  if (failOn === 'warning') {
    return activeFindings.some((f) => f.tier === 'law' || f.tier === 'rule');
  }
  return false;
}

function summarizeFindings(active, suppressed) {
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
    if (seen === 1) return f;
    return {
      ...f,
      id: `${f.id}#${seen}`,
    };
  });
}

function filterFindingsByDelta(ruleFindings, changedFileSet, baseStats, mode) {
  if (mode === 'all') return ruleFindings;

  // Group findings in head by base semantic key so we can detect added occurrences and worsened metrics.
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

    // If occurrences increased, keep the newly added tail occurrences.
    if (items.length > base.count) {
      kept.push(...items.slice(base.count));
      continue;
    }

    // If a tracked severity metric strictly worsened (e.g. interface grew 10 -> 20 methods), keep it as worsened.
    for (const item of items) {
      if (typeof item.worseningMetric === 'number' && base.maxMetric !== -Infinity && item.worseningMetric > base.maxMetric) {
        kept.push({ ...item, delta: 'worsened' });
      }
    }
  }
  return kept;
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

  // Preliminary load from working tree to obtain ignore patterns before resolving git scope.
  const preliminary = await loadConfig(resolvedRoot, configPath, {
    ...(failOnOverride !== undefined && failOnOverride !== '' ? { failOn: failOnOverride } : {}),
  });

  const scope = await resolveScope({
    repoRoot: resolvedRoot,
    diffSpec,
    scanAll,
    ignorePatterns: preliminary.config.ignore,
  });

  // Load head sources from git object database when evaluating an explicit headCommit;
  // reserve filesystem reads for WORKTREE and --all modes.
  const headFilesToLoad = scope.allFiles.filter((f) => shouldLoadFile(f, registry));
  let headLoadResult;
  if (scope.headCommit) {
    headLoadResult = readFilesAtRefBatch(scope.gitRoot, scope.headCommit, headFilesToLoad, MAX_FILE_BYTES);
  } else {
    headLoadResult = await loadWorktreeSources(scope.rootForFiles, headFilesToLoad, MAX_FILE_BYTES);
  }

  // If evaluating an explicit headCommit and no explicit --config was passed, use the snapshot's solid.config.json!
  const snapshotConfigRel = scope.targetPrefix ? `${scope.targetPrefix}solid.config.json` : 'solid.config.json';
  const snapshotConfigText =
    scope.headCommit && !configPath ? (headLoadResult.sources.get(snapshotConfigRel) ?? headLoadResult.sources.get('solid.config.json') ?? null) : null;

  const { config, configPath: loadedConfigPath } = snapshotConfigText !== null
    ? await loadConfig(
        resolvedRoot,
        null,
        { ...(failOnOverride !== undefined && failOnOverride !== '' ? { failOn: failOnOverride } : {}) },
        snapshotConfigText,
      )
    : preliminary;

  const headIR = await analyzeSnapshot(scope.rootForFiles, scope.allFiles, headLoadResult.sources, registry);

  let baseIR = createStructuralIR([]);
  if (scope.mode === 'diff' && scope.baseCommit && scope.gitRoot) {
    const baseAllFiles = listFilesAtRef(scope.gitRoot, scope.baseCommit, config.ignore, scope.targetPrefix);
    const baseFilesToLoad = baseAllFiles.filter((f) => shouldLoadFile(f, registry));
    const baseLoadResult = readFilesAtRefBatch(scope.gitRoot, scope.baseCommit, baseFilesToLoad, MAX_FILE_BYTES);
    baseIR = await analyzeSnapshot(scope.gitRoot, baseAllFiles, baseLoadResult.sources, registry);
  }

  const reverseRenameMap = new Map();
  for (const [newPath, oldPath] of scope.renameMap.entries()) {
    reverseRenameMap.set(oldPath, newPath);
  }

  const enabledRules = rules.filter((rule) => config.rules[rule.id] !== 'off');
  const changedFileSet = new Set(scope.changedFiles);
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

  // Compute baseline statistics for delta filtering on rules that don't handle their own deltas.
  const baseFindings = [];
  if (scope.mode === 'diff' && baseIR.files.length > 0) {
    const baseContext = {
      repoRoot: scope.rootForFiles,
      mode: 'all',
      config,
      headIR: baseIR,
      baseIR: createStructuralIR([]),
      changedFiles: baseIR.files.map((f) => f.path),
      changedFileSet: new Set(baseIR.files.map((f) => f.path)),
      deletedFiles: [],
      renameMap: new Map(),
      reverseRenameMap: new Map(),
      changedLinesByFile: new Map(),
    };
    for (const rule of enabledRules) {
      if (rule.handlesOwnDelta) continue;
      baseFindings.push(...rule.evaluate(baseContext));
    }
  }
  const baseStats = buildBaselineStats(baseFindings, reverseRenameMap);

  const rawFindings = [];
  for (const rule of enabledRules) {
    const results = rule.evaluate(ruleContext);
    if (rule.handlesOwnDelta) {
      rawFindings.push(...results);
    } else {
      rawFindings.push(...filterFindingsByDelta(results, changedFileSet, baseStats, scope.mode));
    }
  }

  rawFindings.sort((a, b) => {
    const tierOrder = { law: 0, rule: 1, signal: 2 };
    if (tierOrder[a.tier] !== tierOrder[b.tier]) {
      return tierOrder[a.tier] - tierOrder[b.tier];
    }
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) return a.line - b.line;
    return a.ruleId.localeCompare(b.ruleId);
  });

  const uniquedFindings = assignUniqueOccurrenceIds(rawFindings);
  const { active, suppressed } = applyDepartures(uniquedFindings, headIR.byPath, config.departures);
  const summary = summarizeFindings(active, suppressed);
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
  };

  if (includePrepareContext) {
    const NON_CODE_FILE_RE =
      /\.(?:md|mdx|txt|json|jsonc|ya?ml|toml|ini|cfg|env|svg|png|jpe?g|gif|webp|ico|css|scss|less|html|xml|csv|lock|snap)$|(?:^|\/)(?:\.gitignore|\.prettierignore|\.eslintignore|\.gitleaksignore|\.gitattributes|\.npmrc|\.nvmrc|LICENSE|Makefile|Dockerfile)$/i;

    const nonCodeChangedFiles = [];
    const unsupportedCodeFiles = [];
    for (const relPath of unsupportedChangedFiles) {
      if (NON_CODE_FILE_RE.test(relPath)) {
        nonCodeChangedFiles.push(relPath);
      } else {
        unsupportedCodeFiles.push(relPath);
      }
    }

    const nonCodeSet = new Set(nonCodeChangedFiles);
    const changedContext = {};
    for (const relPath of scope.changedFiles) {
      if (nonCodeSet.has(relPath)) continue;
      const fileIR = headIR.byPath.get(relPath);
      const excerpt = getDiffExcerpt(scope, relPath);

      const seenImports = new Set();
      const uniqueImports = [];
      for (const imp of fileIR?.imports ?? []) {
        const key = `${imp.specifier}::${imp.isTypeOnly ? 'type' : 'val'}`;
        if (seenImports.has(key)) continue;
        seenImports.add(key);
        uniqueImports.push({
          specifier: imp.specifier,
          resolvedPath: imp.resolvedPath,
          isTypeOnly: imp.isTypeOnly,
          concernBucket: imp.concernBucket,
        });
      }

      changedContext[relPath] = {
        language: fileIR?.language ?? 'unsupported',
        adapter: fileIR?.adapter ?? 'none',
        renamedFrom: scope.renameMap.get(relPath) ?? null,
        codeLines: fileIR?.codeLines ?? 0,
        classes: (fileIR?.classes ?? []).map((c) => ({
          name: c.name,
          line: c.line,
          extendsName: c.extendsName,
          implementsNames: c.implementsNames,
          methodCount: c.methods.length,
          fieldCount: c.fields.length,
        })),
        interfaces: (fileIR?.interfaces ?? []).map((i) => ({
          name: i.name,
          line: i.line,
          methodCount: i.methods.length,
          propertyCount: i.properties.length,
        })),
        functions: (fileIR?.functions ?? [])
          .filter((fn) => !fn.name.includes('.'))
          .map((fn) => ({ name: fn.name, line: fn.line })),
        imports: uniqueImports,
        diffExcerpt: excerpt,
      };
    }

    const changedProductionCodeFiles = scope.changedFiles.filter((relPath) => {
      if (nonCodeSet.has(relPath)) return false;
      const ir = headIR.byPath.get(relPath);
      return ir ? !ir.isTest && !ir.isGenerated : true;
    });

    const hasFindingsOrSignals = summary.signals > 0 || summary.laws > 0 || summary.rules > 0;
    const prodCodeCount = changedProductionCodeFiles.length;

    let recommendedReviewMode = 'single-pass';
    if (!hasFindingsOrSignals && prodCodeCount <= 5 && unsupportedCodeFiles.length === 0) {
      recommendedReviewMode = 'skip-clean';
    } else if (prodCodeCount > 15) {
      recommendedReviewMode = 'sharded-by-subsystem';
    }

    const subsystems = {};
    for (const relPath of changedProductionCodeFiles) {
      const parts = relPath.split('/');
      const bucket = parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0] || 'root';
      if (!subsystems[bucket]) subsystems[bucket] = [];
      subsystems[bucket].push(relPath);
    }

    result.prepareContext = {
      recommendedReviewMode,
      changedProductionCodeCount: prodCodeCount,
      unsupportedCodeFiles,
      nonCodeChangedFiles,
      deletedFiles: scope.deletedFiles,
      renamedFiles: Object.fromEntries(scope.renameMap.entries()),
      ...(recommendedReviewMode === 'sharded-by-subsystem' ? { subsystems } : {}),
      changedContext,
    };
  }

  return result;
}
