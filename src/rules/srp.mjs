import { createFinding } from '../core/ir.mjs';
import { isErrorOrValueClassName } from '../core/taxonomy.mjs';

const ERROR_MODULE_PATH_RE =
  /(?:^|\/)(?:exceptions?|errors?)(?:\/|\.[^.]+$)|(?:_exception|_error|Exception|Error)\.[^.]+$/i;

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

  const meaningful = components.filter((group) => group.length >= 2);
  return meaningful.length >= 2 ? meaningful : [];
}

function findExportedFunctionClusters(file, minExports) {
  const exported = file.functions.filter((fn) => !fn.isMethod && fn.isExported);
  if (exported.length < minExports) return [];

  const allLocalFnNames = new Set(file.functions.filter((fn) => !fn.isMethod).map((fn) => fn.name));
  const nonErrorImports = (fn) => (fn.importedUsed ?? []).filter((id) => !isErrorOrValueClassName(id));

  // Only cluster functions that depend on at least one non-error import or internal helper call
  const dependent = exported.filter(
    (fn) =>
      nonErrorImports(fn).length > 0 ||
      (fn.calledIdentifiers ?? []).some((id) => allLocalFnNames.has(id)),
  );
  if (dependent.length < minExports) return [];

  const idxByName = new Map(dependent.map((fn, idx) => [fn.name, idx]));
  const adj = Array.from({ length: dependent.length }, () => new Set());
  const featureSets = dependent.map((fn) => {
    const feats = new Set();
    for (const id of nonErrorImports(fn)) feats.add(`imp:${id}`);
    for (const callee of fn.calledIdentifiers ?? []) {
      if (allLocalFnNames.has(callee)) feats.add(`fn:${callee}`);
    }
    return feats;
  });

  for (let i = 0; i < dependent.length; i += 1) {
    for (let j = i + 1; j < dependent.length; j += 1) {
      for (const feat of featureSets[i]) {
        if (featureSets[j].has(feat)) {
          adj[i].add(j);
          adj[j].add(i);
          break;
        }
      }
    }
    for (const callee of dependent[i].calledIdentifiers ?? []) {
      const targetIdx = idxByName.get(callee);
      if (targetIdx !== undefined && targetIdx !== i) {
        adj[i].add(targetIdx);
        adj[targetIdx].add(i);
      }
    }
  }

  const visited = new Set();
  const components = [];
  for (let i = 0; i < dependent.length; i += 1) {
    if (visited.has(i)) continue;
    const queue = [i];
    visited.add(i);
    const group = [];
    while (queue.length > 0) {
      const curr = queue.shift();
      group.push(dependent[curr]);
      for (const next of adj[curr]) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    components.push(group);
  }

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

export const srpComplexFunctionRule = Object.freeze({
  id: 'SOLID-S04',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];
    const maxLines = config.thresholds.functionMaxLines;
    const maxComplexity = config.thresholds.functionMaxComplexity;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot) continue;

      for (const fn of file.functions) {
        const codeLines = fn.codeLines ?? 0;
        const complexity = fn.complexity ?? 1;
        // Require BOTH length AND branching complexity so declarative JSX/tables don't false-positive.
        if (codeLines < maxLines || complexity < maxComplexity) continue;

        findings.push({
          ...createFinding({
            ruleId: 'SOLID-S04',
            file: file.path,
            line: fn.line,
            endLine: fn.endLine,
            symbol: fn.name,
            worseningMetric: complexity,
            message: `Function "${fn.name}" has ${codeLines} code lines and cyclomatic complexity ${complexity} (thresholds: ${maxLines} lines, complexity ${maxComplexity}).`,
            whyItHurts:
              'Long, heavily-branched functions typically blend validation, state orchestration, and side effects into one untestable block.',
            minimalRefactor:
              'Extract cohesive pure sub-steps (validation, planning, mapping) so the top-level function reads as a clear coordinator.',
            metrics: { codeLines, complexity },
          }),
          worseningMinDelta: 2,
        });
      }
    }

    return findings;
  },
});

