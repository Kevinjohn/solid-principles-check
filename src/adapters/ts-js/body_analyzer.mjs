import ts from 'typescript';
import { getLineNumber, isNestedScopeNode, unwrapTypeName } from './ast_utils.mjs';

export function extractParamSpecs(parameters, sourceFile) {
  return (parameters ?? []).map((parameter, index) => ({
    name: ts.isIdentifier(parameter.name) ? parameter.name.text : `param${index}`,
    typeName: unwrapTypeName(parameter.type, sourceFile),
  }));
}

function isComplexityNode(node) {
  return ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isForStatement(node) ||
    ts.isForInStatement(node) || ts.isForOfStatement(node) || ts.isWhileStatement(node) ||
    ts.isDoStatement(node) || ts.isCaseClause(node) || ts.isCatchClause(node) ||
    (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind));
}

// Count each function's own executable lines and branches. Nested functions
// receive their own entries through analyzeNestedFunctions.
export function analyzeMethodBody(bodyNode, sourceFile, importByBinding = new Map(), checker = null) {
  const lines = new Set();
  const imports = new Set();
  const instantiations = [];
  let complexity = 1;
  if (!bodyNode) return { codeLines: 0, complexity, importedUsed: [], instantiations };

  function recordLines(node) {
    if (node !== bodyNode && isNestedScopeNode(node)) return;
    if (ts.isJsxElement(node) || ts.isJsxFragment(node) || ts.isJsxSelfClosingElement(node)) {
      let expression = node;
      while (ts.isParenthesizedExpression(expression.parent)) expression = expression.parent;
      if (!ts.isReturnStatement(expression.parent)) lines.add(getLineNumber(sourceFile, expression.getStart(sourceFile)));
      return;
    }
    const children = node.getChildren(sourceFile);
    if (children.length) {
      for (const child of children) recordLines(child);
    } else if (node.kind > ts.SyntaxKind.LastTriviaToken && ![
      ts.SyntaxKind.OpenBraceToken, ts.SyntaxKind.CloseBraceToken, ts.SyntaxKind.SemicolonToken,
      ts.SyntaxKind.OpenParenToken, ts.SyntaxKind.CloseParenToken, ts.SyntaxKind.CommaToken,
      ts.SyntaxKind.EndOfFileToken,
    ].includes(node.kind) && node.getWidth(sourceFile)) {
      lines.add(getLineNumber(sourceFile, node.getStart(sourceFile)));
    }
  }

  function visit(node) {
    if (node !== bodyNode && isNestedScopeNode(node)) return;
    if (isComplexityNode(node)) complexity += 1;
    if (ts.isIdentifier(node) && importByBinding.has(node.text)) {
      const parent = node.parent;
      const isPropertyName = (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node;
      const symbol = checker?.getSymbolAtLocation(node);
      if (!isPropertyName && (!checker || Boolean(symbol?.flags & ts.SymbolFlags.Alias))) imports.add(node.text);
    }
    if (ts.isNewExpression(node)) {
      const target = node.expression.getText(sourceFile);
      instantiations.push({ targetName: target, line: getLineNumber(sourceFile, node.getStart(sourceFile)) });
    }
    ts.forEachChild(node, visit);
  }

  recordLines(bodyNode);
  if (bodyNode.parent && ts.isFunctionLike(bodyNode.parent) && bodyNode.parent.body === bodyNode) {
    for (const parameter of bodyNode.parent.parameters) if (parameter.initializer) visit(parameter.initializer);
  }
  visit(bodyNode);
  return { codeLines: lines.size, complexity, importedUsed: [...imports], instantiations };
}
