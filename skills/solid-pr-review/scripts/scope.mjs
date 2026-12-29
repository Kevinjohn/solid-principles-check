import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const checklist = read(new URL('../checklist.json', import.meta.url));
export const assessments = checklist.filter(item => item.kind === 'assessment').map(item => item.id);
export const mechanical = checklist.filter(item => item.kind === 'mechanical').map(item => item.id);

export function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export function record(value, fields, label) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key)), 'Invalid fields in ' + label);
}

export function words(value, label) {
  requireThat(typeof value === 'string' && value.trim() && value.length <= 4000, 'Missing or invalid ' + label);
}

function partition(context) {
  const files = Object.keys(context.changedContext);
  const sharded = files.length > 15;
  const groups = sharded ? context.subsystems : files.length ? { all: files } : {};
  const assigned = Object.values(groups).flat();
  requireThat(Object.values(groups).every(paths => Array.isArray(paths) && paths.length) &&
    digest(assigned.sort()) === digest(files.sort()), 'Shards must cover each supplied file exactly once');
  return Object.entries(groups).map(([name, paths]) => ({
    name, files: paths, reviewer: '',
    items: assessments.map(id => ({ id, status: '', reason: '', candidates: [] })),
  }));
}

function validateBundle(bundle) {
  const context = bundle.prepareContext;
  requireThat(bundle.tool === 'solid-principles-check' && bundle.reportType === 'preparation' &&
    [bundle, context, bundle.reviewPolicy].every(part => part?.schemaVersion === '1.0') &&
    typeof bundle.reviewPolicy.hasLayerPolicy === 'boolean' && /^[a-f0-9]{64}$/.test(context.snapshotId) &&
    ['complete', 'unsupported', 'incomplete'].includes(bundle.analysisStatus) &&
    Number.isInteger(bundle.exitCode) && typeof bundle.shouldFail === 'boolean' &&
    Array.isArray(bundle.coverage?.omissions) && Array.isArray(bundle.coverage?.unsupportedCodeFiles) &&
    Array.isArray(context.omittedFiles) && context.changedContext && !Array.isArray(context.changedContext),
  'Expected a compatible preparation bundle from the pinned checker');
  const mode = context.recommendedReviewMode;
  const count = Object.keys(context.changedContext).length;
  const expected = bundle.analysisStatus !== 'complete' ? 'skip-' + bundle.analysisStatus
    : count > 15 ? 'sharded-by-subsystem' : count ? 'single-pass'
    : context.omittedFiles.length ? 'skip-no-source' : 'skip-clean';
  requireThat(mode === expected && (mode !== 'skip-clean' ||
    (!context.changedProductionCodeCount && !bundle.findings.length)), 'Inconsistent preparation mode');
  for (const list of [bundle.findings, bundle.suppressed, bundle.resolved]) {
    requireThat(Array.isArray(list) && list.every(item => mechanical.includes(item.ruleId)), 'Invalid mechanical evidence');
  }
  const enabled = bundle.coverage.supportedRules;
  requireThat(Array.isArray(enabled) && Array.isArray(bundle.disabledRuleIds) &&
    digest([...enabled, ...bundle.disabledRuleIds].sort()) === digest([...mechanical].sort()) &&
    digest(bundle.disabledRuleIds) === digest(bundle.reviewPolicy.disabledRuleIds), 'Incomplete mechanical policy');
}

function checkDepartures(list, context) {
  requireThat(Array.isArray(list), 'Expected an array of advisory departures');
  const ids = new Set();
  for (const entry of list) {
    record(entry, ['id', 'ruleId', 'file', 'line', 'reason'], 'advisory departure');
    const { id, ruleId, file, line } = entry;
    words(entry.reason, 'departure reason');
    requireThat(Number.isSafeInteger(id) && id > 0 && !ids.has(id) && assessments.includes(ruleId) &&
      Object.hasOwn(context.changedContext, file) && context.changedContext[file].sourceLines.some(row => row.line === line),
    'Invalid, duplicate or out-of-scope advisory departure');
    ids.add(id);
  }
}

export function loadScope(file, checkerCommit, departuresFile) {
  requireThat(/^[a-f0-9]{40}$/.test(checkerCommit), 'Supply the full trusted checker commit');
  const bundle = read(file);
  validateBundle(bundle);
  const departures = departuresFile ? read(departuresFile) : [];
  const context = bundle.prepareContext;
  checkDepartures(departures, context);
  const generation = digest({ checkerCommit, checklist, bundle, departures });
  return { bundle, checkerCommit, generation, context, departures, groups: partition(context) };
}
