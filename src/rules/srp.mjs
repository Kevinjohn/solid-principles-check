import { createFinding } from '../core/ir.mjs';
import { isErrorOrValueClassName } from '../core/taxonomy.mjs';

function findCohesionClusters(methods, minMethods) {
  const instanceMethods = methods.filter((m) => !m.isStatic);
  if (instanceMethods.length < minMethods) return [];

  const methodNames = new Set(instanceMethods.map((m) => m.name));
  const nonErrorImports = (m) => m.importedUsed.filter((id) => !isErrorOrValueClassName(id));

  const stateful = instanceMethods.filter(
    (m) =>
      m.thisFields.length > 0 ||
      nonErrorImports(m).length > 0 ||
      (m.thisMethodCalls ?? []).some((callee) => methodNames.has(callee)),
  );
  if (stateful.length < minMethods) return [];

  const idxByName = new Map(stateful.map((m, idx) => [m.name, idx]));
  const adj = Array.from({ length: stateful.length }, () => new Set());
  const featureSets = stateful.map(
    (m) => new Set([...m.thisFields.map((f) => `this.${f}`), ...nonErrorImports(m).map((id) => `imp:${id}`)]),
  );

  // Connect methods sharing `this.<field>` or imported dependencies
  for (let i = 0; i < stateful.length; i += 1) {
    for (let j = i + 1; j < stateful.length; j += 1) {
      for (const feat of featureSets[i]) {
        if (featureSets[j].has(feat)) {
          adj[i].add(j);
          adj[j].add(i);
          break;
        }
      }
    }
    // LCOM4 call-graph edge: `this.helper()` connects caller and callee bidirectionally
    for (const callee of stateful[i].thisMethodCalls ?? []) {
      const targetIdx = idxByName.get(callee);
      if (targetIdx !== undefined && targetIdx !== i) {
        adj[i].add(targetIdx);
        adj[targetIdx].add(i);
      }
    }
  }

  const visited = new Set();
  const components = [];
  for (let i = 0; i < stateful.length; i += 1) {
    if (visited.has(i)) continue;
    const queue = [i];
    visited.add(i);
    const group = [];

    while (queue.length > 0) {
      const curr = queue.shift();
      group.push(stateful[curr]);
      for (const next of adj[curr]) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    components.push(group);
  }

  // Require at least 2 multi-method clusters so single helper methods never inflate LCOM.
  const meaningful = components.filter((group) => group.length >= 2);
  return meaningful.length >= 2 ? meaningful : [];
}

export const srpCohesionRule = Object.freeze({
  id: 'SOLID-S01',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];
    const minMethods = config.thresholds.cohesionMinMethods;
    const minLines = config.thresholds.cohesionMinLines;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const cls of file.classes) {
        const classCodeLines = cls.codeLines ?? (cls.endLine - cls.line + 1);
        const instanceMethods = cls.methods.filter((m) => !m.isStatic);
        if (instanceMethods.length < minMethods || classCodeLines < minLines) continue;

        const clusters = findCohesionClusters(instanceMethods, minMethods);
        if (clusters.length < 2) continue;

        const clusterDesc = clusters.map((group) => `[${group.map((m) => m.name).join(', ')}]`);
        findings.push(
          createFinding({
            ruleId: 'SOLID-S01',
            file: file.path,
            line: cls.line,
            endLine: cls.endLine,
            symbol: cls.name,
            worseningMetric: clusters.length,
            message: `Class "${cls.name}" has ${clusters.length} disjoint method/state clusters: ${clusterDesc.join(' vs ')}.`,
            evidence: clusterDesc.map((desc, idx) => `Cluster ${idx + 1}: ${desc}`),
            whyItHurts:
              'Disjoint clusters of methods touching separate fields or dependencies often signal two unrelated actors sharing one class.',
            minimalRefactor:
              'Check whether each cluster has a distinct reason to change; if so, extract one cluster at its natural seam.',
            metrics: { clusterCount: clusters.length, methodCount: instanceMethods.length, codeLines: classCodeLines },
          }),
        );
      }
    }

    return findings;
  },
});

