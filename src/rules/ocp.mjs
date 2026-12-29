import { RULE_GUIDES } from '../core/explain.mjs';
import { createFinding } from '../core/ir.mjs';
import {
  CONCRETE_PROVIDER_LITERALS,
  isErrorOrValueClassName,
  isErrorVariableName,
  isDomainOrServicePath,
  VOLATILE_CONCERN_BUCKETS,
} from '../core/taxonomy.mjs';

const dispatchAdvice = {
  whyItHurts: RULE_GUIDES['SOLID-O01'].why,
  minimalRefactor: RULE_GUIDES['SOLID-O01'].fix,
};

function switchKey(sw) {
  return `${sw.inFunction ?? '<top>'}::${sw.discriminant}`;
}

const RUNTIME_TYPE_TAGS = new Set(['undefined', 'object', 'boolean', 'number', 'bigint', 'string', 'symbol', 'function']);
function isLocalizedClosedDispatch(sw) {
  const branches = sw.branchShapes ?? [];
  const cases = branches.filter(({ isDefault, empty }) => !isDefault || !empty);
  if (cases.length < 3) return false;
  if (sw.kind === 'switch' && /^typeof\s+[\w$.]+$/.test(sw.discriminant.trim()) &&
      sw.matchedLiterals.every(label => RUNTIME_TYPE_TAGS.has(label))) {
    return cases.every(({ literalResult }) => literalResult);
  }
  if (sw.discriminantType || sw.matchedLiterals.some(label => label.startsWith('number:'))) return false;
  const [{ output }] = cases;
  return output != null && cases.every(branch => branch.output === output);
}

function comparisonOwner(sw, classRename) {
  const path = sw.comparisonOwner;
  if (!path) return undefined;
  const [owner, ...roles] = path;
  return JSON.stringify(classRename && owner.startsWith(`${classRename.from}.`)
    ? [classRename.to + owner.slice(classRename.from.length), ...roles] : path);
}

function describeSites(fileIR, classRename) {
  const counts = new Map();
  return (fileIR?.switches ?? []).map((sw) => {
    const key = `${sw.kind}:${switchKey(sw)}`;
    const owner = comparisonOwner(sw, classRename);
    const comparisonKey = owner ? `${sw.kind}:${owner}::${sw.discriminant}` : key;
    // Number all sites before filtering to the diff so SARIF and full scans agree.
    const ordinal = (counts.get(comparisonKey) ?? 0) + 1;
    counts.set(comparisonKey, ordinal);
    return { sw, key: comparisonKey, ordinal, detailKey: `dispatch:${key}:${ordinal}` };
  });
}

function matchDispatchSites(headSites, baseSites, changedLines = []) {
  const matches = new Map();
  const available = new Set(baseSites);
  // An unchanged occurrence can reserve its match before a newly inserted duplicate.
  const ordered = headSites.map((site) => ({
    site,
    changed: changedLines.some(({ start, end }) => site.sw.line <= end && site.sw.endLine >= start),
  })).sort((a, b) => Number(a.changed) - Number(b.changed));
  // Match identical labels before scoring changed sites so an unchanged nearby site
  // cannot hide growth in a smaller dispatch on the same discriminant.
  for (const exact of [true, false]) {
    for (const { site } of ordered) {
      if (matches.has(site)) continue;
      const labels = new Set(site.sw.matchedLiterals);
      const candidates = [...available].filter((base) => base.key === site.key).map((base) => {
        const old = new Set(base.sw.matchedLiterals);
        const overlap = [...old].filter((label) => labels.has(label)).length;
        return { base, overlap, identical: overlap === labels.size && overlap === old.size };
      }).filter((candidate) => exact ? candidate.identical : candidate.overlap > 0);
      candidates.sort((a, b) => b.overlap - a.overlap ||
        Math.abs(a.base.ordinal - site.ordinal) - Math.abs(b.base.ordinal - site.ordinal));
      const match = candidates[0]?.base;
      if (!match) continue;
      matches.set(site, match);
      available.delete(match);
    }
  }
  return matches;
}

