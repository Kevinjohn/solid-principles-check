import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { compareSnapshots, sorted } from './comparison.mjs';
import { runGit } from './git.mjs';
import { createStructuralIR, RULE_CATALOG } from './ir.mjs';
import { buildPrepareContext, partitionUnsupportedFiles } from './prepare.mjs';
import { loadSnapshots } from './snapshots.mjs';

async function analyzeSnapshot(snapshot, root, registry, { probedPaths, reviewFiles } = {}) {
  const groups = new Map();
  for (const file of snapshot.files) {
    if (!snapshot.sources.has(file) || !registry.canAnalyzeFile(file)) continue;
    const adapter = registry.resolveForFile(file);
    if (!groups.has(adapter)) groups.set(adapter, []);
    groups.get(adapter).push(file);
  }
  snapshot.adapters = [...groups.keys()];
  const analyzed = [];
  for (const [adapter, files] of groups) {
    const ir = await adapter.analyze({
      repoRoot: root, files, allRepoFiles: snapshot.files, sourceMap: snapshot.sources, probedPaths,
      compilerPresets: snapshot.compilerPresets, reviewFiles,
    });
    analyzed.push(...ir.files);
    const seenDiagnostics = new Set();
    for (const diagnostic of ir.projectDiagnostics ?? []) {
      const key = JSON.stringify([diagnostic.projectConfig, diagnostic.file, diagnostic.code, diagnostic.message]);
      if (seenDiagnostics.has(key)) continue;
      seenDiagnostics.add(key);
      snapshot.omissions.push({ ...diagnostic, required: true, stage: 'project', reason: 'invalid-compiler-config' });
    }
  }
  snapshot.ir = createStructuralIR(analyzed);
  snapshot.lines = new Map();
}

function policyAt(snapshot, instant) {
  const when = new Date(instant);
  if (!Number.isFinite(when.getTime())) throw new Error('Invalid departure evaluation time.');
  const expired = departure => departure.expiresAt && Date.parse(departure.expiresAt) <= when.getTime();
  snapshot.evaluatedAt = when.toISOString();
  snapshot.expired = snapshot.config.departures.filter(expired);
  snapshot.config = { ...snapshot.config, departures: snapshot.config.departures.filter(dep => !expired(dep)) };
}

function requiredSources(snapshot, prefix) {
  const relevant = new Set(snapshot.files.filter(file => file.startsWith(prefix)));
  for (const file of relevant) {
    for (const imp of snapshot.ir.byPath.get(file)?.imports ?? []) {
      if (imp.resolvedPath) relevant.add(imp.resolvedPath);
    }
  }
  return relevant;
}

function coverageFor(snapshot, side, prefix, registry) {
  if (!snapshot) return [];
  const relevant = requiredSources(snapshot, prefix);
  const ignoredSet = new Set(snapshot.omissions.filter(item => item.reason === 'ignored-by-policy').map(item => item.file));
  const projectApplies = item => {
    if (!prefix) return true;
    const directory = path.posix.dirname(item.projectConfig ?? item.file);
    if (directory === '.' || prefix.startsWith(directory + '/')) return true;
    return [...relevant].some(file => file.startsWith(directory + '/'));
  };
  const omissions = snapshot.omissions.filter(item =>
    relevant.has(item.file) || item.file.startsWith(prefix) ||
    ((item.stage === 'project-config' || item.stage === 'project') && projectApplies(item)) ||
    (/\.json$/i.test(item.file) && prefix.startsWith(path.posix.dirname(item.file) + '/'))
  ).map(item => ({ ...item, side }));
  for (const file of snapshot.ir.files) {
    if (!relevant.has(file.path)) continue;
    const add = (reason, stage, required, extra = {}) => {
      omissions.push({ file: file.path, side, stage, reason, required, ...extra });
    };
    if (file.isTest || file.isGenerated) {
      add(file.isTest ? 'test' : file.isMinified ? 'minified' : 'generated', 'selection', false);
      continue;
    }
    if (file.parseErrors?.length) add('parse-error', 'parse', true, { diagnostics: file.parseErrors });
    for (const directive of file.inlineIgnores ?? []) {
      if (directive.invalid) add('invalid-inline-ignore', 'policy', Boolean(directive.requiresMigration), { line: directive.line, message: directive.reason });
    }
    for (const imp of file.imports) {
      if (imp.installedPackage) {
        add('installed-package-import', 'resolution', false, { line: imp.line, specifier: imp.specifier });
        continue;
      }
      if (imp.resolvedPath || !(imp.specifier?.startsWith('.') || imp.isLocalAlias)) continue;
      const typePolicy = snapshot.config.layers.some(layer => layer.disallowTypes?.length);
      const contract = file.classes.some(cls => [cls.extendsName, ...cls.implementsNames]
        .some(name => name && imp.bindings.includes(name.split('.')[0])));
      if (imp.isTypeOnly && !typePolicy && !contract) continue;
      const paths = registry.resolveForFile(file.path).paths;
      if (paths?.isAsset?.(imp.specifier)) continue;
      const excludedByIgnorePolicy = paths?.findIgnoredTarget?.(file.path, imp.specifier, ignoredSet);
      add('unresolved-local-import', 'resolution', true, {
        line: imp.line,
        specifier: imp.specifier,
        ...(excludedByIgnorePolicy && { excludedByIgnorePolicy }),
      });
    }
  }
  return omissions;
}

