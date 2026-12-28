import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { checkSolid, formatReport } from '../src/index.mjs';
import { findShortestCycleWitness } from '../src/core/graph.mjs';

const config = JSON.stringify({layers: [
  {name: 'domain', include: ['src/domain/**'], disallow: ['infra']},
  {name: 'infra', include: ['src/infra/**']},
]});
const load = 'import {db} from "../infra/db"; export function use(){return db()}';
const db = 'export const db=()=>42';
const stub = 'throw new Error("Not implemented")';

function history(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'solid-history-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Local fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + join(root, 'no-hooks'), ...args,
  ], {cwd:root, encoding:'utf8'}).trim();
  const put = (path, body) => {
    mkdirSync(dirname(join(root, path)), {recursive:true});
    writeFileSync(join(root, path), body + '\n');
  };
  const commit = (changes = {}) => {
    for (const [file, text] of Object.entries(changes)) put(file, text);
    git('add', '-f', '.');
    git('commit', '-qm', 'Fixture', '--allow-empty');
  };
  const move = (from, to) => {
    mkdirSync(dirname(join(root, to)), {recursive:true});
    git('mv', from, to);
    commit();
  };
  git('init', '-q', '-b', 'main');
  commit(files);
  const check = (options = {}) => checkSolid({
    repoRoot: root, diffSpec:'HEAD~1...HEAD', failOn:'error', ...options,
  });
  return {root, check, commit, move, git, put};
}

test('Policy follows a moved import through the root, a nested target and two immutable refs', async t => {
  const f = history(t, {'solid.config.json':config, 'src/shared/use.ts':load, 'src/infra/db.ts':db, 'src/domain/old.ts':load});
  f.move('src/shared/use.ts','src/domain/use.ts');
  f.put('solid.config.json','{');
  for (const repoRoot of [f.root, join(f.root,'src')]) {
    const report = await f.check({repoRoot});
    assert.deepEqual(report.findings.map(x => [x.file,x.line,x.ruleId,x.tier]), [['src/domain/use.ts',1,'SOLID-D02','law']]);
    assert.equal(report.exitCode, 1);
    assert.deepEqual(report.resolved, []);
    assert.deepEqual(report.findings[0].cause.files, ['src/domain/use.ts']);
    assert.equal(report.findings[0].metrics.target, 'src/infra/db.ts');
    assert.ok(report.configPath.endsWith('solid.config.json'));
  }
  const expected = await f.check();
  for (const policy of [{ignore:['src/domain/**']}, {rules:{'SOLID-D02':'off'}}]) {
    f.put('solid.config.json', JSON.stringify(policy));
    const actual = await f.check();
    assert.deepEqual(actual.findings, expected.findings);
    assert.deepEqual(actual.coverage, expected.coverage);
    assert.equal(actual.exitCode, 1);
  }
  f.put('solid.config.json',config);
  assert.equal((await f.check({failOn:'none'})).exitCode,0);
  f.move('src/domain/use.ts','src/domain/next.ts');
  const same = await f.check();
  assert.deepEqual([same.findings,same.resolved],[[],[]]);
  f.move('src/domain/next.ts','src/shared/use.ts');
  const fixed = await f.check();
  assert.deepEqual(fixed.resolved.map(x => [x.file,x.baseCommit]), [['src/domain/next.ts',fixed.diff.baseCommit]]);
});

test('Adding a production import and renaming an exempt test into scope agree', async t => {
  const f = history(t, {'solid.config.json':config, 'src/infra/db.ts':db});
  f.commit({'src/domain/smoke_test.ts':load});
  assert.equal((await f.check()).exitCode,0);
  f.move('src/domain/smoke_test.ts','src/domain/smoke.ts');
  for (const diffSpec of ['HEAD~1...HEAD','HEAD~2...HEAD']) {
    const result = await f.check({diffSpec});
    assert.equal(result.exitCode,1);
    assert.deepEqual(result.findings.map(x => [x.file,x.ruleId]), [['src/domain/smoke.ts','SOLID-D02']]);
  }
});

