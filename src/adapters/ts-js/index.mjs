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
  isLiteralTable,
  isTypeGuardFunction,
  unwrapParens,
  unwrapTypeExprs,
} from './ast_utils.mjs';
import { analyzeMethodBody, extractParamSpecs, registerBodyChecker } from './body_analyzer.mjs';
import { publicSurface } from './public_surface.mjs';
import { analyzeNestedFunctions } from './nested_functions.mjs';
import { analyzeClassNode } from './class_analyzer.mjs';
import { buildResolverContext, resolveEmittedTarget, isLocalProjectAlias, resolveImportSpecifier } from './import_resolver.mjs';
import { resolveDirectoryEntry } from './directory_entry.mjs';
import { createSnapshotProject, selectSnapshotProjectFile } from './project.mjs';
import { isEnvironmentProjection } from './environment_projection.mjs';
import { detectMutableSingletons } from './pattern_detectors.mjs';

const TS_JS_EXTENSIONS = Object.freeze(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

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

function commonJsExport(node, checker) {
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return null;
  let lhs = node.left;
  const path = [];
  while (ts.isPropertyAccessExpression(lhs)) {
    path.unshift(lhs.name.text);
    lhs = lhs.expression;
  }
  if (!ts.isIdentifier(lhs)) return null;
  const symbol = checker?.getSymbolAtLocation(lhs);
  if (
    symbol?.valueDeclaration &&
    symbol.valueDeclaration !== node &&
    symbol.valueDeclaration !== node.left &&
    symbol.valueDeclaration.getSourceFile() === lhs.getSourceFile()
  ) return null;
  if (lhs.text === 'module' && path[0] === 'exports') path.shift();
  else if (lhs.text !== 'exports' || path.length === 0) return null;
  if (path.length > 1) return null;
  return { name: path[0] ?? '<default>', value: node.right };
}

function addExportedValue(expr, exported) {
  if (ts.isIdentifier(expr)) {
    exported.add(expr.text);
  } else if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) exported.add(prop.name.text);
      else if (ts.isPropertyAssignment(prop)) addExportedValue(unwrapTypeExprs(prop.initializer), exported);
    }
  } else if (ts.isConditionalExpression(expr)) {
    addExportedValue(unwrapTypeExprs(expr.whenTrue), exported);
    addExportedValue(unwrapTypeExprs(expr.whenFalse), exported);
  }
}

function collectExplicitExportedNames(sourceFile, checker) {
  const exported = new Set();
  for (const stmt of sourceFile.statements) {
    if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        if (!stmt.isTypeOnly && !el.isTypeOnly) exported.add((el.propertyName ?? el.name).text);
      }
    } else if (ts.isExportAssignment(stmt)) {
      addExportedValue(unwrapTypeExprs(stmt.expression), exported);
    } else if (ts.isExpressionStatement(stmt)) {
      const assignment = commonJsExport(unwrapParens(stmt.expression), checker);
      if (assignment) addExportedValue(unwrapTypeExprs(assignment.value), exported);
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
  let hasTypeOnlyBindings = false;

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
        hasTypeOnlyBindings ||= el.isTypeOnly;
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
    { isDeferred: false, hasTypeOnlyBindings, isWholeTypeOnly: isDeclTypeOnly, usageNode: stmt.moduleSpecifier },
  );
}

function collectExportFromStatement(stmt, sourceFile, relPath, resolverCtx, reExports, recordImport) {
  const specifier = stmt.moduleSpecifier.text;
  const resolvedPath = resolveImportSpecifier(relPath, specifier, resolverCtx, stmt.moduleSpecifier);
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
  recordImport(specifier, Boolean(stmt.isTypeOnly) || allNamedTypeOnly, getLineNumber(sourceFile, stmt.getStart(sourceFile)), [], {}, { isDeferred: false, hasTypeOnlyBindings: allNamedTypeOnly, isWholeTypeOnly: stmt.isTypeOnly, isReExport: true, usageNode: stmt.moduleSpecifier });
}