function summarize(findings, suppressed, resolved) {
  const byPrinciple = { S: 0, O: 0, L: 0, I: 0, D: 0 };
  const totals = { law: 0, rule: 0, signal: 0 };
  for (const finding of findings) {
    byPrinciple[finding.principle]++;
    totals[finding.tier]++;
  }
  return {
    totalActive: findings.length, laws: totals.law, rules: totals.rule, signals: totals.signal,
    suppressed: suppressed.length, resolved: resolved.length, byPrinciple,
  };
}

function departurePolicy(head, disabledRuleIds, inTarget) {
  return {
    schemaVersion: '1.0',
    hasLayerPolicy: head.config.layers.some(layer => layer.disallow?.length || layer.disallowTypes?.length),
    disabledRuleIds,
    departures: head.config.departures,
    inlineIgnores: Object.fromEntries(head.ir.files.filter(file => inTarget(file.path) && file.inlineIgnores.length)
      .map(file => [file.path, file.inlineIgnores])),
  };
}

function selectionFor(snapshot) {
  return {
    ...(snapshot.compilerInputs && { compilerInputs: snapshot.compilerInputs }),
    analyzed: snapshot.ir.files.map(file => file.path),
    excludedBy: snapshot.config.ignore,
  };
}

function importBindings(ir, file) {
  return (ir.byPath.get(file)?.imports ?? [])
    .map(item => ({ line: item.line, specifier: item.specifier, isEmitted: Boolean(item.isEmitted && !item.isTypeOnly),
      bindings: [...(item.bindings ?? [])].sort(), resolvedPath: item.resolvedPath ?? null,
      externalTarget: item.externalTarget ?? item.installedPackage ?? item.externalPackage ?? null }))
    .sort((a, b) => a.line - b.line || a.specifier.localeCompare(b.specifier));
}

function bindingTarget(item, renameMap) {
  if (item.resolvedPath) return 'local:' + (renameMap ? (renameMap.get(item.resolvedPath) ?? item.resolvedPath) : item.resolvedPath);
  return item.externalTarget ? 'ext:' + item.externalTarget : null;
}

