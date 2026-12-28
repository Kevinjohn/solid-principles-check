import { matchesAnyGlob } from '../core/glob.mjs';
import { buildRuntimeGraph, findCircularSCCs, findShortestCycleWitness } from '../core/graph.mjs';
import { createFinding } from '../core/ir.mjs';
import {
  isDomainOrServicePath,
  isErrorOrValueClassName,
  isInfraAdapterClassName,
  VOLATILE_CONCERN_BUCKETS,
} from '../core/taxonomy.mjs';

export { findCircularSCCs };

export const dipCircularDependencyRule = Object.freeze({
  id: 'SOLID-D01',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const { adjacency, edgeLineMap } = buildRuntimeGraph(headIR, { eagerOnly: true });
    return findCircularSCCs(adjacency).map((members) => {
      const component = new Set(members);
      const edges = [];
      for (const from of members) {
        for (const to of adjacency.get(from)) {
          if (component.has(to)) edges.push({ from, to, line: edgeLineMap.get(JSON.stringify([from, to])) });
        }
      }
      const { from, to, line } = edges[0];
      const witness = findShortestCycleWitness(adjacency, from, to);
      return createFinding({
        ruleId: 'SOLID-D01',
        file: from,
        line,
        symbol: members.join(' -> '),
        detailKey: JSON.stringify(members),
        message: 'Circular runtime dependency detected: ' + witness.join(' -> ') + '.',
        evidence: edges.map((e) => e.from + ':' + e.line + ' loads ' + e.to),
        whyItHurts: 'Initialization can depend on module load order. Check which values are consumed during startup.',
        minimalRefactor: 'Break the indicated dependency by moving shared types or injecting the implementation.',
        metrics: { cycleSize: members.length, cycleMembers: members, witness, edges },
      });
    });
  },
});

function layersForFile(file, layers) {
  const byRoot = new Map();
  for (const layer of layers) {
    const root = layer.scopeRoot ?? '';
    if (root && !file.startsWith(root + '/')) continue;
    const relative = root ? file.slice(root.length + 1) : file;
    if (!matchesAnyGlob(relative, layer.include)) continue;
    const prior = byRoot.get(root);
    if (prior) {
      throw new Error('Ambiguous layer assignment for ' + file + ': ' +
        prior.name + ' (' + prior.include.join(', ') + ') and ' + layer.name + ' (' + layer.include.join(', ') + ')');
    }
    byRoot.set(root, layer);
  }
  return byRoot;
}

function priorBoundary(previous, renameMap, file, imp, root) {
  if (!previous) return null;
  const path = renameMap.get(file) ?? file;
  const prior = previous.ir.byPath.get(path);
  const oldImport = prior?.imports.find(edge => edge.specifier === imp.specifier);
  if (!oldImport?.resolvedPath) return null;
  const layers = previous.config.layers;
  const source = layersForFile(path, layers).get(root);
  const targets = layersForFile(oldImport.resolvedPath, layers);
  return {
    file: path, line: oldImport.line, target: oldImport.resolvedPath,
    from: source?.name ?? null, to: (targets.get(root) ?? targets.get(''))?.name ?? null,
  };
}

export const dipLayerBoundaryRule = Object.freeze({
  id: 'SOLID-D02',
  handlesOwnDelta: false,
  evaluate({ headIR, config, previous, renameMap }) {
    const findings = [];
    if (!config.layers?.length) return findings;
    const membership = new Map(headIR.files.map(file => [file.path, layersForFile(file.path, config.layers)]));
    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;
      for (const [root, from] of membership.get(file.path)) {
        for (const imp of file.imports) {
          if (!imp.resolvedPath) continue;
          const denied = imp.isTypeOnly ? from.disallowTypes : from.disallow;
          if (!denied?.length) continue;
          const targets = membership.get(imp.resolvedPath);
          const to = targets?.get(root);
          const forbidden = to && denied.includes(to.name) ? to :
            [...(targets?.values() ?? [])].find(layer => denied.includes(layer.name));
          if (!forbidden) continue;
          const kind = imp.isTypeOnly ? 'type' : 'runtime';
          const origin = from.origin ?? config.policyOrigin ?? 'solid.config.json';
          const prior = priorBoundary(previous, renameMap, file.path, imp, root);
          findings.push(createFinding({
            ruleId: 'SOLID-D02',
            file: file.path,
            line: imp.line,
            symbol: from.name + '->' + forbidden.name,
            detailKey: JSON.stringify([root, kind, imp.resolvedPath]),
            message: 'Layer "' + from.name + '" imports disallowed layer "' + forbidden.name + '" (' + imp.resolvedPath + ').',
            evidence: [origin + ' disallows ' + kind + ' dependencies from ' + from.name + ' to ' + forbidden.name,
              file.path + ':' + imp.line + ' imports ' + imp.specifier + ' → ' + imp.resolvedPath],
            whyItHurts: 'This import crosses an explicitly configured architecture boundary.',
            minimalRefactor: 'Introduce a contract in the consuming layer and supply the implementation at a composition root.',
            metrics: { from: from.name, to: forbidden.name, target: imp.resolvedPath, kind, scopeRoot: root, policy: origin, previousBoundary: prior },
          }));
        }
      }
    }
    return findings;
  },
});

