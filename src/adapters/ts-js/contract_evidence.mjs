import ts from 'typescript';
import { getLineNumber, memberDeclarationKey } from './ast_utils.mjs';
import { createSnapshotProject } from './project.mjs';

function getConcreteBaseBehavior(declaration, file, sourceFile) {
  if (!declaration?.body) return null;
  const effectCalls = new Set();
  const writes = new Set();
  const visit = (node) => {
    if (node !== declaration.body && ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      let receiver = node.expression.expression;
      while (ts.isPropertyAccessExpression(receiver)) receiver = receiver.expression;
      const methodName = node.expression.name.text;
      const isConsoleOutput = ts.isIdentifier(receiver) && receiver.text === 'console' && /^(?:log|info|warn|error)$/u.test(methodName);
      if ((receiver.kind === ts.SyntaxKind.ThisKeyword && /^(?:write|save|persist|send|emit|notify|update|delete|create|commit|publish|record|mutate|release|acquire|log|post|put|flush|close|remove|insert|append)$/iu.test(methodName)) || isConsoleOutput) {
        effectCalls.add(node.expression.getText(sourceFile));
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const target = node.left;
      if (ts.isPropertyAccessExpression(target) && target.expression.kind === ts.SyntaxKind.ThisKeyword) {
        writes.add(target.getText(sourceFile));
      }
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) {
      const target = ts.isPrefixUnaryExpression(node) ? node.operand : node.operand;
      if (ts.isPropertyAccessExpression(target) && target.expression.kind === ts.SyntaxKind.ThisKeyword) {
        writes.add(target.getText(sourceFile));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(declaration.body);
  const evidence = [
    ...[...effectCalls].map((call) => `calls ${call}`),
    ...[...writes].map((field) => `writes ${field}`),
  ];
  return {
    file,
    line: getLineNumber(sourceFile, declaration.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, declaration.getEnd()),
    concrete: true,
    effectCalls: [...effectCalls],
    writes: [...writes],
    evidence,
  };
}

function contractSignature(checker, member, declaration) {
  let typeText = '';
  let memberType;
  try {
    memberType = checker.getTypeOfSymbolAtLocation(member, declaration);
    typeText = checker.typeToString(memberType, declaration, ts.TypeFormatFlags.NoTruncation);
  } catch {
    typeText = '';
  }
  const parameters = (memberType ? checker.getSignaturesOfType(memberType, ts.SignatureKind.Call) : []).map((signature) =>
    signature.getParameters().map((parameter, index) => {
      const parameterDeclaration = parameter.valueDeclaration ?? parameter.declarations?.[0];
      let parameterType = '';
      try {
        if (parameterDeclaration) {
          parameterType = checker.typeToString(
            checker.getTypeOfSymbolAtLocation(parameter, parameterDeclaration),
            parameterDeclaration,
            ts.TypeFormatFlags.NoTruncation,
          );
        }
      } catch {
        parameterType = '';
      }
      return {
        name: parameter.getName(),
        index,
        optional: Boolean(parameter.flags & ts.SymbolFlags.Optional),
        rest: Boolean(parameterDeclaration?.dotDotDotToken),
        typeText: parameterType,
      };
    }),
  );
  return { typeText, parameters };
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
  const getSuppressedContractDiagnostic = (memberNode) => {
    if (diagnosticCache.has(memberNode)) return diagnosticCache.get(memberNode);
    const projectContext = ctx.projectContext;
    const result = { code: null, start: null, length: null };
    if (!projectContext?.sources || !memberNode?.name || !memberNode.body) {
      diagnosticCache.set(memberNode, result);
      return result;
    }
    const nameStart = memberNode.name.getStart(ctx.sourceFile);
    const directive = ctx.allComments.find((comment) =>
      comment.pos >= memberNode.getFullStart() && comment.end <= nameStart && /^\s*\/\/\s*@ts-(?:expect-error|ignore)\b/u.test(comment.text),
    );
    if (!directive) {
      diagnosticCache.set(memberNode, result);
      return result;
    }
    const sourcePath = snapshotPathFor(ctx.sourceFile);
    const originalText = projectContext.sources.get(sourcePath);
    if (typeof originalText !== 'string' || originalText.slice(directive.pos, directive.end) !== directive.text) {
      diagnosticCache.set(memberNode, result);
      return result;
    }
    const masked = directive.text.replace(/[^\r\n]/g, ' ');
    const sources = new Map(projectContext.sources);
    sources.set(sourcePath, `${originalText.slice(0, directive.pos)}${masked}${originalText.slice(directive.end)}`);
    try {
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
          original.start === diagnostic.start && original.length === diagnostic.length,
        );
        if (alreadyPresent) continue;
        result.code = diagnostic.code;
        result.start = diagnostic.start;
        result.length = diagnostic.length ?? null;
        break;
      }
    } catch {
      // Failed isolated replay cannot confirm a contract diagnostic.
    }
    diagnosticCache.set(memberNode, result);
    return result;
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
  const instance = heritage.length ? checker.getTypeAtLocation(node) : null;
  const targets = [];
  for (const typeNode of heritage) {
    let type;
    try {
      type = checker.getTypeAtLocation(typeNode);
    } catch {
      targets.push({ name: typeNode.getText(ctx.sourceFile), resolved: false, members: [] });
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
        const { typeText, parameters } = contractSignature(checker, member, declaration);
        const tags = member.getJsDocTags?.() ?? [];
        const explicitText = tags
          .filter((tag) => tag.name === 'remarks' || tag.name === 'throws')
          .map((tag) => typeof tag.text === 'string' ? tag.text : (tag.text ?? []).map((part) => part.text).join(''))
          .join(' ')
          .trim();
        const positiveEffectText = explicitText.replace(/\b(?:must|should|is required to|are required to)\s+(?:not|never)\s+/giu, '');
        const effect = /\b(?:must|should|required|requires)\b[\s\S]*\b(?:write|save|persist|send|emit|notify|update|delete|create|return|throw|reject|close|flush|commit|publish|record|mutate|release|acquire)\b/iu.test(positiveEffectText)
          ? explicitText
          : null;
        const ownDeclaration = node.members.find((candidate) => candidate.name?.getText(ctx.sourceFile) === member.getName());
        const diagnostic = ownDeclaration ? getSuppressedContractDiagnostic(ownDeclaration) : { code: null, start: null, length: null };
        const incompatible = diagnostic.code === 2416;
        const baseBehavior = getConcreteBaseBehavior(declaration, relativePath, source);
        members.push({
          name: member.getName(),
          contractKey: memberDeclarationKey(declaration),
          declaredOnInstance: Boolean(instance.getProperty(member.getName())),
          optional: Boolean(member.flags & ts.SymbolFlags.Optional),
          file: relativePath,
          line: getLineNumber(source, declaration.getStart(source)),
          typeText,
          parameters,
          effect,
          baseBehavior,
          incompatible,
          diagnosticCode: diagnostic.code,
          diagnosticStart: diagnostic.start,
          diagnosticLength: diagnostic.length,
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