test('Alias edits change untouched importer verdicts and survive a competing local policy', async t => {
  const alias = dir => JSON.stringify({compilerOptions:{paths:{'@db':['./src/'+dir+'/db.ts']}}});
  const f=history(t, {'solid.config.json':config, 'tsconfig.json':alias('ports'), 'src/ports/db.ts':db,
    'src/infra/db.ts':db, 'src/domain/use.ts':load.replace('../infra/db','@db')});
  f.commit({'tsconfig.json':alias('infra')});
  f.put('solid.config.json', JSON.stringify({ignore:['src/**']}));
  const report=await f.check({repoRoot:join(f.root,'src/domain')});
  assert.equal(report.exitCode,1);
  assert.deepEqual(report.findings.map(x => [x.ruleId,x.file,x.cause.files]), [['SOLID-D02','src/domain/use.ts',['tsconfig.json']]]);
  f.put('solid.config.json',config);
  f.commit({'tsconfig.json':alias('ports')});
  assert.deepEqual((await f.check()).resolved.map(x => x.file),['src/domain/use.ts']);
});

test('Tightening policy previews old debt and charges only newly forbidden code',async t=>{
  const f=history(t,{'src/domain/old.ts':load,'src/infra/db.ts':db});
  f.commit({'solid.config.json':config, 'src/domain/new.ts':load});
  const report=await f.check();
  assert.deepEqual(report.findings.map(x => x.file),['src/domain/new.ts']);
  assert.deepEqual(report.policyImpacts.map(x => [x.file,x.change]),[['src/domain/old.ts','introduced']]);
  f.commit({'solid.config.json':'{}'});
  const relaxed=await f.check();
  assert.deepEqual(relaxed.resolved,[]);
  assert.equal(relaxed.policyImpacts.length,2);
  assert.equal(relaxed.exitCode,0);
});

test('A required member added outside the implementation promotes a throwing stub',async t=>{
  const reader = 'export class Reader implements Port { read(): string { '+stub+' } }';
  const f=history(t,{'port.ts':'export interface Port {}','reader.ts':'import type { Port } from "./port"; '+reader});
  f.commit({'port.ts':'export interface Port {\n  read():string;\n}'});
  const report=await f.check();
  assert.equal(report.exitCode,1);
  assert.deepEqual(report.findings.map(x=>[x.ruleId,x.symbol,x.cause.files]),[['SOLID-L01','Reader.read',['port.ts']]]);
  const [refusal] = report.findings;
  assert.deepEqual([refusal.file, refusal.line, refusal.metrics.contractFile, refusal.metrics.contractLine], ['reader.ts', 1, 'port.ts', 2]);
  f.commit({'port.ts':'export interface Port { read():string; value?: string }'});
  assert.deepEqual((await f.check()).findings,[]);
  f.commit({'reader.ts':'import type {Port} from "external-port"; '+reader});
  f.commit({'README.md':'unrelated'});
  const stable = await f.check();
  assert.equal(stable.exitCode, 0);
  assert.deepEqual([stable.findings,stable.resolved],[[],[]]);
  f.commit({'reader.ts':'interface Port { read():string } '+reader});
  const promoted=await f.check();
  assert.equal(promoted.exitCode,1);
  assert.deepEqual(promoted.findings.map(x=>[x.tier,x.previousTier,x.delta]),[['law','signal','worsened']]);
  assert.deepEqual(promoted.resolved,[]);
});

