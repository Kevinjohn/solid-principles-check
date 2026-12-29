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
  const accessor = evidence('Accessor');
  assert.equal(replays, 2);
  assert.equal(accessor.find(m => m.name === 'label').incompatibilities[0]?.code, 2416);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-property-replay-'));
  try {
    await fs.writeFile(path.join(root, 'fixture.ts'), source);
    const report = await checkSolid({ repoRoot: root, scanAll: true });
    assert.deepEqual(report.findings.filter(f => f.ruleId === 'SOLID-L02').map(f => f.symbol),
      ['Callable.transform', 'Accessor.label']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