function matchPreviousBindings(previous, next) {
  const buckets = new Map();
  for (const item of previous) {
    const key = JSON.stringify([item.specifier, item.bindings]);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  const matched = new Array(next.length).fill(undefined);
  // First pass: bind exact-line occurrences so duplicate specifiers/re-exports never steal each other's line.
  for (let i = 0; i < next.length; i++) {
    const list = buckets.get(JSON.stringify([next[i].specifier, next[i].bindings]));
    if (!list?.length) continue;
    const exact = list.findIndex(item => item.line === next[i].line);
    if (exact !== -1) matched[i] = list.splice(exact, 1)[0];
  }
  // Second pass: pair remaining moved occurrences, preferring already-emitted imports first.
  for (let i = 0; i < next.length; i++) {
    if (matched[i] !== undefined) continue;
    const list = buckets.get(JSON.stringify([next[i].specifier, next[i].bindings]));
    if (!list?.length) continue;
    let index = list.findIndex(item => item.isEmitted);
    if (index === -1) index = 0;
    matched[i] = list.splice(index, 1)[0];
  }
  return matched;
}

function resolvedRuntimeBindingDeltas(baseIR, headIR, renameMap = new Map()) {
  const result = [];
  for (const file of headIR.byPath.keys()) {
    const oldFile = renameMap.get(file) ?? file;
    if (!baseIR.byPath.has(oldFile)) continue;
    const previous = importBindings(baseIR, oldFile);
    const next = importBindings(headIR, file).filter(item => item.isEmitted);
    const matched = matchPreviousBindings(previous, next);
    for (let i = 0; i < next.length; i++) {
      const item = next[i];
      const old = matched[i];
      if (!old) continue;
      if (!old.isEmitted) {
        result.push({ file, line: item.line, specifier: item.specifier,
          before: null, after: item.resolvedPath });
        continue;
      }
      if (bindingTarget(old) === bindingTarget(item, renameMap)) continue;
      result.push({ file, line: item.line, specifier: item.specifier,
        before: old.resolvedPath, after: item.resolvedPath,
        ...(old.externalTarget && { beforeExternal: old.externalTarget }),
        ...(item.externalTarget && { afterExternal: item.externalTarget }) });
    }
  }
  return result.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.specifier.localeCompare(b.specifier));
}

function reusableInputsMatch(base, head, scope, registry) {
  if (base.compilerInputs?.sha256 !== head.compilerInputs?.sha256) return false;
  if (base.reference || scope.deletedFiles.length || scope.renameMap.size) return false;
  if (base.evaluatedAt !== head.evaluatedAt || JSON.stringify(base.expired) !== JSON.stringify(head.expired)) return false;
  if (JSON.stringify(base.config) !== JSON.stringify(head.config)) return false;
  if (base.omissions.some(item => item.required) || head.omissions.some(item => item.required)) return false;
  if (scope.changedFiles.some(file => registry.canAnalyzeFile(file) || file.endsWith('.json'))) return false;
  if (base.sources.size !== head.sources.size) return false;
  for (const [file, source] of base.sources) {
    if (head.sources.get(file) !== source) return false;
  }
  return true;
}

// Reports have one rule set for the entire comparison. Only adapters that
// analysed files can constrain it, including on the base side of a deletion.
function rulesForComparison(requested, head, base, preparing, registry) {
  const active = [...head.adapters, ...(base?.adapters ?? []), ...(base?.reference?.adapters ?? [])];
  // A documentation-only snapshot has no active adapter. Claim only checks
  // guaranteed by every registered adapter, and none for an empty registry.
  const adapters = active.length ? active : registry.listAdapters?.() ?? [];
  const rules = requested.filter(rule => {
    const support = adapters.map(adapter => adapter.mechanicalRuleIds?.includes(rule.id) ?? true);
    if (active.length && support.includes(true) && support.includes(false)) {
      throw new Error('Cannot compare adapters with different mechanical rule sets in one report.');
    }
    return support.length > 0 && !support.includes(false);
  });
  if (preparing) {
    const required = Object.keys(RULE_CATALOG);
    const ids = new Set(rules.map(rule => rule.id));
    if (rules.length !== required.length || required.some(id => !ids.has(id))) {
      throw new Error('Review preparation requires the full mechanical rule set. Use a mechanical check for partial coverage.');
    }
  }
  return rules;
}

