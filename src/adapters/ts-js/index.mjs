import { isBuiltin } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { parseInlineIgnoresFromComments } from '../../core/departures.mjs';
import { createFileIR, createStructuralIR } from '../../core/ir.mjs';
import { isGeneratedSource, isMinifiedSource, isTestFilePath, paths, TS_JS_EXTENSIONS } from './paths.mjs';
import { project } from './snapshot.mjs';
import {
  countCodeLines, extractCommentsFromSource, getLineNumber, getScriptKind, unwrapParens, unwrapTypeExprs,
} from './ast_utils.mjs';
import { analyzeMethodBody, extractParamSpecs } from './body_analyzer.mjs';
import { publicSurface } from './public_surface.mjs';
import { analyzeNestedFunctions } from './nested_functions.mjs';
import { analyzeClassNode } from './class_analyzer.mjs';
import { buildResolverContext, resolveEmittedTarget, isLocalProjectAlias, resolveImportSpecifier } from './import_resolver.mjs';
import { resolveDirectoryEntry } from './directory_entry.mjs';
import { createSnapshotProject, selectSnapshotProjectFile } from './project.mjs';
import { reviewLeads } from './review_leads.mjs';
import { reviewCalls } from './review_calls.mjs';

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

function collectExportFromStatement(stmt, sourceFile, recordImport) {
  const elements = stmt.exportClause && ts.isNamedExports(stmt.exportClause) ? stmt.exportClause.elements : [];
  const allNamedTypeOnly = elements.length > 0 && elements.every((element) => element.isTypeOnly);
  recordImport(stmt.moduleSpecifier.text, Boolean(stmt.isTypeOnly) || allNamedTypeOnly,
    getLineNumber(sourceFile, stmt.getStart(sourceFile)), [], {},
    { isDeferred: false, hasTypeOnlyBindings: allNamedTypeOnly, isWholeTypeOnly: stmt.isTypeOnly,
      isReExport: true, usageNode: stmt.moduleSpecifier });
}

function enclosingExpression(node) {
  while (ts.isParenthesizedExpression(node.parent) || ts.isAsExpression(node.parent) ||
    ts.isTypeAssertionExpression(node.parent) || ts.isSatisfiesExpression(node.parent) ||
    ts.isNonNullExpression(node.parent)) node = node.parent;
  return node;
}

function eagerLoad(node, dynamic) {
  if (dynamic && !ts.isAwaitExpression(enclosingExpression(node).parent)) return false;
  for (let child = node; child.parent; child = child.parent) {
    const parent = child.parent;
    // Computed keys execute when defining the class, even for instance members.
    if (ts.isComputedPropertyName(child)) continue;
    if (ts.isPropertyDeclaration(parent) && child === parent.initializer &&
        !parent.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword)) return false;
    if (!ts.isFunctionLike(parent)) continue;
    if (dynamic || !(ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) ||
        parent.asteriskToken || parent.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) return false;
    const expression = enclosingExpression(parent);
    if (!ts.isCallExpression(expression.parent) || expression.parent.expression !== expression) return false;
  }
  return true;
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
        const isDeferred = !eagerLoad(node, isDynImport);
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

// Package roots collapse deep imports. Built-ins and URLs are still runtime loads.
function packageIdentity(specifier) {
  if (isBuiltin(specifier) || specifier.includes(':')) return null;
  return specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
}