test('Replacement methods and one-line exception withdrawal preserve both identities',async t=>{
  const src = (read,write,ignore='') => ['interface Port { read():string; write():string }','class Reader implements Port {',
    ignore, 'read():string { '+read+' }','write():string { '+write+' }','}'].join('\n');
  const ok='return "ok"';
  const f=history(t,{'reader.ts':src(stub,ok)});
  f.commit({'reader.ts':src(ok,stub)});
  const change=await f.check();
  assert.deepEqual(change.findings.map(x=>x.symbol),['Reader.write']);
  assert.deepEqual(change.resolved.map(x=>x.symbol),['Reader.read']);
  f.commit({'reader.ts':src(stub,stub,'// solid-ignore(SOLID-L01): staged replacement')});
  const full=await f.check({scanAll:true,diffSpec:null});
  assert.deepEqual(full.suppressed.map(x=>x.symbol),['Reader.read']);
  assert.deepEqual(full.findings.map(x=>x.symbol),['Reader.write']);
  f.commit({'reader.ts':src(stub,stub)});
  const active=await f.check();
  assert.deepEqual(active.findings.map(x=>[x.symbol,x.delta]),[['Reader.read','reactivated']]);
  assert.equal(active.exitCode,1);
});

test('A deletion can close a loop between two unmodified importers',async t=>{
  const f=history(t,{'a.ts':'import "./foo"','foo.ts':'export const x=1','foo/index.ts':'import "../a"'});
  f.git('rm','foo.ts');
  f.commit();
  const report=await f.check();
  assert.equal(report.exitCode,1);
  assert.deepEqual(report.findings.map(x=>[x.ruleId,x.cause.files]),[['SOLID-D01',['foo.ts']]]);
});

test('A shared component retains the old directed witness only while its edges remain',async t=>{
  const f=history(t,{'a.ts':'import "./b"','b.ts':'import "./a"'});
  f.commit({'b.ts':'import "./a"\nimport "./c"','c.ts':'import "./a"'});
  const grown=await f.check();
  assert.equal(grown.summary.laws,1);
  assert.deepEqual(grown.resolved,[]);
  f.commit({'b.ts':'import "./c"'});
  const reduced=await f.check();
  assert.deepEqual(reduced.findings,[]);
  assert.deepEqual(reduced.resolved.map(x=>x.metrics.witness),[['a.ts','b.ts','a.ts']]);
  assert.equal((await f.check({scanAll:true,diffSpec:null})).summary.laws,1);
});

test('Witness search returns only a closed directed route and handles long cyclic graphs',()=>{
  const graph=new Map(Array.from({length:15000},(_,i)=>[i,new Set(i===14999?[]:[i+1])]));
  assert.deepEqual(findShortestCycleWitness(graph,0,1),[]);
  graph.get(14999).add(0);
  const cycle=findShortestCycleWitness(graph,0,1);
  assert.equal(cycle.length,15001);
  assert.ok(cycle.slice(1).every((node,i)=>graph.get(cycle[i]).has(node)));
});


test('An expired exception reactivates evidence once at a reproducible instant', async t => {
  const expiry = '2026-03-01T00:00:00Z';
  const before = '2026-02-28T23:59:59Z';
  const after = '2026-03-01T00:00:01Z';
  const policy = { ...JSON.parse(config), departures: [
    {id:'db-read', rule:'SOLID-D02', path:'src/domain/**', reason:'migration', owner:'data', expiresAt:expiry},
  ] };
  const f = history(t, {'solid.config.json':JSON.stringify(policy), 'src/infra/db.ts':db, 'src/domain/use.ts':load});
  f.commit();
  const result = await f.check({baseEvaluatedAt:before, evaluatedAt:expiry});
  assert.equal(result.exitCode,1);
  assert.deepEqual(result.findings.map(x=>[x.delta, x.previousDeparture.id, x.previousDeparture.owner]),
    [['reactivated','db-read','data']]);
  assert.equal(result.expiredDepartures[0].reason,'migration');
  assert.equal((await f.check({baseEvaluatedAt:expiry, evaluatedAt:after})).exitCode,0);
  assert.equal((await f.check({baseEvaluatedAt:before, evaluatedAt:before})).exitCode,0);
});

