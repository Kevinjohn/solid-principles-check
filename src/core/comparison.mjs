import { createHash } from 'node:crypto';
import { applyDepartures } from './departures.mjs';
import { compareCycles } from './cycle_delta.mjs';

const rank = { law: 0, rule: 1, signal: 2 };
const cycle = item => item.ruleId === 'SOLID-D01';

export function sorted(items) {
  return items.sort((a, b) => rank[a.tier] - rank[b.tier] || a.file.localeCompare(b.file) ||
    a.line - b.line || a.ruleId.localeCompare(b.ruleId) || a.id.localeCompare(b.id));
}

function renamedSymbol(symbol, cls) {
  if (!cls || !(symbol === cls.from || symbol?.startsWith(cls.from + '.'))) return symbol;
  return cls.to + symbol.slice(cls.from.length);
}

// Preserve the display name for departures. Callback line numbers can move
// without changing the owner of the reported operation.
function callbackIdentity(item, files, cls) {
  if (!files || !item.symbol?.includes('.callback:')) return null;
  const fn = files.get(item.file)?.functions.find(fn =>
    fn.comparisonOwner && fn.line <= item.line && fn.endLine >= item.line &&
    (item.symbol === fn.name || item.symbol.startsWith(fn.name + '(') ||
      item.symbol.startsWith(fn.name + ':provider(') || item.symbol.startsWith(fn.name + ':switch(')));
  if (!fn) return null;
  const [root, ...roles] = fn.comparisonOwner;
  const owner = JSON.stringify([renamedSymbol(root, cls), ...roles]);
  const key = createHash('sha256').update(owner).digest('hex').slice(0, 24);
  return {
    symbol: 'callback#' + key + item.symbol.slice(fn.name.length),
    detail: item.ruleId === 'SOLID-O01' ? item.detailKey.replace(fn.name, 'callback') : item.detailKey,
  };
}

function identity(item, renames, classes, files) {
  const map = path => renames?.get(path) ?? path;
  const target = item.metrics?.target;
  const cls = classes?.get(item.file);
  const callback = callbackIdentity(item, files, cls);
  let symbol = item.symbol === item.file ? map(item.file) : callback?.symbol ?? renamedSymbol(item.symbol, cls);
  let detail = callback?.detail ?? item.detailKey;
  if (item.ruleId === 'SOLID-D02') detail = [item.metrics.scopeRoot, item.metrics.kind, map(target)];
  if (item.ruleId === 'SOLID-D04') symbol = detail = map(target);
  return JSON.stringify([item.ruleId, map(item.file), symbol, detail]);
}

