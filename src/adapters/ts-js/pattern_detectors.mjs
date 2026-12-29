import ts from 'typescript';
import { BUILTIN_ERROR_KEYS } from '../../core/taxonomy.mjs';
import { getLineNumber, unwrapParens } from './ast_utils.mjs';

function extractEqualityComparison(expr, sourceFile) {
  const inner = unwrapParens(expr);
  if (!inner || !ts.isBinaryExpression(inner)) return null;
  if (
    inner.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
    inner.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsToken
  ) {
    return null;
  }

  const left = unwrapParens(inner.left);
  const right = unwrapParens(inner.right);

  const literal = (node) => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isNumericLiteral(node)) return `number:${node.text}`;
    return null;
  };
  const rightLiteral = literal(right);
  if (rightLiteral !== null) return { expression: left, discriminant: left.getText(sourceFile), literal: rightLiteral };
  const leftLiteral = literal(left);
  if (leftLiteral !== null) return { expression: right, discriminant: right.getText(sourceFile), literal: leftLiteral };
  return null;
}

function extractEqualityComparisons(expr, sourceFile, out = []) {
  const inner = unwrapParens(expr);
  if (!inner || !ts.isBinaryExpression(inner)) return out;
  if (inner.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    extractEqualityComparisons(inner.left, sourceFile, out);
    extractEqualityComparisons(inner.right, sourceFile, out);
    return out;
  }
  const cmp = extractEqualityComparison(inner, sourceFile);
  if (cmp) out.push(cmp);
  return out;
}

/**
 * Extracts `if (x === 'a') ... else if (x === 'b') ...` chains matching the same discriminant.
 * Only called on chain-head `IfStatement`s (not nested `elseStatement`s).
 */
export function extractIfElseChain(ifNode, sourceFile, describeDiscriminant, describeBranch, describeBranchShape) {
  if (ifNode.parent && ts.isIfStatement(ifNode.parent) && ifNode.parent.elseStatement === ifNode) {
    return null;
  }

  const countsByDisc = new Map();
  const comparisonsByDisc = new Map();
  let curr = ifNode;
  let endPos = ifNode.getEnd();
  const chainClauses = [];

  while (curr && ts.isIfStatement(curr)) {
    endPos = curr.getEnd();
    const cmps = extractEqualityComparisons(curr.expression, sourceFile);
    chainClauses.push(curr);
    const seenDiscInClause = new Set();
    for (const cmp of cmps) {
      if (!seenDiscInClause.has(cmp.discriminant)) {
        seenDiscInClause.add(cmp.discriminant);
        countsByDisc.set(cmp.discriminant, (countsByDisc.get(cmp.discriminant) ?? 0) + 1);
      }
      if (!comparisonsByDisc.has(cmp.discriminant)) comparisonsByDisc.set(cmp.discriminant, []);
      comparisonsByDisc.get(cmp.discriminant).push({ ...cmp, branch: curr.thenStatement });
    }
    curr = curr.elseStatement;
  }

  let bestDisc = null;
  let bestCount = 0;
  let bestLiteralCount = 0;
  for (const [disc, count] of countsByDisc.entries()) {
    const litCount = comparisonsByDisc.get(disc)?.length ?? 0;
    if (count > bestCount || (count === bestCount && litCount > bestLiteralCount)) {
      bestDisc = disc;
      bestCount = count;
      bestLiteralCount = litCount;
    }
  }

  if (!bestDisc || (bestCount < 2 && bestLiteralCount < 2)) return null;

  const comparisons = comparisonsByDisc.get(bestDisc);
  const variants = new Map();
  for (const { literal, branch } of comparisons) {
    for (const dependency of describeBranch?.([branch]) ?? []) {
      if (!variants.has(literal)) variants.set(literal, new Set());
      variants.get(literal).add(dependency);
    }
  }
  return {
    kind: 'if-chain',
    discriminant: bestDisc,
    branchCount: bestCount,
    matchedLiterals: comparisons.map(({ literal }) => literal),
    discriminantType: describeDiscriminant?.(comparisons[0].expression) ?? null,
    branchDependencies: Object.fromEntries([...variants].map(([literal, deps]) => [literal, [...deps]])),
    branchShapes: describeBranchShape && bestCount >= 3 && bestCount === chainClauses.length
      ? [
        ...chainClauses.map(clause => describeBranchShape([clause.expression, clause.thenStatement])),
        ...(curr ? [{ ...describeBranchShape(curr), isDefault: true }] : []),
      ]
      : [],
    isExhaustiveNeverDefault: false,
    line: getLineNumber(sourceFile, ifNode.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, endPos),
  };
}

