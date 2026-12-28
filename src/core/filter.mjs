const VALID_TIERS = new Set(['law', 'rule', 'signal']);
const VALID_PRINCIPLES = new Set(['S', 'O', 'L', 'I', 'D']);

export function parseTierFilter(raw) {
  if (!raw) return null;
  const items = String(raw)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (items.length === 0) {
    throw new Error('Invalid --tier value. Expected comma-separated values from: law, rule, signal.');
  }
  for (const item of items) {
    if (!VALID_TIERS.has(item)) {
      throw new Error(`Invalid --tier "${item}". Expected one of: law, rule, signal.`);
    }
  }
  return [...new Set(items)];
}

export function parsePrincipleFilter(raw) {
  if (!raw) return null;
  const items = String(raw)
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (items.length === 0) {
    throw new Error('Invalid --principle value. Expected comma-separated values from: S, O, L, I, D.');
  }
  for (const item of items) {
    if (!VALID_PRINCIPLES.has(item)) {
      throw new Error(`Invalid --principle "${item}". Expected one of: S, O, L, I, D.`);
    }
  }
  return [...new Set(items)];
}

export function parseTopLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`Invalid --top "${raw}". Expected a positive integer.`);
  }
  return num;
}

function summarize(findings, suppressedCount, resolvedCount) {
  const byPrinciple = { S: 0, O: 0, L: 0, I: 0, D: 0 };
  let laws = 0;
  let rules = 0;
  let signals = 0;
  for (const f of findings) {
    byPrinciple[f.principle] = (byPrinciple[f.principle] ?? 0) + 1;
    if (f.tier === 'law') laws += 1;
    else if (f.tier === 'rule') rules += 1;
    else signals += 1;
  }
  return {
    totalActive: findings.length,
    laws,
    rules,
    signals,
    suppressed: suppressedCount,
    resolved: resolvedCount,
    byPrinciple,
  };
}

/**
 * Applies optional --tier, --principle, and --top filters to a CheckResult.
 * Filters are presentation-only. The mechanical gate remains the decision made
 * from the complete effective finding set.
 */
export function filterCheckResult(result, { tiers = null, principles = null, top = null } = {}) {
  if (!tiers && !principles && top === null) return result;

  const tierSet = tiers ? new Set(tiers) : null;
  const principleSet = principles ? new Set(principles) : null;

  const matching = result.findings.filter((f) => {
    if (tierSet && !tierSet.has(f.tier)) return false;
    if (principleSet && !principleSet.has(f.principle)) return false;
    return true;
  });

  const shown = top !== null ? matching.slice(0, top) : matching;
  const visible = new Set(shown);
  const blocking = f => result.failOn !== 'none' &&
    (f.tier === 'law' || (result.failOn === 'warning' && f.tier === 'rule'));
  const matchingSummary = summarize(matching, result.summary.suppressed, result.summary.resolved ?? 0);

  return {
    ...result,
    shouldFail: result.shouldFail,
    summary: result.summary,
    findings: shown,
    filters: {
      tiers,
      principles,
      top,
      totalMatching: matching.length,
      shownCount: shown.length,
      unfilteredTotal: result.findings.length,
      matchingSummary,
      hiddenBlockers: result.findings.filter(f => blocking(f) && !visible.has(f)).length,
    },
  };
}