function grouped(items, { renames, classes, files } = {}) {
  const buckets = new Map();
  for (const item of items) {
    const key = identity(item, renames, classes, files);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  return buckets;
}

function sourceLine(snapshot, finding) {
  if (!snapshot.lines.has(finding.file)) {
    snapshot.lines.set(finding.file, (snapshot.sources.get(finding.file) ?? '').split(/\r?\n/));
  }
  return snapshot.lines.get(finding.file)[finding.line - 1]?.trim() ?? '';
}

function assignIdentities(findings, snapshot) {
  for (const [key, items] of grouped(findings, { files: snapshot.ir.byPath })) {
    if (items[0].symbol?.includes('.callback:')) {
      for (const item of items) item.id = key;
    }
    if (items.length < 2) continue;
    const counts = new Map();
    for (const item of items) {
      const digest = createHash('sha256').update(sourceLine(snapshot, item)).digest('hex').slice(0, 16);
      const ordinal = (counts.get(digest) ?? 0) + 1;
      counts.set(digest, ordinal);
      item.id += '#' + digest + (ordinal === 1 ? '' : '-' + ordinal);
    }
  }
}

function evaluate(snapshot, rules, config, context) {
  const raw = rules.flatMap(rule => config.rules[rule.id] === 'off' ? [] : rule.evaluate({
    ...context, mode: 'all', headIR: snapshot.ir, baseIR: { files: [], byPath: new Map() }, config,
  }));
  assignIdentities(raw, snapshot);
  const { active, suppressed } = applyDepartures(raw, snapshot.ir.byPath, config.departures);
  return [...active, ...suppressed];
}

function changed(item, hunks) {
  return hunks?.some(hunk => item.line <= hunk.end && item.endLine >= hunk.start) ?? false;
}

// Pair unchanged lines first so an insertion before an existing duplicate cannot
// claim its identity. Then match edited occurrences by declaration and metric.
function pair(oldItems, items, base, head, scope) {
  if (!oldItems.length || !items.length || (oldItems.length === 1 && items.length === 1)) {
    return { pairs: items.map(item => [item, oldItems[0]]), removed: items.length ? [] : oldItems };
  }
  const byLine = new Map();
  for (const item of oldItems) {
    const line = sourceLine(base, item);
    if (!byLine.has(line)) byLine.set(line, []);
    byLine.get(line).push(item);
  }
  for (const list of byLine.values()) list.reverse();
  const remaining = new Set(oldItems);
  const pairs = [];
  const unmatched = [];
  const ordered = [...items].sort((a,b) =>
    Number(changed(a,scope.changedLinesByFile.get(a.file))) - Number(changed(b,scope.changedLinesByFile.get(b.file))));
  for (const item of ordered) {
    const old = byLine.get(sourceLine(head,item))?.pop();
    if (old) {
      remaining.delete(old);
      pairs.push([item, old]);
    } else unmatched.push(item);
  }
  const rest = [...remaining];
  for (const [i, item] of unmatched.entries()) pairs.push([item, rest[i]]);
  return { pairs, removed: rest.slice(unmatched.length) };
}

function transition(item, prior) {
  if (!prior) return item;
  if (item.departure) return prior.departure ? null : item;
  if (prior.departure) return { ...item, delta: 'reactivated', previousDeparture: prior.departure };
  const promoted = rank[item.tier] < rank[prior.tier];
  const metricChange = item.worseningMetric - prior.worseningMetric;
  const lengthChange = item.metrics?.codeLines - prior.metrics?.codeLines;
  const longer = item.ruleId === 'SOLID-S04' && metricChange === 0 && lengthChange >= 2;
  const moreOptional = item.ruleId === 'SOLID-I04' &&
    (metricChange > 0 || item.metrics.optionalMethods > prior.metrics.optionalMethods);
  if (!promoted && !longer && !moreOptional && !(metricChange >= (item.worseningMinDelta ?? 1))) return null;
  if (item.ruleId === 'SOLID-S04' && prior.metrics && item.metrics) {
    const complexityChange = item.metrics.complexity - prior.metrics.complexity;
    const codeLineChange = item.metrics.codeLines - prior.metrics.codeLines;
    const signed = (value) => `${value >= 0 ? '+' : ''}${value}`;
    return {
      ...item,
      delta: 'worsened',
      previousTier: prior.tier,
      previousMetrics: prior.metrics,
      metrics: {
        ...item.metrics,
        baseCodeLines: prior.metrics.codeLines,
        baseComplexity: prior.metrics.complexity,
        codeLineChange,
        complexityChange,
      },
      message: `${item.message} Compared with base, it changed from ${prior.metrics.codeLines} to ${item.metrics.codeLines} code lines (${signed(codeLineChange)}) and complexity ${prior.metrics.complexity} to ${item.metrics.complexity} (${signed(complexityChange)}).`,
    };
  }
  return { ...item, delta: 'worsened', previousTier: prior.tier, previousMetrics: prior.metrics ?? null };
}

function policyChanges(old, updated) {
  const before = grouped(old);
  const after = grouped(updated);
  const impacts = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(key) ?? [];
    const b = after.get(key) ?? [];
    const change = a.length > b.length ? 'relaxed' : 'introduced';
    for (const item of (a.length > b.length ? a.slice(b.length) : b.slice(a.length))) {
      impacts.push({ ...item, change });
    }
  }
  return impacts;
}

function annotate(item, scope, touched) {
  const candidates = [item.file, item.metrics?.target, item.metrics?.contractFile, ...(item.metrics?.cycleMembers ?? [])];
  const direct = [...new Set(candidates.filter(path => touched.has(path)))];
  const changedResolution = item.metrics?.previousBoundary &&
    item.metrics.previousBoundary.target !== item.metrics.target;
  const inputs = changedResolution ? [...touched].filter(file => /\.json$/i.test(file)) : [];
  const files = direct.length ? [...new Set([...direct, ...inputs])] : [...touched];
  const from = scope.renameMap.get(item.file);
  const kind = item.delta === 'reactivated' ? 'exception' : from ? 'move' :
    direct.includes(item.file) && !changedResolution ? 'source' : 'dependency';
  return { ...item, cause: { kind, files, ...(from ? { from } : {}),
    ...(!direct.length && files.length > 1 ? { attribution: 'candidate paths' } : {}) } };
}