/**
 * Detects caller-side capability sniffing (`'method' in dep` or `typeof dep.method === 'function'`)
 * on typed interface/class parameters.
 */
export function extractCapabilitySniff(node, sourceFile, typedParamMap, checker) {
  if (!ts.isBinaryExpression(node)) return null;

  if (node.operatorToken.kind === ts.SyntaxKind.InKeyword) {
    const lhs = unwrapParens(node.left);
    const rhs = unwrapParens(node.right);
    if (ts.isStringLiteralLike(lhs) && ts.isIdentifier(rhs)) {
      const param = typedParamMap.get(rhs.text);
      if (!param || !param.isTypedContract) return null;
      if (checker && !checker.getSymbolAtLocation(rhs)?.declarations?.includes(param.declaration)) return null;
      if (BUILTIN_ERROR_KEYS.has(lhs.text)) return null;
      return {
        kind: 'in-operator',
        operator: 'in',
        paramName: rhs.text,
        paramType: param.typeName,
        memberName: lhs.text,
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      };
    }
    return null;
  }

  if (
    node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken
  ) {
    const left = unwrapParens(node.left);
    const right = unwrapParens(node.right);
    let typeOfNode = null;
    let literalNode = null;
    if (ts.isTypeOfExpression(left) && ts.isStringLiteralLike(right)) {
      typeOfNode = left;
      literalNode = right;
    } else if (ts.isTypeOfExpression(right) && ts.isStringLiteralLike(left)) {
      typeOfNode = right;
      literalNode = left;
    }
    if (!typeOfNode || literalNode?.text !== 'function') return null;

    const target = unwrapParens(typeOfNode.expression);
    if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression)) {
      const param = typedParamMap.get(target.expression.text);
      if (!param || !param.isTypedContract) return null;
      if (checker && !checker.getSymbolAtLocation(target.expression)?.declarations?.includes(param.declaration)) return null;
      const memberName = target.name.text;
      if (BUILTIN_ERROR_KEYS.has(memberName)) return null;
      return {
        kind: 'typeof-function',
        operator: node.operatorToken.getText(sourceFile),
        paramName: target.expression.text,
        paramType: param.typeName,
        memberName,
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      };
    }
  }

  return null;
}

function addBindingNames(bindingName, targetSet) {
  if (!bindingName) return;
  if (ts.isIdentifier(bindingName)) {
    targetSet.add(bindingName.text);
  } else if (ts.isObjectBindingPattern(bindingName) || ts.isArrayBindingPattern(bindingName)) {
    for (const el of bindingName.elements) {
      if (ts.isBindingElement(el)) addBindingNames(el.name, targetSet);
    }
  }
}

function collectBlockLocalDecls(blockNode, targetSet) {
  for (const stmt of blockNode.statements ?? []) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        addBindingNames(decl.name, targetSet);
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      targetSet.add(stmt.name.text);
    }
  }
}

function collectSingletonCandidates(sourceFile) {
  const candidates = new Map();
  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) continue;
      const name = decl.name.text;
      const initializer = decl.initializer && unwrapParens(decl.initializer);
      const collection = initializer && ts.isNewExpression(initializer) &&
        /^(Map|Set)$/.test(initializer.expression.getText(sourceFile));
      const kind = collection ? `mutable-${initializer.expression.getText(sourceFile).toLowerCase()}`
        : !isConst ? 'let-binding' : 'object-binding';
      candidates.set(name, { name, kind, declaration: decl, line: getLineNumber(sourceFile, decl.getStart(sourceFile)), mutationSites: [] });
    }
  }
  return candidates;
}

