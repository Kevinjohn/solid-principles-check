import ts from 'typescript';
import { getLineNumber, unwrapTypeExprs } from './ast_utils.mjs';
import { createSnapshotProject } from './project.mjs';

export function staticMemberName(nameNode, sourceFile) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode)) {
    const expr = unwrapTypeExprs(nameNode.expression);
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr) || ts.isNumericLiteral(expr)) {
      return expr.text;
    }
  }
  return nameNode.getText(sourceFile);
}

export function isCallableProperty(node, checker) {
  if (!ts.isPropertyDeclaration(node)) return false;
  const initializer = node.initializer && unwrapTypeExprs(node.initializer);
  if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) return true;
  if (!checker) return false;
  const type = checker.getTypeAtLocation(node.initializer ?? node);
  return checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0;
}

function parseTs2416BaseType(messageText) {
  const head = typeof messageText === 'string' ? messageText : messageText?.messageText;
  if (typeof head !== 'string') return null;
  const match = /in base type '(.+)'\.$/u.exec(head);
  return match ? match[1] : null;
}

function isOwnMemberCompatible(checker, own, memberType) {
  try {
    if (ts.isSetAccessorDeclaration(own)) {
      const param = own.parameters?.[0];
      if (!param) return false;
      const paramType = checker.getTypeAtLocation(param);
      return checker.isTypeAssignableTo(paramType, memberType) && checker.isTypeAssignableTo(memberType, paramType);
    }
    const ownType = ts.isMethodDeclaration(own) && own.symbol
      ? checker.getTypeOfSymbolAtLocation(own.symbol, own)
      : checker.getTypeAtLocation(own);
    return checker.isTypeAssignableTo(ownType, memberType);
  } catch {
    return false;
  }
}

function selectTargetDiagnostics(diagnostics, { targetTypeText, targetName, allTargets, isCompatible }) {
  if (diagnostics.length === 0) return [];
  if (allTargets.length <= 1) return [diagnostics[0]];
  const matchesTarget = (d, target) =>
    Boolean(d.baseTypeName && (d.baseTypeName === target.targetTypeText || d.baseTypeName === target.targetName));
  const nameMatched = diagnostics.filter((d) => matchesTarget(d, { targetTypeText, targetName }));
  if (nameMatched.length > 0) {
    const hasSameNameSibling = allTargets.filter((target) => matchesTarget(nameMatched[0], target)).length > 1;
    if (hasSameNameSibling && isCompatible) return [];
    return [nameMatched[0]];
  }
  const anyTargetMatched = allTargets.some((target) => diagnostics.some((d) => matchesTarget(d, target)));
  if (anyTargetMatched) return [];
  return isCompatible ? [] : [diagnostics[0]];
}