test('Complete mechanical verdict survives required gaps, unsupported inputs and advisory mode', async t => {
  const f = history(t, {'solid.config.json':config, 'src/infra/db.ts':db});
  f.commit({'src/domain/use.ts':load, 'src/problem.ts':'export const x = ;'});
  for (const failOn of ['none','warning','error']) {
    const report = await f.check({failOn});
    assert.equal(report.exitCode,2);
    assert.equal(report.analysisStatus,'incomplete');
    assert.equal(report.shouldFail,failOn !== 'none');
    assert.equal(report.summary.laws,1);
    assert.ok(report.coverage.omissions.some(x=>x.file==='src/problem.ts' && x.reason==='parse-error' && x.side==='head'));
  }
  f.commit({'src/problem.ts':'export const x = 1'});
  assert.equal((await f.check()).exitCode,2);
  f.commit({'new.py':'print(1)'});
  const unsupported = await f.check();
  assert.equal(unsupported.analysisStatus,'unsupported');
  assert.equal(unsupported.exitCode,2);
  assert.deepEqual(unsupported.coverage.unsupportedCodeFiles,['new.py']);
  assert.equal((await f.check({failOn:'none'})).exitCode,0);
  f.commit({'README.md':'sample'});
  assert.equal((await f.check()).analysisStatus,'complete');
});

test('A type boundary is opt-in and a type-only edge never creates a loading cycle', async t => {
  const f = history(t, {'solid.config.json':config, 'src/infra/db.ts':'export interface Db { load():void }',
    'src/domain/use.ts':'import type {Db} from "../infra/db"; export type Port=Db'});
  const all={diffSpec:null, scanAll:true};
  assert.equal((await f.check(all)).exitCode,0);
  const policy=JSON.parse(config);
  policy.layers[0].disallowTypes=['infra'];
  f.commit({'solid.config.json':JSON.stringify(policy)});
  const full=await f.check(all);
  assert.deepEqual(full.findings.map(x=>[x.ruleId,x.metrics.kind]),[['SOLID-D02','type']]);
  assert.equal(full.exitCode,1);
  assert.equal((await f.check()).policyImpacts.length,1);
});

test('Moving only a dependency into a disallowed layer charges its unchanged importer', async t => {
  const paths=JSON.stringify({compilerOptions:{paths:{'@db':['./src/ports/db.ts','./src/shared/db.ts','./src/infra/db.ts']}}});
  const f = history(t, {'solid.config.json':config, 'src/ports/db.ts':db, 'tsconfig.json':paths,
    'src/domain/use.ts':load.replace('../infra/db','@db')});
  f.move('src/ports/db.ts','src/shared/db.ts');
  const allowed = await f.check();
  assert.deepEqual([allowed.exitCode, allowed.findings, allowed.resolved], [0, [], []]);
  f.move('src/shared/db.ts','src/infra/db.ts');
  const result = await f.check();
  assert.equal(result.exitCode,1);
  assert.deepEqual(result.findings.map(x=>[x.ruleId,x.file,x.cause.files]),[['SOLID-D02','src/domain/use.ts',['src/infra/db.ts']]]);
});

test('Removing a cycle exception changes eligibility without changing its directed edges', async t => {
  const f = history(t, {'a.ts':'// solid-ignore(SOLID-D01): pending extraction\nimport "./b"','b.ts':'import "./a"'});
  f.commit({'a.ts':'import "./b"'});
  const result=await f.check();
  assert.equal(result.exitCode,1);
  assert.deepEqual(result.findings.map(x=>[x.ruleId,x.delta]),[['SOLID-D01','reactivated']]);
  assert.deepEqual(result.resolved,[]);
});