export const ocpSwitchGrowthRule = Object.freeze({
  id: 'SOLID-O01',
  handlesOwnDelta: true,
  evaluate({ headIR, baseIR, changedFileSet, renameMap, changedLinesByFile, classRenames, mode, config }) {
    const findings = [];
    const maxBranches = config.thresholds.switchBranches;
    const shotgunFilesThreshold = config.thresholds.shotgunSwitchFiles;

    if (mode === 'all') {
      for (const file of headIR.files) {
        if (file.isTest || file.isGenerated) continue;
        for (const { sw, detailKey } of describeSites(file)) {
          if (sw.isExhaustiveNeverDefault || isLocalizedClosedDispatch(sw)) continue;
          if (sw.branchCount < maxBranches) continue;
          const label = sw.kind === 'if-chain' ? 'if/else-if chain' : 'Switch';
          findings.push(
            createFinding({
              ruleId: 'SOLID-O01',
              file: file.path,
              line: sw.line,
              endLine: sw.endLine,
              symbol: `${sw.inFunction}:switch(${sw.discriminant})`,
              detailKey,
              worseningMetric: sw.branchCount,
              message: `${label} on "${sw.discriminant}" has ${sw.branchCount} branches (threshold ${maxBranches}).`,
              ...dispatchAdvice,
              metrics: { branchCount: sw.branchCount, kind: sw.kind ?? 'switch' },
            }),
          );
        }
      }
      return findings;
    }

    const grownEntries = [];
    const filesByVariant = new Map();

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || !changedFileSet.has(file.path)) continue;
      const basePath = renameMap?.get(file.path) ?? file.path;
      const headSites = describeSites(file);
      const baseSites = describeSites(baseIR.byPath.get(basePath), classRenames?.get(basePath));
      const matches = matchDispatchSites(headSites, baseSites, changedLinesByFile?.get(file.path));
      for (const site of headSites) {
        const { sw } = site;
        if (sw.isExhaustiveNeverDefault || isLocalizedClosedDispatch(sw)) continue;
        const before = matches.get(site)?.sw;
        const prevBranches = before?.branchCount ?? 0;
        if (sw.branchCount <= prevBranches) continue;
        const addedVariants = [...new Set(sw.matchedLiterals)].filter((label) => !before?.matchedLiterals.includes(label));
        const variants = prevBranches && sw.discriminantType
          ? addedVariants.map((label) => JSON.stringify([sw.discriminantType, label])) : [];
        for (const variant of variants) {
          if (!filesByVariant.has(variant)) filesByVariant.set(variant, new Set());
          filesByVariant.get(variant).add(file.path);
        }
        grownEntries.push({ file, site, prevBranches, variants });
      }
    }

    for (const { file, site, prevBranches, variants } of grownEntries) {
      const { sw, detailKey } = site;
      const linkedVariant = variants.find((variant) => filesByVariant.get(variant).size >= shotgunFilesThreshold);
      const shotgunFiles = linkedVariant ? filesByVariant.get(linkedVariant).size : 0;
      const partOfShotgun = Boolean(linkedVariant);
      const hitsBranchThreshold = sw.branchCount >= maxBranches;
      if (!hitsBranchThreshold && !partOfShotgun) continue;

      const label = sw.kind === 'if-chain' ? 'if/else-if chain' : 'Switch';
      const reason = partOfShotgun
        ? `PR added variant "${JSON.parse(linkedVariant)[1]}" to dispatches of the same type in ${shotgunFiles} files ("${sw.discriminant}" grew ${prevBranches} to ${sw.branchCount} branches).`
        : `${label} on "${sw.discriminant}" ${prevBranches ? `grew from ${prevBranches} to` : 'has'} ${sw.branchCount} branches (threshold ${maxBranches}).`;

      findings.push(
        createFinding({
          ruleId: 'SOLID-O01',
          file: file.path,
          line: sw.line,
          endLine: sw.endLine,
          symbol: `${sw.inFunction}:switch(${sw.discriminant})`,
          detailKey,
          delta: prevBranches > 0 ? 'worsened' : 'new',
          worseningMetric: sw.branchCount,
          message: reason,
          ...dispatchAdvice,
          metrics: { prevBranches, branchCount: sw.branchCount, shotgunFiles },
        }),
      );
    }

    return findings;
  },
});