function collectImports(sourceFile, relPath, resolverCtx, projectContext) {
  const imports = [];
  const importByBinding = new Map();
  const pending = [];
  const isPureReExport = sourceFile.statements.length > 0 && sourceFile.statements.every(statement =>
    ts.isExportDeclaration(statement) && (Boolean(statement.moduleSpecifier) ||
      Boolean(statement.exportClause && ts.isNamedExports(statement.exportClause) && !statement.exportClause.elements.length)));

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
    const dependency = installed || packageTarget || specifier;
    const externalPackage = isExternal ? packageIdentity(dependency) : null;
    const isDeferred = Boolean(flags.isDeferred);
    const hasRuntimeUse = Boolean(emitted && !flags.isReExport &&
      (flags.isRuntimeCall || bindings.length === 0 || hasLiveBinding));
    const record = {
      specifier,
      resolvedPath,
      ...(compilerPath && compilerPath !== resolvedPath && { declarationPath: compilerPath }),
      isTypeOnly: !emitted,
      hasTypeOnlyBindings: Boolean(flags.hasTypeOnlyBindings),
      isEmitted: Boolean(emitted),
      isDeferred,
      hasRuntimeUse,
      isExternal,
      ...(isExternal && { externalTarget: dependency }),
      ...(installed && { installedPackage: installed }),
      isLocalAlias: missingTarget || isLocalProjectAlias(specifier, projectContext),
      externalPackage,
      line,
      bindings,
      bindingAliases,
      ...(flags.isReExport && isPureReExport && { isPureReExport: true }),
    };
    imports.push(record);
    for (const binding of bindings) {
      importByBinding.set(binding, record);
    }
  }

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      collectStaticImportStatement(stmt, sourceFile, recordImport);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      collectExportFromStatement(stmt, sourceFile, recordImport);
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
  return { imports, importByBinding };
}

function recordInterface(node, sourceFile, checker, interfaces) {
  const extendsNames = (node.heritageClauses ?? []).filter((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
    .flatMap((clause) => clause.types.map((type) => type.expression.getText(sourceFile)));
  interfaces.push({ name: node.name.text, line: getLineNumber(sourceFile, node.getStart(sourceFile)),
    endLine: getLineNumber(sourceFile, node.end), extendsNames, ...publicSurface(node, checker) });
}

export function analyzeSingleFile(relPath, sourceText, resolverCtx, projectContext = null) {
  const ext = path.extname(relPath).toLowerCase();
  const language = ext.startsWith('.ts') || ext === '.mts' || ext === '.cts' ? 'typescript' : 'javascript';
  const asSource = /^\uFEFF?(?:#![^\r\n]*\r?\n)?[ \t]*\/\/[ \t]*solid-analyze-as-source[ \t]*(?:\r?\n|$)/.test(sourceText);
  if (!asSource && isMinifiedSource(sourceText)) {
    return createFileIR({ path: relPath, language, adapter: 'ts-js', totalLines: sourceText.split(/\r?\n/).length,
      codeLines: 0, isTest: isTestFilePath(relPath), isGenerated: true, isMinified: true });
  }
  const sourceFile = projectContext?.sourceFiles?.get(relPath) ??
    ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, getScriptKind(relPath));
  const parseErrors = (sourceFile.parseDiagnostics ?? []).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  const checker = projectContext?.checker;
  const allComments = extractCommentsFromSource(sourceFile, sourceText);
  const exportedNames = collectExplicitExportedNames(sourceFile, checker);
  const { imports, importByBinding } = collectImports(sourceFile, relPath, resolverCtx, projectContext);
  const classes = [];
  const interfaces = [];
  const functions = [];
  const executionOwners = new WeakMap();

  function recordFunction(node, name, isExported = false, isMethod = false, isConstructor = false, member = node, comparisonOwner) {
    if (!node.body) return;
    executionOwners.set(node, name);
    const body = analyzeMethodBody(node.body, sourceFile, importByBinding, checker);
    functions.push({ name, line: getLineNumber(sourceFile, member.getStart(sourceFile)),
      endLine: getLineNumber(sourceFile, member.end), isExported, isMethod, isConstructor, comparisonOwner,
      params: extractParamSpecs(node.parameters, sourceFile), ...body });
  }
  const classContext = { sourceFile, sourceText, checker, projectContext, snapshotSourceFiles: projectContext?.sourceFiles,
    allComments, importByBinding, classes, executionOwners, recordFunction };

  function recordExpression(node, name, isExported) {
    const expression = unwrapTypeExprs(node);
    if (!expression) return;
    if (ts.isClassExpression(expression)) analyzeClassNode(expression, classContext, name);
    else if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) recordFunction(expression, name, isExported);
    else if (ts.isObjectLiteralExpression(expression)) {
      for (const property of expression.properties) {
        if (ts.isMethodDeclaration(property) && property.body) {
          recordFunction(property, `${name}.${property.name.getText(sourceFile)}`, isExported);
        } else if (ts.isPropertyAssignment(property)) {
          const value = unwrapTypeExprs(property.initializer);
          if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
            recordFunction(value, `${name}.${property.name.getText(sourceFile)}`, isExported, false, false, property);
          }
        }
      }
    } else if (ts.isConditionalExpression(expression)) {
      recordExpression(expression.whenTrue, name, isExported);
      recordExpression(expression.whenFalse, name, isExported);
    }
  }
  for (const node of sourceFile.statements) {
    if (ts.isInterfaceDeclaration(node) || (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type))) {
      recordInterface(node, sourceFile, checker, interfaces);
    } else if (ts.isClassDeclaration(node)) {
      analyzeClassNode(node, classContext);
    } else if (ts.isFunctionDeclaration(node) && node.body) {
      const name = node.name?.text ?? '<default>';
      const isExported = Boolean(node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) || exportedNames.has(name));
      recordFunction(node, name, isExported);
    } else if (ts.isVariableStatement(node)) {
      const hasExport = node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
      for (const declaration of node.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) {
          recordExpression(declaration.initializer, declaration.name.text, Boolean(hasExport || exportedNames.has(declaration.name.text)));
        }
      }
    } else if (ts.isExportAssignment(node)) {
      recordExpression(node.expression, '<default>', true);
    } else if (ts.isExpressionStatement(node)) {
      const assignment = commonJsExport(unwrapParens(node.expression), checker);
      if (assignment) recordExpression(assignment.value, assignment.name, true);
    }
  }
  analyzeNestedFunctions(sourceFile, executionOwners, (node, name, comparisonOwner) =>
    recordFunction(node, name, false, false, false, node, comparisonOwner));
  return createFileIR({ path: relPath, language, adapter: 'ts-js', totalLines: sourceText.split(/\r?\n/).length,
    codeLines: countCodeLines(sourceText), isTest: isTestFilePath(relPath),
    isGenerated: !asSource && isGeneratedSource(sourceText), parseErrors, imports, classes, interfaces, functions,
    inlineIgnores: parseInlineIgnoresFromComments(allComments) });
}

