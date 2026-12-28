/**
 * Directed dependency graph utilities and iterative Tarjan's SCC algorithm
 * (O(V + E), zero JS recursion depth limits on large monorepos).
 */

export function buildRuntimeGraph(ir, { skipTestsAndGenerated = true, eagerOnly = false } = {}) {
  const adjacency = new Map();
  const fanInSets = new Map();
  const edgeLineMap = new Map();

  for (const file of ir.files) {
    if (skipTestsAndGenerated && (file.isTest || file.isGenerated)) continue;
    if (!adjacency.has(file.path)) adjacency.set(file.path, new Set());
    if (!fanInSets.has(file.path)) fanInSets.set(file.path, new Set());
  }

  for (const file of ir.files) {
    if (skipTestsAndGenerated && (file.isTest || file.isGenerated)) continue;
    for (const imp of file.imports) {
      if (imp.isTypeOnly || !imp.resolvedPath || (eagerOnly && imp.isDeferred)) continue;
      if (!adjacency.has(imp.resolvedPath)) continue;
      adjacency.get(file.path).add(imp.resolvedPath);
      fanInSets.get(imp.resolvedPath).add(file.path);
      const edgeKey = JSON.stringify([file.path, imp.resolvedPath]);
      if (!edgeLineMap.has(edgeKey)) {
        edgeLineMap.set(edgeKey, imp.line);
      }
    }
  }

  const fanIn = new Map();
  for (const [node, callers] of fanInSets.entries()) {
    fanIn.set(node, callers.size);
  }

  return { adjacency, fanIn, edgeLineMap };
}

export function findCircularSCCs(adjacency) {
  let nextIndex = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const tarjanStack = [];
  const cycles = [];

  for (const startNode of adjacency.keys()) {
    if (indices.has(startNode)) continue;

    const callStack = [{ node: startNode, neighbors: [...(adjacency.get(startNode) ?? [])], nextIdx: 0 }];
    indices.set(startNode, nextIndex);
    lowlink.set(startNode, nextIndex);
    nextIndex += 1;
    tarjanStack.push(startNode);
    onStack.add(startNode);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      if (frame.nextIdx < frame.neighbors.length) {
        const neighbor = frame.neighbors[frame.nextIdx];
        frame.nextIdx += 1;

        if (!indices.has(neighbor)) {
          indices.set(neighbor, nextIndex);
          lowlink.set(neighbor, nextIndex);
          nextIndex += 1;
          tarjanStack.push(neighbor);
          onStack.add(neighbor);
          callStack.push({ node: neighbor, neighbors: [...(adjacency.get(neighbor) ?? [])], nextIdx: 0 });
        } else if (onStack.has(neighbor)) {
          lowlink.set(frame.node, Math.min(lowlink.get(frame.node), indices.get(neighbor)));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1];
          lowlink.set(parent.node, Math.min(lowlink.get(parent.node), lowlink.get(frame.node)));
        }

        if (lowlink.get(frame.node) === indices.get(frame.node)) {
          const scc = [];
          while (true) {
            const w = tarjanStack.pop();
            onStack.delete(w);
            scc.push(w);
            if (w === frame.node) break;
          }
          if (scc.length > 1) {
            scc.sort();
            cycles.push(scc);
          } else if (scc.length === 1 && adjacency.get(frame.node)?.has(frame.node)) {
            cycles.push(scc);
          }
        }
      }
    }
  }

  return cycles;
}

export function findShortestCycleWitness(adjacency, startFrom, targetTo) {
  if (!adjacency.get(startFrom)?.has(targetTo)) return [];
  if (startFrom === targetTo) return [startFrom, startFrom];
  const queue = [targetTo];
  const parent = new Map([[targetTo, startFrom]]);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const node = queue[cursor];
    for (const next of adjacency.get(node) ?? []) {
      if (next === startFrom) {
        const path = [startFrom];
        for (let current = node; current !== startFrom; current = parent.get(current)) {
          path.push(current);
        }
        path.push(startFrom);
        return path.reverse();
      }
      if (!parent.has(next)) {
        parent.set(next, node);
        queue.push(next);
      }
    }
  }
  return [];
}
