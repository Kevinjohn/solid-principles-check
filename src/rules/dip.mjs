import { matchesAnyGlob } from '../core/glob.mjs';
import { buildRuntimeGraph, findCircularSCCs, findShortestCycleWitness } from '../core/graph.mjs';
import { createFinding } from '../core/ir.mjs';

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

export const dipRules = Object.freeze([dipCircularDependencyRule, dipLayerBoundaryRule]);
