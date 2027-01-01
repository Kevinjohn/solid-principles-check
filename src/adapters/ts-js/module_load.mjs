import ts from 'typescript';
import { unwrapTypeExprs } from './ast_utils.mjs';

function enclosingExpression(node) {
  while (ts.isParenthesizedExpression(node.parent) || ts.isAsExpression(node.parent) ||
    ts.isTypeAssertionExpression(node.parent) || ts.isSatisfiesExpression(node.parent) ||
    ts.isNonNullExpression(node.parent)) node = node.parent;
  return node;
}

function definitelySuppliesParameter(call, parameterIndex) {
  if (!call.arguments || call.arguments.slice(0, parameterIndex + 1).some(ts.isSpreadElement)) return false;
  const argument = unwrapTypeExprs(call.arguments[parameterIndex]);
  if (!argument) return false;
  return ts.isStringLiteralLike(argument) || ts.isNumericLiteral(argument) ||
    argument.kind === ts.SyntaxKind.TrueKeyword || argument.kind === ts.SyntaxKind.FalseKeyword ||
    argument.kind === ts.SyntaxKind.NullKeyword || ts.isObjectLiteralExpression(argument) ||
    ts.isArrayLiteralExpression(argument) || ts.isFunctionExpression(argument) ||
    ts.isArrowFunction(argument) || ts.isNewExpression(argument) || ts.isClassExpression(argument);
}

// Look up same-file construction sites only for loads inside instance fields.
function constructionSites(source, checker) {
  const sites = new Map();
  function visit(node) {
    if (ts.isNewExpression(node)) {
      const expression = unwrapTypeExprs(node.expression);
      const value = ts.isIdentifier(expression) ? checker?.getSymbolAtLocation(expression)?.valueDeclaration : expression;
      const target = value && ts.isVariableDeclaration(value) ? unwrapTypeExprs(value.initializer) : value;
      if (target && ts.isClassLike(target) && target.getSourceFile() === source) {
        if (!sites.has(target)) sites.set(target, []);
        sites.get(target).push(node);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return sites;
}

export function createLoadClassifier(source, checker) {
  let sites;
  return function eagerLoad(node, dynamic, visited) {
    if (dynamic && !ts.isAwaitExpression(enclosingExpression(node).parent)) return false;
    for (let child = node; child.parent; child = child.parent) {
      const parent = child.parent;
      // Computed keys run at definition time, including method names.
      if (ts.isComputedPropertyName(child)) continue;
      if (ts.isPropertyDeclaration(parent) && child === parent.initializer &&
          !parent.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword)) {
        const owner = parent.parent;
        visited ??= new Set();
        if (visited.has(owner)) return false;
        visited.add(owner);
        sites ??= constructionSites(source, checker);
        return Boolean(sites.get(owner)?.some(site => eagerLoad(site, false, visited)));
      }
      if (!ts.isFunctionLike(parent)) continue;
      if (dynamic || !(ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) ||
          parent.asteriskToken || parent.modifiers?.some(mod => mod.kind === ts.SyntaxKind.AsyncKeyword)) return false;
      const expression = enclosingExpression(parent);
      const call = expression.parent;
      if (!(ts.isCallExpression(call) || ts.isNewExpression(call)) || call.expression !== expression) return false;
      if (ts.isParameter(child) && child.initializer && child.initializer.pos <= node.pos &&
          definitelySuppliesParameter(call, parent.parameters.indexOf(child))) return false;
    }
    return true;
  };
}
