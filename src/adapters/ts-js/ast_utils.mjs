import path from 'node:path';
import ts from 'typescript';

const NOT_IMPLEMENTED_CLASS_RE = /^(?:NotImplementedError|UnsupportedOperationError|NotSupportedError|UnimplementedError)$/i;
const NOT_IMPLEMENTED_MSG_RE =
  /\b(?:not\s+implemented|unimplemented|not\s+supported|unsupported\s+operation|method\s+not\s+implemented|must\s+be\s+implemented)\b/i;
const DIRECTIVE_SUPPRESSION_LINE_RE = /^\s*\/\/\s*@ts-(?:expect-error|ignore)\b/;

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

export function extractCommentsFromSource(sourceFile, sourceText) {
  const comments = [];
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, sourceText);
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const start = scanner.getTokenPos();
      comments.push({
        text: scanner.getTokenText(),
        line: getLineNumber(sourceFile, start),
        pos: start,
        end: scanner.getTextPos(),
      });
    }
    token = scanner.scan();
  }
  return comments;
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

export function isTypeGuardFunction(fnNode) {
  return Boolean(fnNode.type && ts.isTypePredicateNode(fnNode.type));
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
    const ctorName = inner.expression.getText();
    if (NOT_IMPLEMENTED_CLASS_RE.test(ctorName)) return true;
    const firstArg = inner.arguments?.[0];
    if (firstArg && isNotImplementedMessageExpr(firstArg)) return true;
  }
  if (isNotImplementedMessageExpr(inner)) return true;
  return false;
}

function isPromiseRejectNotImplemented(expr) {
  const inner = unwrapParens(expr);
  return Boolean(
    inner &&
      ts.isCallExpression(inner) &&
      ts.isPropertyAccessExpression(inner.expression) &&
      inner.expression.expression.getText() === 'Promise' &&
      inner.expression.name.text === 'reject' &&
      inner.arguments[0] &&
      isNotImplementedErrorExpr(inner.arguments[0]),
  );
}

export function isThrowingNotImplemented(bodyNode) {
  if (!bodyNode) return false;
  if (!ts.isBlock(bodyNode)) {
    return isPromiseRejectNotImplemented(bodyNode);
  }
  if (bodyNode.statements.length === 0 || bodyNode.statements.length > 4) return false;
  const last = bodyNode.statements[bodyNode.statements.length - 1];
  if (ts.isThrowStatement(last) && last.expression) {
    return isNotImplementedErrorExpr(last.expression);
  }
  if (ts.isReturnStatement(last) && last.expression) {
    return isPromiseRejectNotImplemented(last.expression);
  }
  return false;
}

export function isEmptyNoopBody(bodyNode) {
  if (!bodyNode || !ts.isBlock(bodyNode)) return false;
  if (bodyNode.statements.length === 0) return true;
  if (bodyNode.statements.length === 1) {
    const stmt = bodyNode.statements[0];
    if (ts.isReturnStatement(stmt)) {
      if (!stmt.expression) return true;
      const inner = unwrapParens(stmt.expression);
      if (inner.kind === ts.SyntaxKind.UndefinedKeyword) return true;
      if (ts.isIdentifier(inner) && inner.text === 'undefined') return true;
    }
  }
  return false;
}

function isUnsafeAnyCast(expr) {
  const inner = unwrapParens(expr);
  if (!inner) return false;
  if (ts.isAsExpression(inner)) {
    if (inner.type.kind === ts.SyntaxKind.AnyKeyword) return true;
    const sub = unwrapParens(inner.expression);
    if (ts.isAsExpression(sub) && sub.type.kind === ts.SyntaxKind.UnknownKeyword) {
      return true;
    }
  }
  if (ts.isTypeAssertionExpression(inner) && inner.type.kind === ts.SyntaxKind.AnyKeyword) {
    return true;
  }
  return false;
}

export function hasContractBypass(memberNode, bodyNode, sourceFile, sourceText, allComments) {
  const leadingRanges = ts.getLeadingCommentRanges(sourceText, memberNode.getFullStart()) ?? [];
  for (const range of leadingRanges) {
    if (range.kind !== ts.SyntaxKind.SingleLineCommentTrivia) continue;
    const text = sourceText.slice(range.pos, range.end);
    if (DIRECTIVE_SUPPRESSION_LINE_RE.test(text)) {
      return '@ts-expect-error/@ts-ignore on method declaration';
    }
  }

  if (!bodyNode) return null;

  const bodyStartLine = getLineNumber(sourceFile, bodyNode.getStart(sourceFile));
  const bodyEndLine = getLineNumber(sourceFile, bodyNode.getEnd());
  const nestedSpans = [];
  let foundReturnCast = null;

  function visitOwnScope(node) {
    if (node !== bodyNode && isNestedScopeNode(node)) {
      nestedSpans.push({
        start: getLineNumber(sourceFile, node.getStart(sourceFile)),
        end: getLineNumber(sourceFile, node.getEnd()),
      });
      return;
    }
    if (!foundReturnCast && ts.isReturnStatement(node) && node.expression && isUnsafeAnyCast(node.expression)) {
      foundReturnCast = 'unsafe any/unknown-double cast on return contract';
      return;
    }
    ts.forEachChild(node, visitOwnScope);
  }

  if (ts.isBlock(bodyNode)) {
    visitOwnScope(bodyNode);
  } else if (isUnsafeAnyCast(bodyNode)) {
    foundReturnCast = 'unsafe any/unknown-double cast on return contract';
  }

  if (foundReturnCast) return foundReturnCast;

  for (const comment of allComments) {
    if (comment.line < bodyStartLine || comment.line > bodyEndLine) continue;
    if (!DIRECTIVE_SUPPRESSION_LINE_RE.test(comment.text)) continue;
    const insideNested = nestedSpans.some((span) => comment.line >= span.start && comment.line <= span.end);
    if (!insideNested) {
      return '@ts-expect-error/@ts-ignore inside method body';
    }
  }

  return null;
}

export function isConstructorNameInControlFlow(node) {
  // Diagnostic fallback guards like `x.constructor.name !== 'Object'` or `x.constructor?.name ? ...`
  // are formatting/display helpers, NOT polymorphic subtype dispatch!
  let curr = node.parent;
  while (curr) {
    if (
      ts.isBinaryExpression(curr) &&
      [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
      ].includes(curr.operatorToken.kind)
    ) {
      const other = curr.left.pos <= node.pos && node.end <= curr.left.end ? curr.right : curr.left;
      if (ts.isStringLiteralLike(other) && /^(?:Object|Function|Error|Array)$/.test(other.text)) {
        return false;
      }
      return true;
    }
    if (ts.isSwitchStatement(curr) && curr.expression.pos <= node.pos && node.end <= curr.expression.end) {
      return true;
    }
    if (ts.isStatement(curr) || isNestedScopeNode(curr)) break;
    curr = curr.parent;
  }
  return false;
}

export function isSwitchExhaustiveNever(switchNode, sourceFile) {
  const defaultClause = switchNode.caseBlock.clauses.find((c) => ts.isDefaultClause(c));
  if (!defaultClause) return false;
  const text = defaultClause.getText(sourceFile);
  return /:\s*never\b|\bassertNever\s*\(|\bexhaustive\w*\s*\(/i.test(text);
}
