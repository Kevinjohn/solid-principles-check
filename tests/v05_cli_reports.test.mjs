import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { filterCheckResult } from '../src/core/filter.mjs';
import { formatReport } from '../src/reporters/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin/solid-principles-check.mjs');
const NODE = process.execPath;

function cli(args, options = {}) {
  return spawnSync(NODE, [CLI, ...args], { encoding: 'utf8', ...options });
}

test('presentation filters retain the complete gate and disclose hidden blockers', () => {
  const result = {
    analysisStatus: 'complete', exitCode: 1, failOn: 'error', shouldFail: true,
    findings: [
      { ruleId: 'SOLID-D01', tier: 'law', principle: 'D', file: 'a.ts', line: 4, message: 'blocker' },
      { ruleId: 'SOLID-S01', tier: 'signal', principle: 'S', file: 'b.ts', line: 8, message: 'signal' },
    ],
    summary: { totalActive: 2, laws: 1, rules: 0, signals: 1, suppressed: 0, resolved: 0 },
    suppressed: [], resolved: [],
  };
  const view = filterCheckResult(result, { tiers: ['signal'], top: 1 });
  assert.equal(view.shouldFail, true);
  assert.equal(view.exitCode, 1);
  assert.equal(view.findings.length, 1);
  assert.equal(view.summary.laws, 1);
  assert.equal(view.filters.hiddenBlockers, 1);
  assert.match(formatReport('terminal', view), /1 blocking finding\(s\) hidden/);
  assert.match(formatReport('terminal', view), /Threshold: breached \| analysis: complete \| exit: 1/);
  assert.match(formatReport('markdown', view), /blocking finding\(s\) are hidden/);
  assert.match(formatReport('markdown', view), /Threshold:\*\* breached/);
  assert.equal(JSON.parse(formatReport('json', result)).findings.length, 2);
  assert.equal(JSON.parse(formatReport('sarif', result)).runs[0].results.length, 2);
});

test('SARIF omits invented locations and reports effective tier and incomplete status', () => {
  const result = {
    analysisStatus: 'incomplete', exitCode: 2, shouldFail: true,
    summary: { totalActive: 1, laws: 0, rules: 0, signals: 1, suppressed: 0, resolved: 0 }, suppressed: [], resolved: [],
    coverage: { omissions: [{ file: 'bad.ts', reason: 'parse error', stage: 'head' }] },
    findings: [{ ruleId: 'SOLID-D01', tier: 'signal', principle: 'D', file: 'bad`|.ts', line: 'wat', message: 'incomplete' }],
  };
  const sarif = JSON.parse(formatReport('sarif', result));
  assert.equal(sarif.runs[0].results[0].level, 'note');
  assert.deepEqual(sarif.runs[0].results[0].locations, []);
  assert.equal(sarif.runs[0].properties.analysisStatus, 'incomplete');
  const markdown = formatReport('markdown', result);
  assert.match(markdown, /bad`&#124;.ts/);
  assert.match(markdown, /Coverage omission/);
});

test('CLI rejects options outside command scope and init uses exclusive creation', async () => {
  const invalid = cli(['prepare', '--format', 'terminal']);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /not valid for the prepare command/);
  const unexpected = cli(['init', '--tier', 'law']);
  assert.equal(unexpected.status, 2);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-init-race-'));
  try {
    const start = () => new Promise((resolve, reject) => {
      const child = spawn(NODE, [CLI, 'init', '--target', dir], { stdio: 'ignore' });
      child.once('error', reject);
      child.once('close', status => resolve({status}));
    });
    const starts = await Promise.all([start(), start()]);
    assert.deepEqual(starts.map((entry) => entry.status).sort(), [0, 2]);
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'solid.config.json'), 'utf8')).failOn, 'none');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Source is confined to the requested preparation bundle and incomplete preparation exits 2', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-outputs-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const dir = path.join(root,'repo');
  await fs.mkdir(dir);
  const primary = path.join(root,'report.json');
  const prepared = path.join(root,'signals.json');
  const sarif = path.join(root,'check.sarif');
  await fs.writeFile(path.join(dir,'sample.ts'),'export const example = "controlled source excerpt"');
  const result = cli(['check','--target',dir,'--all','--json-out',primary,'--prepare-out',prepared,'--sarif-out',sarif]);
  assert.equal(result.status,0,result.stderr);
  const ordinary = await fs.readFile(primary,'utf8');
  assert.equal(JSON.parse(ordinary).reportType,'mechanical');
  assert.doesNotMatch(ordinary,/controlled source excerpt|reviewPolicy|prepareContext/);
  const bundle = JSON.parse(await fs.readFile(prepared,'utf8'));
  assert.equal(bundle.reportType,'preparation');
  assert.match(bundle.prepareContext.changedContext['sample.ts'].sourceLines[0].text,/controlled source excerpt/);
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT,'package.json'),'utf8'));
  assert.equal(JSON.parse(await fs.readFile(sarif,'utf8')).runs[0].tool.driver.version,pkg.version);
  const conflict = cli(['check','--target',dir,'--json-out',primary,'--prepare-out',primary]);
  assert.equal(conflict.status,2);
  assert.match(conflict.stderr,/distinct path/);
  await fs.writeFile(path.join(dir,'sample.ts'),'export const x = ;');
  const partial = cli(['prepare','--target',dir,'--all']);
  assert.equal(partial.status,2,partial.stderr);
  assert.equal(JSON.parse(partial.stdout).analysisStatus,'incomplete');
});

test('Warning thresholds count hidden warnings and never treat advisory filters as a gate', () => {
  const report = {findings:[{tier:'rule',principle:'O'},{tier:'law',principle:'D'}],summary:{suppressed:0}};
  for (const [failOn,want] of [['none',0],['error',1],['warning',2]]) {
    assert.equal(filterCheckResult({...report,failOn},{principles:['S']}).filters.hiddenBlockers,want);
  }
});

test('Explicit empty options are errors and prepare can write a would-fail report', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-option-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  for (const arg of ['--diff=', '--fail-on=', '--diff=  ']) {
    const run = cli(['check', '--target', root, arg]);
    assert.equal(run.status,2,run.stderr);
    assert.match(run.stderr,/empty option/i);
  }
  await fs.writeFile(path.join(root,'a.ts'),'import "./b"');
  await fs.writeFile(path.join(root,'b.ts'),'import "./a"');
  const out=path.join(root,'bundle.json');
  const run=cli(['prepare','--all','--target',root,'--fail-on','error','--out',out]);
  assert.equal(run.status,0,run.stderr);
  assert.equal(run.stdout,'');
  const result=JSON.parse(await fs.readFile(out,'utf8'));
  assert.equal(result.shouldFail,true);
  assert.equal(result.exitCode,1);
  assert.equal(result.prepareContext.schemaVersion,'1.0');
});