test('Root and package boundaries combine with per-snapshot alias chains', async t => {
  const policies = {
    'solid.config.json': JSON.stringify({layers: [{name:'infra',include:['infra/**']}]}),
    'packages/site/solid.config.json': JSON.stringify({layers:[{name:'view',include:['src/**'],disallow:['infra']}]}),
    'tsconfig.json':'{ // Alias locations are relative to the declaring file.\n"extends":"./config/base.json", }',
    'config/base.json':JSON.stringify({extends:'./layers.json'}),
    'config/layers.json':JSON.stringify({compilerOptions:{paths:{'@db':['../ports/db.ts']}}}),
    'ports/db.ts':db, 'infra/db.ts':db,
    'packages/site/src/use.ts':load.replace('../infra/db','@db'),
  };
  const f=history(t,policies);
  f.commit({'config/layers.json':JSON.stringify({compilerOptions:{paths:{'@db':['../infra/db.ts']}}})});
  f.put('config/layers.json','{}');
  const report=await f.check({repoRoot:join(f.root,'packages/site'), includePrepareContext:true});
  assert.equal(report.exitCode,1);
  const [law]=report.findings;
  assert.equal(law.ruleId,'SOLID-D02');
  assert.equal(law.metrics.policy,'packages/site/solid.config.json');
  assert.equal(law.metrics.previousBoundary.target,'ports/db.ts');
  assert.deepEqual(law.cause.files,['config/layers.json']);
  const context=report.prepareContext.changedContext;
  assert.deepEqual(Object.keys(context),['packages/site/src/use.ts']);
  assert.equal(context[law.file].sourceKind,'affected');
  assert.deepEqual(context[law.file].sourceLines,[{line:1,text:policies[law.file]}]);
});

test('Suppression, deletion and changes to other declarations cannot earn false fix credit', async t => {
  const f=history(t,{'solid.config.json':config,'src/domain/a.ts':load,'src/domain/b.ts':load,'src/infra/db.ts':db});
  const muted='// solid-ignore(SOLID-D02): scheduled migration\n'+load;
  f.commit({'src/domain/a.ts':muted});
  const exempt=await f.check();
  assert.deepEqual(exempt.resolved,[]);
  assert.deepEqual(exempt.suppressed.map(x=>x.file),['src/domain/a.ts']);
  f.commit({'src/domain/a.ts':'export const x=1'});
  assert.deepEqual((await f.check()).resolved,[]);
  f.commit({'src/domain/b.ts':'export const x=1','src/domain/c.ts':muted});
  assert.deepEqual((await f.check()).resolved.map(x=>x.file),['src/domain/b.ts']);
  f.commit({'src/domain/a.ts':load});
  f.git('rm','src/domain/a.ts');
  f.commit();
  assert.deepEqual((await f.check()).resolved,[]);
});

test('D04 compares resolved targets even when every caller is unchanged', async t => {
  const paths=target=>JSON.stringify({compilerOptions:{paths:{'@service':['./'+target]}}});
  const files={'tsconfig.json':paths('stable.ts'),'stable.ts':db,
    'use.ts':'import {db} from "@service"; export function use(){return db()}',
    'unstable.ts':'import "./u"; import "./v"; import "./w"; '+db,
    'u.ts':db,'v.ts':db,'w.ts':db};
  for(let i=0;i<5;i++) files['caller'+i+'.ts']='import "./use"';
  const f=history(t,files);
  f.commit({'tsconfig.json':paths('unstable.ts')});
  assert.deepEqual((await f.check()).findings.map(x=>[x.ruleId,x.file,x.symbol,x.cause.files]),
    [['SOLID-D04','use.ts','unstable.ts',['tsconfig.json']]]);
  f.commit({'tsconfig.json':paths('unstable')});
  const same=await f.check();
  assert.deepEqual([same.findings,same.resolved],[[],[]]);
});

test('Preparation clips named lines and never includes other packages, test files or unsupported source',async t=>{
  const many=Array.from({length:200},(_,i)=>'export const item'+i+' = '+i).join('\n');
  const f=history(t,{'a/main.ts':many,'a/example.test.ts':'export const key="test-only"',
    'a/note.py':'print("unsupported")','b/peer.ts':'export const key="foreign"'});
  const repoRoot=join(f.root,'a');
  const report=await f.check({repoRoot,scanAll:true,diffSpec:null,includePrepareContext:true});
  assert.deepEqual(Object.keys(report.prepareContext.changedContext),['a/main.ts']);
  const meta=report.prepareContext.changedContext['a/main.ts'];
  assert.equal(meta.sourceLines.length,120);
  assert.equal(meta.omittedLines,80);
  assert.equal(report.reviewPolicy.schemaVersion,'1.0');
  assert.doesNotMatch(JSON.stringify(report.prepareContext),/test-only|foreign|item199/);
  f.put('a/extra.ts',db);
  const changed=await f.check({repoRoot,diffSpec:null,includePrepareContext:true});
  assert.deepEqual(changed.prepareContext.changedContext['a/extra.ts'].sourceLines,[{line:1,text:db}]);
});

