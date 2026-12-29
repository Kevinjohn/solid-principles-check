import ts from 'typescript';
import {
  getLineNumber, isMemberPrivate, isThrowingNotImplemented, unwrapTypeExprs,
} from './ast_utils.mjs';
import { analyzeMethodBody } from './body_analyzer.mjs';
import { extractContractEvidence, isCallableProperty, staticMemberName } from './contract_evidence.mjs';

const PARAM_PROPERTY_MODIFIERS = new Set([
  ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword,
  ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.ReadonlyKeyword,
]);

export function analyzeClassNode(node, ctx, fallbackName = '<default>') {
  const { sourceFile, checker, importByBinding, classes, executionOwners, recordFunction } = ctx;
  const name = node.name?.text ?? fallbackName;
  let extendsName = null;
  const implementsNames = [];
  for (const clause of node.heritageClauses ?? []) {
    if (clause.token === ts.SyntaxKind.ExtendsKeyword) extendsName = clause.types[0]?.expression.getText(sourceFile) ?? null;
    if (clause.token === ts.SyntaxKind.ImplementsKeyword) {
      implementsNames.push(...clause.types.map((type) => type.expression.getText(sourceFile)));
    }
  }
  const fields = [];
  const methods = [];
  const instantiations = [];
  const addInstances = (body, inMethod) => {
    const info = analyzeMethodBody(body, sourceFile, importByBinding, checker);
    instantiations.push(...info.instantiations.map((site) => ({ ...site, inMethod })));
  };
  for (const member of node.members) {
    if (ts.isConstructorDeclaration(member)) {
      for (const parameter of member.parameters) {
        if (ts.isIdentifier(parameter.name) && parameter.modifiers?.some((modifier) => PARAM_PROPERTY_MODIFIERS.has(modifier.kind))) {
          fields.push(parameter.name.text);
        }
      }
      if (member.body) {
        executionOwners.set(member, `${name}.constructor`);
        recordFunction(member, `${name}.constructor`, false, true, true);
      }
      continue;
    }
    if (ts.isClassStaticBlockDeclaration(member)) {
      addInstances(member.body, 'static');
      continue;
    }
    if (!member.name) continue;
    const memberName = staticMemberName(member.name, sourceFile);
    if (ts.isPropertyDeclaration(member)) {
      const initializer = member.initializer;
      if (!isCallableProperty(member, checker)) {
        fields.push(memberName);
        if (initializer) addInstances(initializer, `field:${memberName}`);
        continue;
      }
      const implementation = initializer && unwrapTypeExprs(initializer);
      const hasBody = Boolean(implementation &&
        (ts.isArrowFunction(implementation) || ts.isFunctionExpression(implementation)));
      if (initializer && !hasBody) addInstances(initializer, `field:${memberName}`);
      if (hasBody) {
        executionOwners.set(implementation, `${name}.${memberName}`);
        recordFunction(implementation, `${name}.${memberName}`, false, true, false, member);
      }
      methods.push({ name: memberName, start: member.getStart(sourceFile), line: getLineNumber(sourceFile, member.getStart(sourceFile)),
        endLine: getLineNumber(sourceFile, member.end), isStatic: Boolean(member.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword)),
        isPrivate: isMemberPrivate(member, sourceFile),
        isAbstract: Boolean(member.modifiers?.some(m => m.kind === ts.SyntaxKind.AbstractKeyword)),
        throwsNotImplemented: hasBody && isThrowingNotImplemented(implementation.body, checker) });
      continue;
    }
    if (!(ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member))) continue;
    const isAbstract = Boolean(member.modifiers?.some(m => m.kind === ts.SyntaxKind.AbstractKeyword));
    if (!member.body && !isAbstract) continue;
    if (member.body) {
      executionOwners.set(member, `${name}.${memberName}`);
      recordFunction(member, `${name}.${memberName}`, false, true);
    }
    methods.push({
      name: memberName, start: member.getStart(sourceFile), line: getLineNumber(sourceFile, member.getStart(sourceFile)), endLine: getLineNumber(sourceFile, member.end),
      isStatic: Boolean(member.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword)),
      isPrivate: isMemberPrivate(member, sourceFile), isAbstract,
      accessor: ts.isGetAccessorDeclaration(member) ? 'get' : ts.isSetAccessorDeclaration(member) ? 'set' : null,
      throwsNotImplemented: isThrowingNotImplemented(member.body, checker),
    });
  }
  classes.push({ name, line: getLineNumber(sourceFile, node.getStart(sourceFile)), endLine: getLineNumber(sourceFile, node.end),
    extendsName, implementsNames, fields: [...new Set(fields)], methods, instantiations,
    contractEvidence: extractContractEvidence(node, ctx) });
}
