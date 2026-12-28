import ts from 'typescript';
import { VOLATILE_CONCERN_BUCKETS } from '../../core/taxonomy.mjs';
import {
  countCodeLines,
  getLineNumber,
  memberDeclarationKey,
  hasContractBypass,
  isEmptyNoopBody,
  isMemberPrivate,
  isMemberProtected,
  isThrowingNotImplemented,
  isTypeGuardFunction,
  unwrapTypeName,
} from './ast_utils.mjs';
import { analyzeMethodBody, extractParamSpecs } from './body_analyzer.mjs';
import { publicSurface } from './public_surface.mjs';
import { createSnapshotProject } from './project.mjs';

const PARAM_PROP_MODIFIERS = new Set([
  ts.SyntaxKind.PrivateKeyword,
  ts.SyntaxKind.ProtectedKeyword,
  ts.SyntaxKind.PublicKeyword,
  ts.SyntaxKind.ReadonlyKeyword,
]);

function mergeFieldMemberReads(targetMap, readsObj) {
  for (const [field, members] of Object.entries(readsObj ?? {})) {
    if (!targetMap.has(field)) targetMap.set(field, new Set());
    const set = targetMap.get(field);
    for (const m of members) set.add(m);
  }
}

function recordFieldConsumer(state, name, bodyInfo) {
  mergeFieldMemberReads(state.fieldMemberReads, bodyInfo.thisFieldMemberReads);
  for (const [field, accesses] of Object.entries(bodyInfo.thisFieldMemberAccesses ?? {})) {
    if (!state.fieldConsumers.has(field)) state.fieldConsumers.set(field, []);
    state.fieldConsumers.get(field).push({ name, accesses });
  }
}