test('Invalid directives are visible and impossible dates cannot suppress a law',async t=>{
  const f=history(t,{'solid.config.json':config,'src/infra/db.ts':db});
  f.commit({'src/domain/use.ts':'// solid-ignore(SOLID-D02): \n// solid-ignore(SOLID-D99): typo\n'+load});
  const report=await f.check();
  assert.equal(report.exitCode,1);
  assert.deepEqual(report.coverage.omissions.filter(x=>x.reason==='invalid-inline-ignore').map(x=>x.line),[1,2]);
  f.commit({'solid.config.json':JSON.stringify({...JSON.parse(config),departures:[
    {rule:'SOLID-D02',reason:'migration',path:'src/**',expiresAt:'2026-02-31T12:00:00Z'}]})});
  await assert.rejects(f.check(),/expiresAt/);
});


test('A bounded memoizer is distinct from a mutable tenant map with a capacity limit', async t=>{
  const trim='if (entries.size >= 512) entries.delete(entries.keys().next().value);';
  const f=history(t,{
    'cache.ts':'const entries=new Map(); export function memo(key){ const hit=entries.get(key); if(hit) return hit; '+trim+' const value=key.toUpperCase(); entries.set(key,value); return value; }',
    'tenants.ts':'const entries=new Map(); export function save(key,value){ '+trim+' entries.set(key,value); }',
  });
  const result=await f.check({scanAll:true,diffSpec:null});
  assert.deepEqual(result.findings.filter(x=>x.ruleId==='SOLID-D06').map(x=>x.file),['tenants.ts']);
});

test('Cycle departures apply at the changed edge and cannot transfer between files',async t=>{
  const ignore='// solid-ignore(SOLID-D01): planned migration\n';
  for(const onNewEdge of [false,true]) {
    const f=history(t,{'a.ts':(onNewEdge?'':ignore)+'import "./b"','b.ts':db});
    f.commit({'b.ts':(onNewEdge?ignore:'')+'import "./a"'});
    const result=await f.check();
    assert.equal(result.exitCode,onNewEdge?0:1);
    const [item]=onNewEdge?result.suppressed:result.findings;
    assert.equal(item.file,'b.ts');
    assert.equal(item.line,onNewEdge?2:1);
    assert.deepEqual(item.metrics.witness,['b.ts','a.ts','b.ts']);
  }
});

test('A wider policy previews old ignored debt and a new departure is visible',async t=>{
  const layers=JSON.parse(config);
  const f=history(t,{'solid.config.json':JSON.stringify({...layers,ignore:['src/domain/**']}),
    'src/domain/old.ts':load,'src/infra/db.ts':db});
  f.commit({'solid.config.json':config,'src/domain/new.ts':load});
  const result=await f.check();
  assert.deepEqual(result.findings.map(x=>x.file),['src/domain/new.ts']);
  assert.deepEqual(result.policyImpacts.map(x=>x.file),['src/domain/old.ts']);
  const departed={...layers,departures:[{id:'infra-use',rule:'SOLID-D02',reason:'migration',path:'src/domain/old.ts'}]};
  f.commit({'solid.config.json':JSON.stringify(departed)});
  const muted=await f.check();
  assert.deepEqual(muted.suppressed.map(x=>x.file),['src/domain/old.ts']);
  assert.deepEqual(muted.resolved,[]);
});

