import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { compareSnapshots, sorted } from './comparison.mjs';
import { runGit } from './git.mjs';
import { createStructuralIR } from './ir.mjs';
import { buildPrepareContext, partitionUnsupportedFiles } from './prepare.mjs';
import { loadSnapshots } from './snapshots.mjs';

async function analyzeSnapshot(snapshot, root, registry) {
  const groups = new Map();
  for (const file of snapshot.files) {
    if (!snapshot.sources.has(file) || !registry.canAnalyzeFile(file)) continue;
    const adapter = registry.resolveForFile(file);
    if (!groups.has(adapter)) groups.set(adapter, []);
    groups.get(adapter).push(file);
  }
  const analyzed = [];
  for (const [adapter, files] of groups) {
    const ir = await adapter.analyze({
      repoRoot: root, files, allRepoFiles: snapshot.files, sourceMap: snapshot.sources,
    });
    analyzed.push(...ir.files);
    for (const diagnostic of ir.projectDiagnostics ?? []) {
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

function coverageFor(snapshot, side) {
  if (!snapshot) return [];
  const omissions = snapshot.omissions.map(item => ({ ...item, side }));
  for (const file of snapshot.ir.files) {
    const add = (reason, stage, required, extra = {}) => {
      omissions.push({ file: file.path, side, stage, reason, required, ...extra });
    };
    if (file.isTest || file.isGenerated) {
      add(file.isTest ? 'test' : file.isMinified ? 'minified' : 'generated', 'selection', false);
      continue;
    }
    if (file.parseErrors?.length) add('parse-error', 'parse', true, { diagnostics: file.parseErrors });
    for (const directive of file.inlineIgnores ?? []) {
      if (directive.invalid) add('invalid-inline-ignore', 'policy', false, { line: directive.line, message: directive.reason });
    }
    for (const imp of file.imports) {
      if (imp.resolvedPath || !(imp.specifier?.startsWith('.') || imp.isLocalAlias)) continue;
      const typePolicy = snapshot.config.layers.some(layer => layer.disallowTypes?.length);
      if (imp.isTypeOnly && !typePolicy) continue;
      const extension = path.posix.extname(imp.specifier);
      if (extension && !/^\.[cm]?[jt]sx?$/i.test(extension) && !imp.isLocalAlias) continue;
      add('unresolved-local-import', 'resolution', true, { line: imp.line, specifier: imp.specifier });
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
    disabledRuleIds,
    departures: head.config.departures,
    inlineIgnores: Object.fromEntries(head.ir.files.filter(file => inTarget(file.path) && file.inlineIgnores.length)
      .map(file => [file.path, file.inlineIgnores])),
  };
}

function coverageStatus({ head, base, scope, registry, rules }) {
  const inTarget = file => file.startsWith(scope.targetPrefix);
  const omissions = [...coverageFor(head, 'head'), ...coverageFor(base, 'base')];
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
    head: { analyzed: head.ir.files.map(file => file.path), excludedBy: head.config.ignore },
    base: base ? { analyzed: base.ir.files.map(file => file.path), excludedBy: base.config.ignore } : null,
    deleted: scope.deletedFiles.filter(inTarget),
  };
  return { analysisStatus, coverage, unsupported };
}

export async function runSolidCheck({
  repoRoot, diffSpec = null, scanAll = false, configPath = null, failOnOverride,
  includePrepareContext = false, registry, rules, evaluatedAt, baseEvaluatedAt,
}) {
  const started = performance.now();
  const { head, base, scope } = await loadSnapshots({
    resolvedRoot: path.resolve(repoRoot), diffSpec, scanAll, configPath, failOnOverride, registry,
  });
  if (configPath) {
    head.config.policyOrigin = head.configPath;
    if (base) base.config.policyOrigin = base.configPath;
  }
  const headTime = evaluatedAt ?? new Date();
  policyAt(head, headTime);
  if (base) {
    const hasExpiry = base.config.departures.some(dep => dep.expiresAt);
    const baseTime = baseEvaluatedAt ?? (hasExpiry
      ? runGit(scope.gitRoot, ['show', '-s', '--format=%cI', scope.baseCommit]).trim()
      : headTime);
    policyAt(base, baseTime);
    await analyzeSnapshot(base, scope.rootForFiles, registry);
  }
  await analyzeSnapshot(head, scope.rootForFiles, registry);
  const { coverage, analysisStatus, unsupported } = coverageStatus({ head, base, scope, registry, rules });
  const { items, resolved, policyImpacts } = compareSnapshots({
    head, base, scope, rules, complete: analysisStatus === 'complete',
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
  if (includePrepareContext) {
    result.reviewPolicy = departurePolicy(head, disabledRuleIds, inTarget);
    result.prepareContext = buildPrepareContext({
      scope: { ...scope, allFiles: scope.allFiles.filter(inTarget), changedFiles, deletedFiles, renameMap }, headIR: head.ir, headSources: head.sources,
      unsupportedChangedFiles: unsupported.filter(file => !deletedFiles.includes(file)), summary, findings,
    });
  }
  Object.defineProperty(result, '_departureContext', {
    value: { fileIRMap: head.ir.byPath, configDepartures: head.config.departures }, enumerable: false,
  });
  result.durationMs = Math.round(performance.now() - started);
  return result;
}
