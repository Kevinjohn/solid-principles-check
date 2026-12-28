import ts from 'typescript';
import { STANDARD_RUNTIME_ENV_KEYS } from '../../core/taxonomy.mjs';
import {
  countCodeLines,
  getLineNumber,
  isConstructorNameInControlFlow,
  isNestedScopeNode,
  isSwitchExhaustiveNever,
  unwrapParens,
  unwrapTypeName,
} from './ast_utils.mjs';
import { extractCapabilitySniff, extractIfElseChain } from './pattern_detectors.mjs';

const NON_CONTRACT_TYPE_NAMES = new Set([
  'unknown',
  'any',
  'object',
  'Object',
  'Record',
  'Map',
  'Set',
  'Array',
  'ReadonlyArray',
  'Promise',
  'Date',
  'RegExp',
  'Error',
  'URL',
  'Buffer',
  'File',
  'Blob',
  'Response',
  'Request',
  'Headers',
  'Event',
  'EventTarget',
  'Node',
  'Element',
  'HTMLElement',
]);

function isBooleanParam(param) {
  if (param.type && param.type.kind === ts.SyntaxKind.BooleanKeyword) return true;
  if (
    param.initializer &&
    (param.initializer.kind === ts.SyntaxKind.TrueKeyword || param.initializer.kind === ts.SyntaxKind.FalseKeyword)
  ) {
    return true;
  }
  return false;
}

export function extractParamSpecs(parameters, sourceFile) {
  const specs = [];
  for (let idx = 0; idx < (parameters?.length ?? 0); idx += 1) {
    const param = parameters[idx];
    const typeName = unwrapTypeName(param.type, sourceFile);
    const isTypedContract = Boolean(typeName && !NON_CONTRACT_TYPE_NAMES.has(typeName));
    const isBoolean = isBooleanParam(param);

    if (ts.isIdentifier(param.name)) {
      specs.push({
        name: param.name.text,
        typeName,
        isTypedContract,
        isBoolean,
        isDestructured: false,
        destructuredReads: [],
        localBindingNames: [param.name.text],
        isRestDestructured: false,
      });
    } else if (ts.isObjectBindingPattern(param.name)) {
      const destructuredReads = [];
      const localBindingNames = [];
      let isRestDestructured = false;
      for (const el of param.name.elements) {
        if (el.dotDotDotToken) {
          isRestDestructured = true;
          if (ts.isIdentifier(el.name)) localBindingNames.push(el.name.text);
        } else {
          const propName = el.propertyName ? el.propertyName.getText(sourceFile) : el.name.getText(sourceFile);
          destructuredReads.push(propName);
          if (ts.isIdentifier(el.name)) localBindingNames.push(el.name.text);
        }
      }
      specs.push({
        name: `param${idx}`,
        typeName,
        isTypedContract,
        isBoolean: false,
        isDestructured: true,
        destructuredReads,
        localBindingNames,
        isRestDestructured,
      });
    }
  }
  return specs;
}

export function extractInterfaceMembers(members, sourceFile) {
  const methodSet = new Set();
  const optionalMethodSet = new Set();
  const propertySet = new Set();

  for (const member of members ?? []) {
    const name = member.name ? member.name.getText(sourceFile) : '<anonymous>';
    const isOptional = Boolean(member.questionToken);
    if (ts.isMethodSignature(member)) {
      methodSet.add(name);
      if (isOptional) optionalMethodSet.add(name);
    } else if (ts.isPropertySignature(member)) {
      if (member.type && ts.isFunctionTypeNode(member.type)) {
        methodSet.add(name);
        if (isOptional) optionalMethodSet.add(name);
      } else {
        propertySet.add(name);
      }
    }
  }
  return {
    methods: [...methodSet],
    optionalMethods: [...optionalMethodSet],
    properties: [...propertySet],
  };
}