function collectDynamicAndCjsCalls(sourceFile, recordImport, projectContext) {
  function walk(node) {
    if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isDynImport) {
        const requireSymbol = isRequire ? projectContext?.checker?.getSymbolAtLocation(node.expression) : null;
        const isShadowedRequire = Boolean(requireSymbol?.declarations?.some((declaration) => declaration.getSourceFile() === sourceFile));
        if (isShadowedRequire) {
          ts.forEachChild(node, walk);
          return;
        }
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
        let isDeferred = isDynImport;
        if (isRequire) {
          for (let parent = node.parent; parent && parent !== sourceFile; parent = parent.parent) {
            if (ts.isFunctionLike(parent) || ts.isMethodDeclaration(parent) || ts.isGetAccessor(parent) || ts.isSetAccessor(parent)) {
              isDeferred = true;
              break;
            }
          }
        }
        recordImport(node.arguments[0].text, false, getLineNumber(sourceFile, node.getStart(sourceFile)), bindings, {}, { isDeferred, isRequire, isRuntimeCall: true, usageNode: node.arguments[0] });
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(sourceFile);
}

// A relative path into the installed dependency tree has the same scope
// as its bare package spelling. Normalize before classifying escapes.
function installedSpecifier(from, specifier, packages) {
  if (!/^\.\.?\//.test(specifier) || !specifier.includes('node_modules/')) return null;
  const target = path.posix.join(path.posix.dirname(from), specifier);
  if (target.startsWith('../') || /[\\%]/.test(target)) return null;
  if (target.split('/').filter(segment => segment === 'node_modules').length !== 1) return null;
  const match = /(?:^|\/)node_modules\/((?:@[\w.-]+\/)?[\w-][\w.-]*)\/(.+)$/.exec(target);
  if (!match || packages.some(pkg => pkg.name === match[1])) return null;
  return match[1] + '/' + match[2];
}

function collectImportsAndReExports(sourceFile, relPath, resolverCtx, projectContext) {
  const imports = [];
  const reExports = [];
  const importByBinding = new Map();
  const importedBindingSet = new Set();
  const ambientImportCouplings = [];
  const pending = [];

  function isTypePosition(identifier) {
    for (let parent = identifier.parent; parent && parent !== sourceFile; parent = parent.parent) {
      if (ts.isTypeNode(parent)) return true;
      if (ts.isExpression(parent) || ts.isStatement(parent)) return false;
    }
    return false;
  }

  function hasRuntimeBindingUse(bindingName) {
    const checker = projectContext?.checker;
    if (!checker) return false;
    let declaration;
    function findDeclaration(node) {
      if (ts.isImportClause(node) && node.name?.text === bindingName) declaration = node.name;
      if (ts.isNamespaceImport(node) && node.name.text === bindingName) declaration = node.name;
      if (ts.isImportSpecifier(node) && node.name.text === bindingName) declaration = node.name;
      if (ts.isImportEqualsDeclaration(node) && node.name.text === bindingName) declaration = node.name;
      if (!declaration) ts.forEachChild(node, findDeclaration);
    }
    findDeclaration(sourceFile);
    if (!declaration) return false;
    const symbol = checker.getSymbolAtLocation(declaration);
    if (!symbol) return false;
    let used = false;
    function findUse(node) {
      if (ts.isIdentifier(node) && node !== declaration && node.text === bindingName && !isTypePosition(node)) {
        const usedSymbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
          ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
        used ||= usedSymbol === symbol;
      }
      if (!used) ts.forEachChild(node, findUse);
    }
    findUse(sourceFile);
    return used;
  }

  function recordImport(specifier, isTypeOnly, line, bindings, bindingAliases = {}, flags = {}) {
    pending.push({ specifier, isTypeOnly, line, bindings, bindingAliases, flags });
  }

  function publishImport({ specifier, line, bindings, bindingAliases, flags, hasLiveBinding }, emitted) {
    const compilerPath = resolveImportSpecifier(relPath, specifier, resolverCtx, flags.usageNode)
      ?? (emitted && flags.isRequire && /^\.\.?($|\/)/.test(specifier)
        ? resolveDirectoryEntry(relPath, specifier, resolverCtx) : null);
    const runtime = emitted ? resolveEmittedTarget(relPath, specifier, resolverCtx, flags.usageNode, compilerPath) : null;
    const resolvedPath = runtime ? runtime.resolvedPath ?? null : compilerPath;
    const packageTarget = runtime?.external;
    const missingTarget = Boolean(runtime && !packageTarget && !resolvedPath);
    const installed = !resolvedPath && !missingTarget && installedSpecifier(relPath, specifier, resolverCtx.workspacePackages);
    const isExternal = Boolean(installed) || (
      !resolvedPath && !missingTarget &&
      specifier !== '.' &&
      specifier !== '..' &&
      !specifier.startsWith('./') &&
      !specifier.startsWith('../') &&
      !specifier.startsWith('/') &&
      (!specifier.startsWith('#') || Boolean(packageTarget)));
    const concernBucket = isExternal ? classifyConcernBucket(installed || packageTarget || specifier) : null;
    const isDeferred = Boolean(flags.isDeferred);
    const hasRuntimeUse = Boolean(emitted && !flags.isReExport &&
      (flags.isRuntimeCall || bindings.length === 0 || hasLiveBinding));
    const record = {
      specifier,
      resolvedPath,
      isTypeOnly: !emitted,
      hasTypeOnlyBindings: Boolean(flags.hasTypeOnlyBindings),
      isEmitted: Boolean(emitted),
      isDeferred,
      hasRuntimeUse,
      isExternal,
      ...(installed && { installedPackage: installed }),
      isLocalAlias: missingTarget || isLocalProjectAlias(specifier, projectContext),
      concernBucket,
      line,
      bindings,
      bindingAliases,
    };
    imports.push(record);
    for (const binding of bindings) {
      importedBindingSet.add(binding);
      importByBinding.set(binding, record);
    }
    if (record.isEmitted && isAmbientSingletonSpecifier(specifier)) {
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
        { [stmt.name.text]: 'default' },
        { isWholeTypeOnly: stmt.isTypeOnly, usageNode: stmt.moduleReference.expression },
      );
    }
  }

  collectDynamicAndCjsCalls(sourceFile, recordImport, projectContext);

  const emitted = pending.some(entry => !entry.flags.isWholeTypeOnly)
    ? projectContext?.emittedOriginsFor?.(relPath)
    : null;
  for (const entry of pending) {
    const retained = emitted ? emitted.has(entry.flags.usageNode.pos) : !entry.isTypeOnly;
    entry.hasLiveBinding = retained && entry.bindings.some(hasRuntimeBindingUse);
    publishImport(entry, retained);
  }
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

function recordInterfaceLike(node, sourceFile, exportedNames, interfaces, checker) {
  const name = node.name.text;
  const hasExportMod = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  const exported = hasExportMod || exportedNames.has(name);
  interfaces.push({
    name,
    line: getLineNumber(sourceFile, node.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, node.getEnd()),
    exported,
    extendsNames: ts.isInterfaceDeclaration(node) ? extractInterfaceExtendsNames(node, sourceFile) : [],
    ...publicSurface(node, checker),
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

function recordModuleBody({ sourceFile, importedBindingSet, importByBinding, switches, ambientCouplings, functions }, totalLines) {
  const moduleBody = analyzeMethodBody(sourceFile, sourceFile, [], importedBindingSet, importByBinding);
  for (const sw of moduleBody.switches) switches.push({ ...sw, inFunction: '<module>' });
  for (const amb of moduleBody.ambientCouplings) ambientCouplings.push({ ...amb, owner: '<module>' });
  if (moduleBody.instantiations.length) {
    functions.push({
      name: '<module>',
      line: 1,
      endLine: totalLines,
      isInitializer: true,
      isExported: false,
      params: [],
      instantiations: moduleBody.instantiations,
    });
  }
}

export function analyzeSingleFile(relPath, sourceText, resolverCtx, projectContext = null) {
  const ext = path.extname(relPath).toLowerCase();
  const language = ext.startsWith('.ts') || ext === '.mts' || ext === '.cts' ? 'typescript' : 'javascript';

  // This directive opts into more checks. It never overrides an ignored path or test exclusion.
  const asSource = /^\uFEFF?(?:#![^\r\n]*\r?\n)?[ \t]*\/\/[ \t]*solid-analyze-as-source[ \t]*(?:\r?\n|$)/.test(sourceText);
  if (!asSource && isMinifiedSource(sourceText)) {
    return createFileIR({
      path: relPath,
      language,
      adapter: 'ts-js',
      totalLines: sourceText.split(/\r?\n/).length,
      codeLines: 0,
      isTest: isTestFilePath(relPath),
      isGenerated: true,
      isMinified: true,
    });
  }

  const sourceFile = projectContext?.sourceFiles?.get(relPath) ??
    ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, getScriptKind(relPath));
  const parseErrors = (sourceFile.parseDiagnostics ?? []).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  const checker = projectContext?.checker;
  if (checker) registerBodyChecker(sourceFile, checker);
  const lines = sourceText.split(/\r?\n/);
  const allComments = extractCommentsFromSource(sourceFile, sourceText);
  const exportedNames = collectExplicitExportedNames(sourceFile, checker);
  const { imports, reExports, importByBinding, importedBindingSet, ambientImportCouplings } =
    collectImportsAndReExports(sourceFile, relPath, resolverCtx, projectContext);

  const classes = [];
  const interfaces = [];
  const functions = [];
  const switches = [];
  const ambientCouplings = [...ambientImportCouplings];
  const executionOwners = new WeakMap();

  const classCtx = {
    sourceFile,
    sourceText,
    checker,
    snapshotSourceFiles: projectContext?.sourceFiles,
    projectContext,
    executionOwners,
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

  function analyzeTopLevelFunction(fnNode, fnName, startPos, endPos, isExported, comparisonOwner) {
    if (!fnNode.body || executionOwners.has(fnNode)) return;
    executionOwners.set(fnNode, fnName);
    const paramSpecs = extractParamSpecs(fnNode.parameters, sourceFile);
    const bodyInfo = analyzeMethodBody(fnNode.body, sourceFile, paramSpecs, importedBindingSet, importByBinding);
    const ownerMetadata = comparisonOwner ? { comparisonOwner } : {};
    for (const sw of bodyInfo.switches) switches.push({ ...sw, inFunction: fnName, ...ownerMetadata });
    const projection = isEnvironmentProjection(fnNode, bodyInfo.ambientCouplings, checker)
      ? { start: fnNode.body.getStart(sourceFile), end: fnNode.body.end } : null;
    for (const amb of bodyInfo.ambientCouplings) {
      ambientCouplings.push({
        ...amb,
        owner: fnName,
        ...(projection ? { environmentProjection: projection } : {}),
      });
    }

    functions.push({
      name: fnName,
      ...ownerMetadata,
      line: getLineNumber(sourceFile, startPos),
      endLine: getLineNumber(sourceFile, endPos),
      codeLines: bodyInfo.codeLines,
      complexity: bodyInfo.complexity,
      isExported,
      isPrivate: false,
      isMethod: false,
      isConstructor: false,
      isTypeGuard: isTypeGuardFunction(fnNode),
      branchFlags: bodyInfo.branchFlags,
      booleanParamCount: paramSpecs.reduce((count, p) => count + Number(p.isBoolean) + (p.booleanBindingSpecs?.length ?? 0), 0),
      positionalParamCount: paramSpecs.filter((p) => !p.isDestructured).length,
      params: paramSpecs.map((spec, idx) => ({
        ...spec,
        memberReads: bodyInfo.paramSummaries[idx]?.memberReads ?? [],
        memberAccesses: bodyInfo.paramSummaries[idx]?.memberAccesses ?? [],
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
      const callee = unwrapTypeExprs(expr.expression);
      if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) {
        analyzeTopLevelFunction(callee, ownerName, startPos, endPos, false);
        return;
      }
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
      recordInterfaceLike(node, sourceFile, exportedNames, interfaces, checker);
      return;
    }
    if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
      recordInterfaceLike(node, sourceFile, exportedNames, interfaces, checker);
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
      const assignment = commonJsExport(expr, checker);
      if (assignment) {
        analyzeTopLevelExpr(assignment.value, assignment.name, node.getStart(sourceFile), node.getEnd(), true);
        return;
      }
      if (ts.isCallExpression(expr)) {
        const callee = expr.expression.getText(sourceFile).slice(0, 40);
        analyzeCallCallbacks(expr, `${callee}()`, false);
        return;
      }
    }
    ts.forEachChild(node, walkTopLevel);
  }

  for (const stmt of sourceFile.statements) walkTopLevel(stmt);

  analyzeNestedFunctions(sourceFile, executionOwners, analyzeTopLevelFunction);

  recordModuleBody(classCtx, lines.length);

  return createFileIR({
    path: relPath,
    language,
    adapter: 'ts-js',
    totalLines: lines.length,
    codeLines: countCodeLines(sourceText),
    isTest: isTestFilePath(relPath),
    isGenerated: !asSource && isGeneratedSource(sourceText),
    parseErrors,
    isBarrel: detectBarrelFile(sourceFile),
    isLiteralTable: isLiteralTable(sourceFile),
    isCompositionRoot: !asSource && isCompositionRootPath(relPath),
    imports,
    reExports,
    classes,
    interfaces,
    functions,
    switches,
    ambientCouplings,
    mutableSingletons: detectMutableSingletons(sourceFile, checker),
    inlineIgnores: parseInlineIgnoresFromComments(allComments),
  });
}

export const tsJsAdapter = Object.freeze({
  id: 'ts-js',
  extensions: TS_JS_EXTENSIONS,
  isFallback: false,
  async analyze({ files, allRepoFiles, sourceMap, probedPaths, compilerPresets, projectContext = null, config = null, configPath = null }) {
    const sharedResolver = buildResolverContext(allRepoFiles, sourceMap, probedPaths);
    const groups = new Map();
    for (const relPath of files) {
      if (typeof sourceMap.get(relPath) !== 'string') continue;
      const selectedConfig = projectContext || config ? configPath : configPath ?? selectSnapshotProjectFile(relPath, sourceMap);
      if (!groups.has(selectedConfig)) groups.set(selectedConfig, []);
      groups.get(selectedConfig).push(relPath);
    }
    const projectDiagnostics = [];
    const fileIRs = [];
    for (const [selectedConfig, groupFiles] of groups) {
      const snapshotProject = projectContext ?? createSnapshotProject({
        files: groupFiles,
        resolverContext: sharedResolver,
        compilerPresets,
        sources: sourceMap,
        config,
        configPath: selectedConfig,
        partitioned: true,
      });
      const resolverCtx = { ...sharedResolver, snapshotProject };
      projectDiagnostics.push(...(snapshotProject.projectDiagnostics ?? []));
      for (const relPath of groupFiles) {
        fileIRs.push(analyzeSingleFile(relPath, sourceMap.get(relPath), resolverCtx, snapshotProject));
      }
    }
    return { ...createStructuralIR(fileIRs), projectDiagnostics };
  },
});
