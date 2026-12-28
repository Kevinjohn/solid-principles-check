import ts from 'typescript';
import { BUILTIN_ERROR_KEYS } from '../../core/taxonomy.mjs';
import { getLineNumber, unwrapParens } from './ast_utils.mjs';

const PURE_CACHE_NAME_RE = /(?:CACHE|MEMO|REGEX|COMPILED|CATALOG)/i;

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

  if (ts.isStringLiteralLike(right)) {
    return { discriminant: left.getText(sourceFile), literal: right.text };
  }
  if (ts.isStringLiteralLike(left)) {
    return { discriminant: right.getText(sourceFile), literal: left.text };
  }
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
export function extractIfElseChain(ifNode, sourceFile) {
  if (ifNode.parent && ts.isIfStatement(ifNode.parent) && ifNode.parent.elseStatement === ifNode) {
    return null;
  }

  const countsByDisc = new Map();
  const literalsByDisc = new Map();
  let curr = ifNode;
  let endPos = ifNode.getEnd();

  while (curr && ts.isIfStatement(curr)) {
    endPos = curr.getEnd();
    const cmps = extractEqualityComparisons(curr.expression, sourceFile);
    const seenDiscInClause = new Set();
    for (const cmp of cmps) {
      if (!seenDiscInClause.has(cmp.discriminant)) {
        seenDiscInClause.add(cmp.discriminant);
        countsByDisc.set(cmp.discriminant, (countsByDisc.get(cmp.discriminant) ?? 0) + 1);
      }
      if (!literalsByDisc.has(cmp.discriminant)) literalsByDisc.set(cmp.discriminant, []);
      literalsByDisc.get(cmp.discriminant).push(cmp.literal);
    }
    curr = curr.elseStatement;
  }

  let bestDisc = null;
  let bestCount = 0;
  let bestLiteralCount = 0;
  for (const [disc, count] of countsByDisc.entries()) {
    const litCount = literalsByDisc.get(disc)?.length ?? 0;
    if (count > bestCount || (count === bestCount && litCount > bestLiteralCount)) {
      bestDisc = disc;
      bestCount = count;
      bestLiteralCount = litCount;
    }
  }

  if (!bestDisc || (bestCount < 2 && bestLiteralCount < 2)) return null;

  return {
    kind: 'if-chain',
    discriminant: bestDisc,
    branchCount: bestCount,
    matchedLiterals: literalsByDisc.get(bestDisc) ?? [],
    isExhaustiveNeverDefault: false,
    line: getLineNumber(sourceFile, ifNode.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, endPos),
  };
}

/**
 * Detects caller-side capability sniffing (`'method' in dep` or `typeof dep.method === 'function'`)
 * on typed interface/class parameters.
 */
export function extractCapabilitySniff(node, sourceFile, typedParamMap) {
  if (!ts.isBinaryExpression(node)) return null;

  if (node.operatorToken.kind === ts.SyntaxKind.InKeyword) {
    const lhs = unwrapParens(node.left);
    const rhs = unwrapParens(node.right);
    if (ts.isStringLiteralLike(lhs) && ts.isIdentifier(rhs)) {
      const param = typedParamMap.get(rhs.text);
      if (!param || !param.isTypedContract) return null;
      if (BUILTIN_ERROR_KEYS.has(lhs.text)) return null;
      return {
        kind: 'in-operator',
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
      const memberName = target.name.text;
      if (BUILTIN_ERROR_KEYS.has(memberName)) return null;
      return {
        kind: 'typeof-function',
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
      if (PURE_CACHE_NAME_RE.test(name)) continue;
      if (!isConst) {
        candidates.set(name, { name, kind: 'let-binding', line: getLineNumber(sourceFile, decl.getStart(sourceFile)), mutatedInFunction: false });
      } else if (decl.initializer && ts.isNewExpression(unwrapParens(decl.initializer))) {
        const ctor = unwrapParens(decl.initializer).expression.getText(sourceFile);
        if (ctor === 'Map' || ctor === 'Set') {
          candidates.set(name, { name, kind: `mutable-${ctor.toLowerCase()}`, line: getLineNumber(sourceFile, decl.getStart(sourceFile)), mutatedInFunction: false });
        }
      }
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

function markCandidateMutation(node, shadowed, candidates) {
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
    ts.isIdentifier(node.left) &&
    !shadowed.has(node.left.text) &&
    candidates.has(node.left.text)
  ) {
    candidates.get(node.left.text).mutatedInFunction = true;
  }

  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
    ts.isIdentifier(node.operand) &&
    !shadowed.has(node.operand.text) &&
    candidates.has(node.operand.text)
  ) {
    candidates.get(node.operand.text).mutatedInFunction = true;
  }

  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    MUTATING_COLLECTION_METHODS.has(node.expression.name.text) &&
    !shadowed.has(node.expression.expression.text) &&
    candidates.has(node.expression.expression.text)
  ) {
    candidates.get(node.expression.expression.text).mutatedInFunction = true;
  }
}

/**
 * Detects top-level mutable singleton state (`let x = ...` reassigned inside a function,
 * or non-cache top-level `new Map()` / `new Set()` mutated inside functions),
 * tracking local parameter/block shadowing so local variables never false-positive.
 */
export function detectMutableSingletons(sourceFile) {
  const candidates = collectSingletonCandidates(sourceFile);
  if (candidates.size === 0) return [];

  function walk(node, insideFn, shadowed) {
    const isFn =
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node);
    const nextInsideFn = insideFn || isFn;
    const nextShadowed = extendShadowedScope(node, isFn, insideFn, shadowed);
    if (nextInsideFn) markCandidateMutation(node, nextShadowed, candidates);
    ts.forEachChild(node, (child) => walk(child, nextInsideFn, nextShadowed));
  }

  walk(sourceFile, false, new Set());
  return [...candidates.values()].filter((c) => c.mutatedInFunction);
}
