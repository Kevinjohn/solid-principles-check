import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

const four = ['red', 'green', 'blue', 'white'];
const five = [...four, 'black'];

function dispatch(labels, caller = 'palette.forEach', leadingArguments = '') {
  return `${caller}(${leadingArguments}(color) => {
    switch (color) {
      ${labels.map((label, index) => `case '${label}': return ${index};`).join('\n      ')}
    }
  });`;
}

function source(...body) {
  return `export function paint(palette, preview) {
  ${body.join('\n  ')}
}\n`;
}

async function compare(t, base, head) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'solid-dispatch-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const file = path.join(repoRoot, 'palette.js');
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
  git('init', '-q');
  await writeFile(file, base);
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture baseline');
  await writeFile(file, head);
  const { findings, suppressed, analysisStatus } = await checkSolid({ repoRoot, diffSpec: 'HEAD' });
  assert.equal(analysisStatus, 'complete');
  const growthFindings = findings.filter(isGrowth);
  if (growthFindings.length) {
    const all = await checkSolid({ repoRoot, scanAll: true });
    const inventory = all.findings.filter(isGrowth);
    assert.equal(new Set(inventory.map(item => item.id)).size, inventory.length);
    for (const finding of growthFindings) {
      const match = inventory.find(item => item.symbol === finding.symbol && item.line === finding.line);
      assert.equal(finding.id, match?.id, 'the same head occurrence must have the same diff and full-scan ID');
    }
  }
  return { findings: growthFindings, suppressed: suppressed.filter(isGrowth) };
}

const isGrowth = ({ ruleId }) => ruleId === 'SOLID-O01';

async function growth(t, base, head) {
  return (await compare(t, base, head)).findings;
}

test('O01 ignores a nested callback switch shifted by unrelated lines', async (t) => {
  const base = source(dispatch(five));
  const head = `const version = 2;\n${base}`;
  assert.deepEqual(await compare(t, base, head), { findings: [], suppressed: [] });
});

test('O01 reports the previous branch count when a shifted callback switch grows', async (t) => {
  const base = source(dispatch(four));
  const head = `const version = 2;\n${source(dispatch(five))}`;
  const findings = await growth(t, base, head);
  assert.match(findings[0].message, /grew from 4 to 5 branches/);
  assert.deepEqual(findings.map(({ delta, metrics }) =>
    [delta, metrics.prevBranches, metrics.branchCount]), [['worsened', 4, 5]]);
});

test('O01 reports a newly added duplicate callback switch once', async (t) => {
  const base = source(dispatch(five));
  const head = `const version = 2;\n${source(dispatch(five), dispatch(five))}`;
  const findings = await growth(t, base, head);
  assert.deepEqual(findings.map(({ delta, metrics }) =>
    [delta, metrics.prevBranches, metrics.branchCount]), [['new', 0, 5]]);
});

test('O01 distinguishes an unrelated callback whose switch uses the same labels', async (t) => {
  const base = source(dispatch(five));
  const head = source(dispatch(five, 'preview.forEach'));
  const findings = await growth(t, base, head);
  assert.match(findings[0].message, /has 5 branches/);
  assert.deepEqual(findings.map(({ delta, metrics }) =>
    [delta, metrics.prevBranches, metrics.branchCount]), [['new', 0, 5]]);
});

test('O01 follows nested callbacks when their containing statement moves', async (t) => {
  const block = `schedule(() => { ${dispatch(five)} });`;
  const base = source(block, 'flush();');
  const head = source('flush();', block);
  assert.deepEqual(await growth(t, base, head), []);
});

test('O01 distinguishes different argument positions of the same caller', async (t) => {
  const block = dispatch(five, 'listen');
  const base = source(block);
  const head = source(block.replace('listen(', 'listen(undefined, '));
  const findings = await growth(t, base, head);
  assert.deepEqual(findings.map(({ delta, metrics }) =>
    [delta, metrics.prevBranches, metrics.branchCount]), [['new', 0, 5]]);
});

test('O01 applies a head-line suppression to the matched callback growth', async (t) => {
  const base = source(dispatch(four));
  const head = source(dispatch(five).replace('switch (color)', [
    '// solid-ignore(SOLID-O01): fixed palette',
    '    switch (color)',
  ].join('\n')));
  const { findings, suppressed } = await compare(t, base, head);
  assert.deepEqual(findings, []);
  assert.deepEqual(suppressed.map(({ delta, metrics }) =>
    [delta, metrics.prevBranches, metrics.branchCount]), [['worsened', 4, 5]]);
});

test('O01 assigns inserted duplicate switches to the added lines', async (t) => {
  for (const insertedEvent of ['remove', 'add']) {
    await t.test(insertedEvent, async (t) => {
      const existing = dispatch(five, 'bus.on', '"add", ').replace('switch (color)', [
        '// solid-ignore(SOLID-O01): fixed palette',
        '    switch (color)',
      ].join('\n'));
      const added = dispatch(five, 'bus.on', `"${insertedEvent}", `);
      const { findings, suppressed } = await compare(t, source(existing), source(added, existing));
      assert.deepEqual(findings.map(({ delta, line }) => [delta, line]), [['new', 3]]);
      assert.deepEqual(suppressed, []);
    });
  }
});

test('O01 distinguishes computed callees by receiver and member', async (t) => {
  const block = dispatch(five, 'first[method]');
  const base = source(block);
  const head = source(dispatch(five, 'other[method]'), dispatch(five, 'first[update]'));
  const findings = await growth(t, base, head);
  assert.deepEqual(findings.map(({ delta }) => delta), ['new', 'new']);
});

test('O01 assigns separate symbols to anonymous callbacks on the same line', async (t) => {
  const callbacks = `${dispatch(five, 'first')}${dispatch(five, 'second')}`.replaceAll('\n', ' ');
  const findings = await growth(t, source(), source(callbacks));
  assert.deepEqual(findings.map(({ symbol }) => symbol), [
    'paint.callback:2:switch(color)',
    'paint.callback:2#2:switch(color)',
  ]);
});

test('O01 follows a callback inside a purely renamed class', async (t) => {
  const base = `export class Palette { paint() { ${dispatch(five)} } }\n`;
  const head = base.replace('Palette', 'Theme');
  assert.deepEqual(await compare(t, base, head), { findings: [], suppressed: [] });
});
