import ts from 'typescript';
import { getReviewLineNumber, unwrapTypeExprs } from './ast_utils.mjs';

function callableInitializer(value) {
  return value && unwrapTypeExprs(ts.isExportAssignment(value) ? value.expression : value.initializer);
}

function declarationsForCall(node, symbol, checker) {
  const value = symbol.valueDeclaration;
  const initializer = callableInitializer(value);
  const declaration = initializer && ts.isClassExpression(initializer) ? initializer : value;
  const declarations = symbol.declarations ?? [value];
  if (symbol.flags & ts.SymbolFlags.Accessor) return declarations.filter(ts.isGetAccessorDeclaration);

  // Only callable declarations form overloads. A companion type or namespace
  // does not replace a variable's initializer or a function's implementation.
  const isClass = ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration);
  if (!isClass && (!ts.isFunctionLike(value) || declarations.length === 1)) return [value];
  const candidates = isClass ? declaration.members.filter(ts.isConstructorDeclaration) : declarations.filter(ts.isFunctionLike);
  const selected = checker.getResolvedSignature(node)?.declaration;
  const result = candidates.filter(candidate => candidate === selected || candidate.body);
  if (isClass) {
    if (!candidates.length) result.push(declaration.name ?? declaration.getFirstToken());
    for (const field of declaration.members) {
      if (ts.isPropertyDeclaration(field) && field.initializer &&
          !field.modifiers?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword)) result.push(field);
    }
  }
  return result;
}

function runtimeExpression(node) {
  let current = unwrapTypeExprs(node);
  while (ts.isNonNullExpression(current) || ts.isExpressionWithTypeArguments(current)) {
    current = unwrapTypeExprs(current.expression);
  }
  return current;
}

function visitInstanceFields(owner, body, checker, record) {
  function visit(node) {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword) {
      const symbol = checker.getSymbolAtLocation(node.name);
      const field = symbol?.valueDeclaration;
      if (field?.parent === owner && ts.isPropertyDeclaration(field) && !ts.hasStaticModifier(field)) {
        record(node, symbol);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(body);
}

// Resolve a single link from constructor assignments to direct reads in methods
// of the same class. Only inspect methods that have a resolved call site.
export function createConstructorFieldReader(checker) {
  const classWrites = new Map();
  const methodReads = new Map();
  return method => {
    if (methodReads.has(method)) return methodReads.get(method);
    const owner = method.parent;
    if (!ts.isMethodDeclaration(method) || !method.body || !ts.isClassLike(owner) || ts.hasStaticModifier(method)) return;

    const source = owner.getSourceFile();
    const lineOf = node => getReviewLineNumber(source, node.getStart(source));
    if (!classWrites.has(owner)) {
      const writes = new Map();
      classWrites.set(owner, writes);
      for (const member of owner.members) {
        if (!ts.isConstructorDeclaration(member) || !member.body) continue;
        visitInstanceFields(owner, member.body, checker, (access, symbol) => {
          const assignment = access.parent;
          if (!ts.isBinaryExpression(assignment) || assignment.left !== access ||
              assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
          if (!writes.has(symbol)) writes.set(symbol, []);
          writes.get(symbol).push({ start: lineOf(assignment), end: getReviewLineNumber(source, assignment.end) });
        });
      }
    }
    const writes = classWrites.get(owner);
    const reads = new Map();
    if (writes.size) {
      visitInstanceFields(owner, method.body, checker, (access, symbol) => {
        if (!writes.has(symbol) || reads.has(symbol)) return;
        let target = access;
        while (ts.isOuterExpression(target.parent)) target = target.parent;
        if (ts.isWriteOnlyAccess(target) || ts.isDeleteExpression(target.parent)) return;
        reads.set(symbol, { line: lineOf(access), writes: writes.get(symbol) });
      });
    }
    const result = reads.size ? [...reads.values()] : undefined;
    methodReads.set(method, result);
    return result;
  };
}

// A body-only edit can break an unchanged parameter, constraint or nested annotation.
function annotationOwner(node) {
  let owner = node.parent;
  while (ts.isTypeNode(owner) || ts.isHeritageClause(owner) || ts.isParameter(owner) || ts.isTypeParameterDeclaration(owner) ||
      (ts.isTypeElement(owner) && ts.isTypeLiteralNode(owner.parent))) {
    owner = owner.parent;
  }
  return ts.isDeclaration(owner) ? owner : undefined;
}

// A declaration is a navigation aid, not proof of a particular runtime dispatch.
export function reviewCalls(source, checker, targets, implementations, readConstructorFields, sourcePaths) {
  const callees = [];
  const types = [];
  const calls = [];
  function record(name, declaration, viaContract = false) {
    const owner = declaration.getSourceFile();
    const file = targets.get(owner);
    if (!file || owner === source) return;
    const fieldReads = viaContract ? undefined : readConstructorFields(declaration);
    calls.push({
      file, line: getReviewLineNumber(source, name.getStart(source)),
      declarationLine: getReviewLineNumber(owner, declaration.getStart(owner)),
      endLine: getReviewLineNumber(owner, declaration.end),
      ...(viaContract && { viaContract }),
      ...(fieldReads && { fieldReads }),
    });
  }
  function visit(node) {
    const owner = sourcePaths && ts.isTypeReferenceNode(node) && annotationOwner(node);
    if (owner) {
      let symbol = checker.getSymbolAtLocation(node.typeName);
      if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      for (const declaration of symbol?.declarations ?? []) {
        const target = declaration.getSourceFile();
        const file = sourcePaths.get(target);
        if (file && target !== source && ts.isExternalModule(target)) {
          types.push({ file, start: getReviewLineNumber(source, owner.getStart(source)),
            end: getReviewLineNumber(source, owner.end) });
        }
      }
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node) ||
        ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const callee = runtimeExpression(node.expression ?? node.tagName);
      const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      let symbol = checker.getSymbolAtLocation(name);
      if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const value = symbol?.valueDeclaration;
      if (sourcePaths && ts.isCallExpression(node)) {
        // A typeof annotation can borrow a different function's signature.
        const initializer = callableInitializer(value);
        const implementation = initializer && ts.isFunctionLike(initializer) ? initializer
          : symbol?.declarations?.find(d => ts.isFunctionLike(d) && d.body)
            ?? (value?.type ? undefined : checker.getResolvedSignature(node)?.declaration);
        const owner = implementation?.body && implementation.getSourceFile();
        const file = sourcePaths.get(owner);
        if (file && owner !== source) {
          callees.push({ file, start: getReviewLineNumber(source, node.getStart(source)),
            end: getReviewLineNumber(source, node.end) });
        }
      }
      if (value && targets.has(value.getSourceFile())) {
        for (const declaration of declarationsForCall(node, symbol, checker)) record(name, declaration);
      }
      if (implementations.has(value) && ts.isPropertyAccessExpression(callee)) {
        const receiver = runtimeExpression(callee.expression);
        if (receiver.kind !== ts.SyntaxKind.SuperKeyword && !ts.isNewExpression(receiver)) {
          for (const implementation of implementations.get(value)) record(name, implementation, true);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { calls, callees, types };
}
