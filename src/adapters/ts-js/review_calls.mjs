import ts from 'typescript';
import { getLineNumber, unwrapTypeExprs } from './ast_utils.mjs';

function declarationsForCall(node, symbol, checker) {
  const value = symbol.valueDeclaration;
  const initializer = unwrapTypeExprs(ts.isExportAssignment(value) ? value.expression : value.initializer);
  const declaration = initializer && ts.isClassExpression(initializer) ? initializer : value;
  const isClass = ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration);
  if (!isClass && symbol.declarations.length === 1) return [declaration];

  // An overload's signature and its implementation can change independently.
  const candidates = isClass ? declaration.members.filter(ts.isConstructorDeclaration) : symbol.declarations;
  const selected = checker.getResolvedSignature(node)?.declaration;
  const implementation = candidates.find(candidate => candidate.body);
  const declarations = new Set();
  if (candidates.includes(selected)) declarations.add(selected);
  if (implementation) declarations.add(implementation);
  if (isClass && !candidates.length) declarations.add(declaration.name ?? declaration.getFirstToken());
  return declarations;
}

// A declaration is a navigation aid, not proof of a particular runtime dispatch.
export function reviewCalls(source, checker, targets) {
  const calls = [];
  function visit(node) {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = unwrapTypeExprs(node.expression);
      const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      let symbol = ts.isIdentifier(name) && checker.getSymbolAtLocation(name);
      if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const owner = symbol?.valueDeclaration?.getSourceFile();
      if (owner !== source && targets.has(owner)) {
        for (const declaration of declarationsForCall(node, symbol, checker)) {
          const sourceFile = declaration.getSourceFile();
          const file = targets.get(sourceFile);
          if (!file || sourceFile === source) continue;
          calls.push({
            file, line: getLineNumber(source, callee.getStart(source)),
            declarationLine: getLineNumber(sourceFile, declaration.getStart(sourceFile)),
            endLine: getLineNumber(sourceFile, declaration.end),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return calls;
}
