import test from 'node:test';
import assert from 'node:assert/strict';
import { tsJsAdapter } from '../src/adapters/ts-js/index.mjs';
import { mergeConfig } from '../src/core/config.mjs';
import { computeCallerRoleClusters, ispBloatedInterfaceRule, ispOptionalMethodsRule } from '../src/rules/isp.mjs';

test('I03 and I04 resolve each typed import site once while retaining caller roles', async () => {
  const members = 'read(): void; list(): void; write(): void; close(): void; reset(): void; open(): void; sync(): void; flush?(): void; wait?(): void; ping?(): void;';
  const sources = new Map();
  const interfaceCount = 12;
  for (let index = 0; index < interfaceCount; index += 1) {
    sources.set(`src/contract-${index}.ts`, `export interface Port { ${members} }`);
    sources.set(`src/caller-${index}.ts`, [
      `import type { Port as Input } from './contract-${index}.js';`,
      'export function read(input: Input) { input.read(); input.list(); }',
      ...(index === 0 ? [
        'export function readAgain(input: Input) { input.read(); }',
        'export function write(input: Input) { input.write(); input.close(); }',
      ] : []),
    ].join('\n'));
  }
  sources.set('tests/ignored.ts', "import type { Port } from '../src/contract-0.js'; export function ignored(input: Port) { input.read(); input.write(); }");
  const files = [...sources.keys()];
  const adapted = await tsJsAdapter.analyze({ files, allRepoFiles: files, sourceMap: sources });
  const expectedRoles = {
    totalCallSites: 3,
    roles: [
      { methods: ['list', 'read'], callerCount: 2 },
      { methods: ['close', 'write'], callerCount: 1 },
    ],
  };
  const path = 'src/contract-0.ts';
  assert.deepEqual(computeCallerRoleClusters(path, adapted.byPath.get(path).interfaces[0], adapted), expectedRoles);

  for (const rule of [ispBloatedInterfaceRule, ispOptionalMethodsRule]) {
    let pathLookups = 0;
    const headIR = {
      files: adapted.files,
      byPath: {
        get(file) {
          pathLookups += 1;
          return adapted.byPath.get(file);
        },
      },
    };
    const findings = rule.evaluate({ headIR, config: mergeConfig() });
    assert.equal(findings.length, interfaceCount);
    assert.equal(pathLookups, interfaceCount + 2);
    assert.deepEqual(findings.find((finding) => finding.file === path).metrics.callerRoles, expectedRoles.roles);
    assert.ok(findings.filter((finding) => finding.file !== path).every(({ metrics }) => metrics.callerRoles === undefined));
  }
});
