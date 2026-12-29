import { applyDepartures } from './departures.mjs';
import { buildRuntimeGraph, findShortestCycleWitness } from './graph.mjs';

function edgeKey(from, to) {
  return JSON.stringify([from, to]);
}

// Keep directed edges, not just component membership. A component can absorb another
// cycle without breaking its old witness, or keep its vertices while losing an edge.
function atEdge(item, edge) {
  const { departure, ...clean } = item;
  return { ...clean, file: edge.from, line: edge.line, endLine: edge.line };
}

function exceptionAt(item, edge, snapshot) {
  return applyDepartures([atEdge(item, edge)], snapshot.ir.byPath, snapshot.config.departures)
    .suppressed[0]?.departure;
}

function baseLoads(ir, map) {
  const keys = new Set();
  for (const [file, targets] of buildRuntimeGraph(ir, { eagerOnly: true }).adjacency) {
    for (const target of targets) keys.add(edgeKey(map(file), map(target)));
  }
  return keys;
}

function selectTrigger(finding, candidates, changes, changedFiles, head) {
  // Report one location per component. A new exemption must not mask
  // a different load whose exception was withdrawn in this change.
  const active = candidates.filter(edge => !exceptionAt(finding, edge, head));
  const select = edges => edges.find(edge => changedFiles.has(edge.from)) ?? edges[0];
  if (active.length) return { edge: select(active) };
  const reactivated = changes.find(change => change.previousDeparture);
  if (reactivated) return reactivated;
  return candidates.length ? { edge: select(candidates) } : changes[0];
}

export function compareCycles(before, after, {renamed, changedFiles, base, head}) {
  const map = file => renamed.get(file) ?? file;
  const previousEdges = new Map();
  for (const finding of before) {
    for (const { from, to, line } of finding.metrics.edges) {
      previousEdges.set(edgeKey(map(from), map(to)), { finding, edge: {from, to, line} });
    }
  }

  let loads;
  const currentEdges = new Set();
  const added = [];
  const replacements = new Map();
  for (const finding of after) {
    const { edges } = finding.metrics;
    const fresh = [];
    const retained = new Set();
    const changes = [];
    for (const edge of edges) {
      const key = edgeKey(edge.from, edge.to);
      currentEdges.add(key);
      const old = previousEdges.get(key);
      if (!old) {
        fresh.push(edge);
        continue;
      }
      retained.add(old.finding);
      const prior = exceptionAt(old.finding, old.edge, base);
      const current = exceptionAt(finding, edge, head);
      if (Boolean(prior) !== Boolean(current)) {
        changes.push({ edge, previousDeparture: prior });
      }
    }
    if (!fresh.length && !changes.length) continue;

    // Closing a loop makes old, acyclic imports part of a cycle too.
    // Prefer the loads introduced by this change over those existing edges.
    if (fresh.length) loads ??= baseLoads((base.reference ?? base).ir, map);
    const introduced = fresh.filter(edge => !loads.has(edgeKey(edge.from, edge.to)));
    const candidates = introduced.length ? introduced : fresh;
    const { edge: trigger, previousDeparture } = selectTrigger(finding, candidates, changes, changedFiles, head);
    const adjacency = new Map();
    for (const edge of edges) {
      if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
      adjacency.get(edge.from).add(edge.to);
    }
    const witness = findShortestCycleWitness(adjacency, trigger.from, trigger.to);
    const prefix = previousDeparture ? 'Reactivated circular' : fresh.length ? 'New circular' : 'Circular';
    const result = {
      ...atEdge(finding, trigger),
      ...(previousDeparture ? { delta: 'reactivated', previousDeparture } : {}),
      message: `${prefix} runtime dependency: ${witness.join(' -> ')}.`,
      metrics: { ...finding.metrics, witness, newlyCyclicEdges: fresh },
    };
    if (fresh.length) {
      for (const old of retained) replacements.set(old, result);
    }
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