// A new helper can replace several named reads with one computed lookup.
// Keep the new finding, but the original keys cannot be proven absent.
function environmentReads(items) {
  const reads = new Map();
  for (const item of items) {
    if (item.ruleId !== 'SOLID-D05' || item.metrics?.ambientKind !== 'process.env') continue;
    if (!reads.has(item.file)) reads.set(item.file, new Set());
    reads.get(item.file).add(item.metrics.access);
  }
  return reads;
}

function projections(snapshot, path) {
  const bodies = new Set();
  for (const { environmentProjection: span } of snapshot.ir.byPath.get(path)?.ambientCouplings ?? []) {
    if (span) bodies.add(snapshot.sources.get(path).slice(span.start, span.end));
  }
  return bodies;
}

function trackProjectedReads(reads, head, base, renameMap) {
  for (const file of head.ir.files) {
    if (!file.ambientCouplings?.some(read => read.environmentProjection)) continue;
    const previous = projections(base, renameMap.get(file.path) ?? file.path);
    const changed = [...projections(head, file.path)].some(body => !previous.has(body));
    for (const index of changed ? [reads.all, reads.added] : [reads.all]) {
      if (!index.has(file.path)) index.set(file.path, new Set());
      index.get(file.path).add('process.env[computed]');
    }
  }
}

function mayHaveMovedRead(item, file, reads, previous, renamed) {
  if (item.ruleId !== 'SOLID-D05' || item.metrics?.ambientKind !== 'process.env') return false;
  const access = item.metrics.access;
  const dynamic = access === 'process.env[computed]' || access === 'process.env';
  const overlaps = keys => keys && (dynamic || keys.has('process.env[computed]') || keys.has('process.env'));
  if (overlaps(reads.added.get(file.path))) return true;
  const priorImports = new Set(previous.byPath.get(item.file).imports
    .filter(imp => !imp.isTypeOnly).map(imp => renamed.get(imp.resolvedPath) ?? imp.resolvedPath));
  return file.imports.some(imp => {
    if (imp.isTypeOnly || !imp.resolvedPath) return false;
    // A newly imported helper may have read the environment before this change.
    const source = priorImports.has(imp.resolvedPath) ? reads.added : reads.all;
    const keys = source.get(imp.resolvedPath);
    return keys?.has(access) || overlaps(keys);
  });
}

function isSymbolRename(old, items, base, head) {
  const prior = sourceLine(base,old).replaceAll(old.symbol, '<binding>');
  return items.some(item => item.ruleId === old.ruleId && item.symbol &&
    prior === sourceLine(head,item).replaceAll(item.symbol, '<binding>'));
}

// A unique class declaration rename preserves the identity of its methods.
// Keep the original symbol on resolved records, and refuse ambiguous matches.
function classRenames(base, head, scope) {
  const names = new Map();
  for (const file of scope.changedFiles) {
    const source = scope.renameMap.get(file) ?? file;
    const before = base.ir.byPath.get(source)?.classes;
    const after = head.ir.byPath.get(file)?.classes;
    if (!before?.length || !after?.length) continue;
    const oldNames = new Set(before.map(cls => cls.name));
    const newNames = new Set(after.map(cls => cls.name));
    const removed = before.filter(cls => !newNames.has(cls.name));
    const added = after.filter(cls => !oldNames.has(cls.name));
    if (removed.length !== 1 || added.length !== 1) continue;
    const original = base.sources.get(source);
    const edited = head.sources.get(file);
    if (original.replaceAll(removed[0].name, added[0].name) === edited) {
      names.set(source, { from: removed[0].name, to: added[0].name });
    }
  }
  return names;
}