function isComplexityNode(node) {
  if (
    ts.isIfStatement(node) ||
    ts.isConditionalExpression(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isCaseClause(node) ||
    ts.isCatchClause(node)
  ) {
    return true;
  }
  return (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  );
}

function collectParamNames(parameters, targetSet) {
  for (const p of parameters ?? []) {
    if (ts.isIdentifier(p.name)) {
      targetSet.add(p.name.text);
    } else if (ts.isObjectBindingPattern(p.name)) {
      for (const el of p.name.elements) {
        if (ts.isIdentifier(el.name)) targetSet.add(el.name.text);
      }
    }
  }
}

function recordThisAccess(node, sourceFile, state) {
  if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword) {
    const memberText = node.name.getText(sourceFile);
    const isDirectCall = ts.isCallExpression(node.parent) && node.parent.expression === node;
    if (isDirectCall) {
      state.thisMethodCalls.add(memberText);
    } else {
      state.thisFields.add(memberText);
      if (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) {
        if (!state.thisFieldMemberReads.has(memberText)) state.thisFieldMemberReads.set(memberText, new Set());
        state.thisFieldMemberReads.get(memberText).add(node.parent.name.getText(sourceFile));
      }
    }
    return;
  }

  if (
    node.kind === ts.SyntaxKind.ThisKeyword &&
    ts.isCallExpression(node.parent) &&
    node.parent.arguments?.includes(node)
  ) {
    state.thisFields.add('__self_ref__');
    return;
  }

  if (
    ts.isElementAccessExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ThisKeyword &&
    node.argumentExpression
  ) {
    const computedName = `[${node.argumentExpression.getText(sourceFile)}]`;
    const isDirectCall = ts.isCallExpression(node.parent) && node.parent.expression === node;
    if (isDirectCall) state.thisMethodCalls.add(computedName);
    else state.thisFields.add(computedName);
  }
}

function isProcessEnvFallback(node) {
  let prev = node;
  let curr = node.parent;
  while (curr) {
    if (ts.isParameter(curr) && curr.initializer === prev) {
      return true;
    }
    if (
      ts.isBinaryExpression(curr) &&
      (curr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        curr.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
      curr.right === prev
    ) {
      return true;
    }
    if (ts.isStatement(curr) || ts.isBlock(curr) || isNestedScopeNode(curr)) {
      break;
    }
    prev = curr;
    curr = curr.parent;
  }
  return false;
}

function recordAmbientAndInstantiations(node, sourceFile, state, shadowed) {
  if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'env' &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process' &&
    !shadowed.has('process') &&
    !isProcessEnvFallback(node)
  ) {
    const envKey = node.parent && ts.isPropertyAccessExpression(node.parent) ? node.parent.name.text : null;
    if (!envKey || !STANDARD_RUNTIME_ENV_KEYS.has(envKey)) {
      state.ambientCouplings.push({
        kind: 'process.env',
        detail: envKey ? `process.env.${envKey}` : 'process.env',
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      });
    }
  }

  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'fetch' &&
    !state.paramBindingNames.has('fetch') &&
    !shadowed.has('fetch')
  ) {
    state.ambientCouplings.push({
      kind: 'global-fetch',
      detail: 'fetch(...)',
      line: getLineNumber(sourceFile, node.getStart(sourceFile)),
    });
  }

  if (ts.isNewExpression(node)) {
    const exprText = node.expression.getText(sourceFile);
    const rootId = exprText.split('.')[0];
    const isInjected = state.paramBindingNames.has(rootId) || shadowed.has(rootId);
    const rawImp = state.importByBinding.get(rootId) ?? null;
    const imp = !isInjected && rawImp && !rawImp.isTypeOnly ? rawImp : null;
    if (!isInjected) {
      const callee = unwrapParens(node.expression);
      const resolvedSymbolName = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : (imp?.bindingAliases?.[rootId] ?? rootId);
      state.instantiations.push({
        targetName: exprText,
        rootIdentifier: rootId,
        resolvedSymbolName,
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        specifier: imp?.specifier ?? null,
        resolvedTargetPath: imp?.resolvedPath ?? null,
        concernBucket: imp?.concernBucket ?? null,
      });
    }
  }
}

