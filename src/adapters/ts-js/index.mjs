import path from 'node:path';
import ts from 'typescript';
import { parseInlineIgnoresFromComments } from '../../core/departures.mjs';
import {
  createFileIR,
  createStructuralIR,
  isCompositionRootPath,
  isGeneratedSource,
  isMinifiedSource,
  isTestFilePath,
} from '../../core/ir.mjs';
import {
  classifyConcernBucket,
  isAmbientSingletonSpecifier,
  isOptionsLikeTypeName,
} from '../../core/taxonomy.mjs';
import {
  countCodeLines,
  extractCommentsFromSource,
  getLineNumber,
  getScriptKind,
  isTypeGuardFunction,
  unwrapParens,
} from './ast_utils.mjs';
import { analyzeMethodBody, extractInterfaceMembers, extractParamSpecs } from './body_analyzer.mjs';
import { analyzeClassNode } from './class_analyzer.mjs';
import { buildResolverContext, resolveImportSpecifier } from './import_resolver.mjs';
import { detectMutableSingletons } from './pattern_detectors.mjs';

const TS_JS_EXTENSIONS = Object.freeze(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

function unwrapTypeExprs(expr) {
  let current = expr;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function detectBarrelFile(sourceFile) {
  if (sourceFile.statements.length === 0) return false;
  let hasReExport = false;
  for (const stmt of sourceFile.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier) {
      hasReExport = true;
      continue;
    }
    if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt) || ts.isEmptyStatement(stmt)) continue;
    return false;
  }
  return hasReExport;
}

function collectExplicitExportedNames(sourceFile) {
  const exported = new Set();
  for (const stmt of sourceFile.statements) {
    if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        exported.add(el.propertyName ? el.propertyName.text : el.name.text);
      }
      continue;
    }
    if (ts.isExportAssignment(stmt) && stmt.expression && ts.isIdentifier(unwrapTypeExprs(stmt.expression))) {
      exported.add(unwrapTypeExprs(stmt.expression).text);
      continue;
    }
    if (
      ts.isExpressionStatement(stmt) &&
      ts.isBinaryExpression(stmt.expression) &&
      stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const lhs = stmt.expression.left;
      const rhs = unwrapParens(stmt.expression.right);
      const isModuleExports =
        ts.isPropertyAccessExpression(lhs) &&
        ts.isIdentifier(lhs.expression) &&
        lhs.expression.text === 'module' &&
        lhs.name.text === 'exports';
      const isExportsProp =
        ts.isPropertyAccessExpression(lhs) &&
        ts.isIdentifier(lhs.expression) &&
        lhs.expression.text === 'exports';
      if (isModuleExports) {
        if (ts.isIdentifier(rhs)) exported.add(rhs.text);
        else if (ts.isObjectLiteralExpression(rhs)) {
          for (const prop of rhs.properties) {
            if (ts.isShorthandPropertyAssignment(prop)) exported.add(prop.name.text);
            else if (ts.isPropertyAssignment(prop) && ts.isIdentifier(unwrapParens(prop.initializer))) {
              exported.add(unwrapParens(prop.initializer).text);
            }
          }
        }
      } else if (isExportsProp && ts.isIdentifier(rhs)) {
        exported.add(rhs.text);
      }
    }
  }
  return exported;
}

function collectStaticImportStatement(stmt, sourceFile, recordImport) {
  const specifier = stmt.moduleSpecifier.text;
  const clause = stmt.importClause;
  const isDeclTypeOnly = Boolean(clause?.isTypeOnly);
  const bindings = [];
  const bindingAliases = {};
  let allSpecifiersTypeOnly = false;

  if (clause?.name) {
    bindings.push(clause.name.text);
    bindingAliases[clause.name.text] = 'default';
  }
  if (clause?.namedBindings) {
    if (ts.isNamespaceImport(clause.namedBindings)) {
      bindings.push(clause.namedBindings.name.text);
    } else if (ts.isNamedImports(clause.namedBindings)) {
      const elements = clause.namedBindings.elements;
      allSpecifiersTypeOnly = !clause.name && elements.length > 0 && elements.every((el) => el.isTypeOnly);
      for (const el of elements) {
        const local = el.name.text;
        bindings.push(local);
        bindingAliases[local] = el.propertyName ? el.propertyName.text : local;
      }
    }
  }

  recordImport(
    specifier,
    isDeclTypeOnly || allSpecifiersTypeOnly,
    getLineNumber(sourceFile, stmt.getStart(sourceFile)),
    bindings,
    bindingAliases,
  );
}

