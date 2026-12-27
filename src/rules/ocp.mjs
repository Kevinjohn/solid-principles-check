import { createFinding } from '../core/ir.mjs';
import { isErrorOrValueClassName, isErrorVariableName } from '../core/taxonomy.mjs';

function switchKey(sw) {
  return `${sw.inFunction ?? '<top>'}::${sw.discriminant}`;
}

function normalizeDiscriminantStem(discriminant) {
  const cleaned = String(discriminant ?? '').trim().replace(/\?\.|!/g, '.');
  const parts = cleaned.split('.');
  const last = parts[parts.length - 1] || cleaned;
  return last.replace(/[^a-zA-Z0-9_]/g, '').toLowerCase();
}

function maxBranchesBySwitchKey(fileIR) {
  const map = new Map();
  for (const sw of fileIR?.switches ?? []) {
    const key = switchKey(sw);
    const prev = map.get(key) ?? 0;
    if (sw.branchCount > prev) {
      map.set(key, sw.branchCount);
    }
  }
  return map;
}

export const ocpSwitchGrowthRule = Object.freeze({
  id: 'SOLID-O01',
  handlesOwnDelta: true,
  evaluate({ headIR, baseIR, changedFileSet, renameMap, mode, config }) {
    const findings = [];
    const maxBranches = config.thresholds.switchBranches;
    const shotgunFilesThreshold = config.thresholds.shotgunSwitchFiles;

    if (mode === 'all') {
      for (const file of headIR.files) {
        if (file.isTest || file.isGenerated) continue;
        for (const sw of file.switches) {
          if (sw.isExhaustiveNeverDefault) continue;
          if (sw.branchCount < maxBranches) continue;
          findings.push(
            createFinding({
              ruleId: 'SOLID-O01',
              file: file.path,
              line: sw.line,
              endLine: sw.endLine,
              symbol: `${sw.inFunction}:switch(${sw.discriminant})`,
              worseningMetric: sw.branchCount,
              message: `Switch on "${sw.discriminant}" has ${sw.branchCount} branches (threshold ${maxBranches}).`,
              whyItHurts:
                'Large type/kind switch ladders often force edits across existing code every time a new variant is introduced.',
              minimalRefactor:
                'If this axis is open for extension, replace with a strategy map or polymorphic dispatch; ignore if it is a closed exhaustive union.',
              metrics: { branchCount: sw.branchCount },
            }),
          );
        }
      }
      return findings;
    }

    // Diff mode: track switches that were newly added or grew in branch count,
    // correlating multi-file shotgun surgery by normalized discriminant stem.
    const grownEntries = [];
    const filesByStem = new Map();

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;
      if (!changedFileSet.has(file.path)) continue;

      const basePath = renameMap?.get(file.path) ?? file.path;
      const baseFile = baseIR.byPath.get(basePath);
      const baseMax = maxBranchesBySwitchKey(baseFile);

      for (const sw of file.switches) {
        if (sw.isExhaustiveNeverDefault) continue;
        const prevBranches = baseMax.get(switchKey(sw)) ?? 0;
        if (sw.branchCount <= prevBranches) continue;

        const stem = normalizeDiscriminantStem(sw.discriminant);
        if (prevBranches > 0 && stem) {
          if (!filesByStem.has(stem)) filesByStem.set(stem, new Set());
          filesByStem.get(stem).add(file.path);
        }
        grownEntries.push({ file, sw, prevBranches, stem });
      }
    }

    for (const { file, sw, prevBranches, stem } of grownEntries) {
      const shotgunFiles = stem ? (filesByStem.get(stem)?.size ?? 0) : 0;
      const partOfShotgun = prevBranches > 0 && shotgunFiles >= shotgunFilesThreshold;
      const hitsBranchThreshold = sw.branchCount >= maxBranches;
      if (!hitsBranchThreshold && !partOfShotgun) continue;

      const reason = partOfShotgun
        ? `PR expanded existing "${stem}" switch statements across ${shotgunFiles} files (shotgun surgery: "${sw.discriminant}" grew ${prevBranches} -> ${sw.branchCount}).`
        : `Switch on "${sw.discriminant}" grew to ${sw.branchCount} branches (threshold ${maxBranches}).`;

      findings.push(
        createFinding({
          ruleId: 'SOLID-O01',
          file: file.path,
          line: sw.line,
          endLine: sw.endLine,
          symbol: `${sw.inFunction}:switch(${sw.discriminant})`,
          delta: prevBranches > 0 ? 'worsened' : 'new',
          worseningMetric: sw.branchCount,
          message: reason,
          whyItHurts:
            'Modifying multiple switch blocks for every new variant breaks Open/Closed and invites missed-branch bugs.',
          minimalRefactor:
            'If variants are open-ended, introduce a registry/strategy map or polymorphic method; add an exhaustive never check if this is a closed union.',
          metrics: { prevBranches, branchCount: sw.branchCount, shotgunFiles },
        }),
      );
    }

    return findings;
  },
});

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

        // Only flag `.constructor.name` when actually compared in subtype dispatch
        // (never flag passive logging, error display formatters, or duplicate occurrences on the same target).
        const ctorChecks = fn.instanceofChecks.filter(
          (c) => c.kind === 'constructor.name' && c.inControlFlow,
        );
        const seenCtorTargets = new Set();
        for (const check of ctorChecks) {
          if (seenCtorTargets.has(check.targetName)) continue;
          seenCtorTargets.add(check.targetName);
          findings.push(
            createFinding({
              ruleId: 'SOLID-O02',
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

        // Group `instanceof` checks by target variable; ignore error-boundary checks,
        // built-in value/DOM/error types, and require >= 2 distinct domain/custom checked types.
        const byTarget = new Map();
        for (const check of fn.instanceofChecks) {
          if (check.kind !== 'instanceof') continue;
          if (isErrorVariableName(check.targetName) && /(?:Error|Exception|Handler|Failure|Fault|Catch)/i.test(fn.name)) {
            continue;
          }
          if (isErrorOrValueClassName(check.checkedType)) continue;
          if (!byTarget.has(check.targetName)) byTarget.set(check.targetName, []);
          byTarget.get(check.targetName).push(check);
        }

        for (const [targetName, checks] of byTarget.entries()) {
          const uniqueTypes = [...new Set(checks.map((c) => c.checkedType))];
          if (uniqueTypes.length < 2) continue;

          findings.push(
            createFinding({
              ruleId: 'SOLID-O02',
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

export const ocpRules = Object.freeze([ocpSwitchGrowthRule, ocpTypeTagDispatchRule]);
