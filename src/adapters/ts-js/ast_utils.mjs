import path from 'node:path';
import ts from 'typescript';

const NOT_IMPLEMENTED_MSG_RE =
  /\b(?:not\s+implemented|unimplemented|not\s+supported|unsupported(?:\s+operation)?|method\s+not\s+implemented|must\s+be\s+implemented)\b/i;

const SCRIPT_KIND_BY_EXT = Object.freeze({
  '.tsx': ts.ScriptKind.TSX,
  '.jsx': ts.ScriptKind.JSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
});

export function getLineNumber(sourceFile, pos) {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

// Git and the supplied source use LF boundaries. TypeScript also counts
// standalone CR and Unicode separators, even inside a string literal.
const snapshotLines = new WeakMap();
export function getReviewLineNumber(sourceFile, pos) {
  let lines = snapshotLines.get(sourceFile);
  if (!lines) {
    let line = 1;
    lines = sourceFile.getLineStarts().map(start =>
      start && sourceFile.text[start - 1] === '\n' ? ++line : line);
    snapshotLines.set(sourceFile, lines);
  }
  return lines[getLineNumber(sourceFile, pos) - 1];
}

export function getScriptKind(relPath) {
  return SCRIPT_KIND_BY_EXT[path.extname(relPath).toLowerCase()] ?? ts.ScriptKind.TS;
}

export function countCodeLines(sourceText) {
  let count = 0;
  for (const line of sourceText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('*/')) {
      continue;
    }
    count += 1;
  }
  return count;
}

/**
 * Extracts real comment trivia from the parsed AST rather than a standalone scanner,
 * so JSX apostrophes and regex literals like `/\/\//` never corrupt comment discovery.
 */
export function extractCommentsFromSource(sourceFile, sourceText) {
  const seen = new Map();
  const jsxTextRanges = [];

  function recordRanges(ranges) {
    if (!ranges) return;
    for (const range of ranges) {
      if (seen.has(range.pos)) continue;
      seen.set(range.pos, {
        text: sourceText.slice(range.pos, range.end),
        line: getLineNumber(sourceFile, range.pos),
        pos: range.pos,
        end: range.end,
      });
    }
  }

  function visit(node) {
    if (ts.isJsxText(node)) jsxTextRanges.push({ start: node.pos, end: node.end });
    recordRanges(ts.getLeadingCommentRanges(sourceText, node.pos));
    recordRanges(ts.getTrailingCommentRanges(sourceText, node.end));
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return [...seen.values()]
    .filter(comment => !jsxTextRanges.some(range => comment.pos >= range.start && comment.pos < range.end))
    .sort((a, b) => a.pos - b.pos);
}

export function unwrapTypeName(node, sourceFile) {
  return node && ts.isTypeReferenceNode(node) ? node.typeName.getText(sourceFile) : null;
}

export function isNestedScopeNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

export function unwrapParens(expr) {
  let current = expr;
  while (current && ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

export function isMemberPrivate(memberNode, sourceFile) {
  if (memberNode.modifiers?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword)) return true;
  if (memberNode.name && ts.isPrivateIdentifier(memberNode.name)) return true;
  const nameText = memberNode.name ? memberNode.name.getText(sourceFile) : '';
  return nameText.startsWith('#');
}

function isNotImplementedMessageExpr(expr) {
  const inner = unwrapParens(expr);
  if (!inner) return false;
  if (ts.isStringLiteralLike(inner)) {
    return NOT_IMPLEMENTED_MSG_RE.test(inner.text);
  }
  if (ts.isTemplateExpression(inner)) {
    const rawParts = [inner.head.text, ...inner.templateSpans.map((s) => s.literal.text)].join(' ');
    return NOT_IMPLEMENTED_MSG_RE.test(rawParts);
  }
  return false;
}

function isNotImplementedErrorExpr(expr) {
  const inner = unwrapParens(expr);
  if (!inner) return false;
  if (ts.isNewExpression(inner)) {
    const firstArg = inner.arguments?.[0];
    if (firstArg && isNotImplementedMessageExpr(firstArg)) return true;
  }
  if (isNotImplementedMessageExpr(inner)) return true;
  return false;
}

function isPromiseRejectNotImplemented(expr, checker) {
  const inner = unwrapParens(expr);
  if (
    !inner || !ts.isCallExpression(inner) || !ts.isPropertyAccessExpression(inner.expression) ||
    !ts.isIdentifier(inner.expression.expression) || inner.expression.expression.text !== 'Promise' ||
    inner.expression.name.text !== 'reject' || !inner.arguments[0] || !isNotImplementedErrorExpr(inner.arguments[0]) || !checker
  ) return false;
  const symbol = checker.getSymbolAtLocation(inner.expression.expression);
  return !symbol || Boolean(symbol.declarations?.length && symbol.declarations.every((declaration) => declaration.getSourceFile().isDeclarationFile));
}

export function isThrowingNotImplemented(bodyNode, checker) {
  if (!bodyNode) return false;
  if (!ts.isBlock(bodyNode)) {
    return isPromiseRejectNotImplemented(bodyNode, checker);
  }
  const last = bodyNode.statements.at(-1);
  if (!last) return false;
  const prefix = bodyNode.statements.slice(0, -1);
  if (!prefix.every((stmt) => ts.isExpressionStatement(stmt) || ts.isVariableStatement(stmt) || ts.isEmptyStatement(stmt))) {
    return false;
  }
  if (ts.isThrowStatement(last) && last.expression) {
    return isNotImplementedErrorExpr(last.expression);
  }
  if (ts.isReturnStatement(last) && last.expression) {
    return isPromiseRejectNotImplemented(last.expression, checker);
  }
  return false;
}

export function unwrapTypeExprs(expr) {
  let current = expr;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}
