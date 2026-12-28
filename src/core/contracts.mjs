/**
 * Barrel-aware, alias-aware, and heritage-aware type and contract resolver over StructuralIR.
 * Follows up to 3 hops of `export * from` / `export { A as B } from` re-exports
 * and recursively traverses interface/class `extends` chains without guessing across unrelated files.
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

    if (reExp.isStar && !reExp.namespaceAlias) {
      const hit = lookupInFileRecursive(nextFile, targetName, headIR, visited, depth + 1);
      if (hit) return hit;
    } else {
      const named = (reExp.names ?? []).find((n) => n.local === targetName);
      if (named) {
        const hit = lookupInFileRecursive(nextFile, named.imported, headIR, visited, depth + 1);
        if (hit) return hit;
      }
    }
  }

  return null;
}

function lookupNamespaceReExport(fileIR, nsName, headIR, visited, depth) {
  if (!fileIR || fileIR.isTest || depth > 3) return null;
  const visitKey = `${fileIR.path}::ns::${nsName}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  for (const reExp of fileIR.reExports ?? []) {
    const nextFile = headIR.byPath.get(reExp.resolvedPath);
    if (!nextFile) continue;

    if (reExp.namespaceAlias === nsName) {
      return nextFile;
    }
    if (reExp.isStar && !reExp.namespaceAlias) {
      const hit = lookupNamespaceReExport(nextFile, nsName, headIR, visited, depth + 1);
      if (hit) return hit;
    } else {
      const named = (reExp.names ?? []).find((n) => n.local === nsName);
      if (named) {
        const hit = lookupNamespaceReExport(nextFile, named.imported, headIR, visited, depth + 1);
        if (hit) return hit;
      }
    }
  }

  return null;
}

function resolveQualifiedSymbol(fileIR, localName, headIR) {
  const parts = localName.split('.');
  if (parts.length !== 2) return null;
  const [nsName, memberName] = parts;
  if (!nsName || !memberName) return null;

  const visited = new Set();

  for (const reExp of fileIR.reExports ?? []) {
    if (reExp.namespaceAlias !== nsName || !reExp.resolvedPath) continue;
    const targetFile = headIR.byPath.get(reExp.resolvedPath);
    const hit = lookupInFileRecursive(targetFile, memberName, headIR, visited, 0);
    if (hit) return hit;
  }

  for (const imp of fileIR.imports) {
    if (!imp.resolvedPath || !imp.bindings.includes(nsName)) continue;
    const targetFile = headIR.byPath.get(imp.resolvedPath);
    if (!targetFile) continue;

    const alias = imp.bindingAliases?.[nsName];
    const nsFile = alias === undefined ? targetFile : lookupNamespaceReExport(targetFile, alias, headIR, new Set(), 0);
    if (!nsFile) continue;

    const hit = lookupInFileRecursive(nsFile, memberName, headIR, visited, 0);
    if (hit) return hit;
  }

  return null;
}

export function resolveSymbolInScope(fileIR, localName, headIR) {
  if (!fileIR || !localName) return null;

  if (localName.includes('.')) {
    return resolveQualifiedSymbol(fileIR, localName, headIR);
  }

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

function collectInheritedMembers(hit, headIR, knownMembers, visited, depth) {
  if (!hit || depth > 6) return;
  const key = `${hit.file.path}::${hit.kind}::${hit.decl.name}`;
  if (visited.has(key)) return;
  visited.add(key);

  if (hit.kind === 'interface') {
    for (const m of hit.decl.methods) knownMembers.add(m);
    for (const p of hit.decl.properties) knownMembers.add(p);
    for (const parentName of hit.decl.extendsNames ?? []) {
      const parentHit = resolveSymbolInScope(hit.file, parentName, headIR);
      collectInheritedMembers(parentHit, headIR, knownMembers, visited, depth + 1);
    }
    return;
  }

  if (hit.kind === 'class') {
    for (const m of hit.decl.methods) {
      if (!m.isPrivate && !m.isStatic) knownMembers.add(m.name);
    }
    const parentTargets = [];
    if (hit.decl.extendsName) parentTargets.push(hit.decl.extendsName);
    for (const impl of hit.decl.implementsNames ?? []) parentTargets.push(impl);
    for (const parentName of parentTargets) {
      const parentHit = resolveSymbolInScope(hit.file, parentName, headIR);
      collectInheritedMembers(parentHit, headIR, knownMembers, visited, depth + 1);
    }
  }
}

export function resolveContractMembers(fileIR, targetNames, headIR, contractEvidence = null) {
  const knownMembers = new Set();
  const membersByName = new Map();
  const visited = new Set();
  let resolvedCount = 0;

  // Snapshot checker evidence is authoritative when available. Falling back to
  // textual lookup after an unresolved or incomplete checker result can bind a
  // shadowed type parameter, an unexported declaration, or a declaration found
  // through a side-effect-only import as though it were a real contract.
  if (Array.isArray(contractEvidence?.targets)) {
    for (const target of contractEvidence.targets) {
      if (!target.resolved) continue;
      resolvedCount += 1;
      for (const member of target.members ?? []) {
        knownMembers.add(member.name);
        if (!membersByName.has(member.name)) membersByName.set(member.name, []);
        membersByName.get(member.name).push(member);
      }
    }
    return {
      knownMembers,
      membersByName,
      resolvedCount,
      totalTargets: contractEvidence.targets.length,
      complete: contractEvidence.complete,
    };
  }

  for (const name of targetNames) {
    const hit = resolveSymbolInScope(fileIR, name, headIR);
    if (!hit) continue;
    resolvedCount += 1;
    collectInheritedMembers(hit, headIR, knownMembers, visited, 0);
    for (const member of hit.decl.methods ?? []) {
      const memberName = typeof member === 'string' ? member : member.name;
      if (!membersByName.has(memberName)) membersByName.set(memberName, []);
      if (!membersByName.get(memberName).some((item) => item.file === hit.file.path && item.line === member.line)) {
        membersByName.get(memberName).push({ name: memberName, optional: Boolean(member.optional), file: hit.file.path, line: member.line, typeText: member.typeText ?? '', effect: member.effect ?? null });
      }
    }
    for (const member of hit.decl.properties ?? []) {
      const memberName = typeof member === 'string' ? member : member.name;
      if (!membersByName.has(memberName)) membersByName.set(memberName, []);
      if (!membersByName.get(memberName).some((item) => item.file === hit.file.path && item.line === member.line)) {
        membersByName.get(memberName).push({ name: memberName, optional: Boolean(member.optional), file: hit.file.path, line: member.line, typeText: member.typeText ?? '', effect: member.effect ?? null });
      }
    }
  }

  return {
    knownMembers,
    membersByName,
    resolvedCount,
    totalTargets: targetNames.length,
    complete: resolvedCount === targetNames.length,
  };
}