function collectExportFromStatement(stmt, sourceFile, relPath, resolverCtx, reExports, recordImport) {
  const specifier = stmt.moduleSpecifier.text;
  const resolvedPath = resolveImportSpecifier(relPath, specifier, resolverCtx);
  let allNamedTypeOnly = false;
  const exportedNames = [];
  const isStar = !stmt.exportClause;
  let namespaceAlias = null;

  if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) {
    namespaceAlias = stmt.exportClause.name.text;
  } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
    const els = stmt.exportClause.elements;
    allNamedTypeOnly = els.length > 0 && els.every((el) => el.isTypeOnly);
    for (const el of els) {
      exportedNames.push({
        local: el.name.text,
        imported: el.propertyName ? el.propertyName.text : el.name.text,
      });
    }
  }

  if (resolvedPath) {
    reExports.push(
      namespaceAlias
        ? { resolvedPath, isStar: false, namespaceAlias, names: [] }
        : { resolvedPath, isStar, names: exportedNames },
    );
  }
  recordImport(specifier, Boolean(stmt.isTypeOnly) || allNamedTypeOnly, getLineNumber(sourceFile, stmt.getStart(sourceFile)), []);
}

function collectDynamicAndCjsCalls(sourceFile, recordImport) {
  function walk(node) {
    if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isDynImport) {
        const bindings = [];
        if (ts.isVariableDeclaration(node.parent)) {
          if (ts.isIdentifier(node.parent.name)) {
            bindings.push(node.parent.name.text);
          } else if (ts.isObjectBindingPattern(node.parent.name)) {
            for (const el of node.parent.name.elements) {
              if (ts.isIdentifier(el.name)) bindings.push(el.name.text);
            }
          }
        }
        recordImport(node.arguments[0].text, false, getLineNumber(sourceFile, node.getStart(sourceFile)), bindings);
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(sourceFile);
}

function collectImportsAndReExports(sourceFile, relPath, resolverCtx) {
  const imports = [];
  const reExports = [];
  const importByBinding = new Map();
  const importedBindingSet = new Set();
  const ambientImportCouplings = [];

  function recordImport(specifier, isTypeOnly, line, bindings, bindingAliases = {}) {
    const resolvedPath = resolveImportSpecifier(relPath, specifier, resolverCtx);
    const isExternal =
      !resolvedPath &&
      specifier !== '.' &&
      specifier !== '..' &&
      !specifier.startsWith('./') &&
      !specifier.startsWith('../') &&
      !specifier.startsWith('/') &&
      !specifier.startsWith('#');
    const concernBucket = isExternal ? classifyConcernBucket(specifier) : null;
    const record = { specifier, resolvedPath, isTypeOnly, isExternal, concernBucket, line, bindings, bindingAliases };
    imports.push(record);
    for (const binding of bindings) {
      importedBindingSet.add(binding);
      importByBinding.set(binding, record);
    }
    if (!isTypeOnly && isAmbientSingletonSpecifier(specifier)) {
      ambientImportCouplings.push({ kind: 'ambient-singleton-import', detail: specifier, line });
    }
  }

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      collectStaticImportStatement(stmt, sourceFile, recordImport);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      collectExportFromStatement(stmt, sourceFile, relPath, resolverCtx, reExports, recordImport);
    } else if (
      ts.isImportEqualsDeclaration(stmt) &&
      ts.isExternalModuleReference(stmt.moduleReference) &&
      stmt.moduleReference.expression &&
      ts.isStringLiteral(stmt.moduleReference.expression)
    ) {
      recordImport(
        stmt.moduleReference.expression.text,
        Boolean(stmt.isTypeOnly),
        getLineNumber(sourceFile, stmt.getStart(sourceFile)),
        [stmt.name.text],
      );
    }
  }

  collectDynamicAndCjsCalls(sourceFile, recordImport);
  return { imports, reExports, importByBinding, importedBindingSet, ambientImportCouplings };
}

function extractInterfaceExtendsNames(node, sourceFile) {
  const extendsNames = [];
  for (const clause of node.heritageClauses ?? []) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const typeNode of clause.types) {
      extendsNames.push(typeNode.expression.getText(sourceFile));
    }
  }
  return extendsNames;
}

function recordInterfaceLike(name, members, node, sourceFile, exportedNames, interfaces) {
  const { methods, optionalMethods, properties } = extractInterfaceMembers(members, sourceFile);
  const hasExportMod = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  const exported = hasExportMod || exportedNames.has(name);
  interfaces.push({
    name,
    line: getLineNumber(sourceFile, node.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, node.getEnd()),
    exported,
    extendsNames: ts.isInterfaceDeclaration(node) ? extractInterfaceExtendsNames(node, sourceFile) : [],
    methods,
    optionalMethods,
    properties,
    memberCount: methods.length + properties.length,
    isDataOnly: methods.length === 0,
    isOptionsLike: isOptionsLikeTypeName(name),
  });
}