export function extractContractEvidence(node, ctx) {
  const checker = ctx.checker;
  if (!checker) return null;
  const snapshotPathFor = (sourceFile) => {
    if (!sourceFile || !ctx.snapshotSourceFiles) return null;
    for (const [relativePath, candidate] of ctx.snapshotSourceFiles) {
      if (candidate === sourceFile) return relativePath;
    }
    return null;
  };
  const diagnosticCache = new Map();
  const getSuppressedContractDiagnostics = (memberNode) => {
    if (diagnosticCache.has(memberNode)) return diagnosticCache.get(memberNode);
    const projectContext = ctx.projectContext;
    const diagnostics = [];
    if (!projectContext?.sources || !memberNode?.name ||
      (!memberNode.body && !memberNode.initializer && !ts.isMethodDeclaration(memberNode))) {
      diagnosticCache.set(memberNode, diagnostics);
      return diagnostics;
    }
    const nameStart = memberNode.name.getStart(ctx.sourceFile);
    const directive = ctx.allComments.find((comment) =>
      comment.pos >= memberNode.getFullStart() && comment.end <= nameStart &&
      /^\s*(?:\/\/|\/\*)\s*@ts-(?:expect-error|ignore)\b/u.test(comment.text),
    );
    if (!directive) {
      diagnosticCache.set(memberNode, diagnostics);
      return diagnostics;
    }
    const sourcePath = snapshotPathFor(ctx.sourceFile);
    const originalText = projectContext.sources.get(sourcePath);
    if (typeof originalText !== 'string' || originalText.slice(directive.pos, directive.end) !== directive.text) {
      diagnosticCache.set(memberNode, diagnostics);
      return diagnostics;
    }
    const masked = directive.text.replace(/[^\r\n]/g, ' ');
    const sources = new Map(projectContext.sources);
    sources.set(sourcePath, `${originalText.slice(0, directive.pos)}${masked}${originalText.slice(directive.end)}`);
    const replay = createSnapshotProject({
      files: projectContext.files,
      sources,
      compilerOptionsOverride: projectContext.compilerOptions,
      partitioned: projectContext.partitioned,
      currentDirectory: projectContext.currentDirectory,
    });
    const replaySource = replay.sourceFiles.get(sourcePath);
    for (const diagnostic of replay.program.getSemanticDiagnostics(replaySource)) {
      if (diagnostic.code !== 2416 || diagnostic.file?.fileName !== replaySource?.fileName || diagnostic.start == null) continue;
      if (diagnostic.start < memberNode.getStart(ctx.sourceFile) || diagnostic.start > memberNode.getEnd()) continue;
      const alreadyPresent = projectContext.program.getSemanticDiagnostics(ctx.sourceFile).some((original) =>
        original.code === diagnostic.code && original.file?.fileName === diagnostic.file.fileName &&
        original.start === diagnostic.start && original.length === diagnostic.length &&
        parseTs2416BaseType(original.messageText) === parseTs2416BaseType(diagnostic.messageText),
      );
      if (alreadyPresent) continue;
      diagnostics.push({
        code: diagnostic.code,
        start: diagnostic.start,
        length: diagnostic.length ?? null,
        baseTypeName: parseTs2416BaseType(diagnostic.messageText),
      });
    }
    diagnosticCache.set(memberNode, diagnostics);
    return diagnostics;
  };
  const hasCompleteHeritage = (declaration, visited = new Set(), depth = 0) => {
    if (!declaration || depth > 32) return false;
    const sourceFile = declaration.getSourceFile?.();
    const sourcePath = snapshotPathFor(sourceFile);
    if (!sourcePath) return false;
    const key = `${sourcePath}:${declaration.name?.getText?.() ?? declaration.pos}`;
    if (visited.has(key)) return false;
    visited.add(key);
    for (const heritageType of declaration.heritageClauses?.flatMap((clause) => clause.types) ?? []) {
      let inheritedType;
      try {
        inheritedType = checker.getTypeAtLocation(heritageType);
      } catch {
        return false;
      }
      const flags = inheritedType?.flags ?? 0;
      if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return false;
      const inheritedSymbol = inheritedType?.aliasSymbol ?? inheritedType?.getSymbol?.();
      const inheritedDecl = inheritedSymbol?.declarations?.[0];
      if (!inheritedDecl || !snapshotPathFor(inheritedDecl.getSourceFile?.())) return false;
      if ((ts.isInterfaceDeclaration(inheritedDecl) || ts.isClassDeclaration(inheritedDecl)) && !hasCompleteHeritage(inheritedDecl, new Set(visited), depth + 1)) return false;
    }
    return true;
  };
  const heritage = node.heritageClauses?.flatMap((clause) => clause.types) ?? [];
  const collectMembers = (rootType, rootDeclaration) => {
    const members = new Map();
    const visited = new Set();
    const visit = (type, declaration) => {
      if (!type || !declaration) return;
      const sourcePath = snapshotPathFor(declaration.getSourceFile?.());
      if (!sourcePath) return;
      const key = `${sourcePath}:${declaration.name?.getText?.() ?? declaration.pos}`;
      if (visited.has(key)) return;
      visited.add(key);
      for (const member of checker.getPropertiesOfType(type)) {
        if (!members.has(member.getName())) members.set(member.getName(), member);
      }
      if (!ts.isClassDeclaration(declaration)) return;
      for (const clause of declaration.heritageClauses ?? []) {
        for (const heritageType of clause.types) {
          let inheritedType;
          try {
            inheritedType = checker.getTypeAtLocation(heritageType);
          } catch {
            continue;
          }
          const inheritedSymbol = inheritedType?.aliasSymbol ?? inheritedType?.getSymbol?.();
          const inheritedDeclaration = inheritedSymbol?.declarations?.find((candidate) =>
            ts.isClassDeclaration(candidate) || ts.isInterfaceDeclaration(candidate) || ts.isTypeAliasDeclaration(candidate),
          );
          if (inheritedDeclaration) visit(inheritedType, inheritedDeclaration);
        }
      }
    };
    visit(rootType, rootDeclaration);
    return [...members.values()];
  };
  const resolvedHeritage = heritage.map((typeNode) => {
    const targetName = typeNode.getText(ctx.sourceFile);
    try {
      const type = checker.getTypeAtLocation(typeNode);
      return { typeNode, targetName, type, targetTypeText: checker.typeToString(type), error: false };
    } catch {
      return { typeNode, targetName, type: null, targetTypeText: null, error: true };
    }
  });
  const targets = [];
  for (const { typeNode, targetName, type, targetTypeText, error } of resolvedHeritage) {
    if (error) {
      targets.push({ name: targetName, resolved: false, members: [] });
      continue;
    }
    const flags = type?.flags ?? 0;
    const symbol = type?.aliasSymbol ?? type?.getSymbol?.();
    const isTypeParameter = (flags & ts.TypeFlags.TypeParameter) !== 0 ||
      Boolean(symbol?.flags & ts.SymbolFlags.TypeParameter);
    const unresolved = isTypeParameter ||
      (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0;
    const targetDecl = symbol?.declarations?.[0];
    const targetFile = targetDecl?.getSourceFile?.();
    const targetPath = snapshotPathFor(targetFile);
    const targetAvailable = Boolean(targetPath && hasCompleteHeritage(targetDecl));
    const members = [];
    if (!unresolved && targetAvailable && type) {
      for (const member of collectMembers(type, targetDecl)) {
        const declaration = member.valueDeclaration ?? member.declarations?.[0];
        if (!declaration || declaration.name?.getText?.() === 'constructor') continue;
        if (declaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword) || (declaration.name && ts.isPrivateIdentifier(declaration.name))) continue;
        const source = declaration.getSourceFile?.();
        const relativePath = snapshotPathFor(source);
        const memberType = checker.getTypeOfSymbolAtLocation(member, declaration);
        const callable = checker.getSignaturesOfType(memberType, ts.SignatureKind.Call).length > 0;
        const ownDeclarations = node.members.filter((candidate) =>
          staticMemberName(candidate.name, ctx.sourceFile) === member.getName() &&
          !candidate.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) &&
          (ts.isMethodDeclaration(candidate) || ts.isGetAccessorDeclaration(candidate) ||
            ts.isSetAccessorDeclaration(candidate) || isCallableProperty(candidate, checker)),
        );
        if (callable && ctx.reviewImplementations) {
          for (const own of ownDeclarations) {
            if (ts.isSetAccessorDeclaration(own) || (ts.isMethodDeclaration(own) && !own.body)) continue;
            if (!ctx.reviewImplementations.has(declaration)) ctx.reviewImplementations.set(declaration, []);
            ctx.reviewImplementations.get(declaration).push(own);
          }
        }
        const incompatibilities = [];
        for (const own of ownDeclarations) {
          const allDiagnostics = getSuppressedContractDiagnostics(own);
          const matched = selectTargetDiagnostics(allDiagnostics, {
            targetTypeText,
            targetName,
            allTargets: resolvedHeritage,
            isCompatible: allDiagnostics.length > 0 && isOwnMemberCompatible(checker, own, memberType),
          });
          for (const diagnostic of matched) {
            // A diagnostic on an overload signature belongs to its implementation.
            const implementation = ts.isMethodDeclaration(own) && !own.body
              ? ownDeclarations.find((candidate) => ts.isMethodDeclaration(candidate) && candidate.body)
              : own;
            if (implementation) incompatibilities.push({
              implementationStart: implementation.getStart(ctx.sourceFile),
              code: diagnostic.code, start: diagnostic.start, length: diagnostic.length,
            });
          }
        }
        const property = member.declarations?.some((declaration) => ts.isPropertySignature(declaration) ||
          (ts.isPropertyDeclaration(declaration) && declaration.modifiers?.some(
            (modifier) => modifier.kind === ts.SyntaxKind.AbstractKeyword,
          ))) ?? false;
        const readonly = member.declarations?.some((declaration) =>
          declaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword)) ?? false;
        members.push({
          name: member.getName(),
          optional: Boolean(member.flags & ts.SymbolFlags.Optional),
          file: relativePath,
          line: getLineNumber(source, declaration.getStart(source)),
          typeText: incompatibilities.length ? checker.typeToString(memberType, declaration, ts.TypeFormatFlags.NoTruncation) : undefined,
          callable,
          getter: property || (member.declarations?.some(ts.isGetAccessorDeclaration) ?? false),
          setter: (property && !readonly) || (member.declarations?.some(ts.isSetAccessorDeclaration) ?? false),
          incompatibilities,
        });
      }
    }
    targets.push({
      name: typeNode.getText(ctx.sourceFile),
      kind: isTypeParameter
        ? 'type-parameter'
        : targetDecl && (ts.isInterfaceDeclaration(targetDecl) ? 'interface' : ts.isClassDeclaration(targetDecl) ? 'class' : 'type'),
      file: targetPath,
      line: targetDecl && getLineNumber(targetDecl.getSourceFile(), targetDecl.getStart()),
      resolved: !unresolved && Boolean(symbol) && targetAvailable,
      members,
    });
  }
  return { complete: targets.every((target) => target.resolved), targets };
}
