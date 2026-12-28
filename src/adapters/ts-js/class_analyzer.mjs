import ts from 'typescript';
import { VOLATILE_CONCERN_BUCKETS } from '../../core/taxonomy.mjs';
import {
  countCodeLines,
  getLineNumber,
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
import { extractContractEvidence } from './contract_evidence.mjs';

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
    booleanParamCount: paramSpecs.reduce((count, p) => count + Number(p.isBoolean) + (p.booleanBindingSpecs?.length ?? 0), 0),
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
