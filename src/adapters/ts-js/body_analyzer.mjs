import ts from 'typescript';
import { STANDARD_RUNTIME_ENV_KEYS } from '../../core/taxonomy.mjs';
import {
  getLineNumber,
  memberDeclarationKey,
  isConstructorNameInControlFlow,
  isNestedScopeNode,
  isSwitchExhaustiveNever,
  unwrapParens,
  unwrapTypeName,
} from './ast_utils.mjs';
import { branchShape, localReturnedObjects } from './dispatch_shape.mjs';
import { extractCapabilitySniff, extractIfElseChain } from './pattern_detectors.mjs';

const checkers = new WeakMap();

export function registerBodyChecker(sourceFile, checker) {
  checkers.set(sourceFile, checker);
}

function hasLocalBinding(identifier, state) {
  const symbol = state.checker?.getSymbolAtLocation(identifier);
  return Boolean(symbol?.declarations?.some((declaration) => declaration.getSourceFile() === state.sourceFile));
}

function sameBinding(identifier, declaration, state) {
  if (!state.checker) return true;
  const symbol = ts.isShorthandPropertyAssignment(identifier.parent) && identifier.parent.name === identifier
    ? state.checker.getShorthandAssignmentValueSymbol(identifier.parent)
    : state.checker.getSymbolAtLocation(identifier);
  return symbol?.declarations?.includes(declaration);
}

function controllingBranch(node) {
  let child = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (
      ts.isIfStatement(parent) || ts.isConditionalExpression(parent) ||
      ts.isWhileStatement(parent) || ts.isDoStatement(parent) || ts.isForStatement(parent) ||
      ts.isSwitchStatement(parent)
    ) return (parent.condition ?? parent.expression) === child ? parent : null;
    if (!ts.isExpression(parent)) return null;
  }
  return null;
}

function isBranchCondition(node) {
  return Boolean(controllingBranch(node));
}

