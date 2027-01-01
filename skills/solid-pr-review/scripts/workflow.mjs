#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname as pathDirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { run } from './report.mjs';
import { codeSpan } from './result.mjs';
import { checkReview } from './review.mjs';
import { digest, isCommit, loadScope, requireThat } from './scope.mjs';
import { limitsCoverage, comparisonDetails, blankFields, missingReviewFields } from './diagnostics.mjs';
import { reviewIdentity, checkContinuity } from './continuity.mjs';
import { appendReviewIndex } from './review_index.mjs';
import { previousEntries } from './history.mjs';

const root = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const prepareOptions = ['target', 'diff', 'all', 'config', 'compiler-inputs', 'context', 'fail-on'];
const usage = `node workflow.mjs [--target DIR] [--branch | --diff BASE...HEAD | --all] [--previous findings.json] [--out DIR]
node workflow.mjs --bundle FILE [--previous findings.json] [--out DIR]
node workflow.mjs --resume DIRECTORY

Start from a trusted checker checkout, or supply --checker SHA or SOLID_CHECKER_SHA.
Local reviews supply full snapshot-consistent source by default; pass --bounded for 120-line excerpts.
Runs are saved in a durable private directory outside the target (override with --out or SOLID_REVIEW_DIR).
For portable branch history supply --repository-id ID --review-id ID.
Preparation also accepts --config, --compiler-inputs, --context and --fail-on.
Pass approved advisory exceptions with --departures FILE at start.
Fill the named record privately, then resume until stage is complete.`;

function checkerPin(explicit) {
  let pin = explicit ?? process.env.SOLID_CHECKER_SHA;
  if (pin === undefined && existsSync(join(root, '.git'))) {
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    requireThat(realpathSync(git('rev-parse', '--show-toplevel')) === realpathSync(root) &&
      !git('status', '--porcelain', '--', 'bin', 'src', 'skills/solid-pr-review', 'package.json', 'pnpm-lock.yaml'),
    'Use a clean trusted checker checkout.');
    pin = git('rev-parse', 'HEAD');
  }
  requireThat(isCommit(pin), 'Supply a trusted checker commit with --checker or SOLID_CHECKER_SHA.');
  return pin;
}

// A feature branch often tracks its own remote head. Comparing against that
// upstream would silently skip work which has already been pushed.
function branchRange(target) {
  const root = targetRoot(target);
  const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  const symbolic = git('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD');
  const bases = [...new Set([...(symbolic.status === 0 ? [symbolic.stdout.trim()] : []),
    'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'])];
  for (const base of bases) {
    if (git('show-ref', '--verify', '--quiet', base).status === 0) return base + '...HEAD';
  }
  throw new Error('Cannot identify the branch base. Supply --diff BASE...HEAD.');
}

async function maybeBuildBranchCompilerInputs(values, destination) {
  if (!values.diff?.includes('...') || values['compiler-inputs'] !== undefined || values.bundle !== undefined) return null;
  // Keep the analyser out of the launcher. The child CLI loads it separately.
  const helper = new URL('../../../src/adapters/ts-js/branch_inputs.mjs', import.meta.url);
  if (!existsSync(helper)) return null;
  const { branchCompilerInputs } = await import(helper);
  const inputs = await branchCompilerInputs(targetRoot(values.target ?? '.'), values.diff);
  if (!inputs) return null;
  write(destination, inputs);
  return destination;
}

async function prepare(values, destination, input) {
  if (values.bundle !== undefined) {
    requireThat(!prepareOptions.some(key => Object.hasOwn(values, key)) && !values.bounded,
      'Cannot combine --bundle with preparation options.');
    write(destination, input);
    return 'bundle';
  }
  const autoInputs = await maybeBuildBranchCompilerInputs(values, destination + '.compiler-inputs.json');
  try {
    const args = [join(root, 'bin/solid-principles-check.mjs'), 'prepare', '--out', destination];
    if (!values.bounded && values.context === undefined) args.push('--full-source');
    if (autoInputs) args.push('--compiler-inputs=' + autoInputs);
    for (const key of prepareOptions) {
      if (values[key] === true) args.push('--' + key);
      else if (values[key] !== undefined) args.push('--' + key + '=' + values[key]);
    }
    const result = spawnSync(process.execPath, args, { stdio: ['ignore', 'ignore', 'inherit'] });
    if (result.error) throw result.error;
    requireThat(result.status === 0 || (result.status === 2 && existsSync(destination) &&
      read(destination).exitCode === 2), 'Preparation failed. No review was started.');
    if (autoInputs) return 'checkout';
    if (values['compiler-inputs'] !== undefined) return 'explicit';
    return read(destination).diff?.headCommit ? 'none' : 'local';
  } finally {
    if (autoInputs) rmSync(autoInputs, { force: true });
  }
}

