import ts from 'typescript';
import { isMemberPrivate, isMemberProtected } from './ast_utils.mjs';

// The instance type flattens inherited members, applying overrides before we
// count optional methods. Protected members matter for substitution only.
export function publicSurface(node, checker) {
  const members = new Map();
  function record(declaration, callable, optional, name) {
    if (!declaration?.name || isMemberPrivate(declaration, declaration.getSourceFile()) ||
        isMemberProtected(declaration) || declaration.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword)) return;
    members.set(name, { callable, optional });
  }
  if (checker) {
    const type = checker.getTypeAtLocation(node);
    for (const symbol of checker.getPropertiesOfType(type)) {
      const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
      if (!declaration?.name) continue;
      const memberType = checker.getTypeOfSymbolAtLocation(symbol, node);
      const callable = checker.getNonNullableType(memberType).getCallSignatures().length > 0;
      record(declaration, callable, Boolean(symbol.flags & ts.SymbolFlags.Optional), symbol.getName());
    }
  } else {
    const declarations = ts.isTypeAliasDeclaration(node) ? node.type.members : node.members;
    for (const member of declarations ?? []) {
      if (!member.name) continue;
      const callable = ts.isMethodSignature(member) || ts.isMethodDeclaration(member) ||
        (member.type && ts.isFunctionTypeNode(member.type)) ||
        (member.initializer && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer)));
      record(member, callable, Boolean(member.questionToken), member.name.getText());
    }
  }
  const methods = [];
  const optionalMethods = [];
  const properties = [];
  for (const [name, { callable, optional }] of members) {
    if (!callable) properties.push(name);
    else {
      methods.push(name);
      if (optional) optionalMethods.push(name);
    }
  }
  return { methods, optionalMethods, properties, memberCount: members.size, isDataOnly: methods.length === 0 };
}