function extendShadowedScope(node, isFn, insideFn, shadowed) {
  if (isFn) {
    const next = new Set(shadowed);
    for (const p of node.parameters ?? []) addBindingNames(p.name, next);
    return next;
  }
  if (ts.isBlock(node) && insideFn) {
    const next = new Set(shadowed);
    collectBlockLocalDecls(node, next);
    return next;
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    const next = new Set(shadowed);
    addBindingNames(node.variableDeclaration.name, next);
    return next;
  }
  if (
    (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    const next = new Set(shadowed);
    for (const decl of node.initializer.declarations) addBindingNames(decl.name, next);
    return next;
  }
  return shadowed;
}

const MUTATING_COLLECTION_METHODS = new Set(['set', 'add', 'delete', 'clear']);

function getMutationTarget(node, candidates) {
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) return node.left;
  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
  ) return node.operand;
  if (ts.isDeleteExpression(node)) return node.expression;
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const { expression, name } = node.expression;
    if (!ts.isIdentifier(expression) || !MUTATING_COLLECTION_METHODS.has(name.text)) return null;
    if (candidates.get(expression.text)?.kind.startsWith('mutable-')) return expression;
  }
  return null;
}

function isCachePopulation(node, candidate, owner) {
  if (candidate.kind !== 'mutable-map' || !ts.isCallExpression(node) ||
    !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'set' ||
    node.arguments.length < 2 || !owner.body || !ts.isBlock(owner.body)) return false;
  const key = node.arguments[0].getText();
  function matchesCall(expression, method) {
    return expression && ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) &&
      expression.expression.expression.getText() === candidate.name &&
      expression.expression.name.text === method && expression.arguments[0]?.getText() === key;
  }
  function returnValue(statement) {
    if (!ts.isReturnStatement(statement)) return undefined;
    let value = statement.expression;
    while (value && (ts.isNonNullExpression(value) || ts.isParenthesizedExpression(value))) value = value.expression;
    return value;
  }
  return owner.body.statements.some((stmt) => {
    if (!ts.isIfStatement(stmt)) return false;
    const arm = ts.isBlock(stmt.thenStatement) ? stmt.thenStatement.statements[0] : stmt.thenStatement;
    if (!arm) return false;
    const condition = unwrapParens(stmt.expression);
    if (matchesCall(condition, 'has') && stmt.getStart() < node.getStart()) {
      return matchesCall(returnValue(arm), 'get');
    }
    const hit = returnValue(arm);
    if (ts.isIdentifier(condition) && hit && ts.isIdentifier(hit) &&
      hit.text === condition.text && stmt.getStart() < node.getStart()) {
      const readsCachedValue = owner.body.statements.some((part) => ts.isVariableStatement(part) &&
        part.getStart() < stmt.getStart() && part.declarationList.declarations.some((decl) =>
          ts.isIdentifier(decl.name) && decl.name.text === condition.text && matchesCall(decl.initializer, 'get')));
      const cachedValue = node.arguments[1].getText();
      const returnsNewValue = owner.body.statements.some((part) =>
        part.getStart() > node.getStart() && returnValue(part)?.getText() === cachedValue);
      if (readsCachedValue && returnsNewValue) return true;
    }
    if (!ts.isPrefixUnaryExpression(condition) || condition.operator !== ts.SyntaxKind.ExclamationToken ||
      !matchesCall(unwrapParens(condition.operand), 'has') || !ts.isExpressionStatement(arm) || arm.expression !== node) {
      return false;
    }
    return owner.body.statements.some((part) => part.getStart() > node.getStart() && matchesCall(returnValue(part), 'get'));
  });
}

function isCacheEviction(node, candidate, owner) {
  if (candidate.kind !== 'mutable-map' || !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'delete' ||
      !owner.body || !ts.isBlock(owner.body)) return false;
  const guard = node.parent.parent;
  if (!ts.isIfStatement(guard) || guard.thenStatement !== node.parent ||
      !ts.isBinaryExpression(guard.expression)) return false;
  const {left, operatorToken, right} = guard.expression;
  if (![ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.GreaterThanToken].includes(operatorToken.kind) ||
      left.getText() !== candidate.name + '.size' || !ts.isNumericLiteral(right) ||
      node.arguments[0]?.getText() !== candidate.name + '.keys().next().value') return false;
  // A size guard alone does not establish a cache. Require a matching lookup,
  // early hit return and population of the same key in the owning function.
  return owner.body.statements.some(statement => ts.isExpressionStatement(statement) &&
    ts.isCallExpression(statement.expression) &&
    statement.expression.expression.getText() === candidate.name + '.set' &&
    isCachePopulation(statement.expression, candidate, owner));
}