function operationSignature(node) {
  const operations = [];
  function visit(child) {
    if (isNestedScopeNode(child)) return;
    if (ts.isCallExpression(child) || ts.isNewExpression(child) || ts.isThrowStatement(child) ||
      (ts.isBinaryExpression(child) && child.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        child.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
      (ts.isReturnStatement(child) && child.expression &&
        ![ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(child.expression.kind))) {
      operations.push(child.getText());
      return;
    }
    ts.forEachChild(child, visit);
  }
  visit(node);
  return operations.join(' | ');
}

function branchOperations(node) {
  const branch = controllingBranch(node);
  if (!branch) return [];
  let arms = [];
  if (ts.isIfStatement(branch)) arms = [branch.thenStatement, branch.elseStatement];
  if (ts.isConditionalExpression(branch)) arms = [branch.whenTrue, branch.whenFalse];
  if (ts.isSwitchStatement(branch)) arms = [...branch.caseBlock.clauses];
  return [...new Set(arms.filter(Boolean).map(operationSignature).filter(Boolean))];
}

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
  const booleanType = (type) => type.kind === ts.SyntaxKind.BooleanKeyword ||
    (ts.isLiteralTypeNode(type) && [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(type.literal.kind));
  if (param.type && (booleanType(param.type) || (ts.isUnionTypeNode(param.type) &&
    param.type.types.some(booleanType) &&
    param.type.types.every((part) => booleanType(part) || part.kind === ts.SyntaxKind.UndefinedKeyword ||
      (ts.isLiteralTypeNode(part) && part.literal.kind === ts.SyntaxKind.NullKeyword))))) return true;
  if (
    param.initializer &&
    (param.initializer.kind === ts.SyntaxKind.TrueKeyword || param.initializer.kind === ts.SyntaxKind.FalseKeyword)
  ) {
    return true;
  }
  return false;
}

function isBooleanBindingElement(param, element, sourceFile, index) {
  if (!ts.isIdentifier(element.name)) return false;
  const checker = checkers.get(sourceFile);
  const symbol = checker?.getSymbolAtLocation(element.name);
  if (symbol) {
    const type = checker.getTypeOfSymbolAtLocation(symbol, element.name);
    if (type.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) return true;
    if (type.isUnion?.() && type.types.length > 0 && type.types.every((part) =>
      part.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral | ts.TypeFlags.Undefined | ts.TypeFlags.Null)) &&
      type.types.some((part) => part.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral))) {
      return type.types.some((part) => part.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral));
    }
  }
  const declared = param.type;
  let memberType = null;
  if (ts.isObjectBindingPattern(param.name) && declared && ts.isTypeLiteralNode(declared)) {
    const propertyName = element.propertyName ? element.propertyName.getText(sourceFile) : element.name.text;
    memberType = declared.members.find((member) => member.name?.getText(sourceFile) === propertyName)?.type;
  } else if (ts.isArrayBindingPattern(param.name) && declared && ts.isTupleTypeNode(declared)) {
    memberType = declared.elements[index] ?? null;
  }
  const booleanType = (type) => type?.kind === ts.SyntaxKind.BooleanKeyword ||
    (type && ts.isLiteralTypeNode(type) && [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(type.literal.kind));
  return Boolean(memberType && (booleanType(memberType) || (ts.isUnionTypeNode(memberType) &&
    memberType.types.some(booleanType) && memberType.types.every((part) => booleanType(part) ||
      part.kind === ts.SyntaxKind.UndefinedKeyword ||
      (ts.isLiteralTypeNode(part) && part.literal.kind === ts.SyntaxKind.NullKeyword)))));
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
        index: idx,
        typeName,
        isTypedContract,
        isBoolean,
        isDestructured: false,
        destructuredReads: [],
        localBindingNames: [param.name.text],
        isRestDestructured: false,
      });
      Object.defineProperty(specs.at(-1), 'declaration', { value: param });
    } else if (ts.isObjectBindingPattern(param.name) || ts.isArrayBindingPattern(param.name)) {
      const destructuredReads = [];
      const localBindingNames = [];
      const booleanBindingSpecs = [];
      let isRestDestructured = false;
      for (const [elementIndex, el] of param.name.elements.entries()) {
        if (!ts.isBindingElement(el)) continue;
        if (el.dotDotDotToken) {
          isRestDestructured = true;
          if (ts.isIdentifier(el.name)) localBindingNames.push(el.name.text);
        } else {
          const propName = el.propertyName ? el.propertyName.getText(sourceFile) : el.name.getText(sourceFile);
          destructuredReads.push(propName);
          if (ts.isIdentifier(el.name)) {
            localBindingNames.push(el.name.text);
            if (isBooleanBindingElement(param, el, sourceFile, elementIndex)) {
              const bindingSpec = { name: el.name.text, isBoolean: true };
              Object.defineProperty(bindingSpec, 'declaration', { value: el });
              booleanBindingSpecs.push(bindingSpec);
            }
          }
        }
      }
      specs.push({
        name: `param${idx}`,
        index: idx,
        typeName,
        isTypedContract,
        isBoolean: false,
        isDestructured: true,
        destructuredReads,
        localBindingNames,
        booleanBindingSpecs,
        isRestDestructured,
      });
    }
  }
  return specs;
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