function coverageStatus({ head, base, scope, registry, rules }) {
  const inTarget = file => file.startsWith(scope.targetPrefix);
  const omissions = [
    ...coverageFor(head, 'head', scope.targetPrefix, registry),
    ...coverageFor(base, 'base', scope.targetPrefix, registry),
    ...coverageFor(base?.reference, 'base-with-head-policy', scope.targetPrefix, registry).filter(item => item.required),
  ];
  const supportedRules = rules.filter(rule => head.config.rules[rule.id] !== 'off').map(rule => rule.id);
  for (const omission of omissions) {
    if (omission.required) omission.affectedRules = supportedRules;
  }
  const required = omissions.some(item => item.required || item.stage === 'read');
  const changes = [...scope.changedFiles, ...scope.deletedFiles].filter(inTarget);
  const unsupported = changes.filter(file => !registry.canAnalyzeFile(file));
  const { nonCodeChangedFiles, unsupportedCodeFiles } = partitionUnsupportedFiles(unsupported);
  const onlyUnsupported = unsupportedCodeFiles.length > 0 && !changes.some(file => registry.canAnalyzeFile(file));
  const analysisStatus = required ? 'incomplete' : onlyUnsupported ? 'unsupported' : 'complete';
  const coverage = {
    omissions, unsupportedCodeFiles, nonCodeChangedFiles,
    supportedRules,
    head: selectionFor(head),
    base: base ? selectionFor(base) : null,
    deleted: scope.deletedFiles.filter(inTarget),
  };
  return { analysisStatus, coverage, unsupported };
}

async function analyzePair({ head, base, scope, registry, headTime, baseEvaluatedAt, reuseIdenticalSnapshots, fullSource }) {
  let reusedBaseAnalysis = false;
  if (base) {
    const hasExpiry = base.config.departures.some(dep => dep.expiresAt);
    const baseTime = baseEvaluatedAt ?? (hasExpiry
      ? runGit(scope.gitRoot, ['show', '-s', '--format=%cI', scope.baseCommit]).trim()
      : headTime);
    policyAt(base, baseTime);
    const checkReuse = reuseIdenticalSnapshots && reusableInputsMatch(base, head, scope, registry);
    const probes = checkReuse ? new Set() : undefined;
    await analyzeSnapshot(base, scope.rootForFiles, registry, { probedPaths: probes });
    if (checkReuse) {
      const before = new Set(base.files);
      const after = new Set(head.files);
      reusedBaseAnalysis = [...probes].every(file => before.has(file) === after.has(file));
    }
    if (base.reference) {
      base.reference.config = head.config;
      await analyzeSnapshot(base.reference, scope.rootForFiles, registry);
    }
  }
  if (reusedBaseAnalysis) {
    head.adapters = base.adapters;
    head.ir = base.ir;
    head.lines = new Map();
    head.omissions.push(...base.omissions.filter(item => item.stage === 'project'));
  } else {
    const selected = scope.mode === 'all' ? head.files : scope.changedFiles;
    const reviewFiles = fullSource ? new Set(selected.filter(file =>
      file.startsWith(scope.targetPrefix) && registry.canAnalyzeFile(file))) : undefined;
    await analyzeSnapshot(head, scope.rootForFiles, registry, { reviewFiles });
  }
  return reusedBaseAnalysis;
}

