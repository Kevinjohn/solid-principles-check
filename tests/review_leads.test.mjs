import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { checkSolid } from '../src/index.mjs';
import { reviewLeads } from '../src/adapters/ts-js/review_leads.mjs';

function collect(source, declarations = '', filename = '/fixture.ts') {
  const options = { strict: true, noEmit: true, skipLibCheck: true, allowJs: true, checkJs: true, types: [] };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile;
  host.readFile = file => file === filename ? source : file === '/ambient.d.ts' ? declarations : readFile(file);
  const fileExists = host.fileExists;
  host.fileExists = file => file === filename || file === '/ambient.d.ts' || fileExists(file);
  const program = ts.createProgram([filename, ...(declarations ? ['/ambient.d.ts'] : [])], options, host);
  const sourceFile = program.getSourceFile(filename);
  return reviewLeads(sourceFile, program.getTypeChecker());
}

test('I02 records one consumed required member and skips forwarding, writes and ambiguous access', () => {
  const leads = collect(`
type Input = { id: string; scope: string; enabled: boolean };
function focused(input: Input) { return input.scope; }
function forwarded(input: Input) { return consume(input); }
function changed(input: Input) { input.scope = 'x'; }
function dynamic(input: Input, key: string) { return input[key]; }
function optional(input: { id: string; scope?: string }) { return input.id; }
function shorthand(ctx: Input) { audit({ ctx }); return ctx.id; }
function keyedWrite(ctx: Input) { ctx['scope'] = 'x'; return ctx.id; }
function both(ctx: Input) { return ctx.id + ctx.scope; }
function passes(ctx: Input) { consume(ctx); return ctx.id; }
function indexed(ctx: { key: string, other: string, [k: string]: string }) { return ctx.key; }
function defaulted(ctx: Input, copy = ctx) { return ctx.id; }
`);
  assert.deepEqual(leads.filter(item => item.ruleId === 'SOLID-I02'), [
    { ruleId: 'SOLID-I02', line: 3, parameter: 'input', requiredCount: 3, member: 'scope' },
  ]);
});

test('D05 records unshadowed environment reads and excludes shadowed process and writes', () => {
  const leads = collect(`
const configuration = process.env;
const theme = process.env.THEME;
process.env['RATE'] = '1';
function local(process: { env: object }) { return process.env; }
`, 'declare const process: { env: Record<string, string | undefined> };\n');
  assert.deepEqual(leads.filter(item => item.ruleId === 'SOLID-D05'), [
    { ruleId: 'SOLID-D05', line: 2 },
    { ruleId: 'SOLID-D05', line: 3 },
  ]);
});

test('D05 works in untyped JavaScript without Node declarations and skips writes', () => {
  const leads = collect(`const setting = process.env.RATE;\n`, '', '/fixture.js');
  assert.deepEqual(leads.filter(item => item.ruleId === 'SOLID-D05'), [
    { ruleId: 'SOLID-D05', line: 1 },
  ]);
  const writes = collect('process.env = {};\n', 'declare const process: { env: Record<string, string | undefined> };\n');
  assert.deepEqual(writes.filter(item => item.ruleId === 'SOLID-D05'), []);
});

test('D05 records syntactic environment access in TypeScript without Node declarations', () => {
  const leads = collect('const setting = process.env.RATE;\n');
  assert.deepEqual(leads.filter(item => item.ruleId === 'SOLID-D05'), [
    { ruleId: 'SOLID-D05', line: 1 },
  ]);
});

test('D06 links function references to module let declarations by symbol and classifies writes', () => {
  const leads = collect(`
let counter = 0;
function update() { counter += 1; }
function read() { return counter; }
function shadow(counter: number) { return counter; }
function typeOnly(): typeof counter { return 1; }
`);
  assert.deepEqual(leads.filter(item => item.ruleId === 'SOLID-D06'), [
    { ruleId: 'SOLID-D06', line: 3, binding: 'counter', declarationLine: 2, access: 'read/write' },
    { ruleId: 'SOLID-D06', line: 4, binding: 'counter', declarationLine: 2, access: 'read' },
  ]);
});

test('full-local preparation exposes lead facts only for the supported source file', async t => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-review-leads-'));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(repoRoot, 'service.ts'), [
    'type Input = { id: string; scope: string };',
    'let level = "";',
    'export function configure(input: Input) {',
    '  level = input.scope;',
    '  return process.env.RATE ?? level;',
    '}',
    '',
  ].join('\n'));
  const result = await checkSolid({ repoRoot, scanAll: true, includePrepareContext: true, fullSource: true });
  assert.deepEqual(result.prepareContext.changedContext['service.ts'].reviewLeads, [
    { ruleId: 'SOLID-I02', line: 3, parameter: 'input', requiredCount: 2, member: 'scope' },
    { ruleId: 'SOLID-D06', line: 4, binding: 'level', declarationLine: 2, access: 'write' },
    { ruleId: 'SOLID-D05', line: 5 },
    { ruleId: 'SOLID-D06', line: 5, binding: 'level', declarationLine: 2, access: 'read' },
  ]);
});

test('D05 survives foreign JavaScript process references in full-local preparation', async t => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-review-process-'));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(repoRoot, 'node-gyp.js'), "process.title = 'node-gyp';\n");
  await fs.writeFile(path.join(repoRoot, 'consumer.js'), [
    'const setting = process.env.RATE;',
    "process.env.WRITE = 'value';",
    "import proc from 'node:process';",
    'proc.env.IMPORTED;',
    '',
  ].join('\n'));
  const result = await checkSolid({ repoRoot, scanAll: true, includePrepareContext: true, fullSource: true });
  assert.deepEqual(result.prepareContext.changedContext['consumer.js'].reviewLeads, [
    { ruleId: 'SOLID-D05', line: 1 },
    { ruleId: 'SOLID-D05', line: 4 },
  ]);
});