function memberAccess(node, member, sourceFile) {
  return {
    member,
    invoked: ts.isCallExpression(node.parent) && node.parent.expression === node,
    line: getLineNumber(sourceFile, node.getStart(sourceFile)),
  };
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
        if (!state.thisFieldMemberAccesses.has(memberText)) state.thisFieldMemberAccesses.set(memberText, []);
        state.thisFieldMemberAccesses.get(memberText).push(memberAccess(node.parent, node.parent.name.text, sourceFile));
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

function ambientCondition(node) {
  let prev = node;
  let curr = node.parent;
  while (curr) {
    if (ts.isParameter(curr) && curr.initializer === prev) {
      return 'parameter default';
    }
    if (
      ts.isBinaryExpression(curr) &&
      (curr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        curr.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
      curr.right === prev
    ) {
      return 'fallback';
    }
    if (ts.isStatement(curr) || ts.isBlock(curr) || isNestedScopeNode(curr)) {
      break;
    }
    prev = curr;
    curr = curr.parent;
  }
  return null;
}

function accessedMember(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return null;
}

function recordAmbientAndInstantiations(node, sourceFile, state, shadowed) {
  if (
    accessedMember(node) === 'env' &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process' &&
    !state.paramBindingNames.has('process') &&
    !shadowed.has('process') &&
    !hasLocalBinding(node.expression, state)
  ) {
    let owner = node;
    while (ts.isParenthesizedExpression(owner.parent)) owner = owner.parent;
    const keyedAccess = (ts.isPropertyAccessExpression(owner.parent) || ts.isElementAccessExpression(owner.parent)) &&
      owner.parent.expression === owner;
    const envKey = keyedAccess ? accessedMember(owner.parent) : null;
    const condition = ambientCondition(node);
    // Accepting an injectable environment object may use the whole runtime object as a default.
    if (!(condition && !keyedAccess) && (!envKey || !STANDARD_RUNTIME_ENV_KEYS.has(envKey))) {
      state.ambientCouplings.push({
        kind: 'process.env',
        condition,
        detail: envKey ? `process.env.${envKey}` : keyedAccess ? 'process.env[computed]' : 'process.env',
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      });
    }
  }

  if (ts.isCallExpression(node)) {
    const target = unwrapParens(node.expression);
    const globalFetch = ts.isIdentifier(target) && target.text === 'fetch' ? target
      : accessedMember(target) === 'fetch' && ts.isIdentifier(target.expression) &&
        target.expression.text === 'globalThis' ? target.expression : null;
    if (globalFetch && !state.paramBindingNames.has(globalFetch.text) && !shadowed.has(globalFetch.text) &&
      !hasLocalBinding(globalFetch, state)) {
      state.ambientCouplings.push({
        kind: 'global-fetch',
        detail: 'fetch(...)',
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      });
    }
  }

  if (ts.isNewExpression(node)) {
    const exprText = node.expression.getText(sourceFile);
    const callee = unwrapParens(node.expression);
    let root = callee;
    while (ts.isPropertyAccessExpression(root)) root = unwrapParens(root.expression);
    if (!ts.isIdentifier(root)) return;
    const rootId = root.text;
    const binding = state.checker?.getSymbolAtLocation(root);
    const isInjected = state.paramBindingNames.has(rootId) || shadowed.has(rootId) ||
      Boolean(binding?.declarations?.some((declaration) => ts.isParameter(declaration) || ts.isBindingElement(declaration)));
    const rawImp = state.importByBinding.get(rootId) ?? null;
    const imp = !isInjected && rawImp && !rawImp.isTypeOnly &&
      (!state.checker || Boolean(binding?.flags & ts.SymbolFlags.Alias)) ? rawImp : null;
    if (!isInjected) {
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

function discriminantType(expression, state) {
  const checker = state.checker;
  if (!checker) return null;
  const root = ts.isPropertyAccessExpression(expression) ? expression.expression : expression;
  const binding = checker.getSymbolAtLocation(root);
  const declaration = binding?.valueDeclaration;
  const type = declaration?.type
    ? checker.getTypeFromTypeNode(declaration.type) : checker.getTypeAtLocation(root);
  const named = type.aliasSymbol ?? type.getSymbol();
  const origin = named?.declarations?.[0];
  if (!origin || !named) return null;
  const member = ts.isPropertyAccessExpression(expression) ? expression.name.text : '';
  return `${origin.getSourceFile().fileName}:${named.getName()}:${member}`;
}

function branchDependencies(statements, state) {
  const found = new Set();
  function visit(node) {
    if (isNestedScopeNode(node)) return;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      let expression = unwrapParens(node.expression);
      while (ts.isPropertyAccessExpression(expression)) expression = unwrapParens(expression.expression);
      if (ts.isIdentifier(expression)) {
        const imp = state.importByBinding.get(expression.text);
        const binding = state.checker?.getSymbolAtLocation(expression);
        if (imp && !imp.isTypeOnly && imp.concernBucket &&
          (!state.checker || Boolean(binding?.flags & ts.SymbolFlags.Alias))) found.add(imp.specifier);
      }
    }
    ts.forEachChild(node, visit);
  }
  for (const stmt of statements) visit(stmt);
  return [...found];
}

function recordDispatchAndSniffs(node, sourceFile, state, inCatchClause) {
  if (ts.isIfStatement(node)) {
    const chain = extractIfElseChain(node, sourceFile,
      (expression) => discriminantType(expression, state),
      (statements) => branchDependencies(statements, state),
      (branch) => branchShape(Array.isArray(branch) ? branch : [branch], state.checker, state.getLocalReturnedObjects()));
    if (chain) state.switches.push(chain);
  }

  if (ts.isSwitchStatement(node)) {
    const caseClauses = node.caseBlock.clauses.filter((c) => ts.isCaseClause(c));
    const matchedLiterals = [];
    const branchDependenciesByLiteral = new Map();
    const pending = [];
    for (const c of caseClauses) {
      const expr = unwrapParens(c.expression);
      const label = ts.isStringLiteralLike(expr) ? expr.text
        : ts.isNumericLiteral(expr) ? `number:${expr.text}` : expr.getText(sourceFile);
      matchedLiterals.push(label);
      pending.push(label);
      if (c.statements.length) {
        const dependencies = branchDependencies(c.statements, state);
        for (const literal of pending.splice(0)) branchDependenciesByLiteral.set(literal, dependencies);
      }
    }
    const executableBranches = caseClauses.filter((c) => c.statements.length > 0).length;
    state.switches.push({
      kind: 'switch',
      discriminant: node.expression.getText(sourceFile),
      branchCount: executableBranches > 0 ? executableBranches : caseClauses.length,
      matchedLiterals,
      discriminantType: discriminantType(node.expression, state),
      branchDependencies: Object.fromEntries(branchDependenciesByLiteral),
      branchShapes: caseClauses.length >= 3 && caseClauses.every(clause => ts.isStringLiteralLike(unwrapParens(clause.expression)))
        ? node.caseBlock.clauses.map(clause => ({
          ...branchShape(clause.statements, state.checker, state.getLocalReturnedObjects()),
          ...(ts.isDefaultClause(clause) ? { isDefault: true } : {}),
        }))
        : [],
      isExhaustiveNeverDefault: isSwitchExhaustiveNever(node, state.checker),
      line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      endLine: getLineNumber(sourceFile, node.getEnd()),
    });
  }

  if (inCatchClause) return;

  const sniff = extractCapabilitySniff(node, sourceFile, state.typedParamMap, state.checker);
  if (sniff) {
    const parameter = state.typedParamMap.get(sniff.paramName).declaration;
    const type = parameter && state.checker?.getTypeAtLocation(parameter);
    const member = type?.getProperty(sniff.memberName);
    const declaration = member?.valueDeclaration ?? member?.declarations?.[0];
    if (member && (member.flags & ts.SymbolFlags.Optional)) return;
    if (declaration && branchOperations(node).length) sniff.contractKey = memberDeclarationKey(declaration);
    state.capabilitySniffs.push(sniff);
  }

  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) {
    state.instanceofChecks.push({
      kind: 'instanceof',
      targetName: node.left.getText(sourceFile),
      checkedType: node.right.getText(sourceFile),
      inControlFlow: isBranchCondition(node),
      branchOperations: branchOperations(node),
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
      inControlFlow: isConstructorNameInControlFlow(node) && isBranchCondition(node),
      branchOperations: branchOperations(node),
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
    if (!shadowed.has(target) && state.paramMemberReads.has(target) &&
      sameBinding(node.expression, state.typedParamMap.get(target)?.declaration, state)) {
      state.paramMemberReads.get(target).add(node.name.text);
      state.paramMemberAccesses.get(target).push(memberAccess(node, node.name.text, sourceFile));
      state.paramUsageCount.set(target, (state.paramUsageCount.get(target) ?? 0) + 1);
    }
  }

  if (
    ts.isVariableDeclaration(node) &&
    ts.isObjectBindingPattern(node.name) &&
    node.initializer &&
    ts.isIdentifier(node.initializer) &&
    !shadowed.has(node.initializer.text) &&
    state.paramMemberReads.has(node.initializer.text) &&
    sameBinding(node.initializer, state.typedParamMap.get(node.initializer.text)?.declaration, state)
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

  if (ts.isIdentifier(node) && !shadowed.has(node.text)) {
    const spec = state.typedParamMap.get(node.text);
    const bindingSpec = state.booleanBindingMap.get(node.text);
    const parent = node.parent;
    const isPropertyName = (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) &&
      parent.name === node;
    if (spec && !isPropertyName && node !== spec.declaration?.name &&
      (sameBinding(node, spec.declaration, state) ||
        (spec.isDestructured && spec.localBindingNames?.includes(node.text)))) {
      state.paramUsageCount.set(node.text, (state.paramUsageCount.get(node.text) ?? 0) + 1);
      if (spec.isBoolean && isBranchCondition(node)) state.branchFlags.add(node.text);
      if (ts.isElementAccessExpression(parent) && parent.expression === node &&
        ts.isStringLiteralLike(parent.argumentExpression)) {
        state.paramMemberReads.get(node.text).add(parent.argumentExpression.text);
        state.paramMemberAccesses.get(node.text).push(memberAccess(parent, parent.argumentExpression.text, sourceFile));
      } else if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
        // The destructuring branch above records the members.
      } else if (!(ts.isPropertyAccessExpression(parent) && parent.expression === node)) {
        state.paramForwarded.add(node.text);
      }
    }
    if (bindingSpec && sameBinding(node, bindingSpec.declaration, state) && isBranchCondition(node)) {
      state.branchFlags.add(node.text);
    }
  }

  if (ts.isIdentifier(node) && !shadowed.has(node.text) && state.importedBindingSet.has(node.text)) {
    const parent = node.parent;
    const isPropName = ts.isPropertyAccessExpression(parent) && parent.name === node;
    const boundImport = !state.checker || Boolean(state.checker.getSymbolAtLocation(node)?.flags & ts.SymbolFlags.Alias);
    if (!isPropName && boundImport && !state.importByBinding.get(node.text)?.isTypeOnly) {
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

  let localReturnedObjectsCache;
  const state = {
    sourceFile,
    checker: checkers.get(sourceFile),
    branchFlags: new Set(),
    thisFields: new Set(),
    thisMethodCalls: new Set(),
    thisFieldMemberReads: new Map(),
    thisFieldMemberAccesses: new Map(),
    importedUsed: new Set(),
    calledIdentifiers: new Set(),
    paramUsageCount: new Map(paramNames.map((name) => [name, 0])),
    paramMemberReads: new Map(paramSpecs.map((p) => [p.name, new Set(p.destructuredReads ?? [])])),
    paramMemberAccesses: new Map(paramNames.map((name) => [name, []])),
    paramForwarded: new Set(paramSpecs.filter((p) => p.isRestDestructured).map((p) => p.name)),
    typedParamMap: new Map(paramSpecs.map((p) => [p.name, p])),
    booleanBindingMap: new Map(paramSpecs.flatMap((p) => p.booleanBindingSpecs ?? []).map((spec) => [spec.name, spec])),
    paramBindingNames,
    importedBindingSet,
    importByBinding,
    instanceofChecks: [],
    capabilitySniffs: [],
    instantiations: [],
    switches: [],
    ambientCouplings: [],
    complexity: 1,
    getLocalReturnedObjects: () => {
      localReturnedObjectsCache ??= localReturnedObjects(bodyNode, checkers.get(sourceFile));
      return localReturnedObjectsCache;
    },
  };

  if (!bodyNode) {
    return {
      codeLines: 0,
      branchFlags: [],
      complexity: 1,
      thisFields: [],
      thisMethodCalls: [],
      thisFieldMemberReads: {},
      thisFieldMemberAccesses: {},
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

  const executableLines = new Set();
  function recordExecutableLines(node) {
    if (node !== bodyNode && isNestedScopeNode(node)) return;
    if (ts.isJsxElement(node) || ts.isJsxFragment(node) || ts.isJsxSelfClosingElement(node)) {
      let expression = node;
      while (ts.isParenthesizedExpression(expression.parent)) expression = expression.parent;
      if (!ts.isReturnStatement(expression.parent)) {
        executableLines.add(getLineNumber(sourceFile, expression.getStart(sourceFile)));
      }
      return;
    }
    const children = node.getChildren(sourceFile);
    if (children.length) {
      for (const child of children) recordExecutableLines(child);
    } else if (
      node.kind > ts.SyntaxKind.LastTriviaToken && node.kind !== ts.SyntaxKind.OpenBraceToken &&
      node.kind !== ts.SyntaxKind.CloseBraceToken && node.kind !== ts.SyntaxKind.SemicolonToken &&
      node.kind !== ts.SyntaxKind.OpenParenToken && node.kind !== ts.SyntaxKind.CloseParenToken &&
      node.kind !== ts.SyntaxKind.CommaToken && node.kind !== ts.SyntaxKind.EndOfFileToken && node.getWidth(sourceFile)
    ) {
      executableLines.add(getLineNumber(sourceFile, node.getStart(sourceFile)));
    }
  }
  recordExecutableLines(bodyNode);

  function visit(node, inCatchClause, inheritThis, shadowed, countBranching) {
    if (isNestedScopeNode(node)) {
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
    if (countBranching) {
      recordAmbientAndInstantiations(node, sourceFile, state, shadowed);
      recordDispatchAndSniffs(node, sourceFile, state, inCatchClause);
    }
    recordParamAndImportUsage(node, sourceFile, state, shadowed);

    ts.forEachChild(node, (child) => visit(child, inCatchClause, inheritThis, shadowed, countBranching));
  }

  if (bodyNode.parent && ts.isFunctionLike(bodyNode.parent) && bodyNode.parent.body === bodyNode) {
    for (const param of bodyNode.parent.parameters) {
      if (param.initializer) visit(param.initializer, false, true, new Set(), true);
    }
  }
  visit(bodyNode, false, true, new Set(), true);

  const unusedParams = paramSpecs
    .filter((p) => !p.isDestructured && !p.name.startsWith('_') && (state.paramUsageCount.get(p.name) ?? 0) === 0)
    .map((p) => p.name);

  const paramSummaries = paramSpecs.map((p) => ({
    name: p.name,
    memberReads: [...(state.paramMemberReads.get(p.name) ?? [])],
    memberAccesses: state.paramMemberAccesses.get(p.name),
    isForwarded: state.paramForwarded.has(p.name),
  }));

  const serializedFieldReads = {};
  for (const [field, reads] of state.thisFieldMemberReads.entries()) {
    serializedFieldReads[field] = [...reads];
  }

  return {
    codeLines: executableLines.size,
    branchFlags: [...state.branchFlags],
    complexity: state.complexity,
    thisFields: [...state.thisFields],
    thisMethodCalls: [...state.thisMethodCalls],
    thisFieldMemberReads: serializedFieldReads,
    thisFieldMemberAccesses: Object.fromEntries(state.thisFieldMemberAccesses),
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