export async function runSolidCheck({
  repoRoot, diffSpec = null, scanAll = false, configPath = null, compilerInputsPath, failOnOverride,
  includePrepareContext = false, fullSource = false, prepareContextRequest, registry, rules: requestedRules, evaluatedAt, baseEvaluatedAt,
  prepareContextBuilder = buildPrepareContext, reuseIdenticalSnapshots = false,
}) {
  if (prepareContextRequest !== undefined && !includePrepareContext) {
    throw new Error('prepareContextRequest requires includePrepareContext.');
  }
  if (fullSource && !includePrepareContext) {
    throw new Error('fullSource requires includePrepareContext.');
  }
  if (fullSource && prepareContextRequest !== undefined) {
    throw new Error('Cannot combine fullSource with prepareContextRequest.');
  }
  const started = performance.now();
  const { head, base, scope } = await loadSnapshots({
    resolvedRoot: path.resolve(repoRoot), diffSpec, scanAll, configPath, compilerInputsPath, failOnOverride, registry,
  });
  if (configPath) {
    head.config.policyOrigin = head.configPath;
    if (base) base.config.policyOrigin = base.configPath;
  }
  const headTime = evaluatedAt ?? new Date();
  policyAt(head, headTime);
  const reusedBaseAnalysis = await analyzePair({ head, base, scope, registry, headTime, baseEvaluatedAt, reuseIdenticalSnapshots, fullSource });
  const rules = rulesForComparison(requestedRules, head, base, includePrepareContext, registry);
  const { coverage, analysisStatus, unsupported } = coverageStatus({ head, base, scope, registry, rules });
  const { items, resolved, policyImpacts } = compareSnapshots({
    head, base, scope, rules, registry, complete: analysisStatus === 'complete',
    reuseIdenticalInputs: reusedBaseAnalysis,
  });
  const inTarget = file => file.startsWith(scope.targetPrefix);
  const local = items.filter(item => inTarget(item.file) || item.metrics?.cycleMembers?.some(inTarget));
  const findings = sorted(local.filter(item => !item.departure));
  const suppressed = sorted(local.filter(item => item.departure));
  const fixes = sorted(resolved.filter(item => inTarget(item.headFile)));
  const summary = summarize(findings, suppressed, fixes);
  const failOn = head.config.failOn;
  const shouldFail = (failOn !== 'none' && summary.laws > 0) || (failOn === 'warning' && summary.rules > 0);
  const incomplete = analysisStatus === 'incomplete' || (analysisStatus === 'unsupported' && failOn !== 'none');
  const changedFiles = scope.changedFiles.filter(inTarget);
  const deletedFiles = scope.deletedFiles.filter(inTarget);
  const renameMap = new Map([...scope.renameMap].filter(([to]) => inTarget(to)));
  const disabledRuleIds = rules.filter(rule => head.config.rules[rule.id] === 'off').map(rule => rule.id);
  const result = {
    schemaVersion: '1.0', reportType: includePrepareContext ? 'preparation' : 'mechanical', tool: 'solid-principles-check',
    repoRoot: scope.rootForFiles, targetPrefix: scope.targetPrefix, configPath: head.configPath,
    mode: scope.mode,
    diff: base ? {
      baseRef: scope.baseRef, headRef: scope.headRef,
      requestedBaseRef: scope.requestedBaseRef ?? scope.baseRef,
      effectiveBaseRef: scope.baseCommit, comparison: scope.comparison ?? 'worktree',
      baseCommit: scope.baseCommit, headCommit: scope.headCommit,
    } : null,
    discoveredFiles: scope.allFiles.length, analyzedFiles: head.ir.files.length,
    skippedLargeFiles: head.skippedLarge, skippedBinaryFiles: head.skippedBinary,
    changedFiles, deletedFiles, renamedFiles: Object.fromEntries(renameMap),
    failOn, shouldFail, exitCode: incomplete ? 2 : Number(shouldFail), analysisStatus, coverage,
    summary, findings, suppressed, resolved: fixes,
    policyImpacts: policyImpacts.filter(item => inTarget(item.file)),
    evaluatedAt: head.evaluatedAt, baseEvaluatedAt: base?.evaluatedAt ?? null,
    expiredDepartures: head.expired, disabledRuleIds, effectiveRules: head.config.rules,
  };
  if (reusedBaseAnalysis) result.analysisReuse = 'identical-base-inputs';
  if (includePrepareContext) {
    result.reviewPolicy = departurePolicy(head, disabledRuleIds, inTarget);
    result.prepareContext = await prepareContextBuilder({
      registry, scope: { ...scope, allFiles: scope.allFiles.filter(inTarget), changedFiles, deletedFiles, renameMap }, headIR: head.ir, headSources: head.sources,
      baseSources: fullSource ? base?.sources : undefined,
      baseFiles: fullSource && base ? new Set(base.files) : undefined,
      baseUnderHeadPolicy: fullSource && base?.reference ? new Set(base.reference.files) : undefined,
      unsupportedChangedFiles: unsupported.filter(file => !deletedFiles.includes(file)), summary, findings, analysisStatus,
      runtimeBindingChanges: base && !reusedBaseAnalysis ? resolvedRuntimeBindingDeltas(base.ir, head.ir, scope.renameMap) : [],
      policy: { config: head.config, expired: head.expired }, compilerInputs: head.compilerInputs, contextRequest: prepareContextRequest, fullSource,
    });
  }
  result.durationMs = Math.round(performance.now() - started);
  return result;
}
