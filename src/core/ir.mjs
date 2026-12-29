/**
 * Canonical Structural IR and unified Finding schema shared by all language adapters,
 * mechanical rules, reporters, and the portable agent review skill.
 */

export const RULE_CATALOG = Object.freeze({
  'SOLID-S01': {
    id: 'SOLID-S01',
    principle: 'S',
    tier: 'signal',
    severity: 'note',
    title: 'Disjoint Cohesion Clusters',
    shortDescription: 'Class or module has disjoint method/state clusters that may indicate multiple responsibilities.',
  },
  'SOLID-S02': {
    id: 'SOLID-S02',
    principle: 'S',
    tier: 'signal',
    severity: 'note',
    title: 'Mixed Architectural Concerns',
    shortDescription: 'File uses runtime imports from several recognized categories such as databases, HTTP, file systems and UI.',
  },
  'SOLID-S03': {
    id: 'SOLID-S03',
    principle: 'S',
    tier: 'signal',
    severity: 'note',
    title: 'Seam-Size Growth Prompt',
    shortDescription: 'File meets the growth or new-file threshold in a comparison, or the higher size threshold in a full scan.',
  },
  'SOLID-S04': {
    id: 'SOLID-S04',
    principle: 'S',
    tier: 'signal',
    severity: 'note',
    title: 'Oversized Complex Function or Method',
    shortDescription: 'Function or method meets both the code-line and cyclomatic complexity thresholds.',
  },
  'SOLID-S05': {
    id: 'SOLID-S05',
    principle: 'S',
    tier: 'signal',
    severity: 'note',
    title: 'High Dependency Fan-Out / God Orchestrator',
    shortDescription: 'A wide constructor parameter list or many distinct resolved local runtime imports warrant a closer look.',
  },
  'SOLID-S06': {
    id: 'SOLID-S06',
    principle: 'S',
    tier: 'signal',
    severity: 'note',
    title: 'Disjoint Functional Module Cohesion',
    shortDescription: 'Module exports multiple disjoint groups of functions with non-overlapping dependencies or call graphs.',
  },
  'SOLID-O01': {
    id: 'SOLID-O01',
    principle: 'O',
    tier: 'signal',
    severity: 'note',
    title: 'Shotgun-Surgery / Growing Branch Dispatch',
    shortDescription: 'PR adds branches across multiple related switch/if-else chains or grows a non-exhaustive chain beyond the branch threshold.',
  },
  'SOLID-O02': {
    id: 'SOLID-O02',
    principle: 'O',
    tier: 'rule',
    severity: 'warning',
    title: 'Polymorphic Type-Tag Dispatch in Consumer',
    shortDescription: 'Consumer branches on instanceof across multiple concrete subtypes or constructor.name instead of polymorphic behavior.',
  },
  'SOLID-O03': {
    id: 'SOLID-O03',
    principle: 'O',
    tier: 'signal',
    severity: 'note',
    title: 'Hardcoded Concrete Provider / Driver Branching',
    shortDescription: 'A domain or service module branches on recognized provider names and uses distinct infrastructure dependencies.',
  },
  'SOLID-L01': {
    id: 'SOLID-L01',
    principle: 'L',
    tier: 'law',
    severity: 'error',
    title: 'Refused Bequest / Throwing Override',
    shortDescription: 'Subclass or implementation throws NotImplemented/Unsupported for an inherited contract method.',
  },
  'SOLID-L02': {
    id: 'SOLID-L02',
    principle: 'L',
    tier: 'law',
    severity: 'error',
    title: 'Suppressed Override Signature Mismatch',
    shortDescription: 'Removing a suppression on an override exposes a TypeScript signature incompatibility (TS2416).',
  },
  'SOLID-L03': {
    id: 'SOLID-L03',
    principle: 'L',
    tier: 'signal',
    severity: 'note',
    title: 'Ignored Parameter on Override',
    shortDescription: 'Overriding or implementing contract method ignores declared parameter(s).',
  },
  'SOLID-L04': {
    id: 'SOLID-L04',
    principle: 'L',
    tier: 'rule',
    severity: 'warning',
    title: 'Caller-Side Capability Sniffing on Contract',
    shortDescription: 'Caller checks a typed capability. A warning requires local implementations that differ on a required operation.',
  },
  'SOLID-L05': {
    id: 'SOLID-L05',
    principle: 'L',
    tier: 'signal',
    severity: 'note',
    title: 'Silent No-Op Subclass Override',
    shortDescription: 'Concrete subclass overrides a base class method with an empty no-op body, weakening inherited behavior.',
  },
  'SOLID-I01': {
    id: 'SOLID-I01',
    principle: 'I',
    tier: 'rule',
    severity: 'warning',
    title: 'No-Op Interface Implementation',
    shortDescription: 'Class implements an interface with empty no-op contract method bodies, suggesting an over-wide contract.',
  },
  'SOLID-I02': {
    id: 'SOLID-I02',
    principle: 'I',
    tier: 'signal',
    severity: 'note',
    title: 'Fat Parameter / Context Coupling',
    shortDescription: 'Function or constructor depends on a wide behavioral object/interface while reading very few members.',
  },
  'SOLID-I03': {
    id: 'SOLID-I03',
    principle: 'I',
    tier: 'signal',
    severity: 'note',
    title: 'Bloated Interface Growth',
    shortDescription: 'Exported behavioral interface or abstract class exceeds the method-count threshold.',
  },
  'SOLID-I04': {
    id: 'SOLID-I04',
    principle: 'I',
    tier: 'signal',
    severity: 'note',
    title: 'Optional-Method Behavioral Interface',
    shortDescription: 'Behavioral interface marks many methods optional, signaling unsegregated opt-in capabilities.',
  },
  'SOLID-I05': {
    id: 'SOLID-I05',
    principle: 'I',
    tier: 'signal',
    severity: 'note',
    title: 'Boolean Flag / Wide Positional Parameter List',
    shortDescription: 'An exported function branches on multiple boolean flags or takes a wide list of positional parameters.',
  },
  'SOLID-D01': {
    id: 'SOLID-D01',
    principle: 'D',
    tier: 'law',
    severity: 'error',
    title: 'Circular Dependency',
    shortDescription: 'A cycle of eager runtime dependencies exists in the inventory or gains a cyclic edge in a comparison.',
  },
  'SOLID-D02': {
    id: 'SOLID-D02',
    principle: 'D',
    tier: 'law',
    severity: 'error',
    title: 'Configured Layer Boundary Violation',
    shortDescription: 'Module imports from a layer disallowed by solid.config.json.',
  },
  'SOLID-D03': {
    id: 'SOLID-D03',
    principle: 'D',
    tier: 'signal',
    severity: 'note',
    title: 'Concrete Volatility Instantiation',
    shortDescription: 'Business-logic unit directly instantiates a volatile I/O or external client instead of injecting it.',
  },
  'SOLID-D04': {
    id: 'SOLID-D04',
    principle: 'D',
    tier: 'signal',
    severity: 'note',
    title: 'Stable-Dependencies Drift',
    shortDescription: 'A module with many callers and low dependency instability imports a module with high dependency instability and few callers.',
  },
  'SOLID-D05': {
    id: 'SOLID-D05',
    principle: 'D',
    tier: 'signal',
    severity: 'note',
    title: 'Direct Ambient Infrastructure Access',
    shortDescription: 'Code outside recognized boundary paths reads process.env, calls global fetch or imports a framework singleton.',
  },
  'SOLID-D06': {
    id: 'SOLID-D06',
    principle: 'D',
    tier: 'signal',
    severity: 'note',
    title: 'Hidden Module-Level Mutable Singleton State',
    shortDescription: 'Module mutates top-level singleton state inside functions, creating implicit global coupling.',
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
    isBarrel: Boolean(partial.isBarrel),
    isLiteralTable: Boolean(partial.isLiteralTable),
    isCompositionRoot: Boolean(partial.isCompositionRoot),
    imports: partial.imports ?? [],
    reExports: partial.reExports ?? [],
    classes: partial.classes ?? [],
    interfaces: partial.interfaces ?? [],
    functions: partial.functions ?? [],
    switches: partial.switches ?? [],
    ambientCouplings: partial.ambientCouplings ?? [],
    mutableSingletons: partial.mutableSingletons ?? [],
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

export function isTestFilePath(relPath) {
  if (/\.test-d\.[cm]?ts$/i.test(relPath)) return true;
  if (/^typings\/[^/]+-tests\.tsx?$/i.test(relPath)) return true;
  return /(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures|spec)(?:\/|$)|(?:\.|_)(?:test|spec)\.[^.]+$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)(?:.*Tests?)\.(?:swift|java|kt|cs)$/i.test(
    relPath,
  );
}

/**
 * Root-level entrypoints, CLI commands, automation scripts, E2E harnesses, and runtime builders
 * are treated as composition roots — nested feature barrels like src/services/billing/index.ts are NOT exempt.
 */
export function isCompositionRootPath(relPath) {
  return /^(?:src\/)?(?:main|server|app|index|bootstrap|container|cli|start|entry|compose|wiring|configure)\.[^.]+$|^(?:(?:apps|packages)\/[^/]+\/|server\/)(?:src\/)?(?:main|server|app|index|bootstrap|container|cli|start|entry|compose|wiring|configure)\.[^.]+$|(?:^|\/)(?:bin|scripts|commands|e2e|tooling|docs)\/|(?:^|\/)(?:bootstrap|composition-root|runtime_builder)\.[^.]+$|(?:^|\/)services\/main\.[^.]+$/i.test(
    relPath,
  );
}

/**
 * Detects compiled/minified bundles (e.g. Vite/Webpack/esbuild chunks) by line length distribution
 * so vendored or checked-in minified assets never produce noisy findings.
 */
export function isMinifiedSource(sourceText) {
  if (!sourceText || sourceText.length < 1500) return false;
  const lines = sourceText.split(/\r?\n/);
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return false;
  const avgLen = sourceText.length / nonEmpty.length;
  if (avgLen > 280) return true;
  if (nonEmpty.length <= 25 && nonEmpty.some((l) => l.length > 2000)) return true;
  return false;
}

/**
 * Only inspects leading comment header lines at the top of a file so ordinary
 * string literals or code mentioning "generated by" are never misclassified.
 */
export function isGeneratedSource(sourceText) {
  const lines = sourceText.split(/\r?\n/, 12);
  let inBlockComment = false;
  const headerLines = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#!')) continue;
    if (inBlockComment) {
      headerLines.push(trimmed);
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('#')) {
      headerLines.push(trimmed);
      continue;
    }
    if (trimmed.startsWith('/*')) {
      headerLines.push(trimmed);
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    // Reached first non-comment code line; stop header scan.
    break;
  }

  const header = headerLines.join('\n');
  return /@generated\b|DO NOT EDIT\b|auto-generated\b|autogenerated\b|generated by\b/i.test(header);
}
