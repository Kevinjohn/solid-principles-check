import path from 'node:path';
import ts from 'typescript';

const NOT_IMPLEMENTED_CLASS_RE = /^(?:NotImplementedError|UnsupportedOperationError|NotSupportedError|UnimplementedError)$/i;
const NOT_IMPLEMENTED_MSG_RE =
  /\b(?:not\s+implemented|unimplemented|not\s+supported|unsupported(?:\s+operation)?|method\s+not\s+implemented|must\s+be\s+implemented)\b/i;
const DIRECTIVE_SUPPRESSION_LINE_RE = /^\s*\/\/\s*@ts-(?:expect-error|ignore)\b/;
const UNWRAP_UTILITY_TYPES = new Set(['Readonly', 'Partial', 'Required', 'NonNullable', 'Awaited']);

const SCRIPT_KIND_BY_EXT = Object.freeze({
  '.tsx': ts.ScriptKind.TSX,
  '.jsx': ts.ScriptKind.JSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
});

export function isKnownGlobal(identifier, checker) {
  const symbol = checker.getSymbolAtLocation(identifier);
  // The snapshot checker may omit standard TypeScript libraries. Its lexical
  // bindings can still distinguish a shadowing declaration from a global name.
  return !symbol?.declarations?.length || symbol.declarations.some(declaration => {
    const source = declaration.getSourceFile();
    return source.hasNoDefaultLib && /(?:^|[\\/])typescript[\\/]lib[\\/]lib\.[^\\/]+\.d\.ts$/i.test(source.fileName);
  });
}

export function getLineNumber(sourceFile, pos) {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

export function getScriptKind(relPath) {
  return SCRIPT_KIND_BY_EXT[path.extname(relPath).toLowerCase()] ?? ts.ScriptKind.TS;
}

function literalValue(expression) {
  const node = unwrapTypeExprs(expression);
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(literalValue);
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.every(property => ts.isPropertyAssignment(property) &&
      !ts.isComputedPropertyName(property.name) && literalValue(property.initializer));
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand);
  }
  return ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword;
}

// A single literal table can be very large without containing any behavior.
export function isLiteralTable(sourceFile) {
  if (sourceFile.statements.length !== 1) return false;
  const statement = sourceFile.statements[0];
  let value;
  if (ts.isExportAssignment(statement)) value = statement.expression;
  if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
    const declaration = statement.declarationList.declarations[0];
    if (ts.isIdentifier(declaration.name)) value = declaration.initializer;
  }
  const root = unwrapTypeExprs(value);
  return Boolean(root && (ts.isObjectLiteralExpression(root) || ts.isArrayLiteralExpression(root)) && literalValue(root));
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

/**
 * Extracts the underlying contract type name, unwrapping nullable unions (`Port | null | undefined`)
 * and transparent utility wrappers (`Readonly<Port>`, `Partial<Port>`), while preserving narrowed
 * types like `Pick<Port, 'a'>` so intentional narrowing never triggers false ISP findings.
 */
export function unwrapTypeName(typeNode, sourceFile, depth = 0) {
  if (!typeNode || depth > 4) return null;
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return unwrapTypeName(typeNode.type, sourceFile, depth + 1);
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const name = typeNode.typeName.getText(sourceFile);
    if (UNWRAP_UTILITY_TYPES.has(name) && typeNode.typeArguments?.[0]) {
      return unwrapTypeName(typeNode.typeArguments[0], sourceFile, depth + 1);
    }
    return name;
  }
  if (ts.isUnionTypeNode(typeNode)) {
    const nonNullish = typeNode.types.filter((t) => {
      if (
        t.kind === ts.SyntaxKind.NullKeyword ||
        t.kind === ts.SyntaxKind.UndefinedKeyword ||
        t.kind === ts.SyntaxKind.VoidKeyword
      ) {
        return false;
      }
      if (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword) {
        return false;
      }
      return true;
    });
    if (nonNullish.length === 1) {
      return unwrapTypeName(nonNullish[0], sourceFile, depth + 1);
    }
  }
  return null;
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

export function isMemberProtected(memberNode) {
  return Boolean(memberNode.modifiers?.some((m) => m.kind === ts.SyntaxKind.ProtectedKeyword));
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

function isPromiseRejectNotImplemented(expr, checker) {
  const inner = unwrapParens(expr);
  if (
    !inner || !ts.isCallExpression(inner) || !ts.isPropertyAccessExpression(inner.expression) ||
    !ts.isIdentifier(inner.expression.expression) || inner.expression.expression.text !== 'Promise' ||
    inner.expression.name.text !== 'reject' || !inner.arguments[0] || !isNotImplementedErrorExpr(inner.arguments[0]) || !checker
  ) return false;
  const symbol = checker.getSymbolAtLocation(inner.expression.expression);
  return Boolean(symbol?.declarations?.length && symbol.declarations.every((declaration) => declaration.getSourceFile().isDeclarationFile));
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

function hasDeclarationDirectiveSuppression(memberNode, sourceFile, sourceText, allComments) {
  const leadingRanges = ts.getLeadingCommentRanges(sourceText, memberNode.getFullStart()) ?? [];
  for (const range of leadingRanges) {
    if (range.kind !== ts.SyntaxKind.SingleLineCommentTrivia) continue;
    const text = sourceText.slice(range.pos, range.end);
    if (DIRECTIVE_SUPPRESSION_LINE_RE.test(text)) {
      return true;
    }
  }

  const startLine = getLineNumber(sourceFile, memberNode.getStart(sourceFile));
  const nameStartPos = memberNode.name ? memberNode.name.getStart(sourceFile) : memberNode.getStart(sourceFile);
  const nameLine = getLineNumber(sourceFile, nameStartPos);
  for (const comment of allComments) {
    if (comment.line < startLine || comment.line > nameLine) continue;
    if (DIRECTIVE_SUPPRESSION_LINE_RE.test(comment.text)) {
      return true;
    }
  }
  return false;
}

export function hasContractBypass(memberNode, bodyNode, sourceFile, sourceText, allComments) {
  if (hasDeclarationDirectiveSuppression(memberNode, sourceFile, sourceText, allComments)) {
    return '@ts-expect-error/@ts-ignore on method declaration';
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

export function isSwitchExhaustiveNever(switchNode, checker) {
  const defaultClause = switchNode.caseBlock.clauses.find(ts.isDefaultClause);
  if (!defaultClause || !checker) return false;

  function checksDiscriminant(node) {
    if (node !== defaultClause && isNestedScopeNode(node)) return false;
    let expression;
    if (ts.isVariableDeclaration(node) && node.type?.kind === ts.SyntaxKind.NeverKeyword) {
      expression = node.initializer;
    } else if (ts.isSatisfiesExpression(node) && node.type.kind === ts.SyntaxKind.NeverKeyword) {
      expression = node.expression;
    } else if (ts.isCallExpression(node)) {
      const signature = checker.getResolvedSignature(node);
      const parameter = signature?.getParameters()[0];
      if (parameter && checker.getTypeOfSymbolAtLocation(parameter, node).flags & ts.TypeFlags.Never) {
        expression = node.arguments[0];
      }
    }
    if (expression && expression.getText() === switchNode.expression.getText() &&
      checker.getTypeAtLocation(expression).flags & ts.TypeFlags.Never) return true;
    return Boolean(ts.forEachChild(node, checksDiscriminant));
  }

  return checksDiscriminant(defaultClause);
}

// A source position keeps homonymous contract members separate across project programs.
export function memberDeclarationKey(declaration) {
  return JSON.stringify([declaration.getSourceFile().fileName, declaration.getStart()]);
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
