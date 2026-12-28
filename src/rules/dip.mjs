import { matchesAnyGlob } from '../core/glob.mjs';
import {
  buildEdgeSet,
  buildRuntimeGraph,
  findCircularSCCs,
  findShortestCycleWitness,
} from '../core/graph.mjs';
import { createFinding } from '../core/ir.mjs';
import {
  isDomainOrServicePath,
  isErrorOrValueClassName,
  isFactoryOrBuilderName,
  isInfraAdapterClassName,
  VOLATILE_CONCERN_BUCKETS,
} from '../core/taxonomy.mjs';

export { findCircularSCCs };

export const dipCircularDependencyRule = Object.freeze({
  id: 'SOLID-D01',
  handlesOwnDelta: true,
  evaluate({ headIR, baseIR, changedFileSet, reverseRenameMap, mode }) {
    const findings = [];
    const { adjacency: headAdj, edgeLineMap } = buildRuntimeGraph(headIR, { skipTestsAndGenerated: true });
    const headCycles = findCircularSCCs(headAdj);

    if (mode === 'all') {
      for (const scc of headCycles) {
        const sccSet = new Set(scc);
        const anchorFile = scc[0];
        const firstNeighbor = [...(headAdj.get(anchorFile) ?? [])].find((n) => sccSet.has(n)) ?? anchorFile;
        const witness = findShortestCycleWitness(headAdj, anchorFile, firstNeighbor);
        const key = scc.join(' -> ');

        findings.push(
          createFinding({
            ruleId: 'SOLID-D01',
            file: anchorFile,
            line: edgeLineMap.get(`${anchorFile}->${firstNeighbor}`) ?? 1,
            symbol: key,
            detailKey: key,
            message: `Circular runtime dependency detected across ${scc.length} module(s): ${witness.join(' -> ')}.`,
            evidence: scc.map((p) => `Cycle member: ${p}`),
            whyItHurts:
              'Import cycles tangle module initialization order, break acyclic dependency direction, and prevent independent testing.',
            minimalRefactor:
              'Invert one edge by extracting shared types/contracts into a lower-level module or passing a callback/interface.',
            metrics: { cycleSize: scc.length, cycleMembers: scc },
          }),
        );
      }
      return findings;
    }

    const { adjacency: baseAdj } = buildRuntimeGraph(baseIR, { skipTestsAndGenerated: true });
    const baseEdges = buildEdgeSet(baseAdj, reverseRenameMap);

    for (const scc of headCycles) {
      const sccSet = new Set(scc);
      const newCycleEdges = [];

      for (const from of scc) {
        if (!changedFileSet.has(from)) continue;
        for (const to of headAdj.get(from) ?? []) {
          if (!sccSet.has(to)) continue;
          const edgeKey = `${from}->${to}`;
          if (!baseEdges.has(edgeKey)) {
            newCycleEdges.push({ from, to, edgeKey });
          }
        }
      }

      if (newCycleEdges.length === 0) continue;

      const trigger = newCycleEdges[0];
      const witness = findShortestCycleWitness(headAdj, trigger.from, trigger.to);
      findings.push(
        createFinding({
          ruleId: 'SOLID-D01',
          file: trigger.from,
          line: edgeLineMap.get(trigger.edgeKey) ?? 1,
          symbol: scc.join(' -> '),
          detailKey: trigger.edgeKey,
          message: `PR introduces circular runtime import "${trigger.from}" -> "${trigger.to}" (cycle: ${witness.join(' -> ')}).`,
          evidence: newCycleEdges.map((e) => `New edge: ${e.from} -> ${e.to}`),
          whyItHurts:
            'Import cycles tangle module initialization order, break acyclic dependency direction, and prevent independent testing.',
          minimalRefactor:
            'Invert this edge by extracting shared contracts into a lower-level module or passing a callback/interface.',
          metrics: { cycleSize: scc.length, cycleMembers: scc },
        }),
      );
    }

    return findings;
  },
});

function resolveLayerForFile(relPath, layers) {
  for (const layer of layers) {
    if (matchesAnyGlob(relPath, layer.include)) {
      return layer;
    }
  }
  return null;
}

