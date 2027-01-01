import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSolid } from '../src/index.mjs';

const launcher = fileURLToPath(new URL('../skills/solid-pr-review/scripts/workflow.mjs', import.meta.url));
const read = file => fs.readFile(file, 'utf8');

test('full branch review indexes exact callers, inherited contracts and leads from the committed snapshot', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-review-index-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: project, encoding: 'utf8' }).trim();
  const git = (...args) => run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args]);
  const put = (name, text) => fs.writeFile(path.join(project, name), text);
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); };
  git('init', '-q', '-b', 'main');
  await put('types.ts', [
    'export function parse(value: string): string;',
    'export function parse(value: number): number;',
    'export function parse(value: string | number) { return value; }',
    'export class Worker {',
    '  run() { return 0; }',
    '}',
    'export const Task = class {',
    '  run() { return 2; }',
    '};',
  ].join('\n'));
  await put('mixed.ts', "export { parse, Worker, Task } from './types.js';\nexport const flag = false;");
  await put('overloads.ts', "import { parse, Worker, Task } from './mixed.js';\nparse('text');\nparse(2);\nnew Worker();\nnew Task();");
  await put('base.ts', 'export interface Base { save(signal?: string): void }\n');
  await put('store.ts', "import { Base } from './base.js';\nexport interface Store extends Base {}\n");
  await put('api.ts', "export { Store } from './store.js';\n");
  await put('index.ts', "export { configure as options, unrelated } from './service.js';\n");
  await put('entry.ts', "export * from './index.js';\nexport const version = 1;\n");
  await put('caller.ts', "import { options as load } from './entry.js';\nload({ level: 'debug', app: {} }); load({ level: 'info', app: {} });\n");
  await put('other.ts', "import { unrelated } from './service.js';\nunrelated();\n");
  await put('shadow.ts', "import { configure } from './service.js';\nfunction f(configure: () => void) { configure(); }\n");
  await put('generated.ts', "// @generated\nimport { configure } from './service.js';\nconfigure();\n");
  const before = [
    "import type { Store } from './api.js';",
    'export function unrelated() {}',
    "let level = '';",
    'export function configure(input: { level: string, app: object }) {',
    '  return input.level;',
    '}',
    '',
  ];
  await put('service.ts', before.join('\n'));
  commit();
  git('switch', '-qc', 'feature');
  const original = await read(path.join(project, 'types.ts'));
  await put('types.ts', original.replace('value: number):', 'value: number, flag?: boolean):')
    .replace('return 0', 'return 1').replace('return 2', 'return 3'));
  if (process.platform !== 'win32') await put('a\nx.ts', 'export const n = 1;\n');
  // Explicit command-line choices can be overwritten by inherited settings.
  const after = [...before];
  after.splice(4, 1, '  level = input.level;', '  return process.env.LOG_LEVEL ?? level;');
  after.push('export class Disk implements Store { save() {} }', '');
  await put('service.ts', after.join('\n'));
  commit();
  await put('caller.ts', 'throw new Error("uncommitted");');
  const review = JSON.parse(run(process.execPath, [launcher, '--branch', '--checker', 'a'.repeat(40), '--out', root]));
  const bundle = JSON.parse(await read(path.join(review.directory, 'bundle.json')));
  assert.equal(review.stage, 'review');
  assert.deepEqual(bundle.findings, []);
  const { changedContext, additionalContext } = bundle.prepareContext;
  assert.deepEqual(changedContext['types.ts'].callSites, [
    { file: 'overloads.ts', line: 3, declarationLine: 2 },
  ]);
  const service = changedContext['service.ts'];
  assert.deepEqual(service.callSites, [{ file: 'caller.ts', line: 2, declarationLine: 4 }]);
  assert.match(additionalContext['caller.ts'].sourceLines[1].text, /debug/);
  assert.equal(additionalContext['generated.ts'], undefined);
  assert.match(additionalContext['store.ts'].sourceLines[1].text, /extends Base/);
  assert.match(additionalContext['base.ts'].sourceLines[0].text, /signal/);
  const md = await read(review.context);
  assert.match(md, /Contracts.*"store.ts":2.*"base.ts":1/);
  assert.match(md, /Calls to declarations.*"caller.ts":2 → L4/);
  assert.match(md, /SOLID-I02.*"level".*"input".*2 required/);
  assert.match(md, /SOLID-D05.*L6.*environment/);
  assert.match(md, /SOLID-D06.*L5.*write.*L3.*L6.*read/);
  const offset = Number(md.match(/"service.ts" — context.md line (\d+)/)[1]);
  assert.match(md.split('\n')[offset - 1], /^### service.ts/);
  const options = { repoRoot: project, diffSpec: 'main...HEAD' };
  const mechanical = await checkSolid(options);
  const bounded = await checkSolid({ ...options, includePrepareContext: true });
  for (const result of [mechanical, bounded]) {
    assert.equal(result.exitCode, bundle.exitCode);
    assert.deepEqual(result.findings, bundle.findings);
    assert.doesNotMatch(JSON.stringify(result), /"reviewLeads"|"callSites"/);
  }
  assert.ok(!bounded.prepareContext.availableContext.some(row => ['base.ts', 'caller.ts'].includes(row.file)));

  service.callSites = {};
  service.classes = [null, { line: 1, contracts: {} }];
  service.reviewLeads = [null, { ruleId: 'SOLID-D05', line: 999 }, { ruleId: 'SOLID-D06', line: 1 }];
  const imported = path.join(root, 'malformed.json');
  await fs.writeFile(imported, JSON.stringify(bundle));
  const second = JSON.parse(run(process.execPath, [launcher, '--bundle', imported, '--checker', 'a'.repeat(40), '--out', root]));
  const view = await read(second.context);
  assert.doesNotMatch(view, /SOLID-D05|SOLID-D06|undefined/);
  assert.match(view, /return process.env.LOG_LEVEL/);
});