function findInlineCallbackArgs(callExpr) {
  const callbacks = [];
  for (const arg of callExpr.arguments ?? []) {
    const inner = unwrapTypeExprs(arg);
    if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
      callbacks.push(inner);
    }
  }
  return callbacks;
}

function analyzeSingleFile(relPath, sourceText, resolverCtx) {
  const ext = path.extname(relPath).toLowerCase();
  const language = ext.startsWith('.ts') || ext === '.mts' || ext === '.cts' ? 'typescript' : 'javascript';

  if (isMinifiedSource(sourceText)) {
    return createFileIR({
      path: relPath,
      language,
      adapter: 'ts-js',
      totalLines: sourceText.split(/\r?\n/).length,
      codeLines: 0,
      isTest: isTestFilePath(relPath),
      isGenerated: true,
    });
  }

  const sourceFile = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, getScriptKind(relPath));
  const lines = sourceText.split(/\r?\n/);
  const allComments = extractCommentsFromSource(sourceFile, sourceText);
  const exportedNames = collectExplicitExportedNames(sourceFile);
  const { imports, reExports, importByBinding, importedBindingSet, ambientImportCouplings } =
    collectImportsAndReExports(sourceFile, relPath, resolverCtx);

  const classes = [];
  const interfaces = [];
  const functions = [];
  const switches = [];
  const ambientCouplings = [...ambientImportCouplings];

  const classCtx = {
    sourceFile,
    sourceText,
    allComments,
    exportedNames,
    importedBindingSet,
    importByBinding,
    classes,
    interfaces,
    functions,
    switches,
    ambientCouplings,
  };

  function analyzeTopLevelFunction(fnNode, fnName, startPos, endPos, isExported) {
    if (!fnNode.body) return;
    const paramSpecs = extractParamSpecs(fnNode.parameters, sourceFile);
    const bodyInfo = analyzeMethodBody(fnNode.body, sourceFile, paramSpecs, importedBindingSet, importByBinding);
    for (const sw of bodyInfo.switches) switches.push({ ...sw, inFunction: fnName });
    for (const amb of bodyInfo.ambientCouplings) ambientCouplings.push({ ...amb, owner: fnName });

    functions.push({
      name: fnName,
      line: getLineNumber(sourceFile, startPos),
      endLine: getLineNumber(sourceFile, endPos),
      codeLines: bodyInfo.codeLines,
      complexity: bodyInfo.complexity,
      isExported,
      isPrivate: false,
      isMethod: false,
      isConstructor: false,
      isTypeGuard: isTypeGuardFunction(fnNode),
      booleanParamCount: paramSpecs.filter((p) => p.isBoolean).length,
      positionalParamCount: paramSpecs.filter((p) => !p.isDestructured).length,
      params: paramSpecs.map((spec, idx) => ({
        ...spec,
        memberReads: bodyInfo.paramSummaries[idx]?.memberReads ?? [],
        isForwarded: bodyInfo.paramSummaries[idx]?.isForwarded ?? false,
      })),
      instanceofChecks: bodyInfo.instanceofChecks,
      capabilitySniffs: bodyInfo.capabilitySniffs,
      importedUsed: bodyInfo.importedUsed,
      calledIdentifiers: bodyInfo.calledIdentifiers,
      instantiations: bodyInfo.instantiations,
    });
  }

  function analyzeCallCallbacks(callExpr, baseName, isExported) {
    const callbacks = findInlineCallbackArgs(callExpr);
    callbacks.forEach((cb, idx) => {
      const label = callbacks.length === 1 ? baseName : `${baseName}#${idx + 1}`;
      analyzeTopLevelFunction(cb, label, cb.getStart(sourceFile), cb.getEnd(), isExported);
    });
  }

  function analyzeObjectLiteralMethods(objExpr, ownerName, isExported) {
    for (const prop of objExpr.properties) {
      if (ts.isMethodDeclaration(prop) && prop.name && prop.body) {
        const propName = prop.name.getText(sourceFile);
        analyzeTopLevelFunction(prop, `${ownerName}.${propName}`, prop.getStart(sourceFile), prop.getEnd(), isExported);
      } else if (ts.isPropertyAssignment(prop) && prop.name) {
        const propName = prop.name.getText(sourceFile);
        const val = unwrapTypeExprs(prop.initializer);
        if (val && (ts.isArrowFunction(val) || ts.isFunctionExpression(val))) {
          analyzeTopLevelFunction(val, `${ownerName}.${propName}`, prop.getStart(sourceFile), prop.getEnd(), isExported);
        }
      }
    }
  }

  function analyzeTopLevelExpr(rawExpr, ownerName, startPos, endPos, isExported) {
    const expr = unwrapTypeExprs(rawExpr);
    if (!expr) return;
    if (ts.isClassExpression(expr)) {
      analyzeClassNode(expr, classCtx, ownerName, isExported);
      return;
    }
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
      const fnName = ownerName === '<default>' ? (expr.name?.text ?? '<default>') : ownerName;
      analyzeTopLevelFunction(expr, fnName, startPos, endPos, isExported);
      return;
    }
    if (ts.isCallExpression(expr)) {
      analyzeCallCallbacks(expr, ownerName, isExported);
      return;
    }
    if (ts.isConditionalExpression(expr)) {
      analyzeTopLevelExpr(expr.whenTrue, ownerName, expr.whenTrue.getStart(sourceFile), expr.whenTrue.getEnd(), isExported);
      analyzeTopLevelExpr(expr.whenFalse, ownerName, expr.whenFalse.getStart(sourceFile), expr.whenFalse.getEnd(), isExported);
      return;
    }
    if (ts.isObjectLiteralExpression(expr)) {
      analyzeObjectLiteralMethods(expr, ownerName, isExported);
    }
  }

  function walkTopLevel(node) {
    if (ts.isInterfaceDeclaration(node)) {
      recordInterfaceLike(node.name.text, node.members, node, sourceFile, exportedNames, interfaces);
      return;
    }
    if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
      recordInterfaceLike(node.name.text, node.type.members, node, sourceFile, exportedNames, interfaces);
      return;
    }
    if (ts.isClassDeclaration(node)) {
      analyzeClassNode(node, classCtx, '<default>');
      return;
    }
    if (ts.isFunctionDeclaration(node) && node.body) {
      const fnName = node.name ? node.name.text : '<default>';
      const hasExportMod = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      analyzeTopLevelFunction(node, fnName, node.getStart(sourceFile), node.getEnd(), hasExportMod || exportedNames.has(fnName));
      return;
    }
    if (ts.isExportAssignment(node) && node.expression) {
      analyzeTopLevelExpr(node.expression, '<default>', node.getStart(sourceFile), node.getEnd(), true);
      return;
    }
    if (ts.isVariableStatement(node)) {
      const hasExportMod = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const name = decl.name.text;
        const isExported = hasExportMod || exportedNames.has(name);
        analyzeTopLevelExpr(decl.initializer, name, decl.getStart(sourceFile), decl.getEnd(), isExported);
      }
      return;
    }
    if (ts.isExpressionStatement(node)) {
      const expr = unwrapParens(node.expression);
      if (ts.isCallExpression(expr)) {
        const callee = expr.expression.getText(sourceFile).slice(0, 40);
        analyzeCallCallbacks(expr, `${callee}()`, false);
        return;
      }
    }
    ts.forEachChild(node, walkTopLevel);
  }

  for (const stmt of sourceFile.statements) walkTopLevel(stmt);

  return createFileIR({
    path: relPath,
    language,
    adapter: 'ts-js',
    totalLines: lines.length,
    codeLines: countCodeLines(sourceText),
    isTest: isTestFilePath(relPath),
    isGenerated: isGeneratedSource(sourceText),
    isBarrel: detectBarrelFile(sourceFile),
    isCompositionRoot: isCompositionRootPath(relPath),
    imports,
    reExports,
    classes,
    interfaces,
    functions,
    switches,
    ambientCouplings,
    mutableSingletons: detectMutableSingletons(sourceFile),
    inlineIgnores: parseInlineIgnoresFromComments(allComments),
  });
}

export const tsJsAdapter = Object.freeze({
  id: 'ts-js',
  extensions: TS_JS_EXTENSIONS,
  isFallback: false,
  async analyze({ files, allRepoFiles, sourceMap }) {
    const resolverCtx = buildResolverContext(allRepoFiles, sourceMap);
    const fileIRs = [];
    for (const relPath of files) {
      const sourceText = sourceMap.get(relPath);
      if (typeof sourceText !== 'string') continue;
      fileIRs.push(analyzeSingleFile(relPath, sourceText, resolverCtx));
    }
    return createStructuralIR(fileIRs);
  },
});