export const dipLayerBoundaryRule = Object.freeze({
  id: 'SOLID-D02',
  handlesOwnDelta: true,
  evaluate({ headIR, baseIR, changedFileSet, reverseRenameMap, mode, config }) {
    const findings = [];
    if (!config.layers || config.layers.length === 0) return findings;

    const baseEdgeSet = new Set();
    if (mode === 'diff') {
      for (const file of baseIR.files) {
        const mappedFrom = reverseRenameMap?.get(file.path) ?? file.path;
        for (const imp of file.imports) {
          if (!imp.isTypeOnly && imp.resolvedPath) {
            const mappedTo = reverseRenameMap?.get(imp.resolvedPath) ?? imp.resolvedPath;
            baseEdgeSet.add(`${mappedFrom}->${mappedTo}`);
          }
        }
      }
    }

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;
      if (mode === 'diff' && !changedFileSet.has(file.path)) continue;

      const fromLayer = resolveLayerForFile(file.path, config.layers);
      if (!fromLayer || fromLayer.disallow.length === 0) continue;

      for (const imp of file.imports) {
        if (imp.isTypeOnly || !imp.resolvedPath) continue;
        const toLayer = resolveLayerForFile(imp.resolvedPath, config.layers);
        if (!toLayer || !fromLayer.disallow.includes(toLayer.name)) continue;

        const edgeKey = `${file.path}->${imp.resolvedPath}`;
        if (mode === 'diff' && baseEdgeSet.has(edgeKey)) continue;

        findings.push(
          createFinding({
            ruleId: 'SOLID-D02',
            file: file.path,
            line: imp.line,
            symbol: `${fromLayer.name}->${toLayer.name}`,
            detailKey: edgeKey,
            message: `Layer "${fromLayer.name}" (${file.path}) imports disallowed layer "${toLayer.name}" (${imp.resolvedPath}).`,
            whyItHurts:
              'Importing across a forbidden architectural boundary lets lower-level volatile details leak into higher-level policy.',
            minimalRefactor:
              `Define an abstraction in "${fromLayer.name}" and inject the "${toLayer.name}" implementation from the composition root.`,
          }),
        );
      }
    }

    return findings;
  },
});

function isInfraLayer(relPath, layers) {
  const layer = resolveLayerForFile(relPath, layers);
  if (!layer) return false;
  return /^(?:infra|infrastructure|adapters?|persistence|clients?|io|external)$/i.test(layer.name);
}

export const dipConcreteVolatilityRule = Object.freeze({
  id: 'SOLID-D03',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];

    const volatileClassKeys = new Set();
    const volatileOnlyFiles = new Set();
    for (const file of headIR.files) {
      const hasVolatileImport = file.imports.some(
        (imp) => !imp.isTypeOnly && imp.concernBucket && VOLATILE_CONCERN_BUCKETS.has(imp.concernBucket),
      );
      for (const cls of file.classes) {
        if (cls.usesVolatileImport) {
          volatileClassKeys.add(`${file.path}::${cls.name}`);
        }
      }
      if (hasVolatileImport && file.classes.length === 0) {
        volatileOnlyFiles.add(file.path);
      }
    }

    function evaluateInstantiations(file, ownerName, instantiations) {
      for (const inst of instantiations) {
        if (isErrorOrValueClassName(inst.targetName)) continue;

        const isExternalVolatile = Boolean(
          inst.concernBucket && VOLATILE_CONCERN_BUCKETS.has(inst.concernBucket),
        );
        const targetClassName = inst.resolvedSymbolName ?? inst.rootIdentifier ?? inst.targetName.split('.')[0];
        const isLocalVolatile = Boolean(
          inst.resolvedTargetPath &&
            (volatileClassKeys.has(`${inst.resolvedTargetPath}::${targetClassName}`) ||
              volatileOnlyFiles.has(inst.resolvedTargetPath)),
        );

        if (!isExternalVolatile && !isLocalVolatile) continue;

        const targetDesc = isExternalVolatile
          ? `"${inst.specifier}" (${inst.concernBucket})`
          : `"${inst.resolvedTargetPath}" (volatile I/O module)`;

        findings.push(
          createFinding({
            ruleId: 'SOLID-D03',
            file: file.path,
            line: inst.line,
            symbol: inst.inMethod ? `${ownerName}.${inst.inMethod}` : ownerName,
            detailKey: `new:${inst.targetName}`,
            message: `"${inst.inMethod ? `${ownerName}.${inst.inMethod}` : ownerName}" directly instantiates "new ${inst.targetName}()" from ${targetDesc}.`,
            whyItHurts:
              'Hard-coding volatile I/O or external client construction inside business logic makes unit testing brittle and prevents swapping adapters.',
            minimalRefactor:
              `Accept a minimal contract for "${inst.targetName}" via constructor or parameter injection and wire the concrete class at the composition root.`,
          }),
        );
      }
    }

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot) continue;
      if (isInfraLayer(file.path, config.layers)) continue;

      for (const cls of file.classes) {
        if (cls.isAbstract || isFactoryOrBuilderName(cls.name) || isInfraAdapterClassName(cls.name)) continue;
        evaluateInstantiations(file, cls.name, cls.instantiations);
      }

      for (const fn of file.functions) {
        if (!fn.instantiations || fn.instantiations.length === 0) continue;
        if (isFactoryOrBuilderName(fn.name)) continue;
        evaluateInstantiations(file, fn.name, fn.instantiations);
      }
    }

    return findings;
  },
});

