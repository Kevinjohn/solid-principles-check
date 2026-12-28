import { createHash } from 'node:crypto';
import { applyDepartures } from './departures.mjs';
import { compareCycles } from './cycle_delta.mjs';

const rank = { law: 0, rule: 1, signal: 2 };
const cycle = item => item.ruleId === 'SOLID-D01';

export function sorted(items) {
  return items.sort((a, b) => rank[a.tier] - rank[b.tier] || a.file.localeCompare(b.file) ||
    a.line - b.line || a.ruleId.localeCompare(b.ruleId) || a.id.localeCompare(b.id));
}

function identity(item, renames) {
  const map = path => renames?.get(path) ?? path;
  const target = item.metrics?.target;
  let symbol = item.symbol === item.file ? map(item.file) : item.symbol;
  let detail = item.detailKey;
  if (item.ruleId === 'SOLID-D02') detail = [item.metrics.scopeRoot, item.metrics.kind, map(target)];
  if (item.ruleId === 'SOLID-D04') symbol = detail = map(target);
  return JSON.stringify([item.ruleId, map(item.file), symbol, detail]);
}

function grouped(items, renames) {
  const buckets = new Map();
  for (const item of items) {
    const key = identity(item, renames);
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
  for (const items of grouped(findings).values()) {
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
  const longer = item.ruleId === 'SOLID-S04' && metricChange === 0 && lengthChange > 0;
  const moreOptional = item.ruleId === 'SOLID-I04' &&
    (metricChange > 0 || item.metrics.optionalMethods > prior.metrics.optionalMethods);
  if (!promoted && !longer && !moreOptional && !(metricChange >= (item.worseningMinDelta ?? 1))) return null;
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
  const files = direct.length ? direct : [...touched];
  const from = scope.renameMap.get(item.file);
  const kind = item.delta === 'reactivated' ? 'exception' : from ? 'move' :
    direct.includes(item.file) ? 'source' : 'dependency';
  return { ...item, cause: { kind, files, ...(from ? { from } : {}),
    ...(!direct.length && files.length > 1 ? { attribution: 'candidate paths' } : {}) } };
}

function isSymbolRename(old, items, base, head) {
  const prior = sourceLine(base,old).replaceAll(old.symbol, '<binding>');
  return items.some(item => item.ruleId === old.ruleId && item.symbol &&
    prior === sourceLine(head,item).replaceAll(item.symbol, '<binding>'));
}

export function compareSnapshots({ head, base, rules, scope, complete }) {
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
  const reference = samePolicy ? old : evaluate(base, stable, head.config, context);
  const current = evaluate(head, stable, head.config, { ...context, previous: base });
  const policyImpacts = samePolicy ? [] : policyChanges(old, reference);
  const oldExemptions = grouped(old.filter(item => item.departure));
  const baseline = reference.map(item => {
    const previous = oldExemptions.get(identity(item))?.pop();
    return previous && !item.departure ? { ...item, departure: previous.departure } : item;
  });
  const cycles = compareCycles(baseline.filter(cycle), current.filter(cycle), renamed, changedFileSet);
  const items = cycles.added;
  const removed = cycles.removed;
  const before = grouped(baseline.filter(item => !cycle(item)), renamed);
  const after = grouped(current.filter(item => !cycle(item)));
  const introduced = new Set(policyImpacts.filter(item => item.change === 'introduced').map(item => item.id));
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const matches = pair(before.get(key) ?? [], after.get(key) ?? [], base, head, scope);
    for (const [item, prior] of matches.pairs) {
      const delta = transition(item, prior);
      if (delta) items.push(delta);
    }
    removed.push(...matches.removed);
  }

  // Growth and coordinated-dispatch rules have a history predicate of their own.
  // Their full-scan thresholds cannot establish a fix.
  const history = rules.filter(rule => rule.handlesOwnDelta && head.config.rules[rule.id] !== 'off')
    .flatMap(rule => rule.evaluate(context));
  assignIdentities(history, head);
  const selected = applyDepartures(history, head.ir.byPath, head.config.departures);
  items.push(...selected.active, ...selected.suppressed);

  const resolved = [];
  if (complete) {
    for (const item of removed) {
      const path = renamed.get(item.file) ?? item.file;
      const file = head.ir.byPath.get(path);
      if (!file || file.isGenerated || file.isTest || item.departure || introduced.has(item.id)) continue;
      if (item.ruleId === 'SOLID-D06' && isSymbolRename(item, current.filter(other => other.file === path), base, head)) continue;
      resolved.push({ ...item, baseCommit: scope.baseCommit, delta: 'resolved', headFile: path });
    }
  }
  return { items: items.map(item => annotate(item, scope, touched)), resolved, policyImpacts };
}
