/**
 * Composition root for solid-principles-check.
 * Wires default adapters, rules, reporters, and the Layer 2 review engine into the pure core runner.
 */

import { AdapterRegistry } from './adapters/registry.mjs';
import { tsJsAdapter } from './adapters/ts-js/index.mjs';
import { DEFAULT_CONFIG, loadConfig, mergeConfig } from './core/config.mjs';
import { explainRule, formatRuleExplanation, renderRulesMarkdown, ruleDocUrl } from './core/explain.mjs';
import { filterCheckResult, parsePrincipleFilter, parseTierFilter, parseTopLimit } from './core/filter.mjs';
import { RULE_CATALOG } from './core/ir.mjs';
import { runSolidCheck } from './core/runner.mjs';
import { formatReport, STICKY_COMMENT_MARKER } from './reporters/index.mjs';
import { buildSkippedLlmResult, loadDefaultRubrics, runTwoPassReview } from './review/engine.mjs';
import { createLlmClient, extractJsonObject, resolveProviderConfig } from './review/providers.mjs';
import { DEFAULT_RULES } from './rules/index.mjs';
import { computeCallerRoleClusters } from './rules/isp.mjs';

export function createDefaultRegistry() {
  return new AdapterRegistry().register(tsJsAdapter);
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
    evaluatedAt: options.evaluatedAt,
    baseEvaluatedAt: options.baseEvaluatedAt,
    registry,
    rules,
  });
}

export async function reviewSolid(options = {}) {
  const baseResult = await checkSolid({
    ...options,
    includePrepareContext: true,
  });
  if (typeof options.onMechanicalResult === 'function') {
    await options.onMechanicalResult(baseResult);
  }

  const forceLlm = Boolean(options.forceLlm);
  const mode = baseResult.prepareContext?.recommendedReviewMode ?? 'single-pass';
  if (!forceLlm && ['skip-clean', 'skip-unsupported', 'skip-incomplete'].includes(mode)) {
    return buildSkippedLlmResult(baseResult, {
      provider: options.llmClient?.provider ?? options.provider ?? 'auto',
      model: options.llmClient?.model ?? options.model ?? null,
      reason: mode,
      incomplete: mode === 'skip-incomplete',
      omissions: baseResult.prepareContext.omittedFiles,
    });
  }
  if (Object.keys(baseResult.prepareContext?.changedContext ?? {}).length === 0) {
    return buildSkippedLlmResult(baseResult, {
      provider: options.llmClient?.provider ?? options.provider ?? 'auto',
      model: options.llmClient?.model ?? options.model ?? null,
      reason: 'no-reviewable-context',
      incomplete: true,
      omissions: baseResult.prepareContext?.omittedFiles ?? [],
    });
  }

  let llmClient = options.llmClient ?? null;
  if (!llmClient) {
    try {
      const providerConfig = resolveProviderConfig({
        provider: options.provider ?? 'auto',
        model: options.model ?? null,
        apiKey: options.apiKey ?? null,
        baseUrl: options.baseUrl ?? null,
      });
      llmClient = createLlmClient(providerConfig, options.fetchImpl);
    } catch (error) {
      if (options.allowMissingKey && /No LLM provider configured|Missing API key/i.test(error.message)) {
        return buildSkippedLlmResult(baseResult, {
          provider: options.provider ?? 'auto',
          model: options.model ?? null,
          reason: 'missing-api-key',
        });
      }
      throw error;
    }
  }

  let rubricsText = options.rubricsText;
  if (rubricsText == null) {
    try {
      rubricsText = await loadDefaultRubrics();
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'EIO'].includes(error.code)) throw error;
    }
    if (!rubricsText?.trim()) {
      return buildSkippedLlmResult(baseResult, {
        provider: llmClient.provider, model: llmClient.model, reason: 'rubrics-unavailable', incomplete: true,
      });
    }
  }

  if (typeof options.onReviewDestination === 'function') {
    await options.onReviewDestination({
      provider: llmClient.provider,
      origin: llmClient.origin ?? null,
      scope: baseResult.mode,
      eligibleFiles: Object.keys(baseResult.prepareContext.changedContext).length,
    });
  }
  return runTwoPassReview({
    baseResult,
    llmClient,
    rubricsText,
    force: forceLlm,
    signal: options.signal,
    timeoutMs: options.reviewTimeoutMs ?? 90_000,
  });
}

export {
  AdapterRegistry,
  buildSkippedLlmResult,
  computeCallerRoleClusters,
  createLlmClient,
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  explainRule,
  extractJsonObject,
  filterCheckResult,
  formatReport,
  formatRuleExplanation,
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