function recordDispatchAndSniffs(node, sourceFile, state, inCatchClause) {
  if (ts.isIfStatement(node)) {
    const chain = extractIfElseChain(node, sourceFile);
    if (chain) state.switches.push(chain);
  }

  if (ts.isSwitchStatement(node)) {
    const caseClauses = node.caseBlock.clauses.filter((c) => ts.isCaseClause(c));
    const matchedLiterals = [];
    for (const c of caseClauses) {
      const expr = unwrapParens(c.expression);
      if (ts.isStringLiteralLike(expr)) matchedLiterals.push(expr.text);
    }
    const executableBranches = caseClauses.filter((c) => c.statements.length > 0).length;
    state.switches.push({
      kind: 'switch',
      discriminant: node.expression.getText(sourceFile),
      branchCount: executableBranches > 0 ? executableBranches : caseClauses.length,
      matchedLiterals,
      isExhaustiveNeverDefault: isSwitchExhaustiveNever(node, sourceFile),
      line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      endLine: getLineNumber(sourceFile, node.getEnd()),
    });
  }

  if (inCatchClause) return;

  const sniff = extractCapabilitySniff(node, sourceFile, state.typedParamMap);
  if (sniff) state.capabilitySniffs.push(sniff);

  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) {
    state.instanceofChecks.push({
      kind: 'instanceof',
      targetName: node.left.getText(sourceFile),
      checkedType: node.right.getText(sourceFile),
      inControlFlow: true,
      line: getLineNumber(sourceFile, node.getStart(sourceFile)),
    });
  }

  if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'name' &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'constructor'
  ) {
    state.instanceofChecks.push({
      kind: 'constructor.name',
      targetName: node.expression.expression.getText(sourceFile),
      checkedType: 'constructor.name',
      inControlFlow: isConstructorNameInControlFlow(node),
      line: getLineNumber(sourceFile, node.getStart(sourceFile)),
    });
  }
}

function recordParamAndImportUsage(node, sourceFile, state, shadowed) {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    state.calledIdentifiers.add(node.expression.text);
  }

  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const target = node.expression.text;
    if (!shadowed.has(target) && state.paramMemberReads.has(target)) {
      state.paramMemberReads.get(target).add(node.name.text);
      state.paramUsageCount.set(target, (state.paramUsageCount.get(target) ?? 0) + 1);
    }
  }

  if (
    ts.isVariableDeclaration(node) &&
    ts.isObjectBindingPattern(node.name) &&
    node.initializer &&
    ts.isIdentifier(node.initializer) &&
    !shadowed.has(node.initializer.text) &&
    state.paramMemberReads.has(node.initializer.text)
  ) {
    const target = node.initializer.text;
    for (const el of node.name.elements) {
      if (el.dotDotDotToken) {
        state.paramForwarded.add(target);
      } else {
        const propName = el.propertyName ? el.propertyName.getText(sourceFile) : el.name.getText(sourceFile);
        state.paramMemberReads.get(target).add(propName);
      }
    }
    state.paramUsageCount.set(target, (state.paramUsageCount.get(target) ?? 0) + 1);
  }

  if (ts.isIdentifier(node) && !shadowed.has(node.text) && state.paramUsageCount.has(node.text)) {
    const parent = node.parent;
    const isPropAccessTarget = ts.isPropertyAccessExpression(parent) && parent.expression === node;
    const isDeclName = ts.isParameter(parent) && parent.name === node;
    if (!isDeclName) {
      state.paramUsageCount.set(node.text, (state.paramUsageCount.get(node.text) ?? 0) + 1);
      if (
        !isPropAccessTarget &&
        (ts.isCallExpression(parent) ||
          ts.isNewExpression(parent) ||
          ts.isReturnStatement(parent) ||
          ts.isSpreadAssignment(parent) ||
          ts.isSpreadElement(parent))
      ) {
        state.paramForwarded.add(node.text);
      }
    }
  }

  if (ts.isIdentifier(node) && !shadowed.has(node.text) && state.importedBindingSet.has(node.text)) {
    const parent = node.parent;
    const isPropName = ts.isPropertyAccessExpression(parent) && parent.name === node;
    if (!isPropName) {
      state.importedUsed.add(node.text);
    }
  }
}