function isStableLazyTextEncoder(node, candidate, owner, checker) {
  if (!checker || candidate.kind !== 'let-binding' || candidate.declaration.initializer ||
      !ts.isBinaryExpression(node) || !ts.isIdentifier(node.left) ||
      !ts.isNewExpression(node.right) || !ts.isIdentifier(node.right.expression) ||
      node.right.expression.text !== 'TextEncoder' || node.right.arguments?.length ||
      !owner.body || !ts.isBlock(owner.body)) return false;

  if (node.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionEqualsToken) {
    if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isExpressionStatement(node.parent)) return false;
    const statement = node.parent;
    const block = statement.parent;
    const guard = ts.isBlock(block) && block.statements.length === 1 ? block.parent : block;
    if (!ts.isIfStatement(guard) || guard.elseStatement ||
        (guard.thenStatement !== statement && guard.thenStatement !== block)) return false;
    const condition = unwrapParens(guard.expression);
    if (!ts.isPrefixUnaryExpression(condition) || condition.operator !== ts.SyntaxKind.ExclamationToken ||
        checker.getSymbolAtLocation(unwrapParens(condition.operand))?.valueDeclaration !== candidate.declaration) return false;
  }

  const symbol = checker.getSymbolAtLocation(node.right.expression);
  const declarations = symbol?.getDeclarations() ?? [];
  if (symbol && !declarations.some(declaration => /(?:^|[\\/])(?:lib\.(?:dom|webworker)(?:\.iterable)?\.d\.ts|globals\.d\.ts)$/i.test(
    declaration.getSourceFile().fileName) &&
    /(?:^|[\\/])(?:typescript\/lib|@types\/node\/)/i.test(declaration.getSourceFile().fileName))) return false;

  function callsEncode(part) {
    if (ts.isFunctionLike(part) || ts.isClassLike(part)) return false;
    if (ts.isCallExpression(part) && ts.isPropertyAccessExpression(part.expression) &&
        part.expression.name.text === 'encode' && ts.isIdentifier(part.expression.expression) &&
        checker.getSymbolAtLocation(part.expression.expression)?.valueDeclaration === candidate.declaration) return true;
    return ts.forEachChild(part, callsEncode);
  }
  return Boolean(callsEncode(owner.body));
}

function localOwnerName(node, sourceFile) {
  if (node.name) return node.name.getText(sourceFile);
  if (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent)) {
    return node.parent.name.getText(sourceFile);
  }
  return `<callback at line ${getLineNumber(sourceFile, node.getStart(sourceFile))}>`;
}

export function detectMutableSingletons(sourceFile, checker) {
  const candidates = collectSingletonCandidates(sourceFile);
  if (candidates.size === 0) return [];

  function walk(node, owner, shadowed) {
    const isFn = ts.isFunctionLike(node) && Boolean(node.body);
    const nextOwner = isFn ? node : owner;
    const nextShadowed = checker ? shadowed : extendShadowedScope(node, isFn, Boolean(owner), shadowed);
    if (nextOwner) {
      let target = getMutationTarget(node, candidates);
      const isPropertyWrite = target && (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target));
      while (target && (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))) {
        target = unwrapParens(target.expression);
      }
      if (target && ts.isIdentifier(target)) {
        const candidate = candidates.get(target.text);
        const bindingMatches = checker
          ? checker.getSymbolAtLocation(target)?.valueDeclaration === candidate?.declaration
          : !nextShadowed.has(target.text);
        if (candidate && bindingMatches && (isPropertyWrite || candidate.kind !== 'object-binding') &&
          !isCachePopulation(node, candidate, nextOwner) && !isCacheEviction(node, candidate, nextOwner) &&
          !isStableLazyTextEncoder(node, candidate, nextOwner, checker)) {
          candidate.mutationSites.push({
            owner: localOwnerName(nextOwner, sourceFile),
            line: getLineNumber(sourceFile, node.getStart(sourceFile)),
          });
        }
      }
    }
    ts.forEachChild(node, (child) => walk(child, nextOwner, nextShadowed));
  }

  walk(sourceFile, null, new Set());
  return [...candidates.values()].filter((entry) => entry.mutationSites.length > 0)
    .map(({ name, kind, line, mutationSites }) => ({ name, kind, line, mutationSites, mutatedInFunction: true }));
}
