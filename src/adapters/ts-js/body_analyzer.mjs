import ts from 'typescript';
import {
  getLineNumber,
  isConstructorNameInControlFlow,
  isNestedScopeNode,
  isSwitchExhaustiveNever,
} from './ast_utils.mjs';

export function extractParamSpecs(parameters, sourceFile) {
  const specs = [];
  for (let idx = 0; idx < (parameters?.length ?? 0); idx += 1) {
    const param = parameters[idx];
    const typeName =
      param.type && ts.isTypeReferenceNode(param.type) ? param.type.typeName.getText(sourceFile) : null;

    if (ts.isIdentifier(param.name)) {
      specs.push({
        name: param.name.text,
        typeName,
        isDestructured: false,
        destructuredReads: [],
        isRestDestructured: false,
      });
    } else if (ts.isObjectBindingPattern(param.name)) {
      const destructuredReads = [];
      let isRestDestructured = false;
      for (const el of param.name.elements) {
        if (el.dotDotDotToken) {
          isRestDestructured = true;
        } else {
          const propName = el.propertyName ? el.propertyName.getText(sourceFile) : el.name.getText(sourceFile);
          destructuredReads.push(propName);
        }
      }
      specs.push({
        name: `param${idx}`,
        typeName,
        isDestructured: true,
        destructuredReads,
        isRestDestructured,
      });
    }
  }
  return specs;
}

export function extractInterfaceMembers(members, sourceFile) {
  const methodSet = new Set();
  const propertySet = new Set();
  for (const member of members ?? []) {
    const name = member.name ? member.name.getText(sourceFile) : '<anonymous>';
    if (ts.isMethodSignature(member)) {
      methodSet.add(name);
    } else if (ts.isPropertySignature(member)) {
      if (member.type && ts.isFunctionTypeNode(member.type)) {
        methodSet.add(name);
      } else {
        propertySet.add(name);
      }
    }
  }
  return { methods: [...methodSet], properties: [...propertySet] };
}

