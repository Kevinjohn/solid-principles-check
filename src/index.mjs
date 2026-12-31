import { AdapterRegistry } from './adapters/registry.mjs';
import { tsJsAdapter } from './adapters/ts-js/index.mjs';
import { DEFAULT_CONFIG, loadConfig, mergeConfig } from './core/config.mjs';
import { explainRule, formatRuleExplanation, renderRulesMarkdown, ruleDocUrl } from './core/explain.mjs';
import { filterCheckResult, parsePrincipleFilter, parseTierFilter, parseTopLimit } from './core/filter.mjs';
import { RULE_CATALOG } from './core/ir.mjs';
import { runSolidCheck } from './core/runner.mjs';
import { formatReport, STICKY_COMMENT_MARKER } from './reporters/index.mjs';
import { DEFAULT_RULES } from './rules/index.mjs';

export function createDefaultRegistry() {
  return new AdapterRegistry().register(tsJsAdapter);
}

// Older integrations forward the registry methods or just the original
// adapter fields. Keep the JS/TS project and file evidence they used to get.
function registryForCheck(registry) {
  if (!registry) return createDefaultRegistry();
  // A forwarding registry may expose only the two file lookup methods.
  // Probe recognised extensions only when it cannot enumerate adapters.
  const adapters = registry.listAdapters?.() ?? tsJsAdapter.extensions
    .map(ext => 'source' + ext)
    .filter(file => registry.canAnalyzeFile(file))
    .map(file => registry.resolveForFile(file));
  const project = registry.project ?? adapters.find(adapter => adapter.project)?.project ??
    (adapters.some(adapter => adapter.id === tsJsAdapter.id) ? tsJsAdapter.project : undefined);
  const legacy = new Map();
  return {
    project,
    listAdapters: () => adapters,
    canAnalyzeFile: file => registry.canAnalyzeFile(file),
    resolveForFile(file) {
      const adapter = registry.resolveForFile(file);
      if (adapter.paths || adapter.id !== tsJsAdapter.id) return adapter;
      // Snapshot analysis groups files by adapter identity.
      if (!legacy.has(adapter)) {
        legacy.set(adapter, { ...adapter, paths: tsJsAdapter.paths, analyze: adapter.analyze.bind(adapter) });
      }
      return legacy.get(adapter);
    },
  };
}

export async function checkSolid(options = {}) {
  const registry = registryForCheck(options.registry);
  const rules = options.rules ?? DEFAULT_RULES;
  return runSolidCheck({
    repoRoot: options.repoRoot ?? process.cwd(),
    diffSpec: options.diffSpec ?? null,
    scanAll: Boolean(options.scanAll),
    compilerInputsPath: options.compilerInputsPath,
    configPath: options.configPath ?? null,
    failOnOverride: options.failOn,
    includePrepareContext: Boolean(options.includePrepareContext),
    fullSource: Boolean(options.fullSource),
    prepareContextRequest: options.prepareContextRequest,
    evaluatedAt: options.evaluatedAt,
    baseEvaluatedAt: options.baseEvaluatedAt,
    registry,
    rules,
    reuseIdenticalSnapshots: options.registry === undefined && options.rules === undefined,
  });
}

export {
  AdapterRegistry,
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  explainRule,
  filterCheckResult,
  formatReport,
  formatRuleExplanation,
  loadConfig,
  mergeConfig,
  parsePrincipleFilter,
  parseTierFilter,
  parseTopLimit,
  renderRulesMarkdown,
  RULE_CATALOG,
  ruleDocUrl,
  STICKY_COMMENT_MARKER,
  tsJsAdapter,
};