function targetRoot(target) {
  let existing = resolve(target);
  while (!existsSync(existing)) {
    const parent = pathDirname(existing);
    if (parent === existing) throw new Error('Cannot identify the target location.');
    existing = parent;
  }
  const path = realpathSync(existing);
  const git = spawnSync('git', ['-C', path, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return git.status === 0 ? realpathSync(git.stdout.trim()) : path;
}

function existingAncestorRealpath(targetPath) {
  let current = resolve(targetPath);
  const tail = [];
  while (!existsSync(current)) {
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error('Output directory contains a broken symlink.');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const parent = pathDirname(current);
    if (parent === current) throw new Error('Cannot resolve storage directory.');
    tail.unshift(basename(current));
    current = parent;
  }
  const existing = realpathSync(current);
  return { existing, full: join(existing, ...tail) };
}

function resolveStorageRoot(values) {
  const configured = values.out ?? process.env.SOLID_REVIEW_DIR;
  if (configured !== undefined) {
    requireThat(typeof configured === 'string' && configured.trim().length > 0, 'Output directory must be non-empty.');
    return existingAncestorRealpath(configured);
  }
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return existingAncestorRealpath(join(stateHome, 'solid-principles-check', 'reviews'));
}

function createRunParent(storageRoot) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = join(storageRoot, `solid-review-${stamp}-${randomBytes(3).toString('hex')}`);
    try {
      mkdirSync(candidate, { mode: 0o700 });
      return candidate;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('Could not create a unique review directory.');
}

function renderAnchorTag(entry, line) {
  if (entry.sourceKind === 'snapshot') return '';
  const tags = [];
  if ((entry.changeRanges ?? []).some(r => r.start <= line && line <= r.end)) tags.push('CHG');
  if ((entry.deletionRanges ?? []).some(r => r.start === line || r.end === line)) tags.push('BOUNDARY');
  if ((entry.affectedLines ?? []).includes(line) || (entry.bindingLines ?? []).includes(line)) tags.push('AFF');
  return tags.length ? ` [${tags.join('/')}]` : '';
}

function scopeSummary(bundle, context) {
  const { requestedBase, comparison, effectiveBase, requestedHead } = comparisonDetails(bundle.diff, context.recommendedReviewMode);
  const lines = [
    '- Scope: ' + JSON.stringify({ target: bundle.targetPrefix || '.', comparison: comparison ?? 'inventory',
      requestedBase, effectiveBase, requestedHead, head: bundle.diff?.headCommit ?? null }),
    '- Policy: ' + JSON.stringify({ failOn: bundle.failOn, hasLayerPolicy: bundle.reviewPolicy.hasLayerPolicy,
      disabledRuleIds: bundle.disabledRuleIds, departures: bundle.reviewPolicy.departures?.length ?? 0,
      inlineIgnoreFiles: Object.keys(bundle.reviewPolicy.inlineIgnores ?? {}).length }),
    '- Omitted supporting files: ' + (context.omittedSupportingFiles ?? 0),
  ];
  for (const [label, data] of [
    ['Unsupported code', bundle.coverage.unsupportedCodeFiles], ['Omitted files', context.omittedFiles],
    ['Renames', context.renamedFiles], ['Runtime binding changes', context.runtimeBindingChanges],
  ]) {
    if (data && Object.keys(data).length) lines.push('- ' + label + ': ' + JSON.stringify(data));
  }
  return lines;
}

function appendBaseHunks(lines, entry) {
  if (!entry.baseHunks) {
    if (entry.sourceKind === 'changed' && !entry.changeRanges?.length && !entry.deletionRanges?.length) {
      lines.push('No line diff supplied for this file.', '');
    }
    return;
  }
  lines.push('Removed base text for comparison only. Never cite BASE lines.');
  for (const { baseStart, headStart, headCount, lines: removed } of entry.baseHunks.hunks) {
    lines.push(headCount ? 'Replaced by head ' + headStart + '–' + (headStart + headCount - 1)
      : 'Deleted after ' + headStart + ' surviving head lines');
    removed.forEach((text, i) => lines.push('BASE ' + (baseStart + i) + ': ' + text));
  }
  if (entry.baseHunks.omitted) lines.push('Base hunks omitted or unavailable: ' + entry.baseHunks.omitted);
  lines.push('', 'Head source');
}

// Each entry must occupy one physical line so paths cannot shift the index.
function renderLines(lines) {
  return lines.map(line => line.replaceAll('\r', '\\r').replaceAll('\n', '\\n')).join('\n');
}

function sourceRow(row, tags = '') {
  const text = row.text;
  const notice = /[\r\n]/.test(text) ? ' [escaped, cite bundle.json]' : '';
  return `${row.line}${tags}${notice}: ${text}`;
}

function writeReadableContext(directory, scope) {
  const { bundle, context, groups } = scope;
  const lines = [
    '# SOLID Review Context (read-only view of bundle.json)',
    '',
    `- Evidence mode: ${context.evidenceMode ?? 'bounded'} | Recommended mode: ${context.recommendedReviewMode}`,
    `- Mechanical status: ${bundle.analysisStatus} (exit ${bundle.exitCode})`,
    ...scopeSummary(bundle, context),
    `- Groups (${groups.length}): ${groups.map(g => `${g.name} (${g.files.length} files)`).join(', ') || 'none'}`,
    '',
  ];
  const mech = bundle.findings ?? [];
  if (mech.length) {
    lines.push('## Mechanical findings', '');
    for (const f of mech) {
      lines.push(`- ${f.ruleId} (${f.tier}) \`${f.file}:${f.line}\` ${f.symbol ?? ''}: ${f.message}`);
    }
    lines.push('');
  }
  const reqOmissions = (bundle.coverage?.omissions ?? []).filter(limitsCoverage);
  if (reqOmissions.length) {
    lines.push(`## Required coverage omissions (${reqOmissions.length})`, '');
    for (const o of reqOmissions) {
      const parts = [o.side, o.file ? `\`${o.file}${o.line ? ':' + o.line : ''}\`` : null, o.reason,
        o.specifier ? `\`${o.specifier}\`` : null, o.excludedByIgnorePolicy ? `(excluded by ignore policy: \`${o.excludedByIgnorePolicy}\`)` : null,
        o.message].filter(Boolean);
      lines.push(`- ${parts.join(' / ')}`);
    }
    lines.push('');
  }
  lines.push('CHG marks changed lines, BOUNDARY surviving head lines beside deletions and AFF affected lines. Omit these tags from citations.', '');
  const rows = appendReviewIndex(lines, context, groups);
  for (const group of groups) {
    lines.push(`## Group: ${group.name}`, '');
    for (const file of group.files) {
      const entry = context.changedContext[file];
      if (!entry) continue;
      if (rows.has(file)) lines[rows.get(file)] += ' — context.md line ' + (lines.length + 1);
      lines.push(`### ${file} (${entry.sourceKind}, omittedLines=${entry.omittedLines})`, '');
      appendBaseHunks(lines, entry);
      for (const row of entry.sourceLines) {
        lines.push(sourceRow(row, renderAnchorTag(entry, row.line)));
      }
      lines.push('');
    }
  }
  const deleted = context.deletedContext ?? {};
  const deletedFiles = Object.keys(deleted).sort();
  if (deletedFiles.length) {
    lines.push(`## Deleted base files (${deletedFiles.length})`, '');
    for (const file of deletedFiles) {
      lines.push(`### ${file} (deleted)`, '');
      for (const row of deleted[file].sourceLines) lines.push(sourceRow(row));
      lines.push('');
    }
  }
  const additional = context.additionalContext ?? {};
  const addFiles = Object.keys(additional).sort();
  if (addFiles.length) {
    const totalSupportLines = addFiles.reduce((sum, f) => sum + additional[f].sourceLines.length, 0);
    lines.push(`## Supporting context (${addFiles.length} files, ${totalSupportLines} lines)`, '');
    if (totalSupportLines <= 300) {
      for (const file of addFiles) {
        lines.push(`### ${file} (supporting)`, '');
        for (const row of additional[file].sourceLines) lines.push(sourceRow(row));
        lines.push('');
      }
    } else {
      const supportLines = ['# Supporting Context (read-only view of prepareContext.additionalContext)', ''];
      lines.push('Full numbered supporting files are in `supporting.md` (and `bundle.json` under `prepareContext.additionalContext`):', '');
      for (const file of addFiles) {
        lines.push(`- ${codeSpan(file)} (${additional[file].sourceLines.length} lines) — supporting.md line ${supportLines.length + 1}`);
        supportLines.push(`## ${file}`, '');
        for (const row of additional[file].sourceLines) supportLines.push(sourceRow(row));
        supportLines.push('');
      }
      lines.push('');
      writeFileSync(join(directory, 'supporting.md'), renderLines(supportLines), { flag: 'wx', mode: 0o600 });
    }
  }
  writeFileSync(join(directory, 'context.md'), renderLines(lines), { flag: 'wx', mode: 0o600 });
}

function checkLauncherResolutions(directory, session, verification) {
  if (!session.previousReportHash) return;
  const file = join(directory, 'resolutions.json');
  requireThat(existsSync(file) && verification.resolutionHash === digest(read(file)),
    'Launcher resolution record changed or is missing. Restore the original resolutions.json or start a fresh run.');
}

async function start(values) {
  const pin = checkerPin(values.checker);
  const identity = reviewIdentity(values['repository-id'], values['review-id']);
  if (values.branch) {
    requireThat(!values.all && values.diff === undefined && values.bundle === undefined,
      'Use --branch, --diff, --all or --bundle separately.');
    values.diff = branchRange(values.target ?? '.');
  }
  const previous = values.previous === undefined ? undefined : read(values.previous);
  if (values.previous !== undefined) {
    requireThat(previous, 'Expected a previous findings.json report.');
    previousEntries(previous);
  }
  const input = values.bundle === undefined ? undefined : read(values.bundle);
  const storage = resolveStorageRoot(values);
  if (input) {
    // A CI bundle can name a different machine's repository. Check the actual
    // output location independently of any path in that input (including .git/).
    const gitDir = spawnSync('git', ['-C', storage.existing, 'rev-parse', '--git-dir'], { encoding: 'utf8' });
    requireThat(gitDir.status !== 0, 'Set --out or SOLID_REVIEW_DIR outside the local Git working tree.');
    if (typeof input.repoRoot === 'string' && input.repoRoot.trim() && existsSync(input.repoRoot)) {
      const localRoot = realpathSync(input.repoRoot);
      const systemTmp = realpathSync(tmpdir());
      const isSystemRoot = localRoot === systemTmp || pathDirname(localRoot) === localRoot;
      if (!isSystemRoot) {
        const rel = relative(localRoot, storage.full);
        requireThat(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep),
          'Set --out or SOLID_REVIEW_DIR to a private location outside the target.');
      }
    }
  } else {
    const target = targetRoot(values.target ?? '.');
    if (target) {
      const rel = relative(target, storage.full);
      requireThat(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep),
        'Set --out or SOLID_REVIEW_DIR to a private location outside the target.');
    }
  }
  mkdirSync(storage.full, { recursive: true, mode: 0o700 });
  const storageRoot = realpathSync(storage.full);
  const parent = createRunParent(storageRoot);
  const directory = join(parent, 'run');
  const bundle = join(parent, 'bundle.json');
  try {
    const compilerInputSource = await prepare(values, bundle, input);
    chmodSync(bundle, 0o600);
    if (identity !== undefined || input?.reviewIdentity !== undefined || previous?.reviewIdentity !== undefined) {
      const prepared = read(bundle);
      requireThat(prepared.reviewIdentity === undefined || prepared.reviewIdentity === identity,
        'Supplied bundle has a different review identity.');
      prepared.reviewIdentity = identity;
      checkContinuity(prepared, previous);
      write(bundle + '.bound', prepared);
      renameSync(bundle + '.bound', bundle);
    }
    const departures = [];
    if (values.departures !== undefined) {
      departures.push(join(parent, 'departures.json'));
      write(departures[0], read(values.departures));
    }
    run(['init', bundle, pin, directory, ...departures]);
    renameSync(bundle, join(directory, 'bundle.json'));
    if (departures.length) renameSync(departures[0], join(directory, 'departures.json'));
    const { generation } = read(join(directory, 'review.json'));
    const previousReportHash = previous ? digest(previous) : null;
    if (previous) {
      write(join(directory, 'previous.json'), previous);
      write(join(directory, 'resolutions.json'), { generation, previousReportHash, resolutions: [] });
    }
    write(join(directory, 'session.json'), { pin, generation, compilerInputSource, previousReportHash, departures: Boolean(departures.length) });
    writeReadableContext(directory, loadScope(join(directory, 'bundle.json'), pin, ...departures.map(() => join(directory, 'departures.json'))));
    return directory;
  } catch (error) {
    rmSync(parent, { recursive: true, force: true });
    throw error;
  }
}

