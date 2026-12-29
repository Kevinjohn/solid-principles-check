import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { checkSolid } from '../src/index.mjs';
import { extractCommentsFromSource } from '../src/adapters/ts-js/ast_utils.mjs';
import { extractContractEvidence } from '../src/adapters/ts-js/contract_evidence.mjs';
import { createSnapshotProject } from '../src/adapters/ts-js/project.mjs';

test('L01 recognizes required abstract property accessors and respects readonly and optional members', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-property-contracts-'));
  try {
    await fs.writeFile(path.join(root, 'account.ts'), `
abstract class Account {
  abstract balance: number;
  abstract readonly reference: string;
  abstract optional?: string;
}
export class Read extends Account {
  get balance(): number { throw new Error('Not implemented'); }
  set balance(value: number) {}
  get reference(): string { throw new Error('Not implemented'); }
  get optional(): string { throw new Error('Not implemented'); }
}
export class Write extends Account {
  get balance(): number { return 1; }
  set balance(value: number) { throw new Error('Not implemented'); }
  get reference(): string { return 'ref'; }
  set reference(value: string) { throw new Error('Not implemented'); }
}
export class Working extends Account {
  get balance(): number { return 1; }
  set balance(value: number) {}
  get reference(): string { return 'ref'; }
}
`);
    const report = await checkSolid({ repoRoot: root, scanAll: true });
    assert.deepEqual(report.findings.filter(f => f.ruleId === 'SOLID-L01').map(f => f.symbol),
      ['Read.balance', 'Read.reference', 'Write.balance']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('L02 replays suppressed callable properties and accessors, skipping data fields', async () => {
  const source = `
abstract class Base {
  abstract value: string;
  abstract transform: (value: string) => string;
  abstract get label(): string;
}
const wrong = (value: number) => String(value);
class Data extends Base {
  // @ts-expect-error incompatible data field
  value: number = 1;
  transform = (value: string) => value;
  get label(): string { return 'label'; }
}
class Callable extends Base {
  value = 'value';
  // @ts-expect-error incompatible callable property
  transform = (value: number) => String(value);
  get label(): string { return 'label'; }
}
class Parenthesized extends Base {
  value = 'value';
  // @ts-expect-error incompatible parenthesized callable property
  transform = ((value: number) => String(value));
  get label(): string { return 'label'; }
}
class Asserted extends Base {
  value = 'value';
  // @ts-expect-error incompatible asserted callable property
  transform = ((value: number) => String(value)) as (value: number) => string;
  get label(): string { return 'label'; }
}
class Satisfied extends Base {
  value = 'value';
  // @ts-expect-error incompatible satisfies callable property
  transform = ((value: number) => String(value)) satisfies (value: number) => string;
  get label(): string { return 'label'; }
}
class Indirect extends Base {
  value = 'value';
  // @ts-expect-error incompatible indirect callable property
  transform = wrong;
  get label(): string { return 'label'; }
}
class Compatible extends Base {
  value = 'value';
  transform = ((value: string) => value) satisfies (value: string) => string;
  get label(): string { return 'label'; }
}
class Accessor extends Base {
  value = 'value';
  transform = (value: string) => value;
  // @ts-expect-error incompatible getter
  get label(): number { return 1; }
}
`;
  const sources = new Map([['fixture.ts', source]]);
  const project = createSnapshotProject({ files: ['fixture.ts'], sources });
  const sourceFile = project.sourceFiles.get('fixture.ts');
  assert.ok(sourceFile);
  assert.equal(project.program.getSemanticDiagnostics(sourceFile).some(d => d.code === 2578), false);
  let replays = 0;
  class TrackedSources extends Map {
    [Symbol.iterator]() {
      replays++;
      return super[Symbol.iterator]();
    }
  }
  const context = {
    sourceFile, checker: project.checker, snapshotSourceFiles: project.sourceFiles,
    allComments: extractCommentsFromSource(sourceFile, source),
    projectContext: { ...project, sources: new TrackedSources(project.sources) },
  };
  const evidence = name => {
    const node = sourceFile.statements.find(s => ts.isClassDeclaration(s) && s.name?.text === name);
    return extractContractEvidence(node, context).targets[0].members;
  };
  const data = evidence('Data');
  assert.equal(replays, 0);
  assert.equal(data.find(m => m.name === 'value').incompatibilities.length, 0);
  const callable = evidence('Callable');
  assert.equal(replays, 1);
  assert.equal(callable.find(m => m.name === 'transform').incompatibilities[0]?.code, 2416);
  for (const name of ['Parenthesized', 'Asserted', 'Satisfied', 'Indirect', 'Compatible']) {
    const properties = evidence(name);
    if (name === 'Compatible') assert.equal(properties.find(m => m.name === 'transform').incompatibilities.length, 0);
    else assert.equal(properties.find(m => m.name === 'transform').incompatibilities[0]?.code, 2416, name);
  }
  assert.equal(replays, 5);
  const accessor = evidence('Accessor');
  assert.equal(replays, 6);
  assert.equal(accessor.find(m => m.name === 'label').incompatibilities[0]?.code, 2416);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-property-replay-'));
  try {
    await fs.writeFile(path.join(root, 'fixture.ts'), source);
    const report = await checkSolid({ repoRoot: root, scanAll: true });
    assert.deepEqual(report.findings.filter(f => f.ruleId === 'SOLID-L02').map(f => f.symbol),
      ['Callable.transform', 'Parenthesized.transform', 'Asserted.transform', 'Satisfied.transform', 'Indirect.transform', 'Accessor.label']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('L02 attributes suppressed TS2416 to the violated interface across multiple contracts and same-named aliases', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-l02-multi-'));
  try {
    await fs.writeFile(path.join(root, 'good.ts'), 'export interface Port {\n  transform: (x: number) => string;\n}\n');
    await fs.writeFile(path.join(root, 'bad.ts'), 'export interface Port {\n  transform: (x: string) => string;\n}\n');
    await fs.writeFile(path.join(root, 'multi.ts'), `
interface Good {
  transform: (x: number) => string;
}
interface Bad {
  transform: (x: string) => string;
}
const numeric = (value: number) => String(value);
export class GoodOnly implements Good {
  transform = numeric;
}
export class Impl implements Good, Bad {
  // @ts-ignore
  transform = numeric;
}
`);
    await fs.writeFile(path.join(root, 'aliased.ts'), `
import { Port as Good } from './good.ts';
import { Port as Bad } from './bad.ts';
const numeric = (value: number) => String(value);
export class AliasedImpl implements Good, Bad {
  // @ts-ignore
  transform = numeric;
}
`);
    const report = await checkSolid({ repoRoot: root, scanAll: true });
    const l02 = report.findings.filter(f => f.ruleId === 'SOLID-L02');
    assert.deepEqual(l02.map(f => f.symbol).sort(), ['AliasedImpl.transform', 'Impl.transform']);
    const multi = l02.find(f => f.symbol === 'Impl.transform');
    assert.equal(multi.metrics.contractFile, 'multi.ts');
    assert.equal(multi.metrics.contractLine, 6);
    assert.equal(multi.metrics.contractSignature, '(x: string) => string');
    const aliased = l02.find(f => f.symbol === 'AliasedImpl.transform');
    assert.equal(aliased.metrics.contractFile, 'bad.ts');
    assert.equal(aliased.metrics.contractLine, 2);
    assert.equal(aliased.metrics.contractSignature, '(x: string) => string');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('L02 handles incompatible setters on aliased interfaces, quoted/computed names, and block suppressions', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-l02-edge-'));
  try {
    await fs.writeFile(path.join(root, 'good.ts'), 'export interface Port {\n  val: number;\n}\n');
    await fs.writeFile(path.join(root, 'bad.ts'), 'export interface Port {\n  val: 1;\n}\n');
    await fs.writeFile(path.join(root, 'edge.ts'), `
import { Port as Good } from './good.ts';
import { Port as Bad } from './bad.ts';

abstract class Base {
  abstract 'quoted'(x: string): void;
  abstract ['computed'](x: string): void;
  abstract blocked(x: string): void;
}

export class EdgeMethods extends Base {
  /* @ts-expect-error quoted mismatch */
  'quoted'(x: number) { void x; }
  // @ts-expect-error computed mismatch
  ['computed'](x: number) { void x; }
  /* @ts-expect-error block comment suppression */
  blocked(x: number) { void x; }
}

export class SetterOnly implements Good, Bad {
  // @ts-expect-error setter type number breaks Bad (val: 1) while matching Good (val: number)
  set val(_v: number) {}
}
`);
    const report = await checkSolid({ repoRoot: root, scanAll: true });
    const l02 = report.findings.filter(f => f.ruleId === 'SOLID-L02');
    assert.deepEqual(l02.map(f => f.symbol).sort(), [
      'EdgeMethods.blocked',
      'EdgeMethods.computed',
      'EdgeMethods.quoted',
      'SetterOnly.val',
    ]);
    const setter = l02.find(f => f.symbol === 'SetterOnly.val');
    assert.equal(setter.metrics.contractFile, 'bad.ts');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