function recordConstructorFieldAssignments(bodyNode, paramSpecs, fieldTypes, sourceFile) {
  const paramTypeByName = new Map(paramSpecs.filter((p) => p.typeName).map((p) => [p.name, p.typeName]));
  if (paramTypeByName.size === 0 || !bodyNode) return;
  function visit(node) {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
      ts.isIdentifier(node.right)
    ) {
      const assignedType = paramTypeByName.get(node.right.text);
      if (assignedType) {
        const fieldName = node.left.name.getText(sourceFile);
        if (!fieldTypes.has(fieldName)) fieldTypes.set(fieldName, assignedType);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(bodyNode);
}

function extractHeritage(classNode, sourceFile) {
  let extendsName = null;
  const implementsNames = [];

  for (const clause of classNode.heritageClauses ?? []) {
    if (clause.token === ts.SyntaxKind.ExtendsKeyword && clause.types[0]) {
      extendsName = clause.types[0].expression.getText(sourceFile);
    } else if (clause.token === ts.SyntaxKind.ImplementsKeyword) {
      for (const typeNode of clause.types) {
        implementsNames.push(typeNode.expression.getText(sourceFile));
      }
    }
  }

  return { extendsName, implementsNames };
}

function buildFunctionEntry({
  name,
  member,
  bodyInfo,
  paramSpecs,
  isPrivate,
  isProtected,
  classIsExported,
  isConstructor,
  isTypeGuard,
  sourceFile,
}) {
  return {
    name,
    line: getLineNumber(sourceFile, member.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, member.getEnd()),
    codeLines: bodyInfo.codeLines,
    complexity: bodyInfo.complexity,
    isExported: classIsExported && !isPrivate && !isProtected && !isConstructor,
    isPrivate,
    isMethod: true,
    isConstructor,
    isTypeGuard,
    branchFlags: bodyInfo.branchFlags,
    booleanParamCount: paramSpecs.filter((p) => p.isBoolean).length,
    positionalParamCount: paramSpecs.filter((p) => !p.isDestructured).length,
    params: paramSpecs.map((spec, idx) => ({
      ...spec,
      memberReads: bodyInfo.paramSummaries[idx]?.memberReads ?? [],
      memberAccesses: bodyInfo.paramSummaries[idx]?.memberAccesses ?? [],
      isForwarded: bodyInfo.paramSummaries[idx]?.isForwarded ?? false,
    })),
    instanceofChecks: bodyInfo.instanceofChecks,
    capabilitySniffs: bodyInfo.capabilitySniffs,
    importedUsed: bodyInfo.importedUsed,
    calledIdentifiers: bodyInfo.calledIdentifiers,
    instantiations: [],
  };
}

function recordClassMethod({ member, name, bodyNode, parameters, fnNodeForGuard, isAbstractMethod, state, ctx }) {
  const { sourceFile, sourceText, allComments, importedBindingSet, importByBinding, functions, switches, ambientCouplings } = ctx;
  const { className, classIsExported, methods, classInstantiations, classImportsUsed } = state;
  if (bodyNode) ctx.executionOwners?.set(fnNodeForGuard, `${className}.${name}`);

  const isStatic = Boolean(member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword));
  const isPrivate = isMemberPrivate(member, sourceFile);
  const isProtected = isMemberProtected(member);
  const hasOverrideKeyword = Boolean(member.modifiers?.some((m) => m.kind === ts.SyntaxKind.OverrideKeyword));
  const paramSpecs = extractParamSpecs(parameters, sourceFile);
  const bodyInfo = analyzeMethodBody(bodyNode, sourceFile, paramSpecs, importedBindingSet, importByBinding);

  for (const impId of bodyInfo.importedUsed) classImportsUsed.add(impId);
  for (const inst of bodyInfo.instantiations) classInstantiations.push({ ...inst, inMethod: name });
  for (const sw of bodyInfo.switches) switches.push({ ...sw, inFunction: `${className}.${name}` });
  for (const amb of bodyInfo.ambientCouplings) ambientCouplings.push({ ...amb, owner: `${className}.${name}` });
  recordFieldConsumer(state, name, bodyInfo);

  methods.push({
    name,
    line: getLineNumber(sourceFile, member.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, member.getEnd()),
    codeLines: bodyInfo.codeLines,
    complexity: bodyInfo.complexity,
    isStatic,
    isPrivate,
    isAbstract: isAbstractMethod,
    hasOverrideKeyword,
    paramCount: paramSpecs.length,
    parameterBindings: paramSpecs.map((param) => ({
      name: param.name,
      index: param.index,
      optional: Boolean(param.declaration?.questionToken || param.declaration?.initializer || param.declaration?.dotDotDotToken),
      rest: Boolean(param.declaration?.dotDotDotToken),
    })),
    unusedParams: bodyInfo.unusedParams,
    thisFields: bodyInfo.thisFields,
    thisMethodCalls: bodyInfo.thisMethodCalls,
    importedUsed: bodyInfo.importedUsed,
    throwsNotImplemented: isThrowingNotImplemented(bodyNode, ctx.checker),
    isEmptyNoop: !isAbstractMethod && isEmptyNoopBody(bodyNode),
    isDocumentedNoop: ts.getJSDocCommentsAndTags(member).some((doc) =>
      /\b(?:intentional(?:ly)? (?:empty|no[- ]?op)|discard(?:s|ing)? (?:all |every )?(?:events?|messages?|records?|writes?))\b/i.test(doc.getText(sourceFile))),
    contractBypass: hasContractBypass(member, bodyNode, sourceFile, sourceText, allComments),
  });

  functions.push(
    buildFunctionEntry({
      name: `${className}.${name}`,
      member,
      bodyInfo,
      paramSpecs,
      isPrivate,
      isProtected,
      classIsExported,
      isConstructor: false,
      isTypeGuard: isTypeGuardFunction(fnNodeForGuard),
      sourceFile,
    }),
  );
}

function analyzeConstructorMember(member, state, ctx) {
  if (!member.body) return;
  const { sourceFile, importedBindingSet, importByBinding, functions, switches, ambientCouplings } = ctx;
  const { className, classIsExported, fields, classInstantiations, classImportsUsed } = state;
  ctx.executionOwners?.set(member, `${className}.constructor`);

  state.constructorParamCount = member.parameters.length;
  for (const param of member.parameters) {
    if (ts.isIdentifier(param.name) && param.modifiers?.some((m) => PARAM_PROP_MODIFIERS.has(m.kind))) {
      fields.push(param.name.text);
      const tName = unwrapTypeName(param.type, sourceFile);
      if (tName) state.fieldTypes.set(param.name.text, tName);
    }
  }

  const paramSpecs = extractParamSpecs(member.parameters, sourceFile);
  recordConstructorFieldAssignments(member.body, paramSpecs, state.fieldTypes, sourceFile);
  const bodyInfo = analyzeMethodBody(member.body, sourceFile, paramSpecs, importedBindingSet, importByBinding);
  recordFieldConsumer(state, 'constructor', bodyInfo);
  for (const impId of bodyInfo.importedUsed) classImportsUsed.add(impId);
  for (const inst of bodyInfo.instantiations) classInstantiations.push({ ...inst, inMethod: 'constructor' });
  for (const sw of bodyInfo.switches) switches.push({ ...sw, inFunction: `${className}.constructor` });
  for (const amb of bodyInfo.ambientCouplings) ambientCouplings.push({ ...amb, owner: `${className}.constructor` });

  functions.push(
    buildFunctionEntry({
      name: `${className}.constructor`,
      member,
      bodyInfo,
      paramSpecs,
      isPrivate: false,
      isProtected: false,
      classIsExported,
      isConstructor: true,
      isTypeGuard: false,
      sourceFile,
    }),
  );
}

function analyzePropertyMember(member, state, ctx) {
  const { sourceFile, importedBindingSet, importByBinding, ambientCouplings } = ctx;
  const { className, fields, classInstantiations, classImportsUsed } = state;
  const fieldName = member.name.getText(sourceFile);

  if (member.initializer && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))) {
    recordClassMethod({
      member,
      name: fieldName,
      bodyNode: member.initializer.body,
      parameters: member.initializer.parameters,
      fnNodeForGuard: member.initializer,
      isAbstractMethod: false,
      state,
      ctx,
    });
    return;
  }

  fields.push(fieldName);
  const declaredType = unwrapTypeName(member.type, sourceFile);
  if (declaredType) state.fieldTypes.set(fieldName, declaredType);
  if (!member.initializer) return;

  const initInfo = analyzeMethodBody(member.initializer, sourceFile, [], importedBindingSet, importByBinding);
  for (const impId of initInfo.importedUsed) classImportsUsed.add(impId);
  for (const inst of initInfo.instantiations) classInstantiations.push({ ...inst, inMethod: `field:${fieldName}` });
  for (const amb of initInfo.ambientCouplings) ambientCouplings.push({ ...amb, owner: `${className}.${fieldName}` });
}

