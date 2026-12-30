#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname as pathDirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { run } from './report.mjs';
import { checkReview } from './review.mjs';
import { digest, isCommit, loadScope, requireThat } from './scope.mjs';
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

const MANIFEST_OR_LOCKFILE = /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/i;
const PROJECT_CONFIG_RE = /(?:^|\/)(?:ts|js)config(?:\.[^/]+)?\.json$/i;

function readCommitConfigs(repoRoot, commit) {
  const listed = spawnSync('git', ['-C', repoRoot, 'ls-tree', '-r', '-z', '--name-only', commit], { encoding: 'utf8' });
  if (listed.status !== 0) return new Map();
  const sources = new Map();
  const allFiles = new Set(listed.stdout.split('\0').filter(Boolean));
  const queue = [...allFiles].filter(file => !file.split('/').includes('node_modules') && PROJECT_CONFIG_RE.test(file));
  const visited = new Set(queue);
  while (queue.length) {
    const file = queue.shift();
    const shown = spawnSync('git', ['-C', repoRoot, 'show', `${commit}:${file}`], { encoding: 'utf8' });
    if (shown.status !== 0) continue;
    sources.set(file, shown.stdout);
    const matches = shown.stdout.matchAll(/"extends"\s*:\s*(\[[\s\S]*?\]|"[^"]+")/g);
    for (const match of matches) {
      for (const spec of [...match[1].matchAll(/"([^"]+)"/g)].map(m => m[1])) {
        if (!/^\.\.?\//.test(spec)) continue;
        const dir = pathDirname(file);
        const rel = (dir === '.' ? spec : `${dir}/${spec}`).replace(/\\/g, '/');
        const normalized = relative('/', resolve('/', rel));
        for (const cand of [normalized, `${normalized}.json`]) {
          if (allFiles.has(cand) && !visited.has(cand)) {
            visited.add(cand);
            queue.push(cand);
          }
        }
      }
    }
  }
  return sources;
}

function touchedManifestOrLockfile(repoRoot, baseCommit, headCommit) {
  const git = (...args) => spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });
  const diffNames = git('diff', '-z', '--name-only', baseCommit, headCommit);
  const worktreeStatus = git('status', '--porcelain', '-z');
  if (diffNames.status !== 0 || worktreeStatus.status !== 0) return true;
  const touched = diffNames.stdout.split('\0').filter(Boolean);
  const entries = worktreeStatus.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const code = entry.slice(0, 2);
    touched.push(entry.slice(3));
    if (code.includes('R') || code.includes('C')) {
      if (i + 1 < entries.length) touched.push(entries[++i]);
    }
  }
  return touched.some(file => !file.split('/').includes('node_modules') && MANIFEST_OR_LOCKFILE.test(file));
}

async function maybeBuildBranchCompilerInputs(values, destination) {
  if (!values.branch || values['compiler-inputs'] !== undefined || values.bundle !== undefined) return null;
  const helperPath = join(root, 'src/core/compiler_inputs.mjs');
  if (!existsSync(helperPath)) return null;
  const repoRoot = targetRoot(values.target ?? '.');
  const git = (...args) => spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });
  const [baseRef] = String(values.diff ?? '').split('...');
  if (!baseRef) return null;
  const mergeBaseRes = git('merge-base', baseRef, 'HEAD');
  const headRes = git('rev-parse', 'HEAD');
  if (mergeBaseRes.status !== 0 || headRes.status !== 0) return null;
  const baseCommit = mergeBaseRes.stdout.trim();
  const headCommit = headRes.stdout.trim();
  if (touchedManifestOrLockfile(repoRoot, baseCommit, headCommit)) return null;
  const { collectWorktreeCompilerPresets } = await import(new URL('../../../src/core/compiler_inputs.mjs', import.meta.url));
  const basePresets = await collectWorktreeCompilerPresets(repoRoot, readCommitConfigs(repoRoot, baseCommit));
  const headPresets = await collectWorktreeCompilerPresets(repoRoot, readCommitConfigs(repoRoot, headCommit));
  if (!basePresets && !headPresets) return null;
  write(destination, {
    schemaVersion: 1,
    snapshots: { [baseCommit]: basePresets ?? {}, [headCommit]: headPresets ?? {} },
  });
  return destination;
}

