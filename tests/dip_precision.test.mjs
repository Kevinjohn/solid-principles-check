import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkSolid } from '../src/index.mjs';

test('Runtime and type boundary checks use resolved targets and explicit policy', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'solid-boundaries-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'domain'));
  await mkdir(path.join(root, 'infra'));
  await writeFile(path.join(root, 'infra/db.ts'), 'export interface Port { read(): void } export const db = 1;');
  await writeFile(path.join(root, 'domain/use.ts'), `import type { Port } from '../infra/db.js';
import { db } from '../infra/db.js';
export const use = (port: Port) => [port, db];
`);
  const check = () => checkSolid({ repoRoot: root, scanAll: true });
  assert.deepEqual((await check()).findings, []);
  const layers = [
    { name: 'domain', include: ['domain/**'], disallow: ['infra'] },
    { name: 'infra', include: ['infra/**'] },
  ];
  await writeFile(path.join(root, 'solid.config.json'), JSON.stringify({ layers }));
  const runtime = await check();
  assert.deepEqual(runtime.findings.map(f => [f.ruleId, f.metrics.kind, f.metrics.target]),
    [['SOLID-D02', 'runtime', 'infra/db.ts']]);
  layers[0].disallowTypes = ['infra'];
  await writeFile(path.join(root, 'solid.config.json'), JSON.stringify({ layers }));
  const both = await check();
  assert.deepEqual(both.findings.map(f => [f.ruleId, f.metrics.kind]).sort(),
    [['SOLID-D02', 'runtime'], ['SOLID-D02', 'type']]);
});

test('Preparation includes eligible source when there are no mechanical findings', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'solid-review-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'rate.ts'), 'export function rate() { return process.env.RATE; }');
  const result = await checkSolid({ repoRoot: root, scanAll: true, includePrepareContext: true });
  assert.deepEqual(result.findings, []);
  assert.ok(result.prepareContext.changedContext['rate.ts'].sourceLines.some(line => line.text.includes('process.env.RATE')));
});