export const srpMixedConcernsRule = Object.freeze({
  id: 'SOLID-S02',
  handlesOwnDelta: true,
  evaluate({ headIR, baseIR, changedFileSet, renameMap, mode, config }) {
    const findings = [];
    const minBuckets = config.thresholds.mixedConcernBuckets;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot) continue;
      if (mode === 'diff' && !changedFileSet.has(file.path)) continue;

      const concernImports = file.imports.filter((imp) => !imp.isTypeOnly && imp.concernBucket);
      const headBuckets = new Set(concernImports.map((imp) => imp.concernBucket));
      if (headBuckets.size < minBuckets) continue;

      const basePath = renameMap?.get(file.path) ?? file.path;
      const baseFile = baseIR.byPath.get(basePath);
      const baseBuckets = new Set(
        (baseFile?.imports ?? [])
          .filter((imp) => !imp.isTypeOnly && imp.concernBucket)
          .map((imp) => imp.concernBucket),
      );

      if (mode === 'diff' && baseFile && headBuckets.size <= baseBuckets.size) {
        continue;
      }

      // Anchor to the newly introduced concern import line so SARIF annotations land inside the PR diff!
      const newlyAddedImport = concernImports.find((imp) => !baseBuckets.has(imp.concernBucket)) ?? concernImports[0];
      const sortedBuckets = [...headBuckets].sort();

      findings.push(
        createFinding({
          ruleId: 'SOLID-S02',
          file: file.path,
          line: newlyAddedImport?.line ?? 1,
          symbol: file.path,
          delta: baseFile ? 'worsened' : 'new',
          worseningMetric: sortedBuckets.length,
          message: `File mixes ${sortedBuckets.length} distinct architectural concerns (${sortedBuckets.join(', ')}).`,
          evidence: concernImports.map((imp) => `${file.path}:${imp.line} imports "${imp.specifier}" (${imp.concernBucket})`),
          whyItHurts:
            'Combining transport, persistence, filesystem, or UI concerns in one module couples unrelated failure modes and complicates testing.',
          minimalRefactor:
            'Separate pure domain logic from infrastructure adapters so each module owns one architectural concern.',
          metrics: { concerns: sortedBuckets },
        }),
      );
    }

    return findings;
  },
});

export const srpSeamSizeRule = Object.freeze({
  id: 'SOLID-S03',
  handlesOwnDelta: true,
  evaluate({ headIR, baseIR, changedFileSet, renameMap, changedLinesByFile, mode, config }) {
    const findings = [];
    const warnLines = config.thresholds.seamWarnLines;
    const growthPctThreshold = config.thresholds.seamGrowthPercent;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;
      if (mode === 'diff' && !changedFileSet.has(file.path)) continue;

      if (mode === 'all') {
        if (file.codeLines < warnLines * 2) continue;
        findings.push(
          createFinding({
            ruleId: 'SOLID-S03',
            file: file.path,
            line: 1,
            symbol: file.path,
            worseningMetric: file.codeLines,
            message: `File has ${file.codeLines} code lines (threshold ${warnLines * 2}); inspect for a natural responsibility seam.`,
            whyItHurts:
              'Large files increase reading context and tend to accumulate secondary responsibilities over time.',
            minimalRefactor:
              'Size is a prompt, not a mandate — split only if there is a clear cohesive seam with distinct callers or state.',
            metrics: { codeLines: file.codeLines },
          }),
        );
        continue;
      }

      if (file.codeLines < warnLines) continue;
      const basePath = renameMap?.get(file.path) ?? file.path;
      const baseFile = baseIR.byPath.get(basePath);
      const baseLines = baseFile?.codeLines ?? 0;
      const growthPercent = baseLines > 0 ? Math.round(((file.codeLines - baseLines) / baseLines) * 100) : 100;

      // Require actual configured growth % on existing files (never fire on 499 -> 500 +0%!).
      if (baseFile && growthPercent < growthPctThreshold) continue;

      const firstHunkLine = changedLinesByFile?.get(file.path)?.[0]?.start ?? 1;

      findings.push(
        createFinding({
          ruleId: 'SOLID-S03',
          file: file.path,
          line: firstHunkLine,
          symbol: file.path,
          delta: baseFile ? 'worsened' : 'new',
          worseningMetric: file.codeLines,
          message: baseFile
            ? `File grew from ${baseLines} to ${file.codeLines} code lines (+${growthPercent}%, above seam prompt ${warnLines}).`
            : `New file introduces ${file.codeLines} code lines (above seam prompt ${warnLines}).`,
          whyItHurts:
            'Rapid file growth above the seam threshold is a strong prompt to check whether a new responsibility was bolted on.',
          minimalRefactor:
            'Review whether the newly added logic belongs in a cohesive sibling module rather than expanding this file.',
          metrics: { baseCodeLines: baseLines, headCodeLines: file.codeLines, growthPercent },
        }),
      );
    }

    return findings;
  },
});

export const srpRules = Object.freeze([srpCohesionRule, srpMixedConcernsRule, srpSeamSizeRule]);