function advance(directory, initial) {
  const file = name => join(directory, name);
  const session = read(file('session.json'));
  const bundle = file('bundle.json');
  const departures = session.departures ? [file('departures.json')] : [];
  const scope = loadScope(bundle, session.pin, ...departures);
  requireThat(session.generation === scope.generation, 'Review inputs changed. Start a fresh run.');
  const previous = session.previousReportHash ? ['--previous', file('previous.json')] : [];
  if (previous.length) requireThat(digest(read(previous[1])) === session.previousReportHash, 'Previous report changed.');
  const { analysisStatus, exitCode } = scope.bundle;
  const state = { directory, analysisStatus, exitCode, compilerInputSource: session.compilerInputSource,
    historyMode: scope.bundle.reviewIdentity ? 'portable' : 'checkout',
    readiness: scope.bundle.diff?.headCommit && scope.bundle.targetPrefix === '' ? 'not-checked' : 'not-applicable',
    mode: scope.context.recommendedReviewMode,
    evidenceMode: scope.context.evidenceMode ?? 'bounded',
    ...comparisonDetails(scope.bundle.diff, scope.context.recommendedReviewMode),
    base: scope.bundle.diff?.baseCommit, head: scope.bundle.diff?.headCommit };
  const args = [bundle, session.pin, directory, ...departures];
  const review = read(file('review.json'));
  const ready = file('result');
  const contextFile = file('context.md');
  const supportingFile = file('supporting.md');
  const reviewing = { ...state, stage: 'review', record: file('review.json'),
    ...(existsSync(contextFile) && { context: contextFile }),
    ...(existsSync(supportingFile) && { supporting: supportingFile }) };
  const queue = file('verify.json');
  if (!existsSync(queue)) {
    requireThat(!existsSync(ready), 'Verification record missing from completed review.');
    requireThat(review && typeof review === 'object' && !Array.isArray(review) && Array.isArray(review.groups) &&
      review.groups.every(group => group && typeof group === 'object' && !Array.isArray(group) &&
        Array.isArray(group.items) && group.items.every(item => item && typeof item === 'object' && !Array.isArray(item))),
    'Malformed review.json record.');
    requireThat(review.generation === scope.generation, 'Stale review generation. Resume with the original checker or start a fresh review.');
    const missingFields = missingReviewFields(review.groups);
    if (scope.groups.length && (initial || missingFields.length)) return { ...reviewing, missingFields };
    const launcherResolutionHash = session.previousReportHash ? digest(read(file('resolutions.json'))) : undefined;
    run(['queue', ...args], {
      launcherResolutionHash,
      previousFile: session.previousReportHash ? file('previous.json') : undefined,
    });
  }
  const verification = read(queue);
  requireThat(verification && typeof verification === 'object' && !Array.isArray(verification) &&
    Array.isArray(verification.decisions) &&
    verification.decisions.every(item => item && typeof item === 'object' && !Array.isArray(item)),
  'Malformed verify.json record.');
  checkLauncherResolutions(directory, session, verification);
  if (!existsSync(ready) && verification.decisions.some(item =>
      item.verdict === '' || item.verifier === '' || item.observed === '' || item.note === '')) {
    const expected = checkReview(scope, review).queue;
    if (verification.resolutionHash !== undefined) expected.resolutionHash = verification.resolutionHash;
    const pending = verification.decisions.map(item => ({ ...item, verifier: '', observed: '', verdict: '', note: '' }));
    requireThat(digest({ ...verification, decisions: pending }) === digest(expected), 'Stale or changed verification queue.');
    return { ...state, stage: 'verify', record: queue,
      missingFields: blankFields(verification.decisions, ['verifier', 'observed', 'verdict', 'note'], 'decisions') };
  }
  run(['build', ...args, ...previous], { resume: true, requireResolutions: Boolean(previous.length) });
  return { ...state, stage: 'complete', report: file('result/report.md'),
    findings: file('result/findings.json'), questions: file('result/unclear.md') };
}

try {
  const strings = ['resume', 'bundle', 'repository-id', 'review-id', 'checker', 'departures', 'previous', 'out', ...prepareOptions.filter(k => k !== 'all')];
  const { values, tokens } = parseArgs({ tokens: true, options: {
    ...Object.fromEntries(strings.map(key => [key, { type: 'string' }])),
    branch: { type: 'boolean' }, all: { type: 'boolean' }, bounded: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  for (const key of ['repository-id', 'review-id', 'previous']) {
    requireThat(tokens.filter(t => t.kind === 'option' && t.name === key).length <= 1, 'Duplicate --' + key);
  }
  if (values.help) console.log(usage);
  else {
    const resume = values.resume !== undefined;
    requireThat(!resume || (values.resume && Object.keys(values).length === 1), 'Use --resume DIRECTORY alone.');
    const directory = resume ? resolve(values.resume) : await start(values);
    let state;
    try {
      state = advance(directory, !resume);
    } catch (error) {
      if (!resume) rmSync(pathDirname(directory), { recursive: true, force: true });
      throw error;
    }
    console.log(JSON.stringify(state));
    if (state.exitCode === 2 || state.analysisStatus === 'incomplete') process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
