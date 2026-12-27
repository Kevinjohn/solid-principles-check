import ts from 'typescript';
import { VOLATILE_CONCERN_BUCKETS } from '../../core/taxonomy.mjs';
import {
  countCodeLines,
  getLineNumber,
  hasContractBypass,
  isEmptyNoopBody,
  isMemberPrivate,
  isThrowingNotImplemented,
  isTypeGuardFunction,
} from './ast_utils.mjs';
import { analyzeMethodBody, extractParamSpecs } from './body_analyzer.mjs';

function extractHeritage(classNode, sourceFile) {
  let extendsName = null;
  const implementsNames = [];

  for (const clause of classNode.heritageClauses ?? []) {
    if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
      const first = clause.types[0];
      if (first) extendsName = first.expression.getText(sourceFile);
    } else if (clause.token === ts.SyntaxKind.ImplementsKeyword) {
      for (const typeNode of clause.types) {
        implementsNames.push(typeNode.expression.getText(sourceFile));
      }
    }
  }

  return { extendsName, implementsNames };
}

export function analyzeClassNode(node, ctx, fallbackName = '<default>') {
  const {
    sourceFile,
    sourceText,
    allComments,
    importedBindingSet,
    importByBinding,
    classes,
    interfaces,
    functions,
    switches,
    ambientCouplings,
  } = ctx;
  const className = node.name ? node.name.text : fallbackName;
  const isAbstract = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
  const { extendsName, implementsNames } = extractHeritage(node, sourceFile);
  const fields = [];
  const methods = [];
  const classInstantiations = [];
  const classImportsUsed = new Set();
  let constructorParamCount = 0;

  const classText = sourceText.slice(node.getStart(sourceFile), node.getEnd());
  const classCodeLines = countCodeLines(classText);

  function recordMethod({ member, name, bodyNode, parameters, fnNodeForGuard, isAbstractMethod = false }) {
    const isStatic = Boolean(member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword));
    const isPrivate = isMemberPrivate(member, sourceFile);
    const hasOverrideKeyword = Boolean(member.modifiers?.some((m) => m.kind === ts.SyntaxKind.OverrideKeyword));
    const paramSpecs = extractParamSpecs(parameters, sourceFile);
    const bodyInfo = analyzeMethodBody(bodyNode, sourceFile, paramSpecs, importedBindingSet, importByBinding);

    for (const impId of bodyInfo.importedUsed) classImportsUsed.add(impId);
    for (const inst of bodyInfo.instantiations) classInstantiations.push({ ...inst, inMethod: name });
    for (const sw of bodyInfo.switches) switches.push({ ...sw, inFunction: `${className}.${name}` });
    for (const amb of bodyInfo.ambientCouplings) ambientCouplings.push({ ...amb, owner: `${className}.${name}` });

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
      unusedParams: bodyInfo.unusedParams,
      thisFields: bodyInfo.thisFields,
      thisMethodCalls: bodyInfo.thisMethodCalls,
      importedUsed: bodyInfo.importedUsed,
      throwsNotImplemented: isThrowingNotImplemented(bodyNode),
      isEmptyNoop: !isAbstractMethod && isEmptyNoopBody(bodyNode),
      contractBypass: hasContractBypass(member, bodyNode, sourceFile, sourceText, allComments),
    });

    functions.push({
      name: `${className}.${name}`,
      line: getLineNumber(sourceFile, member.getStart(sourceFile)),
      endLine: getLineNumber(sourceFile, member.getEnd()),
      codeLines: bodyInfo.codeLines,
      complexity: bodyInfo.complexity,
      isExported: !isPrivate,
      isPrivate,
      isMethod: true,
      isConstructor: false,
      isTypeGuard: isTypeGuardFunction(fnNodeForGuard),
      booleanParamCount: paramSpecs.filter((p) => p.isBoolean).length,
      positionalParamCount: paramSpecs.filter((p) => !p.isDestructured).length,
      params: paramSpecs.map((spec, idx) => ({
        ...spec,
        memberReads: bodyInfo.paramSummaries[idx]?.memberReads ?? [],
        isForwarded: bodyInfo.paramSummaries[idx]?.isForwarded ?? false,
      })),
      instanceofChecks: bodyInfo.instanceofChecks,
      capabilitySniffs: bodyInfo.capabilitySniffs,
      importedUsed: bodyInfo.importedUsed,
      calledIdentifiers: bodyInfo.calledIdentifiers,
      instantiations: [],
    });
  }

  for (const member of node.members) {
    if (ts.isPropertyDeclaration(member) && member.name) {
      const fieldName = member.name.getText(sourceFile);
      if (
        member.initializer &&
        (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
      ) {
        recordMethod({
          member,
          name: fieldName,
          bodyNode: member.initializer.body,
          parameters: member.initializer.parameters,
          fnNodeForGuard: member.initializer,
        });
        continue;
      }

      fields.push(fieldName);
      if (member.initializer) {
        const initInfo = analyzeMethodBody(member.initializer, sourceFile, [], importedBindingSet, importByBinding);
        for (const impId of initInfo.importedUsed) classImportsUsed.add(impId);
        for (const inst of initInfo.instantiations) {
          classInstantiations.push({ ...inst, inMethod: `field:${fieldName}` });
        }
        for (const amb of initInfo.ambientCouplings) {
          ambientCouplings.push({ ...amb, owner: `${className}.${fieldName}` });
        }
      }
      continue;
    }

    if (ts.isConstructorDeclaration(member)) {
      if (!member.body) continue;
      constructorParamCount = member.parameters.length;
      for (const param of member.parameters) {
        if (
          ts.isIdentifier(param.name) &&
          param.modifiers?.some((m) =>
            [
              ts.SyntaxKind.PrivateKeyword,
              ts.SyntaxKind.ProtectedKeyword,
              ts.SyntaxKind.PublicKeyword,
              ts.SyntaxKind.ReadonlyKeyword,
            ].includes(m.kind),
          )
        ) {
          fields.push(param.name.text);
        }
      }
      const paramSpecs = extractParamSpecs(member.parameters, sourceFile);
      const bodyInfo = analyzeMethodBody(member.body, sourceFile, paramSpecs, importedBindingSet, importByBinding);
      for (const impId of bodyInfo.importedUsed) classImportsUsed.add(impId);
      for (const inst of bodyInfo.instantiations) classInstantiations.push({ ...inst, inMethod: 'constructor' });
      for (const sw of bodyInfo.switches) switches.push({ ...sw, inFunction: `${className}.constructor` });
      for (const amb of bodyInfo.ambientCouplings) ambientCouplings.push({ ...amb, owner: `${className}.constructor` });

      functions.push({
        name: `${className}.constructor`,
        line: getLineNumber(sourceFile, member.getStart(sourceFile)),
        endLine: getLineNumber(sourceFile, member.getEnd()),
        codeLines: bodyInfo.codeLines,
        complexity: bodyInfo.complexity,
        isExported: false,
        isPrivate: false,
        isMethod: true,
        isConstructor: true,
        isTypeGuard: false,
        booleanParamCount: paramSpecs.filter((p) => p.isBoolean).length,
        positionalParamCount: paramSpecs.filter((p) => !p.isDestructured).length,
        params: paramSpecs.map((spec, idx) => ({
          ...spec,
          memberReads: bodyInfo.paramSummaries[idx]?.memberReads ?? [],
          isForwarded: bodyInfo.paramSummaries[idx]?.isForwarded ?? false,
        })),
        instanceofChecks: bodyInfo.instanceofChecks,
        capabilitySniffs: bodyInfo.capabilitySniffs,
        importedUsed: bodyInfo.importedUsed,
        calledIdentifiers: bodyInfo.calledIdentifiers,
        instantiations: [],
      });
      continue;
    }

    if (
      (ts.isMethodDeclaration(member) ||
        ts.isGetAccessorDeclaration(member) ||
        ts.isSetAccessorDeclaration(member)) &&
      member.name
    ) {
      const isAbstractMethod = Boolean(member.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
      if (!member.body && !isAbstractMethod) continue;

      recordMethod({
        member,
        name: member.name.getText(sourceFile),
        bodyNode: member.body,
        parameters: member.parameters,
        fnNodeForGuard: member,
        isAbstractMethod,
      });
    }
  }

  const usesVolatileImport = [...classImportsUsed].some((binding) => {
    const imp = importByBinding.get(binding);
    return Boolean(imp && !imp.isTypeOnly && imp.concernBucket && VOLATILE_CONCERN_BUCKETS.has(imp.concernBucket));
  });

  classes.push({
    name: className,
    line: getLineNumber(sourceFile, node.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, node.getEnd()),
    codeLines: classCodeLines,
    constructorParamCount,
    isAbstract,
    extendsName,
    implementsNames,
    usesVolatileImport,
    fields: [...new Set(fields)],
    methods,
    instantiations: classInstantiations,
  });

  if (isAbstract) {
    const exported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    const contractMethods = [...new Set(methods.filter((m) => !m.isPrivate && !m.isStatic).map((m) => m.name))];
    const contractProps = fields.filter((f) => !f.startsWith('#'));
    interfaces.push({
      name: className,
      line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      endLine: getLineNumber(sourceFile, node.getEnd()),
      exported,
      methods: contractMethods,
      optionalMethods: [],
      properties: contractProps,
      memberCount: contractMethods.length + contractProps.length,
      isDataOnly: contractMethods.length === 0,
      isOptionsLike: false,
    });
  }
}
