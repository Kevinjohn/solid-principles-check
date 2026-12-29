import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/solid-principles-check.mjs', import.meta.url));

async function fixture(t, files) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-context-paths-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'repo');
  await fs.mkdir(repo);
  const put = async (file, source) => {
    const full = path.join(repo, file);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, source);
  };
  for (const [file, source] of Object.entries(files)) await put(file, source);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(temp, 'no-hooks'), ...args], { cwd: repo });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'base');
  const run = (...args) => spawnSync(process.execPath, [cli, 'prepare', '--target', path.join(repo, 'src'), ...args], { encoding: 'utf8' });
  const prepare = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).prepareContext;
  };
  const request = async (snapshotId, files) => {
    const full = path.join(temp, 'request.json');
    await fs.writeFile(full, JSON.stringify({ snapshotId, ranges: files.map(file =>
      ({ file, start: 1, end: 1, reason: 'Confirm the contract and caller.' })) }));
    return full;
  };
  return { put, run, prepare, request };
}

test('prepare exposes resolved declarations and callers through pure barrel cycles only', async t => {
  const service = increment => [
    "import type { Contract } from './contract.js';",
    "import type { Other } from './other.mjs';",
    "import type { Third } from './third.cjs';",
    "import type { Generated } from './generated_contract.js';",
    "import type { TestOnly } from './private.test.js';",
    `export function quote(c: Contract) { return c.quote()${increment}; }`,
    '',
  ].join('\n');
  const f = await fixture(t, {
    'src/contract.d.ts': 'export interface Contract { quote(): number }\n',
    'src/other.d.mts': 'export interface Other {}\n',
    'src/third.d.cts': 'export interface Third {}\n',
    'src/service.ts': service(''),
    'src/barrel.ts': "export * from './service.js';\nexport * from './cycle.js';\n",
    'src/cycle.ts': "export * from './barrel.js';\n",
    'src/outer.ts': "export * from './cycle.js';\n",
    'src/caller.ts': "import { quote } from './outer.js';\nexport const run = quote;\n",
    'src/mixed.ts': "import { quote } from './service.js';\nexport const run = quote;\n",
    'src/indirect.ts': "import { run } from './mixed.js';\nexport const call = run;\n",
    'src/generated.ts': "// @generated\nexport * from './service.js';\n",
    'src/ignored.ts': "export * from './service.js';\n",
    'src/service.test.ts': "export * from './service.js';\n",
    'src/generated_contract.d.ts': "// @generated\nexport interface Generated {}\n",
    'src/private.test.d.ts': 'export interface TestOnly {}\n',
    'src/ignored.d.ts': 'export interface Ignored {}\n',
    'other.ts': "export * from './src/service.js';\n",
    'solid.config.json': JSON.stringify({ ignore: ['src/ignored.ts', 'src/ignored.d.ts'] }),
  });
  await f.put('src/service.ts', service(' + 1'));
  const prep = f.prepare();
  const paths = new Map(prep.availableContext.map(entry => [entry.file, entry]));
  for (const file of ['src/contract.d.ts', 'src/other.d.mts', 'src/third.d.cts']) {
    assert.equal(paths.get(file)?.relation, 'import', file);
  }
  for (const file of ['src/barrel.ts', 'src/cycle.ts', 'src/outer.ts', 'src/caller.ts', 'src/mixed.ts']) {
    assert.equal(paths.get(file)?.relation, 'caller', file);
  }
  for (const file of ['src/indirect.ts', 'src/generated.ts', 'src/ignored.ts', 'src/service.test.ts',
    'src/generated_contract.d.ts', 'src/private.test.d.ts', 'src/ignored.d.ts', 'other.ts']) assert.equal(paths.has(file), false, file);
  const request = await f.request(prep.snapshotId, ['src/contract.d.ts', 'src/caller.ts']);
  const expanded = f.prepare('--context', request);
  assert.match(expanded.additionalContext['src/contract.d.ts'].sourceLines[0].text, /interface Contract/);
  assert.match(expanded.additionalContext['src/caller.ts'].sourceLines[0].text, /outer/);
  const rejected = await f.request(prep.snapshotId, ['src/indirect.ts']);
  assert.match(f.run('--context', rejected).stderr, /outside availableContext/);
  await f.put('src/contract.d.ts', 'export interface Contract { quote(): string }\n');
  assert.match(f.run('--context', request).stderr, /snapshotId does not match/);
});

test('explicit declaration ignore prevents context exposure while default exclusion allows contracts', async t => {
  const f = await fixture(t, {
    'src/contract.d.ts': 'export interface Contract { quote(): number }\n',
    'src/service.ts': "import type { Contract } from './contract.js';\nexport function quote(c: Contract) { return c.quote(); }\n",
  });
  const service = "import type { Contract } from './contract.js';\nexport function quote(c: Contract) { return c.quote() + 1; }\n";
  await f.put('src/service.ts', service);
  assert.ok(f.prepare().availableContext.some(entry => entry.file === 'src/contract.d.ts'));
  await f.put('solid.config.json', JSON.stringify({ ignore: ['**/*.d.ts'] }));
  const prep = f.prepare();
  assert.equal(prep.availableContext.some(entry => entry.file === 'src/contract.d.ts'), false);
  const request = await f.request(prep.snapshotId, ['src/contract.d.ts']);
  assert.match(f.run('--context', request).stderr, /Invalid context request/);
});

