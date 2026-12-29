import ts from 'typescript';
import { getLineNumber, unwrapTypeExprs } from './ast_utils.mjs';

function callbackCallee(expr) {
  const callee = unwrapTypeExprs(expr);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return `${callbackCallee(callee.expression)}.${callee.name.text}`;
  if (ts.isCallExpression(callee)) return `${callbackCallee(callee.expression)}()`;
  if (ts.isElementAccessExpression(callee)) {
    const member = unwrapTypeExprs(callee.argumentExpression);
    const key = ts.isIdentifier(member) ? member.text
      : ts.isStringLiteral(member) ? JSON.stringify(member.text)
        : ts.isNumericLiteral(member) ? member.text
          : ts.SyntaxKind[member.kind];
    return `${callbackCallee(callee.expression)}[${key}]`;
  }
  return ts.SyntaxKind[callee.kind];
}

function anonymousCallbackRole(node) {
  let argument = node;
  while (unwrapTypeExprs(argument.parent) === node) argument = argument.parent;
  const parent = argument.parent;
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
    const position = parent.arguments?.indexOf(argument) ?? -1;
    return ['callback', ts.SyntaxKind[parent.kind], callbackCallee(parent.expression), position];
  }
  return ['callback', ts.SyntaxKind[parent.kind]];
}

export function analyzeNestedFunctions(sourceFile, executionOwners, recordFunction) {
  const callbackCounts = new Map();

  function callbackLabel(node, parentOwner) {
    const label = `callback:${getLineNumber(sourceFile, node.getStart(sourceFile))}`;
    const key = `${parentOwner}.${label}`;
    const count = (callbackCounts.get(key) ?? 0) + 1;
    callbackCounts.set(key, count);
    return count === 1 ? label : `${label}#${count}`;
  }

  function analyzeNested(node, parentOwner, parentComparisonPath) {
    const knownOwner = executionOwners.get(node);
    let owner = knownOwner ?? parentOwner;
    let comparisonPath = knownOwner ? undefined : parentComparisonPath;
    if (!knownOwner && ts.isFunctionLike(node) && node.body) {
      const name = node.name?.getText(sourceFile) ??
        (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent)
          ? node.parent.name.getText(sourceFile) : undefined);
      owner = `${parentOwner}.${name ?? callbackLabel(node, parentOwner)}`;
      // Line-based names locate callbacks in reports. Comparison follows their lexical role.
      if (comparisonPath || !name) {
        comparisonPath = [...(comparisonPath ?? [parentOwner]), name ?? anonymousCallbackRole(node)];
      }
      recordFunction(node, owner, node.getStart(sourceFile), node.getEnd(), false, comparisonPath);
    }
    ts.forEachChild(node, (child) => analyzeNested(child, owner, comparisonPath));
  }
  analyzeNested(sourceFile, '<module>');
}
