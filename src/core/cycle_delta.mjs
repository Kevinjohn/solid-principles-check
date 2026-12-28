import { findShortestCycleWitness } from './graph.mjs';

function edgeKey(from, to) {
  return JSON.stringify([from, to]);
}

// Keep directed edges, not just component membership. A component can absorb another
// cycle without breaking its old witness, or keep its vertices while losing an edge.
export function compareCycles(before, after, renamed, changedFiles) {
  const map = file => renamed.get(file) ?? file;
  const previousEdges = new Map();
  for (const finding of before) {
    for (const { from, to } of finding.metrics.edges) {
      previousEdges.set(edgeKey(map(from), map(to)), finding);
    }
  }

  const currentEdges = new Set();
  const added = [];
  const replacements = new Map();
  for (const finding of after) {
    const { edges } = finding.metrics;
    const fresh = [];
    const retained = new Set();
    for (const edge of edges) {
      const key = edgeKey(edge.from, edge.to);
      currentEdges.add(key);
      const old = previousEdges.get(key);
      if (old) retained.add(old);
      else fresh.push(edge);
    }
    const priorExemption = [...retained].find(old => old.departure);
    if (!fresh.length) {
      if (priorExemption && !finding.departure) {
        added.push({ ...finding, delta: 'reactivated', previousDeparture: priorExemption.departure });
      } else if (finding.departure && [...retained].some(old => !old.departure)) {
        added.push(finding);
      }
      continue;
    }

    const trigger = fresh.find(edge => changedFiles.has(edge.from)) ?? fresh[0];
    const adjacency = new Map();
    for (const edge of edges) {
      if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
      adjacency.get(edge.from).add(edge.to);
    }
    const witness = findShortestCycleWitness(adjacency, trigger.from, trigger.to);
    const result = {
      ...finding,
      file: trigger.from,
      line: trigger.line,
      endLine: trigger.line,
      message: 'New circular runtime dependency: ' + witness.join(' -> ') + '.',
      metrics: { ...finding.metrics, witness, newlyCyclicEdges: fresh },
    };
    for (const old of retained) replacements.set(old, result);
    added.push(result);
  }

  const removed = [];
  for (const old of before) {
    if (old.departure) continue;
    const path = old.metrics.witness;
    if (path.slice(1).every((next, i) => currentEdges.has(edgeKey(map(path[i]), map(next))))) continue;
    // A replacement loop is still active. Show the retired route alongside it,
    // without crediting a fix for a loop rerouted by the same edit.
    const replacement = replacements.get(old);
    if (replacement) (replacement.metrics.replacedWitnesses ??= []).push(path);
    else removed.push(old);
  }
  return { added, removed };
}
