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

function defaultRulesFor(registry) {
  const adapters = registry.listAdapters?.() ?? [];
  // Registries predating capability declarations retain the full default set.
  if (!adapters.length || adapters.some(adapter => !adapter.mechanicalRuleIds)) return DEFAULT_RULES;
  const supported = new Set(adapters.flatMap(adapter => adapter.mechanicalRuleIds));
  return DEFAULT_RULES.filter(rule => supported.has(rule.id));
}

export async function checkSolid(options = {}) {
  const registry = options.registry ?? createDefaultRegistry();
  const rules = options.rules ?? defaultRulesFor(registry);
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
