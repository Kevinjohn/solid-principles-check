import ts from 'typescript';
import {
  countCodeLines,
  getLineNumber,
  isConstructorNameInControlFlow,
  isNestedScopeNode,
  isSwitchExhaustiveNever,
  unwrapParens,
} from './ast_utils.mjs';
import { extractCapabilitySniff, extractIfElseChain } from './pattern_detectors.mjs';

const NON_CONTRACT_TYPE_NAMES = new Set([
  'unknown',
  'any',
  'object',
  'Object',
  'Record',
  'Map',
  'Set',
  'Array',
  'ReadonlyArray',
  'Promise',
  'Date',
  'RegExp',
  'Error',
  'URL',
  'Buffer',
  'File',
  'Blob',
  'Response',
  'Request',
  'Headers',
  'Event',
  'EventTarget',
  'Node',
  'Element',
  'HTMLElement',
]);

function isBooleanParam(param) {
  if (param.type && param.type.kind === ts.SyntaxKind.BooleanKeyword) return true;
  if (
    param.initializer &&
    (param.initializer.kind === ts.SyntaxKind.TrueKeyword || param.initializer.kind === ts.SyntaxKind.FalseKeyword)
  ) {
    return true;
  }
  return false;
}

export function extractParamSpecs(parameters, sourceFile) {
  const specs = [];
  for (let idx = 0; idx < (parameters?.length ?? 0); idx += 1) {
    const param = parameters[idx];
    const typeName =
      param.type && ts.isTypeReferenceNode(param.type) ? param.type.typeName.getText(sourceFile) : null;
    const isTypedContract = Boolean(typeName && !NON_CONTRACT_TYPE_NAMES.has(typeName));
    const isBoolean = isBooleanParam(param);

    if (ts.isIdentifier(param.name)) {
      specs.push({
        name: param.name.text,
        typeName,
        isTypedContract,
        isBoolean,
        isDestructured: false,
        destructuredReads: [],
        localBindingNames: [param.name.text],
        isRestDestructured: false,
      });
    } else if (ts.isObjectBindingPattern(param.name)) {
      const destructuredReads = [];
      const localBindingNames = [];
      let isRestDestructured = false;
      for (const el of param.name.elements) {
        if (el.dotDotDotToken) {
          isRestDestructured = true;
          if (ts.isIdentifier(el.name)) localBindingNames.push(el.name.text);
        } else {
          const propName = el.propertyName ? el.propertyName.getText(sourceFile) : el.name.getText(sourceFile);
          destructuredReads.push(propName);
          if (ts.isIdentifier(el.name)) localBindingNames.push(el.name.text);
        }
      }
      specs.push({
        name: `param${idx}`,
        typeName,
        isTypedContract,
        isBoolean: false,
        isDestructured: true,
        destructuredReads,
        localBindingNames,
        isRestDestructured,
      });
    }
  }
  return specs;
}

export function extractInterfaceMembers(members, sourceFile) {
  const methodSet = new Set();
  const optionalMethodSet = new Set();
  const propertySet = new Set();

  for (const member of members ?? []) {
    const name = member.name ? member.name.getText(sourceFile) : '<anonymous>';
    const isOptional = Boolean(member.questionToken);
    if (ts.isMethodSignature(member)) {
      methodSet.add(name);
      if (isOptional) optionalMethodSet.add(name);
    } else if (ts.isPropertySignature(member)) {
      if (member.type && ts.isFunctionTypeNode(member.type)) {
        methodSet.add(name);
        if (isOptional) optionalMethodSet.add(name);
      } else {
        propertySet.add(name);
      }
    }
  }
  return {
    methods: [...methodSet],
    optionalMethods: [...optionalMethodSet],
    properties: [...propertySet],
  };
}

