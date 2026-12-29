import ts from 'typescript';
import { isKnownGlobal } from './ast_utils.mjs';

// Recognize a closed list of settings copied into a fresh record. Keep the
// underlying reads in the IR so a moved dependency cannot earn resolution credit.
export function isEnvironmentProjection(fn, reads, checker) {
  if (!checker || fn.parameters.length || !ts.isBlock(fn.body) || fn.body.statements.length !== 3 ||
      !reads.length || !reads.every(read => read.detail === 'process.env[computed]')) return false;
  const [init, loop, result] = fn.body.statements;
  if (!ts.isVariableStatement(init) || !ts.isForOfStatement(loop) || !ts.isReturnStatement(result) ||
      !result.expression || !ts.isIdentifier(result.expression) || !ts.isVariableDeclarationList(loop.initializer) ||
      !ts.isArrayLiteralExpression(loop.expression) || !loop.expression.elements.length ||
      !loop.expression.elements.every(ts.isStringLiteralLike)) return false;

  function binding(list) {
    if (!(list.flags & ts.NodeFlags.Const) || list.declarations.length !== 1) return undefined;
    const declaration = list.declarations[0];
    return ts.isIdentifier(declaration.name) ? declaration : undefined;
  }
  const record = binding(init.declarationList);
  const key = binding(loop.initializer);
  const refersTo = (node, declaration) =>
    ts.isIdentifier(node) && checker.getSymbolAtLocation(node)?.valueDeclaration === declaration;
  if (!key || !record?.initializer || !ts.isObjectLiteralExpression(record.initializer) ||
      record.initializer.properties.length || !refersTo(result.expression, record)) return false;

  const isKey = node => refersTo(node, key) ||
    (ts.isCallExpression(node) && !node.arguments.length && ts.isPropertyAccessExpression(node.expression) &&
      ['toLowerCase', 'toUpperCase'].includes(node.expression.name.text) && refersTo(node.expression.expression, key));
  const selectors = new Set();
  const values = new Set();
  function isCondition(node) {
    if (!ts.isBinaryExpression(node)) return false;
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.BarBarToken) return isCondition(node.left) && isCondition(node.right);
    if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) return isKey(node.left) && ts.isStringLiteralLike(node.right);
    if (op !== ts.SyntaxKind.ExclamationEqualsToken && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return false;
    return (node.right.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(node.right) && node.right.text === 'undefined')) && isValue(node.left);
  }
  function isValue(node) {
    if (ts.isIdentifier(node)) return values.has(checker.getSymbolAtLocation(node)?.valueDeclaration);
    if (ts.isConditionalExpression(node)) return isCondition(node.condition) && isValue(node.whenTrue) && isValue(node.whenFalse);
    if (ts.isCallExpression(node)) return ts.isIdentifier(node.expression) &&
      (node.expression.text === 'parseBoolean' ||
        (/^(?:Number|Boolean|String|parseInt|parseFloat)$/.test(node.expression.text) && isKnownGlobal(node.expression, checker))) &&
      node.arguments.length === 1 && isValue(node.arguments[0]);
    if (!ts.isElementAccessExpression(node) || !ts.isPropertyAccessExpression(node.expression) ||
        node.expression.name.text !== 'env' || !ts.isIdentifier(node.expression.expression) ||
        node.expression.expression.text !== 'process') return false;
    const index = node.argumentExpression;
    return isSelector(index) || (ts.isIdentifier(index) && selectors.has(checker.getSymbolAtLocation(index)?.valueDeclaration));
  }
  function isSelector(node) {
    return isKey(node) || (ts.isTemplateExpression(node) && node.templateSpans.every(span => isKey(span.expression)));
  }
  const statements = ts.isBlock(loop.statement) ? loop.statement.statements : [loop.statement];
  for (const statement of statements.slice(0, -1)) {
    if (!ts.isVariableStatement(statement)) return false;
    const local = binding(statement.declarationList);
    if (!local?.initializer) return false;
    if (isSelector(local.initializer)) selectors.add(local);
    else if (isValue(local.initializer)) values.add(local);
    else return false;
  }
  let write = statements.at(-1);
  if (!write) return false;
  if (ts.isIfStatement(write) && !write.elseStatement && isCondition(write.expression)) write = write.thenStatement;
  if (ts.isBlock(write) && write.statements.length === 1) write = write.statements[0];
  if (!ts.isExpressionStatement(write) || !ts.isBinaryExpression(write.expression)) return false;
  const { left, operatorToken, right } = write.expression;
  return operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isElementAccessExpression(left) &&
    refersTo(left.expression, record) && isKey(left.argumentExpression) && isValue(right);
}
