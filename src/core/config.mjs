import fs from 'node:fs/promises';
import path from 'node:path';
import { RULE_CATALOG } from './ir.mjs';

export const DEFAULT_CONFIG = Object.freeze({
  ignore: [
    '**/node_modules/**',
    '**/dist/**',
    '**/build/**',
    '**/out/**',
    '**/coverage/**',
    '**/.git/**',
    '**/.next/**',
    '**/.nuxt/**',
    '**/.svelte-kit/**',
    '**/.turbo/**',
    '**/.vitepress/dist/**',
    '**/.vitepress/cache/**',
    '**/public/assets/**',
    '.solid-review/**',
    '**/*.d.ts',
    '**/*.d.mts',
    '**/*.d.cts',
    '**/*.min.js',
    '**/*.min.mjs',
    '**/*.bundle.js',
    '**/package-lock.json',
    '**/pnpm-lock.yaml',
    '**/yarn.lock',
  ],
  failOn: 'none',
  rules: {},
  layers: [],
  thresholds: {
    seamWarnLines: 500,
    seamGrowthPercent: 20,
    cohesionMinMethods: 4,
    cohesionMinLines: 120,
    mixedConcernBuckets: 3,
    functionMaxLines: 80,
    functionMaxComplexity: 12,
    constructorMaxParams: 7,
    moduleMaxLocalImports: 15,
    moduleCohesionMinExports: 6,
    moduleCohesionMinLines: 150,
    switchBranches: 5,
    shotgunSwitchFiles: 2,
    fatParamMembers: 8,
    fatParamMaxUsed: 2,
    bloatedInterfaceMethods: 10,
    optionalMethodsMin: 3,
    maxPositionalParams: 6,
    maxBooleanParams: 2,
    stableFanIn: 5,
    instabilityThreshold: 0.7,
  },
  departures: [],
});

for (const value of Object.values(DEFAULT_CONFIG)) {
  if (value && typeof value === 'object') Object.freeze(value);
}

const VALID_FAIL_ON = new Set(['none', 'error', 'warning']);
const VALID_TOP_KEYS = new Set(['ignore', 'failOn', 'rules', 'layers', 'thresholds', 'departures', '$schema']);
const VALID_LAYER_KEYS = new Set(['name', 'include', 'disallow', 'disallowTypes', 'scopeRoot']);
const VALID_RULE_IDS = new Set(Object.keys(RULE_CATALOG));
const VALID_THRESHOLD_KEYS = new Set(Object.keys(DEFAULT_CONFIG.thresholds));

function validateLayers(layers, knownLayerNames = []) {
  if (!Array.isArray(layers)) {
    throw new Error('solid.config.json: "layers" must be an array.');
  }
  const seenNames = new Set();
  const availableNames = new Set(knownLayerNames);
  const normalized = layers.map((layer, index) => {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) {
      throw new Error(`solid.config.json: layers[${index}] must be an object.`);
    }
    for (const key of Object.keys(layer)) {
      if (!VALID_LAYER_KEYS.has(key)) {
        throw new Error(`solid.config.json: unknown key "${key}" in layers[${index}].`);
      }
    }
    if (typeof layer.name !== 'string' || !layer.name.trim()) {
      throw new Error(`solid.config.json: layers[${index}].name must be a non-empty string.`);
    }
    const name = layer.name.trim();
    if (seenNames.has(name)) {
      throw new Error(`solid.config.json: duplicate layer name "${name}".`);
    }
    seenNames.add(name);
    availableNames.add(name);

    if (!Array.isArray(layer.include) || layer.include.length === 0 || !layer.include.every((g) => typeof g === 'string' && g.trim())) {
      throw new Error(`solid.config.json: layers[${index}].include must be a non-empty array of glob strings.`);
    }

    if (layer.disallow !== undefined) {
      if (!Array.isArray(layer.disallow) || !layer.disallow.every((d) => typeof d === 'string' && d.trim())) {
        throw new Error(`solid.config.json: layers[${index}].disallow must be an array of layer names.`);
      }
    }

    if (layer.disallowTypes !== undefined && (!Array.isArray(layer.disallowTypes) || !layer.disallowTypes.every((d) => typeof d === 'string' && d.trim()))) {
      throw new Error(`solid.config.json: layers[${index}].disallowTypes must be an array of layer names.`);
    }

    if (layer.scopeRoot !== undefined && (typeof layer.scopeRoot !== 'string' || !layer.scopeRoot.trim() || path.isAbsolute(layer.scopeRoot) || layer.scopeRoot.split(/[\\/]/).includes('..'))) {
      throw new Error(`solid.config.json: layers[${index}].scopeRoot must be a relative package directory.`);
    }

    return {
      name,
      include: layer.include.map((g) => g.trim()),
      disallow: (layer.disallow ?? []).map((d) => d.trim()),
      disallowTypes: (layer.disallowTypes ?? []).map((d) => d.trim()),
      ...(layer.scopeRoot ? { scopeRoot: path.posix.normalize(layer.scopeRoot.trim().replaceAll('\\', '/')).replace(/\/$/, '').replace(/^\.$/, '') } : {}),
    };
  });

  for (const layer of normalized) {
    for (const target of [...layer.disallow, ...layer.disallowTypes]) {
      if (!availableNames.has(target)) {
        throw new Error(
          `solid.config.json: layer "${layer.name}" disallows unknown layer "${target}".`,
        );
      }
    }
  }

  const layerPatternsOverlap = (left, right) => {
    if (left === right) return true;
    for (const broad of [left, right]) {
      const narrow = broad === left ? right : left;
      const prefix = broad.endsWith('/**') ? broad.slice(0, -3).replace(/\/$/, '') : null;
      if (prefix && (narrow === prefix || narrow.startsWith(`${prefix}/`))) return true;
    }
    return false;
  };
  for (let i = 0; i < normalized.length; i += 1) {
    for (let j = i + 1; j < normalized.length; j += 1) {
      const left = normalized[i];
      const right = normalized[j];
      if ((left.scopeRoot ?? '') !== (right.scopeRoot ?? '')) continue;
      const overlap = left.include.find((a) => right.include.some((b) => layerPatternsOverlap(a, b)));
      if (overlap) {
        throw new Error(`solid.config.json: layer includes overlap for "${left.name}" (${overlap}) and "${right.name}". Narrow one pattern or use disjoint scopes.`);
      }
    }
  }

  return normalized;
}

function isUtcTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

function validateDepartures(departures) {
  if (!Array.isArray(departures)) {
    throw new Error('solid.config.json: "departures" must be an array.');
  }
  const ids = new Set();
  return departures.map((dep, index) => {
    if (!dep || typeof dep !== 'object' || Array.isArray(dep)) {
      throw new Error(`solid.config.json: departures[${index}] must be an object.`);
    }
    if (typeof dep.rule !== 'string' || !dep.rule.trim()) {
      throw new Error(`solid.config.json: departures[${index}].rule must be a rule ID or "*".`);
    }
    const rule = dep.rule.trim().toUpperCase();
    if (rule !== '*' && !VALID_RULE_IDS.has(rule)) {
      throw new Error(`solid.config.json: departures[${index}] references unknown rule "${dep.rule}".`);
    }
    if (typeof dep.path !== 'string' || !dep.path.trim()) {
      throw new Error(`solid.config.json: departures[${index}].path must be a non-empty glob string.`);
    }
    if (typeof dep.reason !== 'string' || !dep.reason.trim()) {
      throw new Error(`solid.config.json: departures[${index}].reason must be a non-empty string.`);
    }
    if (dep.id !== undefined && (typeof dep.id !== 'string' || !dep.id.trim())) {
      throw new Error('Each explicit departure id must be a non-empty string.');
    }
    const id = typeof dep.id === 'string' && dep.id.trim() ? dep.id.trim() : `DEP-${String(index + 1).padStart(2, '0')}`;
    if (ids.has(id)) throw new Error(`solid.config.json: duplicate departure id "${id}".`);
    ids.add(id);
    if (dep.symbol !== undefined && (typeof dep.symbol !== 'string' || !dep.symbol.trim())) {
      throw new Error(`solid.config.json: departures[${index}].symbol must be a non-empty string when provided.`);
    }
    if (dep.expiresAt !== undefined && !isUtcTimestamp(dep.expiresAt)) {
      throw new Error(`solid.config.json: departures[${index}].expiresAt must be a valid ISO UTC date string.`);
    }
    for (const key of Object.keys(dep)) {
      if (!new Set(['id', 'rule', 'path', 'symbol', 'reason', 'owner', 'expiresAt']).has(key)) {
        throw new Error(`solid.config.json: unknown key "${key}" in departures[${index}].`);
      }
    }
    if (dep.owner !== undefined && (typeof dep.owner !== 'string' || !dep.owner.trim())) {
      throw new Error(`solid.config.json: departures[${index}].owner must be a non-empty string when provided.`);
    }
    return {
      id,
      rule,
      path: dep.path.trim(),
      symbol: typeof dep.symbol === 'string' && dep.symbol.trim() ? dep.symbol.trim() : undefined,
      reason: dep.reason.trim(),
      ...(dep.owner ? { owner: dep.owner.trim() } : {}),
      ...(dep.expiresAt ? { expiresAt: dep.expiresAt } : {}),
    };
  });
}

