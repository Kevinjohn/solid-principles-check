import ts from 'typescript';

function wrapper(node) {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isExpressionWithTypeArguments(node);
}

function unwrap(node) {
  while (node && wrapper(node)) node = node.expression;
  return node;
}

function defaultSkipped(call, parameter) {
  const parameters = parameter.parent.parameters;
  const index = parameters.indexOf(parameter) - Number(parameters[0].name.getText() === 'this');
  if (!call.arguments || call.arguments.slice(0, index + 1).some(ts.isSpreadElement)) return false;
  const argument = unwrap(call.arguments[index]);
  if (!argument) return false;
  return ts.isLiteralExpression(argument) || ts.isTemplateExpression(argument) ||
    ts.isPrefixUnaryExpression(argument) || ts.isPostfixUnaryExpression(argument) ||
    ts.isTypeOfExpression(argument) || ts.isDeleteExpression(argument) ||
    argument.kind === ts.SyntaxKind.TrueKeyword || argument.kind === ts.SyntaxKind.FalseKeyword ||
    argument.kind === ts.SyntaxKind.NullKeyword || ts.isObjectLiteralExpression(argument) ||
    ts.isArrayLiteralExpression(argument) || ts.isFunctionExpression(argument) ||
    ts.isArrowFunction(argument) || ts.isNewExpression(argument) || ts.isClassExpression(argument);
}

// Resolve the actual declaration, including shadowed class names and static new this().
function constructionSites(source, checker) {
  const sites = new Map();
  function visit(node) {
    if (ts.isNewExpression(node)) {
      const expression = unwrap(node.expression);
      const value = ts.isClassExpression(expression) ? expression : checker?.getSymbolAtLocation(expression)?.valueDeclaration;
      const target = value && ts.isVariableDeclaration(value) ? unwrap(value.initializer) : value;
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

// A load either executes directly, waits for a call, or depends on an instance field's class.
function initialization(node) {
  for (let child = node; child.parent; child = child.parent) {
    const parent = child.parent;
    if (ts.isComputedPropertyName(child)) continue;
    if (ts.isPropertyDeclaration(parent) && child === parent.initializer &&
        !parent.modifiers?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword)) return parent.parent;
    if (!ts.isFunctionLike(parent)) continue;
    if (!(ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) ||
        parent.asteriskToken || parent.modifiers?.some(mod => mod.kind === ts.SyntaxKind.AsyncKeyword)) return false;
    let expression = parent;
    while (wrapper(expression.parent)) expression = expression.parent;
    const call = expression.parent;
    if (!(ts.isCallExpression(call) || ts.isNewExpression(call)) || call.expression !== expression) return false;
    if (ts.isParameter(child) && child.initializer && child.initializer.pos <= node.pos && defaultSkipped(call, child)) return false;
  }
  return true;
}

export function createLoadClassifier(source, checker) {
  let sites;
  return function eagerLoad(node, dynamic) {
    if (dynamic) {
      while (wrapper(node.parent)) node = node.parent;
      if (!ts.isAwaitExpression(node.parent)) return false;
    }
    const owner = initialization(node);
    if (typeof owner === 'boolean') return owner;
    sites ??= constructionSites(source, checker);
    // Follow transitive field construction once per class, even for recursive definitions.
    const pending = new Set([owner]);
    for (const current of pending) {
      for (const site of sites.get(current) ?? []) {
        const enclosing = initialization(site);
        if (enclosing === true) return true;
        if (enclosing) pending.add(enclosing);
      }
    }
    return false;
  };
}
