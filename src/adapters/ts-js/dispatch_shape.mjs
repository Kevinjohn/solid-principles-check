import ts from 'typescript';
import { isKnownGlobal, isNestedScopeNode, unwrapParens } from './ast_utils.mjs';

function constantInitializer(node, checker) {
  if (!ts.isIdentifier(node)) return null;
  const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
  return declaration && ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const
    ? declaration.initializer : null;
}

function isStringInput(node, checker) {
  if (ts.isStringLiteralLike(node) || checker.getTypeAtLocation(node).flags & ts.TypeFlags.StringLike) return true;
  const initializer = constantInitializer(node, checker);
  const value = initializer && unwrapParens(initializer);
  if (!value) return false;
  const candidates = ts.isConditionalExpression(value) ? [value.whenTrue, value.whenFalse] : [value];
  return candidates.every(candidate => {
    if (ts.isIdentifier(candidate) && candidate.text === 'undefined') return isKnownGlobal(candidate, checker);
    if (ts.isStringLiteralLike(candidate)) return true;
    if (!ts.isCallExpression(candidate)) return false;
    const declaration = checker.getResolvedSignature(candidate)?.getDeclaration();
    if (!declaration || !ts.isFunctionDeclaration(declaration) || !declaration.body) return false;
    const result = declaration.body.statements.at(-1);
    const expression = result && ts.isReturnStatement(result) && result.expression;
    return Boolean(expression && ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) &&
      /^(?:slice|substring)$/.test(expression.expression.name.text) &&
      (checker.getTypeAtLocation(expression.expression.expression).flags & ts.TypeFlags.StringLike));
  });
}

function branchCall(node, checker) {
  if (!checker) return null;
  const callee = unwrapParens(node.expression);
  if (ts.isIdentifier(callee) && /^(?:Number|Date)$/.test(callee.text) && isKnownGlobal(callee, checker)) {
    const conversion = callee.text === 'Number' ? ts.isCallExpression(node) : ts.isNewExpression(node);
    return conversion ? 'conversion' : null;
  }
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(callee)) return null;
  const receiver = unwrapParens(callee.expression);
  const method = callee.name.text;
  if (ts.isIdentifier(receiver) && receiver.text === 'Number' && isKnownGlobal(receiver, checker)) {
    if (method === 'isNaN') return 'classifier';
    if (method === 'isFinite') return 'conversion';
  }
  if (method === 'toLowerCase' && isStringInput(receiver, checker)) return 'conversion';
  const initializer = constantInitializer(receiver, checker);
  const value = initializer && unwrapParens(initializer);
  if (method === 'test' && value && ts.isRegularExpressionLiteral(value)) return 'conversion';
  if (method === 'valueOf' && value && ts.isNewExpression(value) && ts.isIdentifier(value.expression) &&
      value.expression.text === 'Date' && isKnownGlobal(value.expression, checker)) return 'conversion';
  return null;
}

export function branchShape(statements, checker, returnedSymbols) {
  let output;
  let hasEffects = false;
  let classifierOnly = true;
  function visit(node) {
    if (hasEffects) return;
    if (isNestedScopeNode(node) || ts.isTaggedTemplateExpression(node)) {
      hasEffects = true;
      return;
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const kind = branchCall(node, checker);
      hasEffects = !kind;
      classifierOnly &&= kind === 'classifier';
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const left = unwrapParens(node.left);
      const root = (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) && unwrapParens(left.expression);
      const symbol = root && ts.isIdentifier(root) && checker?.getSymbolAtLocation(root);
      if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !returnedSymbols.has(symbol) || (output && output !== symbol)) {
        hasEffects = true;
      } else {
        output = symbol;
      }
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) hasEffects = true;
    if (ts.isDeleteExpression(node) || ts.isThrowStatement(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node)) {
      hasEffects = true;
    }
    if (!hasEffects) ts.forEachChild(node, visit);
  }
  for (const statement of statements) visit(statement);
  return {
    output: !hasEffects && output ? output.valueDeclaration.pos : null,
    literalResult: !hasEffects && !output && classifierOnly && hasLiteralReturn(statements),
    empty: statements.length === 0,
  };
}

function isLiteralValue(node) {
  const value = unwrapParens(node);
  return ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword;
}

function hasLiteralReturn(statements) {
  const last = statements.at(-1);
  const returned = last && ts.isBlock(last) ? last.statements.at(-1) : last;
  if (!returned) return statements.length === 0;
  if (!ts.isReturnStatement(returned) || !returned.expression) return false;
  const prefix = last && ts.isBlock(last) ? last.statements.slice(0, -1) : statements.slice(0, -1);
  if (prefix.length) return false;
  const value = unwrapParens(returned.expression);
  return isLiteralValue(value) || (ts.isConditionalExpression(value) &&
    isLiteralValue(value.whenTrue) && isLiteralValue(value.whenFalse));
}

export function localReturnedObjects(bodyNode, checker) {
  if (!bodyNode || !checker) return new Set();
  const initializedObjects = new Set();
  const returnedObjects = new Set();
  const hasObjectArm = (initializer) => {
    const value = unwrapParens(initializer);
    if (!value) return false;
    if (ts.isConditionalExpression(value)) return hasObjectArm(value.whenTrue) && hasObjectArm(value.whenFalse);
    return ts.isObjectLiteralExpression(value) && value.properties.every(property =>
      ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
      property.name.text !== '__proto__');
  };
  function visit(node) {
    if (node !== bodyNode && isNestedScopeNode(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && hasObjectArm(node.initializer) &&
      (node.parent.flags & ts.NodeFlags.Const)) {
      const symbol = checker.getSymbolAtLocation(node.name);
      if (symbol) initializedObjects.add(symbol);
    }
    if (ts.isReturnStatement(node) && node.expression && ts.isIdentifier(unwrapParens(node.expression))) {
      const symbol = checker.getSymbolAtLocation(unwrapParens(node.expression));
      if (symbol) returnedObjects.add(symbol);
    }
    ts.forEachChild(node, visit);
  }
  visit(bodyNode);
  return new Set([...initializedObjects].filter((symbol) => returnedObjects.has(symbol)));
}