test('affected files seed direct imports and callers after a resolved alias changes', async t => {
  const config = target => JSON.stringify({ compilerOptions: { paths: { '@db': [target] } } });
  const f = await fixture(t, {
    'tsconfig.json': config('./src/ports/db.ts'),
    'solid.config.json': JSON.stringify({ layers: [
      { name: 'domain', include: ['src/domain/**'], disallow: ['infra'] },
      { name: 'infra', include: ['src/infra/**'] },
    ] }),
    'src/ports/db.ts': 'export class Db { connect() {} }\n',
    'src/infra/db.ts': 'export class Db { constructor() { connect(); } }\n',
    'src/domain/order.ts': "import { Db } from '@db';\nexport function order() { return new Db(); }\n",
    'src/barrel.ts': "export * from './domain/order.js';\n",
    'src/caller.ts': "import { order } from './barrel.js';\nexport const run = order;\n",
  });
  await f.put('tsconfig.json', config('./src/infra/db.ts'));
  const prep = f.prepare();
  assert.equal(prep.changedContext['src/domain/order.ts'].sourceKind, 'affected');
  const paths = new Map(prep.availableContext.map(entry => [entry.file, entry]));
  assert.equal(paths.get('src/domain/order.ts')?.relation, 'affected');
  assert.equal(paths.get('src/infra/db.ts')?.relation, 'import');
  assert.equal(paths.get('src/caller.ts')?.relation, 'caller');
  const request = await f.request(prep.snapshotId, ['src/infra/db.ts', 'src/caller.ts']);
  assert.ok(f.prepare('--context', request).additionalContext['src/caller.ts']);
});

test('type-only and out-of-target resolution changes do not expose hidden paths', async t => {
  const config = (types, runtime) => JSON.stringify({ compilerOptions: { paths: {
    '@contract': [types], '@external': [runtime],
  } } });
  const f = await fixture(t, {
    'tsconfig.json': config('./src/contracts/old.ts', './outside/old.ts'),
    'src/contracts/old.ts': 'export interface Contract {}\n',
    'src/contracts/new.ts': 'export interface Contract {}\n',
    'outside/old.ts': 'export class External {}\n',
    'outside/new.ts': 'export class External {}\n',
    'src/app.ts': "import type { Contract } from '@contract';\nimport {\n  External,\n} from '@external';\nexport const value = new External();\n",
  });
  await f.put('tsconfig.json', config('./src/contracts/new.ts', './outside/new.ts'));
  const result = JSON.parse((await f.run()).stdout);
  const prep = result.prepareContext;
  assert.equal(prep.recommendedReviewMode, 'single-pass');
  assert.ok(prep.runtimeBindingChanges.some(change =>
    change.file === 'src/app.ts' && change.line === 2 && change.specifier === null && change.specifierOmitted &&
    change.before === null && change.after === null &&
    change.beforeOutsideTarget && change.afterOutsideTarget));
  assert.equal(prep.runtimeBindingChanges.some(change => change.specifier === '@contract'), false);
  assert.ok(prep.changedContext['src/app.ts'].bindingLines.includes(2));
  const output = JSON.stringify(prep);
  assert.doesNotMatch(output, /outside\/old\.ts|outside\/new\.ts/);
});

test('emitted non-type re-exports and escaped specifiers retain runtime binding evidence', async t => {
  const config = target => JSON.stringify({ compilerOptions: { paths: { '@db': [target] } } });
  const f = await fixture(t, {
    'tsconfig.json': config('./src/db1.ts'),
    'src/db1.ts': 'export class Db { id = 1; }\n',
    'src/db2.ts': 'export class Db { id = 2; }\n',
    'src/multi.ts': "import {\n  Db,\n} from '@db';\nexport const db = new Db();\n",
    'src/barrel.ts': "export { Db } from '@db';\n",
    'src/escaped.ts': "import { Db } from '@\\u0064b';\nexport const db = new Db();\n",
  });
  await f.put('tsconfig.json', config('./src/db2.ts'));
  const prep = f.prepare();
  for (const [file, line] of [['src/multi.ts', 1], ['src/barrel.ts', 1], ['src/escaped.ts', 1]]) {
    assert.ok(prep.runtimeBindingChanges.some(change => change.file === file && change.line === line), file);
    assert.ok(prep.changedContext[file].bindingLines.includes(line));
    assert.ok(prep.changedContext[file].sourceLines.some(row => row.line === line));
  }
  const escaped = prep.runtimeBindingChanges.find(change => change.file === 'src/escaped.ts');
  assert.equal(escaped.specifier, null);
  assert.equal(escaped.specifierOmitted, true);
});