export const tsJsAdapter = Object.freeze({
  id: 'ts-js',
  extensions: TS_JS_EXTENSIONS,
  mechanicalRuleIds: Object.freeze(['SOLID-S04', 'SOLID-L01', 'SOLID-L02', 'SOLID-D01', 'SOLID-D02']),
  paths,
  project,
  isFallback: false,
  async analyze({ files, allRepoFiles, sourceMap, probedPaths, compilerPresets, reviewFiles, projectContext = null, config = null, configPath = null }) {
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
      const targets = new Map();
      if (reviewFiles?.size) {
        for (const [file, source] of snapshotProject.sourceFiles) {
          if (reviewFiles.has(file)) targets.set(source, file);
        }
      }
      for (const relPath of groupFiles) {
        const ir = analyzeSingleFile(relPath, sourceMap.get(relPath), resolverCtx, snapshotProject);
        fileIRs.push(ir);
        if (!targets.size || ir.isGenerated) continue;
        const source = snapshotProject.sourceFiles.get(relPath);
        if (!source) continue;
        if (targets.has(source) && !ir.isTest) ir.reviewLeads = reviewLeads(source, snapshotProject.checker);
        if (ir.imports.some(imp => imp.resolvedPath)) ir.reviewCalls = reviewCalls(source, snapshotProject.checker, targets);
      }
    }
    return { ...createStructuralIR(fileIRs), projectDiagnostics };
  },
});
