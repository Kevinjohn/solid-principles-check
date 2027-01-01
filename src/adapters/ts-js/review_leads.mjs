import ts from 'typescript';
import { getReviewLineNumber, unwrapTypeExprs } from './ast_utils.mjs';

function outerExpression(node) {
  while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent) ||
      ts.isAsExpression(node.parent) || ts.isTypeAssertionExpression(node.parent) ||
      ts.isSatisfiesExpression(node.parent)) node = node.parent;
  return node;
}

function accessKind(node) {
  let current = outerExpression(node);
  while (current.parent.expression === current &&
      (ts.isPropertyAccessExpression(current.parent) || ts.isElementAccessExpression(current.parent))) {
    current = outerExpression(current.parent);
  }
  const parent = current.parent;
  if (ts.isBinaryExpression(parent) && parent.left === current && ts.isAssignmentOperator(parent.operatorToken.kind)) {
    return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 'write' : 'read/write';
  }
  if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
      [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator)) return 'read/write';
  if (ts.isDeleteExpression(parent) || ts.isAssignmentTarget(current)) return 'write';
  return 'read';
}

function requiredMembers(parameter, checker) {
  if (parameter.dotDotDotToken || parameter.questionToken || parameter.initializer ||
      (ts.isIdentifier(parameter.name) && parameter.name.text === 'this') ||
      (ts.isIdentifier(parameter.name) && ts.isParameterPropertyDeclaration(parameter, parameter.parent))) return;
  const type = checker.getTypeAtLocation(parameter);
  const apparentType = checker.getBaseConstraintOfType(type) ?? type;
  if (!(apparentType.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return;
  if (checker.getIndexInfosOfType(apparentType).length) return;
  const properties = checker.getPropertiesOfType(apparentType).filter(property => !(property.flags & ts.SymbolFlags.Optional));
  if (properties.length < 2) return;
  return new Set(properties.map(property => property.getName()));
}

function singleMember(pattern) {
  if (!ts.isObjectBindingPattern(pattern) || pattern.elements.length !== 1) return;
  const element = pattern.elements[0];
  if (element.dotDotDotToken || element.initializer || !ts.isIdentifier(element.name)) return;
  const property = element.propertyName ?? element.name;
  if (ts.isIdentifier(property) || ts.isStringLiteralLike(property)) return property.text;
}

function directRead(node) {
  const current = outerExpression(node);
  const parent = current.parent;
  if (ts.isVariableDeclaration(parent) && parent.initializer === current) return singleMember(parent.name);
  if (parent.expression !== current || accessKind(current) !== 'read') return;
  if (ts.isPropertyAccessExpression(parent)) return parent.name.text;
  if (ts.isElementAccessExpression(parent)) {
    const key = unwrapTypeExprs(parent.argumentExpression);
    if (ts.isStringLiteralLike(key)) return key.text;
  }
}

function environmentRead(node, checker) {
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== 'env' ||
      !ts.isIdentifier(node.expression) || accessKind(node) === 'write') return false;
  const symbol = checker.getSymbolAtLocation(node.expression);
  const local = symbol?.declarations?.find(decl =>
    !decl.getSourceFile().isDeclarationFile &&
    (!ts.isIdentifier(decl) || ts.isDeclarationName(decl)));
  // A snapshot can omit Node ambient types. Only accept a local binding
  // when it comes from Node's process module.
  if (!local) return node.expression.text === 'process';
  let specifier;
  if (ts.isImportClause(local) || ts.isNamespaceImport(local) ||
      (ts.isImportSpecifier(local) && local.propertyName?.text === 'default')) {
    specifier = ts.findAncestor(local, ts.isImportDeclaration)?.moduleSpecifier;
  } else if (ts.isVariableDeclaration(local) && local.initializer && ts.isCallExpression(local.initializer)) {
    const { expression, arguments: args } = local.initializer;
    if (!ts.isIdentifier(expression) || expression.text !== 'require' || args.length !== 1 ||
        checker.getSymbolAtLocation(expression)?.declarations?.some(decl => !decl.getSourceFile().isDeclarationFile)) return false;
    specifier = args[0];
  }
  return Boolean(specifier && ts.isStringLiteral(specifier) && ['process', 'node:process'].includes(specifier.text));
}

export function reviewLeads(source, checker) {
  const parameters = new Map();
  const shared = new Map();
  const facts = new Map();
  const lineOf = node => getReviewLineNumber(source, node.getStart(source));
  const add = fact => facts.set(JSON.stringify(fact), fact);

  function addBinding(name) {
    if (ts.isIdentifier(name)) {
      const symbol = checker.getSymbolAtLocation(name);
      if (symbol) shared.set(symbol, lineOf(name));
    } else {
      for (const element of name.elements) if (ts.isBindingElement(element)) addBinding(element.name);
    }
  }

  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || statement.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Using)) continue;
    for (const declaration of statement.declarationList.declarations) addBinding(declaration.name);
  }

  function registerParameter(parameter) {
    if (!parameter.type && (ts.isArrowFunction(parameter.parent) || ts.isFunctionExpression(parameter.parent)) &&
        checker.getContextualType(parameter.parent)) return;
    const members = requiredMembers(parameter, checker);
    if (!members) return;
    const name = parameter.name;
    if (ts.isIdentifier(name)) {
      const symbol = checker.getSymbolAtLocation(name);
      if (symbol) parameters.set(symbol, { name, members });
    } else {
      const member = singleMember(name);
      if (members.has(member)) add({ ruleId: 'SOLID-I02', line: lineOf(name),
        parameter: name.getText(source), requiredCount: members.size, member });
    }
  }

  function inspectReference(node) {
    const parent = node.parent;
    const shorthand = ts.isShorthandPropertyAssignment(parent) && parent.name === node;
    if (!shorthand && ts.isDeclarationName(node)) return;
    const symbol = shorthand ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
    const parameter = parameters.get(symbol);
    if (parameter) {
      const member = directRead(node);
      if (!parameter.members.has(member) || (parameter.member !== undefined && parameter.member !== member)) {
        parameters.delete(symbol);
      } else parameter.member = member;
    }
    if (shared.has(symbol)) {
      add({ ruleId: 'SOLID-D06', line: lineOf(node), binding: node.text,
        declarationLine: shared.get(symbol), access: accessKind(node) });
    }
  }

  function visit(node, insideFunction = false) {
    // `input.read<number>` and `extends mixin(ctx)` contain runtime expressions
    // represented beneath TypeScript type-shaped nodes. Visit only those expressions.
    if (ts.isExpressionWithTypeArguments(node)) {
      if (!ts.isHeritageClause(node.parent) ||
          (node.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(node.parent.parent))) {
        visit(node.expression, insideFunction);
      }
      return;
    }
    if (ts.isTypeNode(node)) return;
    if (ts.isFunctionLike(node) && node.body) {
      for (const parameter of node.parameters) registerParameter(parameter);
      // Computed keys run in the surrounding scope when defining a method.
      ts.forEachChild(node, child => visit(child, child === node.name ? insideFunction : true));
      return;
    }
    if (insideFunction && ts.isIdentifier(node) && (shared.size || parameters.size)) inspectReference(node);
    if (environmentRead(node, checker)) add({ ruleId: 'SOLID-D05', line: lineOf(node) });
    ts.forEachChild(node, child => visit(child, insideFunction));
  }
  visit(source);
  for (const { name, members, member } of parameters.values()) {
    if (member !== undefined) add({ ruleId: 'SOLID-I02', line: lineOf(name),
      parameter: name.text, requiredCount: members.size, member });
  }
  return [...facts.values()].sort((a, b) => a.line - b.line || a.ruleId.localeCompare(b.ruleId));
}
