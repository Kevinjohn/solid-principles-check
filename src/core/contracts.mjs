/**
 * Barrel-aware, alias-aware type and contract resolver over StructuralIR.
 * Follows up to 3 hops of `export * from` and `export { A as B } from` re-exports
 * without ever falling back to unrelated files across the repository.
 */

function lookupInFileRecursive(fileIR, targetName, headIR, visited, depth) {
  if (!fileIR || fileIR.isTest || depth > 3) return null;
  const visitKey = `${fileIR.path}::${targetName}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  const iface = fileIR.interfaces.find((i) => i.name === targetName);
  if (iface) return { kind: 'interface', decl: iface, file: fileIR };

  const cls = fileIR.classes.find((c) => c.name === targetName);
  if (cls) return { kind: 'class', decl: cls, file: fileIR };

  for (const reExp of fileIR.reExports ?? []) {
    const nextFile = headIR.byPath.get(reExp.resolvedPath);
    if (!nextFile) continue;

    if (reExp.isStar) {
      const hit = lookupInFileRecursive(nextFile, targetName, headIR, visited, depth + 1);
      if (hit) return hit;
    } else {
      const named = reExp.names.find((n) => n.local === targetName);
      if (named) {
        const hit = lookupInFileRecursive(nextFile, named.imported, headIR, visited, depth + 1);
        if (hit) return hit;
      }
    }
  }

  return null;
}

export function resolveSymbolInScope(fileIR, localName, headIR) {
  if (!fileIR || !localName) return null;

  // 1. Defined locally in the same file
  const localIface = fileIR.interfaces.find((i) => i.name === localName);
  if (localIface) return { kind: 'interface', decl: localIface, file: fileIR };

  const localCls = fileIR.classes.find((c) => c.name === localName);
  if (localCls) return { kind: 'class', decl: localCls, file: fileIR };

  // 2. Imported from a resolved local module (respecting aliases and barrel re-exports)
  const visited = new Set();
  for (const imp of fileIR.imports) {
    if (!imp.resolvedPath) continue;
    if (imp.bindings.length > 0 && !imp.bindings.includes(localName)) continue;

    const importedName = imp.bindingAliases?.[localName] ?? localName;
    const targetFile = headIR.byPath.get(imp.resolvedPath);
    if (!targetFile) continue;

    const hit = lookupInFileRecursive(targetFile, importedName, headIR, visited, 0);
    if (hit) return hit;
  }

  return null;
}

export function resolveContractMembers(fileIR, targetNames, headIR) {
  const knownMembers = new Set();
  let resolvedCount = 0;

  for (const name of targetNames) {
    const hit = resolveSymbolInScope(fileIR, name, headIR);
    if (!hit) continue;
    resolvedCount += 1;

    if (hit.kind === 'interface') {
      for (const m of hit.decl.methods) knownMembers.add(m);
      for (const p of hit.decl.properties) knownMembers.add(p);
    } else if (hit.kind === 'class') {
      for (const m of hit.decl.methods) {
        if (!m.isPrivate && !m.isStatic) knownMembers.add(m.name);
      }
    }
  }

  return { knownMembers, resolvedCount, totalTargets: targetNames.length };
}
