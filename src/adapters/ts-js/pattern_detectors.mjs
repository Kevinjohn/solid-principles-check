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
    const cmp = extractEqualityComparison(curr.expression, sourceFile);
    if (cmp) {
      countsByDisc.set(cmp.discriminant, (countsByDisc.get(cmp.discriminant) ?? 0) + 1);
      if (!literalsByDisc.has(cmp.discriminant)) literalsByDisc.set(cmp.discriminant, []);
      literalsByDisc.get(cmp.discriminant).push(cmp.literal);
    }
    curr = curr.elseStatement;
  }

  let bestDisc = null;
  let bestCount = 0;
  for (const [disc, count] of countsByDisc.entries()) {
    if (count > bestCount) {
      bestDisc = disc;
      bestCount = count;
    }
  }

  if (!bestDisc || bestCount < 2) return null;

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

  // Pattern 1: `'member' in param`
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

  // Pattern 2: `typeof param.member === 'function'`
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

/**
 * Detects top-level mutable singleton state (`let x = ...` reassigned inside a function,
 * or non-cache top-level `new Map()` / `new Set()` mutated inside functions).
 */
export function detectMutableSingletons(sourceFile) {
  const candidates = new Map();

  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const flags = stmt.declarationList.flags;
    const isConst = Boolean(flags & ts.NodeFlags.Const);

    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) continue;
      const name = decl.name.text;
      if (PURE_CACHE_NAME_RE.test(name)) continue;

      if (!isConst) {
        candidates.set(name, {
          name,
          kind: 'let-binding',
          line: getLineNumber(sourceFile, decl.getStart(sourceFile)),
          mutatedInFunction: false,
        });
      } else if (decl.initializer && ts.isNewExpression(unwrapParens(decl.initializer))) {
        const ctor = unwrapParens(decl.initializer).expression.getText(sourceFile);
        if (ctor === 'Map' || ctor === 'Set') {
          candidates.set(name, {
            name,
            kind: `mutable-${ctor.toLowerCase()}`,
            line: getLineNumber(sourceFile, decl.getStart(sourceFile)),
            mutatedInFunction: false,
          });
        }
      }
    }
  }

  if (candidates.size === 0) return [];

  const MUTATING_METHODS = new Set(['set', 'add', 'delete', 'clear']);

  function walk(node, insideFn) {
    const nextInsideFn =
      insideFn ||
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node);

    if (nextInsideFn) {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        ts.isIdentifier(node.left) &&
        candidates.has(node.left.text)
      ) {
        candidates.get(node.left.text).mutatedInFunction = true;
      }

      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
        ts.isIdentifier(node.operand) &&
        candidates.has(node.operand.text)
      ) {
        candidates.get(node.operand.text).mutatedInFunction = true;
      }

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        MUTATING_METHODS.has(node.expression.name.text) &&
        candidates.has(node.expression.expression.text)
      ) {
        candidates.get(node.expression.expression.text).mutatedInFunction = true;
      }
    }

    ts.forEachChild(node, (child) => walk(child, nextInsideFn));
  }

  walk(sourceFile, false);
  return [...candidates.values()].filter((c) => c.mutatedInFunction);
}