function isInfraLayer(relPath, layers) {
  return [...layersForFile(relPath, layers).values()].some(layer =>
    /^(?:infra|infrastructure|adapters?|persistence|clients?|io|external)$/i.test(layer.name));
}

export const dipConcreteVolatilityRule = Object.freeze({
  id: 'SOLID-D03',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];

    const volatileClassKeys = new Set();
    for (const file of headIR.files) {
      for (const cls of file.classes) {
        if (cls.usesVolatileImport) {
          volatileClassKeys.add(`${file.path}::${cls.name}`);
        }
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
            volatileClassKeys.has(`${inst.resolvedTargetPath}::${targetClassName}`),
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
        if (cls.isAbstract || isInfraAdapterClassName(cls.name)) continue;
        evaluateInstantiations(file, cls.name, cls.instantiations);
      }

      for (const fn of file.functions) {
        if (!fn.instantiations || fn.instantiations.length === 0) continue;
        evaluateInstantiations(file, fn.name, fn.instantiations);
      }
    }

    return findings;
  },
});

export const dipStableDependenciesRule = Object.freeze({
  id: 'SOLID-D04',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];
    const minFanIn = config.thresholds.stableFanIn;
    const instabilityLimit = config.thresholds.instabilityThreshold;
    const sourceInstabilityLimit = 0.35;

    const { adjacency, fanIn } = buildRuntimeGraph(headIR);
    const instability = new Map();

    for (const node of adjacency.keys()) {
      const ca = fanIn.get(node) ?? 0;
      const ce = adjacency.get(node)?.size ?? 0;
      instability.set(node, ca + ce === 0 ? 0 : ce / (ca + ce));
    }

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot || file.isBarrel) continue;

      const ca = fanIn.get(file.path) ?? 0;
      const fileI = instability.get(file.path) ?? 0;
      if (ca < minFanIn || fileI > sourceInstabilityLimit) continue;

      const seenTargets = new Set();
      for (const imp of file.imports) {
        if (imp.isTypeOnly || !imp.resolvedPath) continue;
        if (!adjacency.has(imp.resolvedPath)) continue;
        if (seenTargets.has(imp.resolvedPath)) continue;
        seenTargets.add(imp.resolvedPath);

        const targetI = instability.get(imp.resolvedPath) ?? 0;
        const targetCa = fanIn.get(imp.resolvedPath) ?? 0;
        if (targetI < instabilityLimit || targetCa > 2) continue;

        const sourceEdges = [...adjacency.get(file.path)].map((target) => `${file.path} -> ${target}`);
        const targetEdges = [...adjacency.get(imp.resolvedPath)].map((target) => `${imp.resolvedPath} -> ${target}`);

        findings.push(
          createFinding({
            ruleId: 'SOLID-D04',
            file: file.path,
            line: imp.line,
            symbol: imp.resolvedPath,
            detailKey: `sdp:${imp.resolvedPath}`,
            message: `Graph instability signal: source "${file.path}" has fan-in ${ca} (minimum ${minFanIn}) and I=${fileI.toFixed(2)} (maximum ${sourceInstabilityLimit}); target "${imp.resolvedPath}" has fan-in ${targetCa} (maximum 2) and I=${targetI.toFixed(2)} (minimum ${instabilityLimit}).`,
            evidence: [`Source edges: ${sourceEdges.join(', ') || 'none'}.`, `Target edges: ${targetEdges.join(', ') || 'none'}.`],
            whyItHurts:
              'Instability is the fraction of outgoing local runtime edges among incoming and outgoing local edges. It does not measure observed change frequency. Check whether this dependency belongs behind a stable interface.',
            minimalRefactor:
              'Invert the dependency by defining an interface in the stable module and having the unstable module depend inward on it.',
            metrics: { target: imp.resolvedPath, fanIn: ca, fanOut: adjacency.get(file.path).size, targetFanIn: targetCa, targetFanOut: adjacency.get(imp.resolvedPath).size, instability: Number(fileI.toFixed(2)), targetInstability: Number(targetI.toFixed(2)), sourceFanInMinimum: minFanIn, sourceInstabilityMaximum: sourceInstabilityLimit, targetFanInMaximum: 2, targetInstabilityMinimum: instabilityLimit },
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
        const site = JSON.stringify([amb.owner, key]);
        if (seen.has(site)) continue;
        seen.add(site);

        findings.push(
          createFinding({
            ruleId: 'SOLID-D05',
            file: file.path,
            line: amb.line,
            symbol: amb.owner ?? file.path,
            detailKey: key,
            metrics: { classification: 'domain/service', condition: amb.condition ?? null },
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
            evidence: (s.mutationSites ?? []).map(site => file.path + ':' + site.line + ' in ' + site.owner),
            metrics: { declarationLine: s.line, mutationSites: s.mutationSites ?? [] },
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
