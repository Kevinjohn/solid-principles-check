import ts from 'typescript';
import { getLineNumber, unwrapTypeExprs } from './ast_utils.mjs';

function accessKind(node) {
  const parent = node.parent;
  if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node ||
      ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent)) {
    return accessKind(parent);
  }
  if (ts.isBinaryExpression(parent) && parent.left === node && ts.isAssignmentOperator(parent.operatorToken.kind)) {
    return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 'write' : 'read/write';
  }
  if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
      [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator)) return 'read/write';
  // TypeScript follows nested assignment patterns but excludes computed keys and defaults.
  if (ts.isDeleteExpression(parent) || ts.isAssignmentTarget(node)) return 'write';
  return 'read';
}

function requiredMembers(parameter, checker) {
  if (!ts.isIdentifier(parameter.name) || parameter.dotDotDotToken || parameter.questionToken ||
      parameter.initializer || parameter.name.text === 'this' || ts.isParameterPropertyDeclaration(parameter, parameter.parent)) return;
  const type = checker.getTypeAtLocation(parameter);
  if (!(type.flags & ts.TypeFlags.Object) || checker.getIndexInfosOfType(type).length) return;
  const properties = checker.getPropertiesOfType(type);
  if (properties.length < 2 || properties.some(property => property.flags & ts.SymbolFlags.Optional)) return;
  return new Set(properties.map(property => property.getName()));
}

function directRead(node) {
  const parent = node.parent;
  if (parent.expression !== node || accessKind(node) !== 'read') return;
  if (ts.isPropertyAccessExpression(parent)) return parent.name.text;
  if (ts.isElementAccessExpression(parent)) {
    const key = unwrapTypeExprs(parent.argumentExpression);
    if (ts.isStringLiteralLike(key)) return key.text;
  }
}

function environmentRead(node, checker) {
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== 'env' ||
      !ts.isIdentifier(node.expression) || node.expression.text !== 'process' || accessKind(node) !== 'read') return false;
  // Snapshots usually omit the Node ambient declarations. Keep the spelling
  // as a lead unless the checker can establish a local binding.
  const symbol = checker.getSymbolAtLocation(node.expression);
  return !symbol?.declarations?.some(decl => !decl.getSourceFile().isDeclarationFile);
}

export function reviewLeads(source, checker) {
  const parameters = new Map();
  const shared = new Map();
  const facts = new Map();
  const lineOf = node => getLineNumber(source, node.getStart(source));
  const add = fact => facts.set(JSON.stringify(fact), fact);

  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Let)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) continue;
      const symbol = checker.getSymbolAtLocation(declaration.name);
      if (symbol) shared.set(symbol, lineOf(declaration.name));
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
      // A whole-value use, dynamic key or write invalidates the narrow-read hint.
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
    if (ts.isTypeNode(node)) return;
    if (ts.isFunctionLike(node) && node.body) {
      insideFunction = true;
      for (const parameter of node.parameters) {
        const members = requiredMembers(parameter, checker);
        if (!members) continue;
        const symbol = checker.getSymbolAtLocation(parameter.name);
        if (symbol) parameters.set(symbol, { name: parameter.name, members });
      }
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