export function analyzeMethodBody(bodyNode, sourceFile, paramSpecs, importedBindingSet, importByBinding) {
  const paramNames = paramSpecs.map((p) => p.name);
  const paramBindingNames = new Set(paramNames);
  for (const spec of paramSpecs) {
    for (const localName of spec.localBindingNames ?? []) {
      paramBindingNames.add(localName);
    }
  }

  const state = {
    thisFields: new Set(),
    thisMethodCalls: new Set(),
    thisFieldMemberReads: new Map(),
    importedUsed: new Set(),
    calledIdentifiers: new Set(),
    paramUsageCount: new Map(paramNames.map((name) => [name, 0])),
    paramMemberReads: new Map(paramSpecs.map((p) => [p.name, new Set(p.destructuredReads ?? [])])),
    paramForwarded: new Set(paramSpecs.filter((p) => p.isRestDestructured).map((p) => p.name)),
    typedParamMap: new Map(paramSpecs.map((p) => [p.name, p])),
    paramBindingNames,
    importedBindingSet,
    importByBinding,
    instanceofChecks: [],
    capabilitySniffs: [],
    instantiations: [],
    switches: [],
    ambientCouplings: [],
    complexity: 1,
  };

  if (!bodyNode) {
    return {
      codeLines: 0,
      complexity: 1,
      thisFields: [],
      thisMethodCalls: [],
      thisFieldMemberReads: {},
      importedUsed: [],
      calledIdentifiers: [],
      unusedParams: [],
      paramSummaries: [],
      instanceofChecks: [],
      capabilitySniffs: [],
      instantiations: [],
      switches: [],
      ambientCouplings: [],
    };
  }

  const bodyCodeLines = countCodeLines(bodyNode.getText(sourceFile));

  function visit(node, inCatchClause, inheritThis, shadowed, countBranching) {
    if (node !== bodyNode && isNestedScopeNode(node)) {
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        return;
      }
      const nextShadowed = new Set(shadowed);
      collectParamNames(node.parameters, nextShadowed);
      const nextInheritThis = inheritThis && ts.isArrowFunction(node);
      // Never fold branching from nested functions/callbacks into the outer function's complexity.
      ts.forEachChild(node, (child) => visit(child, inCatchClause, nextInheritThis, nextShadowed, false));
      return;
    }

    if (countBranching && isComplexityNode(node)) {
      state.complexity += 1;
    }

    if (ts.isCatchClause(node)) {
      ts.forEachChild(node, (child) => visit(child, true, inheritThis, shadowed, countBranching));
      return;
    }

    if (inheritThis) {
      recordThisAccess(node, sourceFile, state);
    }
    recordAmbientAndInstantiations(node, sourceFile, state, shadowed);
    recordDispatchAndSniffs(node, sourceFile, state, inCatchClause);
    recordParamAndImportUsage(node, sourceFile, state, shadowed);

    ts.forEachChild(node, (child) => visit(child, inCatchClause, inheritThis, shadowed, countBranching));
  }

  visit(bodyNode, false, true, new Set(), true);

  const unusedParams = paramSpecs
    .filter((p) => !p.isDestructured && !p.name.startsWith('_') && (state.paramUsageCount.get(p.name) ?? 0) === 0)
    .map((p) => p.name);

  const paramSummaries = paramSpecs.map((p) => ({
    name: p.name,
    memberReads: [...(state.paramMemberReads.get(p.name) ?? [])],
    isForwarded: state.paramForwarded.has(p.name),
  }));

  const serializedFieldReads = {};
  for (const [field, reads] of state.thisFieldMemberReads.entries()) {
    serializedFieldReads[field] = [...reads];
  }

  return {
    codeLines: bodyCodeLines,
    complexity: state.complexity,
    thisFields: [...state.thisFields],
    thisMethodCalls: [...state.thisMethodCalls],
    thisFieldMemberReads: serializedFieldReads,
    importedUsed: [...state.importedUsed],
    calledIdentifiers: [...state.calledIdentifiers],
    unusedParams,
    paramSummaries,
    instanceofChecks: state.instanceofChecks,
    capabilitySniffs: state.capabilitySniffs,
    instantiations: state.instantiations,
    switches: state.switches,
    ambientCouplings: state.ambientCouplings,
  };
}