export function compareSnapshots({ head, base, rules, scope, complete, reuseIdenticalInputs = false }) {
  const renamed = new Map([...scope.renameMap].map(([to, from]) => [from, to]));
  const changedFileSet = new Set(scope.changedFiles);
  const touched = new Set([...scope.changedFiles, ...scope.deletedFiles]);
  const context = {
    repoRoot: scope.rootForFiles, mode: scope.mode, config: head.config,
    headIR: head.ir, baseIR: base?.ir, changedFiles: scope.changedFiles, changedFileSet,
    deletedFileSet: new Set(scope.deletedFiles), renameMap: scope.renameMap, reverseRenameMap: renamed,
    changedLinesByFile: scope.changedLinesByFile,
  };
  if (!base) return { items: evaluate(head, rules, head.config, context), resolved: [], policyImpacts: [] };

  const stable = rules.filter(rule => !rule.handlesOwnDelta);
  const old = evaluate(base, stable, base.config, context);
  const samePolicy = JSON.stringify(base.config) === JSON.stringify(head.config);
  const referenceSnapshot = base.reference ?? base;
  const reference = samePolicy ? old : evaluate(referenceSnapshot, stable, head.config, context);
  const sameInputs = reuseIdenticalInputs && samePolicy;
  const current = sameInputs ? reference : evaluate(head, stable, head.config, { ...context, previous: base });
  const policyImpacts = samePolicy ? [] : policyChanges(old, reference);
  // The head policy establishes which sites to compare, but the old policy
  // establishes whether each existing occurrence was active or excepted.
  const priorById = new Map(old.map(item => [item.id, item]));
  const baseline = reference.map(item => {
    const previous = priorById.get(item.id);
    return previous ? { ...item, departure: previous.departure } : item;
  });
  const cycles = compareCycles(baseline.filter(cycle), current.filter(cycle), {
    renamed, changedFiles: changedFileSet, deletedFiles: context.deletedFileSet, base, head,
  });
  // A cycle in a diff is anchored to the triggering edge, which can differ
  // from its full-scan anchor. Apply directives only at that final location.
  const reanchored = cycles.added.map(({departure, ...item}) => item);
  const classified = applyDepartures(reanchored, head.ir.byPath, head.config.departures);
  const items = [...classified.active, ...classified.suppressed];
  const removed = cycles.removed;
  const classes = classRenames(referenceSnapshot, head, scope);
  const before = grouped(baseline.filter(item => !cycle(item)), {
    renames: renamed, classes, files: referenceSnapshot.ir.byPath,
  });
  const after = grouped(current.filter(item => !cycle(item)), { files: head.ir.byPath });
  const introduced = new Set(policyImpacts.filter(item => item.change === 'introduced').map(item => item.id));
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const matches = pair(before.get(key) ?? [], after.get(key) ?? [], referenceSnapshot, head, scope);
    for (const [item, prior] of matches.pairs) {
      const delta = transition(item, prior);
      if (delta) items.push(delta);
    }
    removed.push(...matches.removed);
  }

  // Growth and coordinated-dispatch rules have a history predicate of their own.
  // Their full-scan thresholds cannot establish a fix.
  const history = rules.filter(rule => rule.handlesOwnDelta && head.config.rules[rule.id] !== 'off')
    .flatMap(rule => rule.evaluate({ ...context, baseIR: referenceSnapshot.ir, classRenames: classes }));
  assignIdentities(history, head);
  const selected = applyDepartures(history, head.ir.byPath, head.config.departures);
  items.push(...selected.active, ...selected.suppressed);

  const resolved = [];
  if (complete) {
    const reads = { added: environmentReads(items), all: environmentReads(current) };
    trackProjectedReads(reads, head, referenceSnapshot, scope.renameMap);
    for (const item of removed) {
      const path = renamed.get(item.file) ?? item.file;
      const file = head.ir.byPath.get(path);
      if (!file || file.isGenerated || file.isTest || item.departure || introduced.has(item.id)) continue;
      if (mayHaveMovedRead(item, file, reads, referenceSnapshot.ir, renamed)) continue;
      if (item.ruleId === 'SOLID-D06' && isSymbolRename(item, current.filter(other => other.file === path), base, head)) continue;
      resolved.push({ ...item, baseCommit: scope.baseCommit, delta: 'resolved', headFile: path });
    }
  }
  return { items: items.map(item => annotate(item, scope, touched)), resolved, policyImpacts };
}
