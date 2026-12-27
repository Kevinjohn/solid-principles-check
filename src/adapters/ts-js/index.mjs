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

function detectBarrelFile(sourceFile) {
  if (sourceFile.statements.length === 0) return false;
  let hasReExport = false;
  for (const stmt of sourceFile.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier) {
      hasReExport = true;
      continue;
    }
    if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt) || ts.isEmptyStatement(stmt)) {
      continue;
    }
    return false;
  }
  return hasReExport;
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
      !specifier.startsWith('./') &&
      !specifier.startsWith('../') &&
      !specifier.startsWith('/') &&
      !specifier.startsWith('#');
    const concernBucket = isExternal ? classifyConcernBucket(specifier) : null;
    const record = {
      specifier,
      resolvedPath,
      isTypeOnly,
      isExternal,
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

    if (!isTypeOnly && isAmbientSingletonSpecifier(specifier)) {
      ambientImportCouplings.push({
        kind: 'ambient-singleton-import',
        detail: specifier,
        line,
      });
    }
  }

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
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
            const imported = el.propertyName ? el.propertyName.text : local;
            bindings.push(local);
            bindingAliases[local] = imported;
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
      continue;
    }

    if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      const resolvedPath = resolveImportSpecifier(relPath, specifier, resolverCtx);
      let allNamedTypeOnly = false;
      const exportedNames = [];
      let isStar = !stmt.exportClause;

      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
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
        reExports.push({ resolvedPath, isStar, names: exportedNames });
      }
      recordImport(
        specifier,
        Boolean(stmt.isTypeOnly) || allNamedTypeOnly,
        getLineNumber(sourceFile, stmt.getStart(sourceFile)),
        [],
      );
      continue;
    }

    if (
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

  function walkDynamic(node) {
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
    ts.forEachChild(node, walkDynamic);
  }
  walkDynamic(sourceFile);

  return { imports, reExports, importByBinding, importedBindingSet, ambientImportCouplings };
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
      isBarrel: false,
      isCompositionRoot: false,
    });
  }

  const sourceFile = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, getScriptKind(relPath));
  const lines = sourceText.split(/\r?\n/);
  const allComments = extractCommentsFromSource(sourceFile, sourceText);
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

  function walkTopLevel(node) {
    if (ts.isInterfaceDeclaration(node)) {
      const { methods, optionalMethods, properties } = extractInterfaceMembers(node.members, sourceFile);
      const exported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      interfaces.push({
        name: node.name.text,
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        endLine: getLineNumber(sourceFile, node.getEnd()),
        exported,
        methods,
        optionalMethods,
        properties,
        memberCount: methods.length + properties.length,
        isDataOnly: methods.length === 0,
        isOptionsLike: isOptionsLikeTypeName(node.name.text),
      });
      return;
    }

    if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
      const { methods, optionalMethods, properties } = extractInterfaceMembers(node.type.members, sourceFile);
      const exported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      interfaces.push({
        name: node.name.text,
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        endLine: getLineNumber(sourceFile, node.getEnd()),
        exported,
        methods,
        optionalMethods,
        properties,
        memberCount: methods.length + properties.length,
        isDataOnly: methods.length === 0,
        isOptionsLike: isOptionsLikeTypeName(node.name.text),
      });
      return;
    }

    if (ts.isClassDeclaration(node)) {
      analyzeClassNode(node, classCtx, '<default>');
      return;
    }

    if (ts.isFunctionDeclaration(node) && node.body) {
      const isExported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      analyzeTopLevelFunction(
        node,
        node.name ? node.name.text : '<default>',
        node.getStart(sourceFile),
        node.getEnd(),
        isExported,
      );
      return;
    }

    if (ts.isExportAssignment(node) && node.expression) {
      const expr = unwrapParens(node.expression);
      if (ts.isClassExpression(expr)) {
        analyzeClassNode(expr, classCtx, '<default>');
        return;
      }
      if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
        analyzeTopLevelFunction(expr, expr.name?.text ?? '<default>', node.getStart(sourceFile), node.getEnd(), true);
        return;
      }
    }

    if (ts.isVariableStatement(node)) {
      const isExported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const init = unwrapParens(decl.initializer);
        if (ts.isClassExpression(init)) {
          analyzeClassNode(init, classCtx, decl.name.text);
        } else if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          analyzeTopLevelFunction(init, decl.name.text, decl.getStart(sourceFile), decl.getEnd(), isExported);
        }
      }
      return;
    }

    ts.forEachChild(node, walkTopLevel);
  }

  for (const stmt of sourceFile.statements) {
    walkTopLevel(stmt);
  }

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
