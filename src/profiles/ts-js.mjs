export const exampleLanguage = 'ts';
export const missingFileDiagnostic = 6053;
export const dependencyDirectory = 'node_modules';

export const ignorePatterns = Object.freeze([
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/out/**',
  '**/coverage/**',
  '**/.git/**',
  '.solid-review/**',
  '**/*.d.ts',
  '**/*.d.mts',
  '**/*.d.cts',
  '**/*.min.js',
  '**/*.min.mjs',
  '**/*.bundle.js',
  '**/package-lock.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
]);

export const diagnosticLabel = code => 'TypeScript diagnostic TS' + code;

export const overrideDescription = 'Reports an override signature mismatch confirmed by the TypeScript compiler when a suppression is removed.';

export const overrideReason = 'Removing a suppression on an override exposes a TypeScript signature incompatibility.';

export const ruleExamples = Object.freeze({
  'SOLID-S04': {
    badExample: `// With functionMaxLines 3 and functionMaxComplexity 3
export function clamp(value: number) {
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}`,
    goodExample: `export function clamp(value: number) {
  return Math.min(100, Math.max(0, value));
}`,
    exceptions: 'The first example meets the illustrative thresholds. The defaults are 80 lines and complexity 12. Neither measurement establishes a cohesion or performance problem.',
  },
  'SOLID-L01': {
    badExample: `interface Store { write(value: string): void; }
class ReadOnlyStore implements Store {
  write(value: string) { throw new Error('Not implemented'); }
}`,
    goodExample: `interface Reader { read(): string; }
interface Writer { write(value: string): void; }
class ReadOnlyStore implements Reader { read() { return ''; } }`,
    exceptions: 'An optional operation or an unresolved contract does not establish this law.',
  },
  'SOLID-L02': {
    badExample: `class Base { read(): string { return ''; } }
class Derived extends Base {
  // @ts-expect-error incompatible return type
  read(): number { return 1; }
}`,
    goodExample: `class Base { read(): string { return ''; } }
class Derived extends Base { read(): string { return 'value'; } }`,
    exceptions: 'A suppression alone is insufficient. The compiler must confirm the override signature diagnostic.',
  },
  'SOLID-D01': {
    badExample: `// a.ts
import { b } from './b.js';
export function a(): unknown { return b; }
// b.ts
import { a } from './a.js';
export function b(): unknown { return a; }`,
    goodExample: `// a.ts and b.ts both import a shared contract from types.ts`,
    exceptions: 'A cycle alone does not establish a runtime failure. Type-only imports and deferred loads do not form an eager cycle. The checker includes directly awaited top-level literal imports, directly invoked synchronous function expressions and static field loads. Instance fields require a visible, direct same-file construction during initialization. An immediate call can skip a default load when a known argument supplies that parameter. The checker does not simulate control flow, spread arguments, async or generator bodies, callbacks, indirect construction or calls through .call and .apply.',
  },
  'SOLID-D02': {
    badExample: `// The configured domain layer disallows infrastructure imports.
// src/domain/order.ts
import { save } from '../infra/store.js';
export const persist = save;`,
    goodExample: `// src/domain/order.ts
import type { Store } from './store-contract.js';`,
    exceptions: 'Type-only edges are checked when the layer declares disallowTypes. The checker does not infer layers.',
  },
});
