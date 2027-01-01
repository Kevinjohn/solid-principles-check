import ts from 'typescript';
import { getLineNumber, unwrapTypeExprs } from './ast_utils.mjs';

// Resolve the callee's declaration, not just the module that supplies the import.
// A declaration is a navigation aid, not proof of a particular runtime dispatch.
export function reviewCalls(source, checker, targets) {
  const calls = [];
  function visit(node) {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = unwrapTypeExprs(node.expression);
      const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      let symbol = ts.isIdentifier(name) && checker.getSymbolAtLocation(name);
      if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const declaration = symbol?.valueDeclaration;
      const owner = declaration?.getSourceFile();
      const file = targets.get(owner);
      if (file && owner !== source) {
        calls.push({
          file, line: getLineNumber(source, callee.getStart(source)),
          declarationLine: getLineNumber(owner, declaration.getStart(owner)),
          endLine: getLineNumber(owner, declaration.end),
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return calls;
}