test('A narrow target requires its dependencies and ignores unrelated malformed sources',async t=>{
  const f=history(t,{'src/domain/run.ts':'import "../lib"','src/lib.ts':db,'other/invalid.ts':'export const x = ;'});
  const opts={repoRoot:join(f.root,'src/domain'),diffSpec:null,scanAll:true};
  assert.equal((await f.check(opts)).exitCode,0);
  f.put('src/lib.ts','export const y = ;');
  assert.equal((await f.check(opts)).exitCode,2);
  f.put('src/domain/run.ts','import "./missing.client"');
  const missing=await f.check(opts);
  assert.equal(missing.exitCode,2);
  assert.deepEqual(missing.coverage.omissions.map(x=>x.specifier),['./missing.client']);
});

test('An exemption on the noncanonical edge reactivates when withdrawn',async t=>{
  const f=history(t,{'a.ts':'import "./b"','b.ts':db});
  f.commit({'b.ts':'// solid-ignore(SOLID-D01): migrate soon\nimport "./a"'});
  assert.equal((await f.check()).exitCode,0);
  f.commit({'b.ts':'import "./a"'});
  const result=await f.check();
  assert.equal(result.exitCode,1);
  assert.deepEqual(result.findings.map(x=>[x.file,x.delta]),[['b.ts','reactivated']]);
});

test('Equal lines preserve distinct exception eligibility on unrelated commits',async t=>{
  const policy=JSON.parse(config);
  for(const layer of policy.layers) layer.scopeRoot='.';
  const source=['import "../infra/db"','// solid-ignore(SOLID-D02): second site','import "../infra/db"'].join('\n');
  const f=history(t,{'solid.config.json':JSON.stringify(policy),'src/domain/use.ts':source,'src/infra/db.ts':db});
  const full=await f.check({diffSpec:null,scanAll:true});
  assert.deepEqual(full.findings.map(x=>x.line),[1]);
  assert.deepEqual(full.suppressed.map(x=>x.line),[3]);
  f.commit({'README.md':'unrelated'});
  const report=await f.check();
  assert.equal(report.exitCode,0);
  assert.deepEqual([report.findings,report.suppressed,report.resolved],[[],[],[]]);
});

test('Renaming the class preserves method identity. A missing local contract invalidates the comparison',async t=>{
  const src=name=>'import type { Port } from "./port"; export class '+name+' implements Port { read(): string { '+stub+' } }';
  const f=history(t,{'port.ts':'export interface Port { read():string }','reader.ts':src('Reader')});
  f.commit({'reader.ts':src('ReaderV2')});
  const renamed=await f.check();
  assert.deepEqual([renamed.exitCode,renamed.resolved,renamed.findings],[0,[],[]]);
  f.git('rm','port.ts');
  f.commit();
  const missing=await f.check({includePrepareContext:true});
  assert.equal(missing.exitCode,2);
  assert.equal(missing.prepareContext.recommendedReviewMode,'skip-incomplete');
  assert.equal(missing.coverage.omissions.some(x=>x.specifier==='./port'),true);
  assert.deepEqual(missing.resolved,[]);
});

test('Project config in an unrelated package does not invalidate a targeted comparison',async t=>{
  const f=history(t,{'src/domain/run.ts':db,'other/tsconfig.json':'{','other/index.ts':db});
  const result=await f.check({repoRoot:join(f.root,'src/domain'),diffSpec:null, scanAll:true});
  assert.equal(result.exitCode,0);
  assert.equal((await f.check({diffSpec:null, scanAll:true})).exitCode,2);
});

test('divergent revisions retain requested range, effective base and resolved location in both human reports', async t => {
  const f = history(t, { 'solid.config.json': config, 'src/infra/db.ts': db, 'src/domain/use.ts': load });
  const common = f.git('rev-parse', 'HEAD');
  f.git('switch', '-q', '-c', 'topic');
  f.commit({ 'src/domain/use.ts': db });
  const topic = f.git('rev-parse', 'HEAD');
  f.git('switch', '-q', 'main');
  f.commit({ 'src/domain/use.ts': db, 'README.md': 'the base independently fixed the same problem' });
  const main = f.git('rev-parse', 'HEAD');
  for (const [diffSpec, baseCommit, resolved] of [['main...topic', common, 1], ['main..topic', main, 0]]) {
    const report = await f.check({ diffSpec });
    assert.equal(report.diff.baseCommit, baseCommit);
    assert.equal(report.diff.headCommit, topic);
    assert.equal(report.resolved.length, resolved);
    if (resolved) {
      const item = report.resolved[0];
      assert.deepEqual([item.file, item.line, item.baseCommit], ['src/domain/use.ts', 1, common]);
    }
    for (const format of ['terminal', 'markdown']) {
      const output = formatReport(format, report);
      assert.ok(output.includes(diffSpec));
      assert.ok(output.includes(baseCommit + '..' + topic));
    }
  }
});