export const dipStableDependenciesRule = Object.freeze({
  id: 'SOLID-D04',
  handlesOwnDelta: true,
  evaluate({ headIR, baseIR, changedFileSet, reverseRenameMap, mode, config }) {
    const findings = [];
    const minFanIn = config.thresholds.stableFanIn;
    const instabilityLimit = config.thresholds.instabilityThreshold;

    const { adjacency, fanIn } = buildRuntimeGraph(headIR, { skipTestsAndGenerated: true });
    const instability = new Map();

    for (const node of adjacency.keys()) {
      const ca = fanIn.get(node) ?? 0;
      const ce = adjacency.get(node)?.size ?? 0;
      instability.set(node, ca + ce === 0 ? 0 : ce / (ca + ce));
    }

    const baseEdgeSet = new Set();
    if (mode === 'diff') {
      for (const file of baseIR.files) {
        const mappedFrom = reverseRenameMap?.get(file.path) ?? file.path;
        for (const imp of file.imports) {
          if (!imp.isTypeOnly && imp.resolvedPath) {
            const mappedTo = reverseRenameMap?.get(imp.resolvedPath) ?? imp.resolvedPath;
            baseEdgeSet.add(`${mappedFrom}->${mappedTo}`);
          }
        }
      }
    }

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot || file.isBarrel) continue;
      if (mode === 'diff' && !changedFileSet.has(file.path)) continue;

      const ca = fanIn.get(file.path) ?? 0;
      const fileI = instability.get(file.path) ?? 0;
      if (ca < minFanIn || fileI > 0.35) continue;

      const seenTargets = new Set();
      for (const imp of file.imports) {
        if (imp.isTypeOnly || !imp.resolvedPath) continue;
        if (seenTargets.has(imp.resolvedPath)) continue;
        seenTargets.add(imp.resolvedPath);

        if (mode === 'diff' && baseEdgeSet.has(`${file.path}->${imp.resolvedPath}`)) continue;

        const targetI = instability.get(imp.resolvedPath) ?? 0;
        const targetCa = fanIn.get(imp.resolvedPath) ?? 0;
        if (targetI < instabilityLimit || targetCa > 2) continue;

        findings.push(
          createFinding({
            ruleId: 'SOLID-D04',
            file: file.path,
            line: imp.line,
            symbol: imp.resolvedPath,
            detailKey: `sdp:${imp.resolvedPath}`,
            message: `Stable core module "${file.path}" (fan-in ${ca}, I=${fileI.toFixed(2)}) depends on unstable module "${imp.resolvedPath}" (I=${targetI.toFixed(2)}).`,
            whyItHurts:
              'When heavily-depended-on modules import volatile leaf modules, leaf churn ripples across the whole codebase.',
            minimalRefactor:
              'Invert the dependency by defining an interface in the stable module and having the unstable module depend inward on it.',
            metrics: { fanIn: ca, instability: Number(fileI.toFixed(2)), targetInstability: Number(targetI.toFixed(2)) },
          }),
        );
      }
    }

    return findings;
  },
});

export const dipAmbientCouplingRule = Object.freeze({
  id: 'SOLID-D05',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot) continue;
      if (isInfraLayer(file.path, config.layers)) continue;
      if (!isDomainOrServicePath(file.path)) continue;

      const seen = new Set();
      for (const amb of file.ambientCouplings ?? []) {
        const key = `${amb.kind}:${amb.detail}`;
        if (seen.has(key)) continue;
        seen.add(key);

        findings.push(
          createFinding({
            ruleId: 'SOLID-D05',
            file: file.path,
            line: amb.line,
            symbol: amb.owner ?? file.path,
            detailKey: key,
            message: `Domain/service module directly couples to ambient infrastructure (${amb.detail}).`,
            whyItHurts:
              'Reading process.env, calling global fetch, or importing concrete framework singletons inside domain/service logic makes behavior hidden and hard to test in isolation.',
            minimalRefactor:
              'Inject typed configuration or a narrow port/abstraction instead of accessing ambient globals directly.',
          }),
        );
      }
    }

    return findings;
  },
});

export const dipMutableSingletonRule = Object.freeze({
  id: 'SOLID-D06',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot) continue;
      for (const s of file.mutableSingletons ?? []) {
        findings.push(
          createFinding({
            ruleId: 'SOLID-D06',
            file: file.path,
            line: s.line,
            symbol: s.name,
            detailKey: `singleton:${s.name}`,
            message: `Module mutates top-level singleton state "${s.name}" (${s.kind}) inside functions.`,
            whyItHurts:
              'Hidden module-level mutable singletons leak state across requests/tests and cannot be injected or isolated cleanly.',
            minimalRefactor:
              'Encapsulate state inside an injectable instance/context passed explicitly to callers.',
          }),
        );
      }
    }

    return findings;
  },
});

export const dipRules = Object.freeze([
  dipCircularDependencyRule,
  dipLayerBoundaryRule,
  dipConcreteVolatilityRule,
  dipStableDependenciesRule,
  dipAmbientCouplingRule,
  dipMutableSingletonRule,
]);