test('destructuring writes are distinct from reads in computed keys and defaults', () => {
  const facts = collect(`
let counter = 0;
function reset(input: { a: string, b: string }) {
  [counter] = [1];
  ({ counter } = { counter: 2 });
  [process.env.TEST] = ['1'];
  [input.a] = ['1'];
  let value;
  ({ [counter]: value = process.env.DEFAULT } = {});
}
`);
  assert.deepEqual(facts.map(f => [f.ruleId, f.line, f.access]), [
    ['SOLID-D06', 4, 'write'], ['SOLID-D06', 5, 'write'],
    ['SOLID-D05', 9, undefined], ['SOLID-D06', 9, 'read'],
  ]);
});

test('I02 sees runtime expressions in type instantiations and class extends clauses', () => {
  const facts = collect(`
type Input = { id: string; scope: string };
function generic(input: Input & { read<T>(x: T): T }) { const op = input.read<number>; return op(2) + input.id; }
function forwarded(input: Input) { return class extends mixin(input) { read() { return input.id; } }; }
function plain(input: Input) { return input.id; }
`);
  assert.deepEqual(facts.filter(item => item.ruleId === 'SOLID-I02'), [
    { ruleId: 'SOLID-I02', line: 5, parameter: 'input', requiredCount: 2, member: 'id' },
  ]);
});

test('I02 accepts a single narrowed read through assertions and optional intersections', () => {
  const facts = collect(`
type BaseInput = { id: string; scope: string };
type Extra = { enabled?: boolean };
function asserted(input: BaseInput & Extra) { return (input satisfies BaseInput).scope; }
function cast(input: BaseInput & Extra) { return (<BaseInput>input).id; }
function destructured({ id }: BaseInput & Extra) { return id; }
function body(input: BaseInput & Extra) { const { scope } = input; return scope; }
function rest(input: BaseInput & Extra) { const { id, ...other } = input; return id; }
function multiple(input: BaseInput) { const { id } = input; const { scope } = input; return id + scope; }
function forwarded(input: BaseInput & Extra) { const { id } = input; consume(input); return id; }
`);
  assert.deepEqual(facts.filter(item => item.ruleId === 'SOLID-I02'), [
    { ruleId: 'SOLID-I02', line: 4, parameter: 'input', requiredCount: 2, member: 'scope' },
    { ruleId: 'SOLID-I02', line: 5, parameter: 'input', requiredCount: 2, member: 'id' },
    { ruleId: 'SOLID-I02', line: 6, parameter: '{ id }', requiredCount: 2, member: 'id' },
    { ruleId: 'SOLID-I02', line: 7, parameter: 'input', requiredCount: 2, member: 'scope' },
  ]);
});

test('I02 suppresses wrapped writes and environment defaults include a read', () => {
  const facts = collect(`
type Input = { id: string; scope: string };
import proc from 'node:process';
function asserted(input: Input) { (input as Input).id = 'x'; return input.scope; }
function satisfied(input: Input) { (input satisfies Input).scope++; return input.id; }
proc.env.KEY ??= 'default';
proc.env.OTHER = 'unused';
`);
  assert.deepEqual(facts.filter(item => item.ruleId === 'SOLID-I02' || item.ruleId === 'SOLID-D05'), [
    { ruleId: 'SOLID-D05', line: 6 },
  ]);
});

test('I02 excludes fixed contextual callbacks and definition-time computed keys', () => {
  const facts = collect(`
type Input = { id: string; scope: string };
type Callback = (input: Input) => string;
const callback: Callback = input => input.id;
let selected = '';
class Example { [selected = process.env.KEY]() { return 1; } }
function focused(input: Input) { return input.scope; }
`);
  assert.deepEqual(facts.filter(item => item.ruleId === 'SOLID-I02'), [
    { ruleId: 'SOLID-I02', line: 7, parameter: 'input', requiredCount: 2, member: 'scope' },
  ]);
  assert.deepEqual(facts.filter(item => item.ruleId === 'SOLID-D06'), []);
});

test('D05 recognizes imported Node process bindings and excludes shadows and writes', () => {
  const facts = collect(`
import proc from 'node:process';
import * as processApi from 'process';
const nodeProcess = require('node:process');
proc.env.KEY;
processApi.env.KEY;
nodeProcess.env.KEY;
nodeProcess.env.KEY = 'value';
function shadow(proc: { env: Record<string, string> }) { return proc.env.KEY; }
const process = { env: { KEY: 'local' } };
process.env.KEY;
`);
  assert.deepEqual(facts.filter(item => item.ruleId === 'SOLID-D05'), [
    { ruleId: 'SOLID-D05', line: 5 },
    { ruleId: 'SOLID-D05', line: 6 },
    { ruleId: 'SOLID-D05', line: 7 },
  ]);
});

test('D06 tracks module var and destructured let bindings by symbol', () => {
  const facts = collect(`
var count = 0;
let { mode: current } = { mode: 'safe' };
function update() { count++; current = 'fast'; return current; }
function local(count: number, current: string) { return count + current.length; }
`);
  assert.deepEqual(facts.filter(item => item.ruleId === 'SOLID-D06'), [
    { ruleId: 'SOLID-D06', line: 4, binding: 'count', declarationLine: 2, access: 'read/write' },
    { ruleId: 'SOLID-D06', line: 4, binding: 'current', declarationLine: 3, access: 'write' },
    { ruleId: 'SOLID-D06', line: 4, binding: 'current', declarationLine: 3, access: 'read' },
  ]);
});
