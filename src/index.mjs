/**
 * Composition root for solid-principles-check.
 * Wires default adapters, rules, reporters, and the Layer 2 review engine into the pure core runner.
 */

import { genericAdapter } from './adapters/generic/index.mjs';
import { AdapterRegistry } from './adapters/registry.mjs';
import { tsJsAdapter } from './adapters/ts-js/index.mjs';
import { DEFAULT_CONFIG, loadConfig, mergeConfig } from './core/config.mjs';
import { explainRule, formatRuleExplanation, renderRulesMarkdown, ruleDocUrl } from './core/explain.mjs';
import { filterCheckResult, parsePrincipleFilter, parseTierFilter, parseTopLimit } from './core/filter.mjs';
import { RULE_CATALOG } from './core/ir.mjs';
import { runSolidCheck } from './core/runner.mjs';
import { formatReport, STICKY_COMMENT_MARKER } from './reporters/index.mjs';
import { loadDefaultRubrics, runTwoPassReview } from './review/engine.mjs';
import { createLlmClient, extractJsonObject, resolveProviderConfig } from './review/providers.mjs';
import { DEFAULT_RULES } from './rules/index.mjs';
import { computeCallerRoleClusters } from './rules/isp.mjs';

export function createDefaultRegistry() {
  return new AdapterRegistry().register(tsJsAdapter).register(genericAdapter);
}

export async function checkSolid(options = {}) {
  const registry = options.registry ?? createDefaultRegistry();
  const rules = options.rules ?? DEFAULT_RULES;
  return runSolidCheck({
    repoRoot: options.repoRoot ?? process.cwd(),
    diffSpec: options.diffSpec ?? null,
    scanAll: Boolean(options.scanAll),
    configPath: options.configPath ?? null,
    failOnOverride: options.failOn,
    includePrepareContext: Boolean(options.includePrepareContext),
    registry,
    rules,
  });
}

export async function reviewSolid(options = {}) {
  const baseResult = await checkSolid({
    ...options,
    includePrepareContext: true,
  });

  const llmClient =
    options.llmClient ??
    createLlmClient(
      resolveProviderConfig({
        provider: options.provider ?? 'auto',
        model: options.model ?? null,
        apiKey: options.apiKey ?? null,
        baseUrl: options.baseUrl ?? null,
      }),
      options.fetchImpl,
    );

  const rubricsText = options.rubricsText ?? (await loadDefaultRubrics());
  return runTwoPassReview({
    baseResult,
    llmClient,
    rubricsText,
    force: Boolean(options.forceLlm),
  });
}

export {
  AdapterRegistry,
  computeCallerRoleClusters,
  createLlmClient,
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  explainRule,
  extractJsonObject,
  filterCheckResult,
  formatReport,
  formatRuleExplanation,
  genericAdapter,
  loadConfig,
  loadDefaultRubrics,
  mergeConfig,
  parsePrincipleFilter,
  parseTierFilter,
  parseTopLimit,
  renderRulesMarkdown,
  resolveProviderConfig,
  RULE_CATALOG,
  ruleDocUrl,
  runTwoPassReview,
  STICKY_COMMENT_MARKER,
  tsJsAdapter,
};