function analyzeStaticBlockMember(member, state, ctx) {
  if (!member.body) return;
  const { sourceFile, importedBindingSet, importByBinding, switches, ambientCouplings } = ctx;
  const { className, classInstantiations, classImportsUsed } = state;

  const bodyInfo = analyzeMethodBody(member.body, sourceFile, [], importedBindingSet, importByBinding);
  for (const impId of bodyInfo.importedUsed) classImportsUsed.add(impId);
  for (const inst of bodyInfo.instantiations) classInstantiations.push({ ...inst, inMethod: 'static' });
  for (const sw of bodyInfo.switches) switches.push({ ...sw, inFunction: `${className}.static` });
  for (const amb of bodyInfo.ambientCouplings) ambientCouplings.push({ ...amb, owner: `${className}.static` });
}

function buildTypedFieldUsages(fieldTypes, fieldMemberReads, fieldConsumers) {
  const usages = [];
  for (const [field, typeName] of fieldTypes.entries()) {
    const reads = fieldMemberReads.get(field);
    if (reads && reads.size > 0) {
      usages.push({ field, typeName, memberReads: [...reads], consumers: fieldConsumers.get(field) });
    }
  }
  return usages;
}

function recordAbstractClassInterface({ node, className, extendsName, implementsNames, classIsExported, ctx }) {
  const { sourceFile, interfaces } = ctx;
  interfaces.push({
    name: className,
    line: getLineNumber(sourceFile, node.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, node.getEnd()),
    exported: classIsExported,
    extendsNames: [...(extendsName ? [extendsName] : []), ...implementsNames],
    ...publicSurface(node, ctx.checker),
    isOptionsLike: false,
  });
}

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

function extractContractEvidence(node, ctx) {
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

export function analyzeClassNode(node, ctx, fallbackName = '<default>', explicitExported = false) {
  const { sourceFile, sourceText, importByBinding, classes, exportedNames } = ctx;
  const className = node.name ? node.name.text : fallbackName;
  const isAbstract = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
  const hasExportMod = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  const classIsExported = explicitExported || hasExportMod || Boolean(exportedNames?.has(className));
  const { extendsName, implementsNames } = extractHeritage(node, sourceFile);

  const state = {
    className,
    classIsExported,
    fields: [],
    fieldTypes: new Map(),
    fieldMemberReads: new Map(),
    fieldConsumers: new Map(),
    methods: [],
    classInstantiations: [],
    classImportsUsed: new Set(),
    constructorParamCount: 0,
  };

  for (const member of node.members) {
    if (ts.isPropertyDeclaration(member) && member.name) {
      analyzePropertyMember(member, state, ctx);
    } else if (ts.isConstructorDeclaration(member)) {
      analyzeConstructorMember(member, state, ctx);
    } else if (ts.isClassStaticBlockDeclaration(member)) {
      analyzeStaticBlockMember(member, state, ctx);
    } else if (
      (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) &&
      member.name
    ) {
      const isAbstractMethod = Boolean(member.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
      if (!member.body && !isAbstractMethod) continue;
      recordClassMethod({
        member,
        name: member.name.getText(sourceFile),
        bodyNode: member.body,
        parameters: member.parameters,
        fnNodeForGuard: member,
        isAbstractMethod,
        state,
        ctx,
      });
    }
  }

  const usesVolatileImport = [...state.classImportsUsed].some((binding) => {
    const imp = importByBinding.get(binding);
    return Boolean(imp && !imp.isTypeOnly && imp.concernBucket && VOLATILE_CONCERN_BUCKETS.has(imp.concernBucket));
  });

  const classCodeLines = countCodeLines(sourceText.slice(node.getStart(sourceFile), node.getEnd()));
  classes.push({
    name: className,
    line: getLineNumber(sourceFile, node.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, node.getEnd()),
    codeLines: classCodeLines,
    constructorParamCount: state.constructorParamCount,
    isAbstract,
    extendsName,
    implementsNames,
    usesVolatileImport,
    fields: [...new Set(state.fields)],
    typedFieldUsages: buildTypedFieldUsages(state.fieldTypes, state.fieldMemberReads, state.fieldConsumers),
    methods: state.methods,
    instantiations: state.classInstantiations,
    contractEvidence: extractContractEvidence(node, ctx),
  });

  if (isAbstract) {
    recordAbstractClassInterface({ node, className, extendsName, implementsNames, classIsExported, ctx });
  }
}