test('Equivalent policy edits have no impact after tightening a boundary without source changes', async t => {
  const f = history(t, { 'src/domain/old.ts': load, 'src/infra/db.ts': db });
  f.commit({ 'solid.config.json': config });
  const changed = await f.check();
  assert.deepEqual([changed.exitCode, changed.findings, changed.resolved], [0, [], []]);
  assert.deepEqual(changed.policyImpacts.map(x => [x.file, x.change]), [['src/domain/old.ts', 'introduced']]);
  const reordered = JSON.parse(config);
  reordered.layers.reverse();
  f.commit({ 'solid.config.json': JSON.stringify(reordered) });
  const same = await f.check();
  assert.deepEqual([same.exitCode, same.findings, same.policyImpacts, same.resolved], [0, [], [], []]);
});

test('A source override restores handwritten code without admitting tests, ignored files or embedded directives', async t => {
  const override = '// solid-analyze-as-source\n';
  const text = '// Audit responses generated by the service\n' + load;
  const literal = 'export const content = "' + 'x'.repeat(2400) + '";\n' + load;
  const f = history(t, {
    'solid.config.json': config, 'src/infra/db.ts': db,
    'src/domain/header.ts': text, 'src/domain/long.ts': literal,
    'src/domain/embedded.ts': text + '\n' + override,
    'src/domain/skip.test.ts': override + load,
  });
  const before = await f.check({ scanAll: true, diffSpec: null });
  assert.equal(before.exitCode, 0);
  assert.deepEqual(before.coverage.omissions.map(x => [x.file, x.reason]).sort(), [
    ['src/domain/embedded.ts', 'generated'], ['src/domain/header.ts', 'generated'],
    ['src/domain/long.ts', 'minified'], ['src/domain/skip.test.ts', 'test'],
  ]);
  f.commit({
    'src/domain/header.ts': override + text, 'src/domain/long.ts': override + literal,
    'src/domain/dist/hidden.ts': override + load,
  });
  const restored = await f.check();
  assert.equal(restored.exitCode, 1);
  assert.deepEqual(restored.findings.map(x => [x.file, x.ruleId]), [
    ['src/domain/header.ts', 'SOLID-D02'], ['src/domain/long.ts', 'SOLID-D02'],
  ]);
  assert.ok(restored.coverage.omissions.some(x => x.file === 'src/domain/dist/hidden.ts' && x.reason === 'ignored-by-policy'));
});

test('Entrypoint exemptions are visible and do not silently include nested store or container modules', async t => {
  const body = 'export class Adapter { constructor(a: string, b: string) {} }';
  const f = history(t, {
    'solid.config.json': JSON.stringify({ thresholds: { constructorMaxParams: 2 } }),
    'src/index.ts': body, 'src/feature/store.ts': body, 'src/feature/useStore.ts': body,
    'src/feature/container.ts': body, 'src/app.ts': '// solid-analyze-as-source\n' + body,
  });
  const report = await f.check({ scanAll: true, diffSpec: null });
  assert.deepEqual(report.coverage.head.compositionRoots, ['src/index.ts']);
  assert.deepEqual(report.findings.filter(x => x.ruleId === 'SOLID-S05').map(x => x.file).sort(),
    ['src/app.ts', 'src/feature/container.ts', 'src/feature/store.ts', 'src/feature/useStore.ts']);
});