function dispatchTier(file, fn, operations) {
  const subject = `${file.path} ${fn.name}`;
  if (/visit(?:or)?/i.test(subject) && operations.every((action) => /\bvisit[A-Z_]/.test(action))) return 'signal';
  if (/serializ|encod|format/i.test(subject) && operations.every((action) =>
    /^(?:return )?(?:["'`{[]|.*\b(?:toJSON|JSON\.stringify|serialize[A-Z_]\w*|encode[A-Z_]\w*)\()/u.test(action)
  )) return 'signal';
  return 'rule';
}

export const ocpTypeTagDispatchRule = Object.freeze({
  id: 'SOLID-O02',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const fn of file.functions) {
        if (fn.isTypeGuard) continue;
        if (!fn.instanceofChecks || fn.instanceofChecks.length === 0) continue;

        const ctorChecks = fn.instanceofChecks.filter(
          (c) => c.kind === 'constructor.name' && c.inControlFlow && c.branchOperations?.length >= 2,
        );
        const seenCtorTargets = new Set();
        for (const check of ctorChecks) {
          if (seenCtorTargets.has(check.targetName)) continue;
          seenCtorTargets.add(check.targetName);
          findings.push(
            createFinding({
              ruleId: 'SOLID-O02',
              tierOverride: dispatchTier(file, fn, check.branchOperations),
              file: file.path,
              line: check.line,
              symbol: fn.name,
              detailKey: `ctor:${check.targetName}`,
              message: `Function "${fn.name}" branches on "${check.targetName}.constructor.name" instead of polymorphic behavior.`,
              whyItHurts:
                'Checking constructor names breaks under subclassing, minification, and forces edits whenever new subtypes are added.',
              minimalRefactor:
                'Move subtype-specific behavior behind a method on the shared interface/base class or use a typed strategy.',
            }),
          );
        }

        const byTarget = new Map();
        for (const check of fn.instanceofChecks) {
          if (check.kind !== 'instanceof' || !check.inControlFlow || !check.branchOperations?.length) continue;
          if (isErrorVariableName(check.targetName) && /(?:Error|Exception|Handler|Failure|Fault|Catch)/i.test(fn.name)) {
            continue;
          }
          if (isErrorOrValueClassName(check.checkedType)) continue;
          if (!byTarget.has(check.targetName)) byTarget.set(check.targetName, []);
          byTarget.get(check.targetName).push(check);
        }

        for (const [targetName, checks] of byTarget.entries()) {
          const uniqueTypes = [...new Set(checks.map((c) => c.checkedType))];
          if (uniqueTypes.length < 2 || new Set(checks.flatMap((check) => check.branchOperations)).size < 2) continue;

          findings.push(
            createFinding({
              ruleId: 'SOLID-O02',
              tierOverride: dispatchTier(file, fn, checks.flatMap((check) => check.branchOperations)),
              file: file.path,
              line: checks[0].line,
              endLine: checks[checks.length - 1].line,
              symbol: fn.name,
              detailKey: `instanceof:${targetName}`,
              worseningMetric: uniqueTypes.length,
              message: `Function "${fn.name}" dispatches on "${targetName}" via ${uniqueTypes.length} instanceof checks (${uniqueTypes.join(', ')}).`,
              evidence: checks.map((c) => `${file.path}:${c.line} (${c.targetName} instanceof ${c.checkedType})`),
              whyItHurts:
                'Downcasting a polymorphic parameter to concrete subtypes couples the consumer to every implementation and breaks Open/Closed.',
              minimalRefactor:
                'Push the varying operation onto the shared contract so callers invoke a single polymorphic method.',
              metrics: { checkedTypes: uniqueTypes },
            }),
          );
        }
      }
    }

    return findings;
  },
});

export const ocpProviderBranchingRule = Object.freeze({
  id: 'SOLID-O03',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot) continue;
      if (!isDomainOrServicePath(file.path)) continue;

      for (const sw of file.switches) {
        if (!sw.matchedLiterals || sw.matchedLiterals.length < 2) continue;

        const providerHits = [
          ...new Set(sw.matchedLiterals.map((s) => s.toLowerCase()).filter((s) => CONCRETE_PROVIDER_LITERALS.has(s))),
        ];
        if (providerHits.length < 2) continue;
        const clients = Object.fromEntries(providerHits.map((provider) => [provider,
          (sw.branchDependencies?.[provider] ?? []).filter((specifier) =>
            file.imports.some((imp) => imp.specifier === specifier &&
              VOLATILE_CONCERN_BUCKETS.has(imp.concernBucket))
          )]));
        const groundedProviders = providerHits.filter((provider) => clients[provider].length > 0);
        const dependencySets = groundedProviders.map((provider) => JSON.stringify([...clients[provider]].sort()));
        if (new Set(dependencySets).size < 2 || new Set(Object.values(clients).flat()).size < 2) continue;

        findings.push(
          createFinding({
            ruleId: 'SOLID-O03',
            file: file.path,
            line: sw.line,
            endLine: sw.endLine,
            symbol: `${sw.inFunction}:provider(${sw.discriminant})`,
            worseningMetric: groundedProviders.length,
            message: `"${sw.inFunction}" branches on hardcoded infrastructure providers (${groundedProviders.join(', ')}) via "${sw.discriminant}".`,
            whyItHurts:
              'Embedding concrete backend/vendor names in business logic violates Open/Closed and Dependency Inversion whenever a new provider is added.',
            minimalRefactor:
              'Move provider selection to a factory/registry and depend on a shared adapter interface inside business logic.',
            evidence: groundedProviders.map((provider) => `${provider} selects ${clients[provider].join(', ')}`),
            metrics: { providers: groundedProviders, clients },
          }),
        );
      }
    }

    return findings;
  },
});

export const ocpRules = Object.freeze([ocpSwitchGrowthRule, ocpTypeTagDispatchRule, ocpProviderBranchingRule]);
