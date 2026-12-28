import test from 'node:test';
import assert from 'node:assert/strict';
import { tsJsAdapter } from '../src/adapters/ts-js/index.mjs';
import { mergeConfig } from '../src/core/config.mjs';
import { ispBloatedInterfaceRule, ispFatParameterRule, ispOptionalMethodsRule } from '../src/rules/isp.mjs';

async function analyze(sources) {
  const files = Object.keys(sources);
  return tsJsAdapter.analyze({ files, allRepoFiles: files, sourceMap: new Map(Object.entries(sources)) });
}

const methods = 'open(): void; read(): void; write(): void; close(): void; flush(): void; cancel(): void; validate(): void;';

test('inherited operations and overrides determine interface width, optionality and parameter use', async () => {
  const headIR = await analyze({
    'parent.ts': `export interface Parent { ${methods} drain?(): void; clear?(): void; retry?: () => void; }`,
    'child.ts': `import type { Parent as Source } from './parent.js';
      export interface Child extends Source {}
      export interface Required extends Source { drain(): void; }
      export function consume(input: Child) { input.read(); }`,
  });
  const ctx = { headIR, config: mergeConfig() };
  const child = headIR.byPath.get('child.ts').interfaces[0];
  assert.equal(child.memberCount, 10);
  assert.deepEqual(child.optionalMethods, ['drain', 'clear', 'retry']);
  assert.deepEqual(ispBloatedInterfaceRule.evaluate(ctx).filter(f => f.file === 'child.ts')
    .map(f => [f.symbol, f.metrics.methodCount]), [['Child', 10], ['Required', 10]]);
  assert.deepEqual(ispOptionalMethodsRule.evaluate(ctx).filter(f => f.file === 'child.ts').map(f => f.symbol), ['Child']);
  assert.deepEqual(ispFatParameterRule.evaluate(ctx).map(f => [f.symbol, f.metrics.interfaceMembers]), [['consume(input)', 10]]);
});

test('abstract contract width includes public inherited members and excludes protected, private and static members', async () => {
  const headIR = await analyze({
    'base.ts': `export abstract class Base {
      abstract read(): void; protected abstract internal(): void;
      private hidden() {} #secret() {} static reset() {}
      protected id = 1; private token = 2; #flag = true;
      open() {} write() {} close() {} flush() {} cancel() {} validate() {}
      drain?(): void; clear?(): void;
    }`,
    'public.ts': `import { Base } from './base.js';
       export abstract class Public extends Base { retry?: () => void; }`,
  });
  const ctx = { headIR, config: mergeConfig() };
  const base = headIR.byPath.get('base.ts').interfaces[0];
  assert.equal(base.memberCount, 9);
  assert.deepEqual(base.optionalMethods, ['drain', 'clear']);
  assert.deepEqual(base.properties, []);
  assert.deepEqual(ispBloatedInterfaceRule.evaluate(ctx).map(f => [f.symbol, f.metrics.methodCount]), [['Public', 10]]);
  assert.deepEqual(ispOptionalMethodsRule.evaluate(ctx).map(f => f.symbol), ['Public']);
});