export function analyzeMethodBody(bodyNode, sourceFile, paramSpecs, importedBindingSet, importByBinding) {
  const paramNames = paramSpecs.map((p) => p.name);
  const typedParamMap = new Map(paramSpecs.map((p) => [p.name, p]));
  const paramBindingNames = new Set(paramNames);
  for (const spec of paramSpecs) {
    for (const localName of spec.localBindingNames ?? []) {
      paramBindingNames.add(localName);
    }
  }

  const thisFields = new Set();
  const thisMethodCalls = new Set();
  const thisFieldMemberReads = new Map();
  const importedUsed = new Set();
  const calledIdentifiers = new Set();
  const paramUsageCount = new Map(paramNames.map((name) => [name, 0]));
  const paramMemberReads = new Map(paramSpecs.map((p) => [p.name, new Set(p.destructuredReads ?? [])]));
  const paramForwarded = new Set(paramSpecs.filter((p) => p.isRestDestructured).map((p) => p.name));
  const instanceofChecks = [];
  const capabilitySniffs = [];
  const instantiations = [];
  const switches = [];
  const ambientCouplings = [];
  let complexity = 1;

  if (!bodyNode) {
    return {
      codeLines: 0,
      complexity: 1,
      thisFields: [],
      thisMethodCalls: [],
      thisFieldMemberReads: {},
      importedUsed: [],
      calledIdentifiers: [],
      unusedParams: [],
      paramSummaries: [],
      instanceofChecks,
      capabilitySniffs,
      instantiations,
      switches,
      ambientCouplings,
    };
  }

  const bodyCodeLines = countCodeLines(bodyNode.getText(sourceFile));

  function visitParamUsageInClosures(node, shadowed) {
    if (node !== bodyNode && isNestedScopeNode(node)) {
      const nextShadowed = new Set(shadowed);
      for (const p of node.parameters ?? []) {
        if (ts.isIdentifier(p.name)) nextShadowed.add(p.name.text);
      }
      ts.forEachChild(node, (child) => visitParamUsageInClosures(child, nextShadowed));
      return;
    }

    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const target = node.expression.text;
      if (!shadowed.has(target) && paramMemberReads.has(target)) {
        paramMemberReads.get(target).add(node.name.text);
        paramUsageCount.set(target, (paramUsageCount.get(target) ?? 0) + 1);
      }
    }

    if (ts.isIdentifier(node) && !shadowed.has(node.text) && paramUsageCount.has(node.text)) {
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

    ts.forEachChild(node, (child) => visitParamUsageInClosures(child, shadowed));
  }

  function visit(node, inCatchClause = false) {
    if (node !== bodyNode && isNestedScopeNode(node)) {
      visitParamUsageInClosures(node, new Set());
      return;
    }

    // Cyclomatic complexity increments
    if (
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCaseClause(node) ||
      ts.isCatchClause(node)
    ) {
      complexity += 1;
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      complexity += 1;
    }

    if (ts.isCatchClause(node)) {
      ts.forEachChild(node, (child) => visit(child, true));
      return;
    }

    // Detect `if / else if` discriminant ladders (SOLID-O01 / O03)
    if (ts.isIfStatement(node)) {
      const chain = extractIfElseChain(node, sourceFile);
      if (chain) switches.push(chain);
    }

    // Detect `this.field` vs `this.method()`, and `this.field.member` reads
    if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword) {
      const memberText = node.name.getText(sourceFile);
      const isDirectCall = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (isDirectCall) {
        thisMethodCalls.add(memberText);
      } else {
        thisFields.add(memberText);
        if (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) {
          if (!thisFieldMemberReads.has(memberText)) thisFieldMemberReads.set(memberText, new Set());
          thisFieldMemberReads.get(memberText).add(node.parent.name.getText(sourceFile));
        }
      }
    }

    if (
      node.kind === ts.SyntaxKind.ThisKeyword &&
      ts.isCallExpression(node.parent) &&
      node.parent.arguments?.includes(node)
    ) {
      thisFields.add('__self_ref__');
    }

    if (
      ts.isElementAccessExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ThisKeyword &&
      node.argumentExpression
    ) {
      const computedName = `[${node.argumentExpression.getText(sourceFile)}]`;
      const isDirectCall = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (isDirectCall) {
        thisMethodCalls.add(computedName);
      } else {
        thisFields.add(computedName);
      }
    }

    // Detect direct `process.env.*` reads (SOLID-D05)
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'env' &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process'
    ) {
      ambientCouplings.push({
        kind: 'process.env',
        detail: node.parent && ts.isPropertyAccessExpression(node.parent) ? node.parent.getText(sourceFile) : 'process.env',
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      });
    }

    // Detect direct global `fetch(...)` calls (SOLID-D05)
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'fetch' &&
      !paramBindingNames.has('fetch')
    ) {
      ambientCouplings.push({
        kind: 'global-fetch',
        detail: 'fetch(...)',
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      });
    }

    // Track direct identifier function calls for module-level cohesion (SOLID-S06)
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      calledIdentifiers.add(node.expression.text);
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

    if (!inCatchClause) {
      const sniff = extractCapabilitySniff(node, sourceFile, typedParamMap);
      if (sniff) capabilitySniffs.push(sniff);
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
      const isInjectedParam = paramBindingNames.has(rootId);
      const rawImp = importByBinding.get(rootId) ?? null;
      const imp = !isInjectedParam && rawImp && !rawImp.isTypeOnly ? rawImp : null;
      if (!isInjectedParam) {
        instantiations.push({
          targetName: exprText,
          rootIdentifier: rootId,
          line: getLineNumber(sourceFile, node.getStart(sourceFile)),
          specifier: imp?.specifier ?? null,
          resolvedTargetPath: imp?.resolvedPath ?? null,
          concernBucket: imp?.concernBucket ?? null,
        });
      }
    }

    if (ts.isSwitchStatement(node)) {
      const caseClauses = node.caseBlock.clauses.filter((c) => ts.isCaseClause(c));
      const matchedLiterals = [];
      for (const c of caseClauses) {
        const expr = unwrapParens(c.expression);
        if (ts.isStringLiteralLike(expr)) matchedLiterals.push(expr.text);
      }
      switches.push({
        kind: 'switch',
        discriminant: node.expression.getText(sourceFile),
        branchCount: caseClauses.length,
        matchedLiterals,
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

  const serializedFieldReads = {};
  for (const [field, reads] of thisFieldMemberReads.entries()) {
    serializedFieldReads[field] = [...reads];
  }

  return {
    codeLines: bodyCodeLines,
    complexity,
    thisFields: [...thisFields],
    thisMethodCalls: [...thisMethodCalls],
    thisFieldMemberReads: serializedFieldReads,
    importedUsed: [...importedUsed],
    calledIdentifiers: [...calledIdentifiers],
    unusedParams,
    paramSummaries,
    instanceofChecks,
    capabilitySniffs,
    instantiations,
    switches,
    ambientCouplings,
  };
}
