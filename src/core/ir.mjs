import { overrideDescription } from '../profiles/default.mjs';

/**
 * Canonical Structural IR and unified Finding schema shared by all language adapters,
 * mechanical rules, reporters, and the portable agent review skill.
 */

export const RULE_CATALOG = Object.freeze({
  'SOLID-S04': {
    id: 'SOLID-S04',
    principle: 'S',
    tier: 'signal',
    severity: 'note',
    title: 'Oversized Complex Function or Method',
    shortDescription: 'Reports a function or method meeting both configured code-line and cyclomatic-complexity thresholds.',
  },
  'SOLID-L01': {
    id: 'SOLID-L01',
    principle: 'L',
    tier: 'law',
    severity: 'error',
    title: 'Unconditional Refusal of a Required Operation',
    shortDescription: 'Reports an unconditional refusal of a required operation on a resolved contract.',
  },
  'SOLID-L02': {
    id: 'SOLID-L02',
    principle: 'L',
    tier: 'law',
    severity: 'error',
    title: 'Suppressed Override Signature Mismatch',
    shortDescription: overrideDescription,
  },
  'SOLID-D01': {
    id: 'SOLID-D01',
    principle: 'D',
    tier: 'law',
    severity: 'error',
    title: 'Circular Dependency',
    shortDescription: 'Reports a cycle in eager runtime module dependencies.',
  },
  'SOLID-D02': {
    id: 'SOLID-D02',
    principle: 'D',
    tier: 'law',
    severity: 'error',
    title: 'Configured Layer Boundary Violation',
    shortDescription: 'Reports an import that violates a layer boundary explicitly configured by the consumer.',
  },
});

for (const rule of Object.values(RULE_CATALOG)) Object.freeze(rule);

export function createFileIR(partial) {
  return {
    path: partial.path,
    language: partial.language ?? 'unknown',
    adapter: partial.adapter ?? 'generic',
    totalLines: partial.totalLines ?? 0,
    codeLines: partial.codeLines ?? 0,
    isTest: Boolean(partial.isTest),
    isGenerated: Boolean(partial.isGenerated),
    isMinified: Boolean(partial.isMinified),
    parseErrors: partial.parseErrors ?? [],
    imports: partial.imports ?? [],
    classes: partial.classes ?? [],
    interfaces: partial.interfaces ?? [],
    functions: partial.functions ?? [],
    inlineIgnores: partial.inlineIgnores ?? [],
  };
}

export function createStructuralIR(files = []) {
  const byPath = new Map();
  for (const file of files) {
    byPath.set(file.path, file);
  }
  return {
    files,
    byPath,
  };
}

export function computeFingerprint({ ruleId, file, symbol, detailKey }) {
  return JSON.stringify([ruleId, file, symbol ?? null, detailKey ?? null]);
}

export function createFinding({
  ruleId,
  file,
  line = 1,
  endLine = line,
  symbol = null,
  detailKey = null,
  tierOverride = null,
  severityOverride = null,
  message,
  evidence = [],
  whyItHurts = '',
  minimalRefactor = '',
  delta = 'new',
  worseningMetric = null,
  metrics = null,
}) {
  const meta = RULE_CATALOG[ruleId];
  if (!meta) {
    throw new Error(`Unknown SOLID rule ID: ${ruleId}`);
  }
  const tier = tierOverride ?? meta.tier;
  const severity = severityOverride ?? (tier === 'law' ? 'error' : tier === 'rule' ? 'warning' : 'note');
  const fingerprint = computeFingerprint({ ruleId, file, symbol, detailKey });
  return {
    id: fingerprint,
    detailKey,
    ruleId: meta.id,
    principle: meta.principle,
    tier,
    severity,
    title: meta.title,
    source: 'mechanical',
    verdict: 'mechanical',
    file,
    line,
    endLine: Math.max(line, endLine),
    symbol,
    delta,
    message,
    evidence,
    whyItHurts,
    minimalRefactor,
    ...(worseningMetric !== null ? { worseningMetric } : {}),
    ...(metrics ? { metrics } : {}),
  };
}