async function prepare(values, destination, input) {
  if (values.bundle !== undefined) {
    requireThat(!prepareOptions.some(key => Object.hasOwn(values, key)) && !values.bounded,
      'Cannot combine --bundle with preparation options.');
    write(destination, input);
    return;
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
  if ((entry.deletionRanges ?? []).some(r => r.start === line || r.end === line)) tags.push('DEL');
  if ((entry.affectedLines ?? []).includes(line) || (entry.bindingLines ?? []).includes(line)) tags.push('AFF');
  return tags.length ? ` [${tags.join('/')}]` : '';
}

function writeReadableContext(directory, scope) {
  const { bundle, context, groups } = scope;
  const lines = [
    '# SOLID Review Context (read-only view of bundle.json)',
    '',
    `- Evidence mode: ${context.evidenceMode ?? 'bounded'} | Recommended mode: ${context.recommendedReviewMode}`,
    `- Mechanical status: ${bundle.analysisStatus} (exit ${bundle.exitCode})`,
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
  const reqOmissions = (bundle.coverage?.omissions ?? []).filter(o => o.required);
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
  for (const group of groups) {
    lines.push(`## Group: ${group.name}`, '');
    for (const file of group.files) {
      const entry = context.changedContext[file];
      if (!entry) continue;
      lines.push(`### ${file} (${entry.sourceKind}, omittedLines=${entry.omittedLines})`, '');
      for (const row of entry.sourceLines) {
        lines.push(`${row.line}${renderAnchorTag(entry, row.line)}: ${row.text}`);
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
      for (const row of deleted[file].sourceLines) lines.push(`${row.line}: ${row.text}`);
      lines.push('');
    }
  }
  const additional = context.additionalContext ?? {};
  const addFiles = Object.keys(additional).sort();
  if (addFiles.length) {
    const totalSupportLines = addFiles.reduce((sum, f) => sum + additional[f].sourceLines.length, 0);
    lines.push(`## Supporting context (${addFiles.length} files, ${totalSupportLines} lines)`, '');
    if (totalSupportLines <= 1500) {
      for (const file of addFiles) {
        lines.push(`### ${file} (supporting)`, '');
        for (const row of additional[file].sourceLines) lines.push(`${row.line}: ${row.text}`);
        lines.push('');
      }
    } else {
      const supportLines = ['# Supporting Context (read-only view of prepareContext.additionalContext)', ''];
      lines.push('Full numbered supporting files are in `supporting.md` (and `bundle.json` under `prepareContext.additionalContext`):', '');
      for (const file of addFiles) {
        lines.push(`- \`${file}\` (${additional[file].sourceLines.length} lines)`);
        supportLines.push(`## ${file}`, '');
        for (const row of additional[file].sourceLines) supportLines.push(`${row.line}: ${row.text}`);
        supportLines.push('');
      }
      lines.push('');
      writeFileSync(join(directory, 'supporting.md'), supportLines.join('\n'), { flag: 'wx', mode: 0o600 });
    }
  }
  writeFileSync(join(directory, 'context.md'), lines.join('\n'), { flag: 'wx', mode: 0o600 });
}

function checkLauncherResolutions(directory, session, verification) {
  if (!session.previousReportHash) return;
  const file = join(directory, 'resolutions.json');
  requireThat(existsSync(file) && verification.resolutionHash === digest(read(file)),
    'Launcher resolution record changed or is missing. Restore the original resolutions.json or start a fresh run.');
}

async function start(values) {
  const pin = checkerPin(values.checker);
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
    await prepare(values, bundle, input);
    chmodSync(bundle, 0o600);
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
    write(join(directory, 'session.json'), { pin, generation, previousReportHash, departures: Boolean(departures.length) });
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
  const state = { directory, analysisStatus, exitCode, mode: scope.context.recommendedReviewMode,
    evidenceMode: scope.context.evidenceMode ?? 'bounded',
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
    requireThat(review.generation === scope.generation, 'Stale review generation');
    if (scope.groups.length && (initial || review.groups.some(group =>
      group.reviewer === '' || group.items.some(item => item.status === '' || item.reason === '')))) {
      return reviewing;
    }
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
    return { ...state, stage: 'verify', record: queue };
  }
  run(['build', ...args, ...previous], { resume: true, requireResolutions: Boolean(previous.length) });
  return { ...state, stage: 'complete', report: file('result/report.md'),
    findings: file('result/findings.json'), questions: file('result/unclear.md') };
}

try {
  const strings = ['resume', 'bundle', 'checker', 'departures', 'previous', 'out', ...prepareOptions.filter(k => k !== 'all')];
  const { values } = parseArgs({ options: {
    ...Object.fromEntries(strings.map(key => [key, { type: 'string' }])),
    branch: { type: 'boolean' }, all: { type: 'boolean' }, bounded: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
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
