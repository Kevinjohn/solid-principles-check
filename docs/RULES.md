<!-- Generated from src/core/explain.mjs via `pnpm run docs:rules`. Do not edit by hand. -->
# SOLID Principles Check: Rule Reference

The checker reports five mechanical checks. Laws are eligible for `--fail-on error`. The S04 signal is advisory and never sets the failure threshold. Review the evidence and coverage before requiring a check.

Run `solid-principles-check explain <RULE-ID>` to view a rule offline. The sketches illustrate possible shapes and may omit the context required for a finding. Architectural judgments belong in the [portable review skill](../skills/solid-pr-review/SKILL.md). See the [migration table](SPEC.md#rule-and-configuration-migration) for retired IDs and configuration changes.

## Single Responsibility Principle (S)

### SOLID-S04
**Oversized Complex Function or Method** · Tier: `signal` · Severity: `note`

Reports a function or method meeting both configured code-line and cyclomatic-complexity thresholds.

- **What the checker observes:** The checker measures code lines and cyclomatic complexity. A signal requires both configured thresholds.
- **Review question:** Trace the branches and consider whether a separate behavior would be easier to understand and test.
- **Limits:** The first example meets the illustrative thresholds. The defaults are 80 lines and complexity 12. Neither measurement establishes a cohesion or performance problem.

```ts
// Illustration A
// With functionMaxLines 3 and functionMaxComplexity 3
export function clamp(value: number) {
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}

// Illustration B
export function clamp(value: number) {
  return Math.min(100, Math.max(0, value));
}
```

## Liskov Substitution Principle (L)

### SOLID-L01
**Unconditional Refusal of a Required Operation** · Tier: `law` · Severity: `error`

Reports an unconditional refusal of a required operation on a resolved contract.

- **What the checker observes:** A resolved required contract operation throws an unsupported-operation error in its implementation.
- **Review question:** Check the contract and caller expectations. Implement the operation or change the contract if the capability is genuinely optional.
- **Limits:** An optional operation or an unresolved contract does not establish this law.

```ts
// Illustration A
interface Store { write(value: string): void; }
class ReadOnlyStore implements Store {
  write(value: string) { throw new Error('Not implemented'); }
}

// Illustration B
interface Reader { read(): string; }
interface Writer { write(value: string): void; }
class ReadOnlyStore implements Reader { read() { return ''; } }
```

### SOLID-L02
**Suppressed Override Signature Mismatch** · Tier: `law` · Severity: `error`

Reports an override signature mismatch confirmed by the TypeScript compiler when a suppression is removed.

- **What the checker observes:** Removing a suppression on an override exposes a TypeScript signature incompatibility.
- **Review question:** Align the override with its declared contract or revise the contract to express the intended types.
- **Limits:** A suppression alone is insufficient. The compiler must confirm the override signature diagnostic.

```ts
// Illustration A
class Base { read(): string { return ''; } }
class Derived extends Base {
  // @ts-expect-error incompatible return type
  read(): number { return 1; }
}

// Illustration B
class Base { read(): string { return ''; } }
class Derived extends Base { read(): string { return 'value'; } }
```

## Dependency Inversion Principle (D)

### SOLID-D01
**Circular Dependency** · Tier: `law` · Severity: `error`

Reports a cycle in eager runtime module dependencies.

- **What the checker observes:** The runtime dependency graph contains a directed cycle of eager module loads.
- **Review question:** Inspect initialization order and the actual dependency direction. Move a shared contract or invert an edge when the cycle creates a constraint.
- **Limits:** A cycle alone does not establish a runtime failure. Type-only imports and deferred loads do not form an eager cycle. The checker includes directly awaited top-level literal imports, directly invoked synchronous function expressions and static field loads. Instance fields require a visible, direct same-file construction during initialization. An immediate call can skip a default load when a known argument supplies that parameter. The checker does not simulate control flow, spread arguments, async or generator bodies, callbacks, indirect construction or calls through .call and .apply.

```ts
// Illustration A
// a.ts
import { b } from './b.js';
export function a(): unknown { return b; }
// b.ts
import { a } from './a.js';
export function b(): unknown { return a; }

// Illustration B
// a.ts and b.ts both import a shared contract from types.ts
```

### SOLID-D02
**Configured Layer Boundary Violation** · Tier: `law` · Severity: `error`

Reports an import that violates a layer boundary explicitly configured by the consumer.

- **What the checker observes:** A resolved import crosses a boundary disallowed by an explicit consumer layer configuration.
- **Review question:** Review the import and the configured policy. Change the dependency or policy to reflect the intended boundary.
- **Limits:** Type-only edges are checked when the layer declares disallowTypes. The checker does not infer layers.

```ts
// Illustration A
// The configured domain layer disallows infrastructure imports.
// src/domain/order.ts
import { save } from '../infra/store.js';
export const persist = save;

// Illustration B
// src/domain/order.ts
import type { Store } from './store-contract.js';
```