export const srpHighFanOutRule = Object.freeze({
  id: 'SOLID-S05',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];
    const maxCtorParams = config.thresholds.constructorMaxParams;
    const maxLocalImports = config.thresholds.moduleMaxLocalImports;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot || file.isBarrel) continue;

      for (const cls of file.classes) {
        if ((cls.constructorParamCount ?? 0) < maxCtorParams) continue;
        findings.push(
          createFinding({
            ruleId: 'SOLID-S05',
            file: file.path,
            line: cls.line,
            symbol: cls.name,
            detailKey: 'ctor-fanout',
            worseningMetric: cls.constructorParamCount,
            message: `Class "${cls.name}" constructor injects ${cls.constructorParamCount} dependencies (threshold ${maxCtorParams}).`,
            whyItHurts:
              'A constructor requiring many collaborators is a classic sign of a God orchestrator serving multiple actors.',
            minimalRefactor:
              'Group closely-related collaborators behind a focused domain facade or split the class along actor seams.',
            metrics: { constructorParamCount: cls.constructorParamCount },
          }),
        );
      }

      const uniqueLocalRuntimeImports = new Set(
        file.imports
          .filter((imp) => !imp.isTypeOnly && imp.resolvedPath && !ERROR_MODULE_PATH_RE.test(imp.resolvedPath))
          .map((imp) => imp.resolvedPath),
      );
      if (uniqueLocalRuntimeImports.size >= maxLocalImports) {
        findings.push(
          createFinding({
            ruleId: 'SOLID-S05',
            file: file.path,
            line: 1,
            symbol: file.path,
            detailKey: 'module-fanout',
            worseningMetric: uniqueLocalRuntimeImports.size,
            message: `Module imports ${uniqueLocalRuntimeImports.size} distinct local runtime modules (threshold ${maxLocalImports}).`,
            whyItHurts:
              'High efferent coupling turns a single module into a change magnet whenever any collaborator evolves.',
            minimalRefactor:
              'Split orchestration responsibilities into smaller cohesive modules with narrower dependency surfaces.',
            metrics: { localRuntimeImports: uniqueLocalRuntimeImports.size },
          }),
        );
      }
    }

    return findings;
  },
});

export const srpModuleCohesionRule = Object.freeze({
  id: 'SOLID-S06',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];
    const minExports = config.thresholds.moduleCohesionMinExports;
    const minLines = config.thresholds.moduleCohesionMinLines;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot || file.isBarrel) continue;
      if (file.codeLines < minLines) continue;

      const clusters = findExportedFunctionClusters(file, minExports);
      if (clusters.length < 2) continue;

      const clusterDesc = clusters.map((group) => `[${group.map((fn) => fn.name).join(', ')}]`);
      findings.push(
        createFinding({
          ruleId: 'SOLID-S06',
          file: file.path,
          line: 1,
          symbol: file.path,
          worseningMetric: clusters.length,
          message: `Module exports ${clusters.length} disjoint function clusters with non-overlapping dependencies: ${clusterDesc.join(' vs ')}.`,
          evidence: clusterDesc.map((desc, idx) => `Cluster ${idx + 1}: ${desc}`),
          whyItHurts:
            'Functional "grab-bag" modules bundle unrelated capabilities and pull unnecessary transitive dependencies into callers.',
          minimalRefactor:
            'Split each cohesive group of exported functions into its own dedicated module named for its responsibility.',
          metrics: { clusterCount: clusters.length },
        }),
      );
    }

    return findings;
  },
});

export const srpRules = Object.freeze([
  srpCohesionRule,
  srpMixedConcernsRule,
  srpSeamSizeRule,
  srpComplexFunctionRule,
  srpHighFanOutRule,
  srpModuleCohesionRule,
]);
