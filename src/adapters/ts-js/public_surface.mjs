import ts from 'typescript';

// Collect the public instance members used in the review context.
export function publicSurface(node, checker) {
  const methods = [];
  const properties = [];
  if (checker) {
    for (const symbol of checker.getPropertiesOfType(checker.getTypeAtLocation(node))) {
      const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
      if (!declaration?.name || ts.isPrivateIdentifier(declaration.name) ||
          declaration.modifiers?.some((modifier) => [ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword,
            ts.SyntaxKind.StaticKeyword].includes(modifier.kind))) continue;
      const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(symbol, node));
      (type.getCallSignatures().length ? methods : properties).push(symbol.getName());
    }
  } else {
    const members = ts.isTypeAliasDeclaration(node) ? node.type.members : node.members;
    for (const member of members ?? []) {
      if (!member.name) continue;
      const callable = ts.isMethodSignature(member) || ts.isMethodDeclaration(member) ||
        (member.type && ts.isFunctionTypeNode(member.type));
      (callable ? methods : properties).push(member.name.getText());
    }
  }
  return { methods, properties };
}