function validateRulesMap(rulesMap) {
  if (rulesMap === undefined) return {};
  if (!rulesMap || typeof rulesMap !== 'object' || Array.isArray(rulesMap)) {
    throw new Error('solid.config.json: "rules" must be an object mapping rule IDs to "on" or "off".');
  }
  const normalized = {};
  for (const [key, value] of Object.entries(rulesMap)) {
    const id = key.trim().toUpperCase();
    if (!VALID_RULE_IDS.has(id)) {
      throw new Error(`solid.config.json: unknown rule ID "${key}" in "rules".`);
    }
    if (value !== 'on' && value !== 'off') {
      throw new Error(`solid.config.json: rules["${key}"] must be "on" or "off".`);
    }
    normalized[id] = value;
  }
  return normalized;
}

function validateThresholds(userThresholds) {
  if (userThresholds === undefined) {
    return { ...DEFAULT_CONFIG.thresholds };
  }
  if (!userThresholds || typeof userThresholds !== 'object' || Array.isArray(userThresholds)) {
    throw new Error('solid.config.json: "thresholds" must be an object.');
  }
  const merged = { ...DEFAULT_CONFIG.thresholds };
  for (const [key, value] of Object.entries(userThresholds)) {
    if (!VALID_THRESHOLD_KEYS.has(key)) {
      throw new Error(`solid.config.json: unknown threshold key "${key}".`);
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`solid.config.json: thresholds.${key} must be a non-negative finite number.`);
    }
    if (key === 'instabilityThreshold' && value > 1) {
      throw new Error('solid.config.json: thresholds.instabilityThreshold must be between 0 and 1.');
    }
    merged[key] = value;
  }
  return merged;
}

export function mergeConfig(userConfig = {}, cliOverrides = {}, knownLayerNames = []) {
  if (!userConfig || typeof userConfig !== 'object' || Array.isArray(userConfig)) {
    throw new Error('solid.config.json: root value must be a JSON object.');
  }

  for (const key of Object.keys(userConfig)) {
    if (!VALID_TOP_KEYS.has(key)) {
      throw new Error(`solid.config.json: unknown top-level key "${key}".`);
    }
  }

  const failOn = cliOverrides.failOn !== undefined
    ? cliOverrides.failOn
    : (userConfig.failOn ?? DEFAULT_CONFIG.failOn);
  if (!VALID_FAIL_ON.has(failOn)) {
    throw new Error(`Invalid failOn value "${failOn}". Expected one of: none, error, warning.`);
  }

  if (userConfig.ignore !== undefined) {
    if (!Array.isArray(userConfig.ignore) || !userConfig.ignore.every((g) => typeof g === 'string' && g.trim())) {
      throw new Error('solid.config.json: "ignore" must be an array of glob strings.');
    }
    for (const rawPattern of userConfig.ignore) {
      const pattern = rawPattern.trim();
      const glob = pattern.startsWith('!') ? pattern.slice(1) : pattern;
      if (!glob || glob.includes('[') || glob.includes(']') || (glob.includes('{') !== glob.includes('}'))) {
        throw new Error(`solid.config.json: unsupported ignore glob "${pattern}".`);
      }
      if (pattern.startsWith('!') && /(?:^|\/)node_modules(?:\/|$)/.test(glob)) {
        throw new Error('solid.config.json: installed dependencies under node_modules cannot be re-included.');
      }
    }
  }

  const extraIgnore = (userConfig.ignore ?? []).map((g) => g.trim());
  const mergedIgnore = [...new Set([...DEFAULT_CONFIG.ignore, ...extraIgnore])];

  return {
    ignore: mergedIgnore,
    failOn,
    rules: validateRulesMap(userConfig.rules),
    layers: validateLayers(userConfig.layers ?? DEFAULT_CONFIG.layers, knownLayerNames),
    thresholds: validateThresholds(userConfig.thresholds),
    departures: validateDepartures(userConfig.departures ?? DEFAULT_CONFIG.departures),
  };
}

export function parseConfigJson(rawText, sourceLabel) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${sourceLabel}: ${error.message}`);
  }
  return parsed;
}

export async function loadConfig(repoRoot, explicitConfigPath = null, cliOverrides = {}, rawOverrideText = null) {
  if (rawOverrideText !== null && !explicitConfigPath) {
    const parsed = parseConfigJson(rawOverrideText, 'solid.config.json (snapshot)');
    return { config: mergeConfig(parsed, cliOverrides), configPath: 'solid.config.json (snapshot)' };
  }

  const candidatePath = explicitConfigPath
    ? path.resolve(repoRoot, explicitConfigPath)
    : path.join(repoRoot, 'solid.config.json');

  let raw = null;
  try {
    raw = await fs.readFile(candidatePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT' && !explicitConfigPath) {
      return { config: mergeConfig({}, cliOverrides), configPath: null };
    }
    throw new Error(`Failed to read config at ${candidatePath}: ${error.message}`);
  }

  const parsed = parseConfigJson(raw, candidatePath);
  return {
    config: mergeConfig(parsed, cliOverrides),
    configPath: candidatePath,
  };
}