export function analyzeMethodBody(bodyNode, sourceFile, paramSpecs, importedBindingSet, importByBinding) {
  const paramNames = paramSpecs.map((p) => p.name);
  const thisFields = new Set();
  const thisMethodCalls = new Set();
  const importedUsed = new Set();
  const paramUsageCount = new Map(paramNames.map((name) => [name, 0]));
  const paramMemberReads = new Map(paramSpecs.map((p) => [p.name, new Set(p.destructuredReads ?? [])]));
  const paramForwarded = new Set(paramSpecs.filter((p) => p.isRestDestructured).map((p) => p.name));
  const instanceofChecks = [];
  const instantiations = [];
  const switches = [];

  if (!bodyNode) {
    return {
      thisFields: [],
      thisMethodCalls: [],
      importedUsed: [],
      unusedParams: [],
      paramSummaries: [],
      instanceofChecks,
      instantiations,
      switches,
    };
  }

  function visit(node, inCatchClause = false) {
    if (node !== bodyNode && isNestedScopeNode(node)) {
      return;
    }

    if (ts.isCatchClause(node)) {
      ts.forEachChild(node, (child) => visit(child, true));
      return;
    }

    if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword) {
      const memberText = node.name.getText(sourceFile);
      const isDirectCall = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (isDirectCall) {
        thisMethodCalls.add(memberText);
      } else {
        thisFields.add(memberText);
      }
    }

    // Track computed Symbol method calls (`this[symbolName]()`) for LCOM4 edges
    if (ts.isElementAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword && node.argumentExpression) {
      const computedName = `[${node.argumentExpression.getText(sourceFile)}]`;
      const isDirectCall = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (isDirectCall) {
        thisMethodCalls.add(computedName);
      } else {
        thisFields.add(computedName);
      }
    }

    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const target = node.expression.text;
      if (paramMemberReads.has(target)) {
        paramMemberReads.get(target).add(node.name.text);
        paramUsageCount.set(target, (paramUsageCount.get(target) ?? 0) + 1);
      }
    }

    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      ts.isIdentifier(node.initializer) &&
      paramMemberReads.has(node.initializer.text)
    ) {
      const target = node.initializer.text;
      for (const el of node.name.elements) {
        if (el.dotDotDotToken) {
          paramForwarded.add(target);
        } else {
          const propName = el.propertyName ? el.propertyName.getText(sourceFile) : el.name.getText(sourceFile);
          paramMemberReads.get(target).add(propName);
        }
      }
      paramUsageCount.set(target, (paramUsageCount.get(target) ?? 0) + 1);
    }

    if (ts.isIdentifier(node) && paramUsageCount.has(node.text)) {
      const parent = node.parent;
      const isPropAccessTarget = ts.isPropertyAccessExpression(parent) && parent.expression === node;
      const isDeclName = ts.isParameter(parent) && parent.name === node;
      if (!isDeclName) {
        paramUsageCount.set(node.text, (paramUsageCount.get(node.text) ?? 0) + 1);
        if (
          !isPropAccessTarget &&
          (ts.isCallExpression(parent) ||
            ts.isNewExpression(parent) ||
            ts.isReturnStatement(parent) ||
            ts.isSpreadAssignment(parent) ||
            ts.isSpreadElement(parent))
        ) {
          paramForwarded.add(node.text);
        }
      }
    }

    if (ts.isIdentifier(node) && importedBindingSet.has(node.text)) {
      const parent = node.parent;
      const isPropName = ts.isPropertyAccessExpression(parent) && parent.name === node;
      if (!isPropName) {
        importedUsed.add(node.text);
      }
    }

    if (
      !inCatchClause &&
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword
    ) {
      instanceofChecks.push({
        kind: 'instanceof',
        targetName: node.left.getText(sourceFile),
        checkedType: node.right.getText(sourceFile),
        inControlFlow: true,
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      });
    }

    if (
      !inCatchClause &&
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'name' &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'constructor'
    ) {
      instanceofChecks.push({
        kind: 'constructor.name',
        targetName: node.expression.expression.getText(sourceFile),
        checkedType: 'constructor.name',
        inControlFlow: isConstructorNameInControlFlow(node),
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      });
    }

    if (ts.isNewExpression(node)) {
      const exprText = node.expression.getText(sourceFile);
      const rootId = exprText.split('.')[0];
      const imp = importByBinding.get(rootId) ?? null;
      instantiations.push({
        targetName: exprText,
        rootIdentifier: rootId,
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        specifier: imp?.specifier ?? null,
        resolvedTargetPath: imp?.resolvedPath ?? null,
        concernBucket: imp?.concernBucket ?? null,
      });
    }

    if (ts.isSwitchStatement(node)) {
      const caseClauses = node.caseBlock.clauses.filter((c) => ts.isCaseClause(c));
      switches.push({
        discriminant: node.expression.getText(sourceFile),
        branchCount: caseClauses.length,
        isExhaustiveNeverDefault: isSwitchExhaustiveNever(node, sourceFile),
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        endLine: getLineNumber(sourceFile, node.getEnd()),
      });
    }

    ts.forEachChild(node, (child) => visit(child, inCatchClause));
  }

  visit(bodyNode, false);

  const unusedParams = paramSpecs
    .filter((p) => !p.isDestructured && !p.name.startsWith('_') && (paramUsageCount.get(p.name) ?? 0) === 0)
    .map((p) => p.name);

  const paramSummaries = paramSpecs.map((p) => ({
    name: p.name,
    memberReads: [...(paramMemberReads.get(p.name) ?? [])],
    isForwarded: paramForwarded.has(p.name),
  }));

  return {
    thisFields: [...thisFields],
    thisMethodCalls: [...thisMethodCalls],
    importedUsed: [...importedUsed],
    unusedParams,
    paramSummaries,
    instanceofChecks,
    instantiations,
    switches,
  };
}
