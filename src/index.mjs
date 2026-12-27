/**
 * Composition root for solid-principles-check.
 * Wires default adapters, rules, and reporters into the pure core runner.
 */

import { genericAdapter } from './adapters/generic/index.mjs';
import { AdapterRegistry } from './adapters/registry.mjs';
import { tsJsAdapter } from './adapters/ts-js/index.mjs';
import { DEFAULT_CONFIG, loadConfig, mergeConfig } from './core/config.mjs';
import { RULE_CATALOG } from './core/ir.mjs';
import { runSolidCheck } from './core/runner.mjs';
import { formatReport, STICKY_COMMENT_MARKER } from './reporters/index.mjs';
import { DEFAULT_RULES } from './rules/index.mjs';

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

export {
  AdapterRegistry,
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  formatReport,
  genericAdapter,
  loadConfig,
  mergeConfig,
  RULE_CATALOG,
  STICKY_COMMENT_MARKER,
  tsJsAdapter,
};
