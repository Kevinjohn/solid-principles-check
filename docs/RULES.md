# SOLID Principles Check — Rule Reference

Every rule in `solid-principles-check` belongs to one of three severity tiers:

- **Law (`error`)** — Objective structural break (e.g., runtime cycle, forbidden layer import, throwing `NotImplemented` override). Safe to gate CI with `--fail-on error`.
- **Rule (`warning`)** — High-precision structural smell (e.g., `instanceof` subtype dispatch, caller capability sniffing, empty no-op interface methods). Opt-in gating via `--fail-on warning`.
- **Signal (`note`)** — Advisory architectural prompt designed to focus human or Layer 2 AI review. **Signals never fail CI.**

Run `npx solid-principles-check explain <RULE-ID>` in your terminal at any time to view any rule offline.

---

## Single Responsibility Principle (S)

### SOLID-S01
**Disjoint Cohesion Clusters** · Tier: `signal`

Detects classes with disconnected method/field clusters (zero shared state or internal calls between clusters).

- **Why it hurts:** Changes for one business actor risk breaking or bloating an unrelated actor inside the same class.
- **Minimal refactor:** Split each disconnected state-and-behavior cluster into its own focused class or module.
- **Anti-dogma exception:** Thin coordinator/facade classes whose explicit role is delegating across collaborators.

```ts
// Before
class OrderManager {
  constructor(private db: Db, private mailer: Mailer) {}
  saveOrder(order: Order) { return this.db.insert(order); }
  sendReceipt(addr: string) { return this.mailer.send(addr); }
}

// After
class OrderRepository { constructor(private db: Db) {} save(order: Order) { return this.db.insert(order); } }
class OrderNotifier { constructor(private mailer: Mailer) {} sendReceipt(addr: string) { return this.mailer.send(addr); } }
```

### SOLID-S02
**Mixed Architectural Concerns** · Tier: `signal`

Detects non-composition files importing across multiple distinct architectural concern buckets (e.g., DB + HTTP + FS + UI).

- **Why it hurts:** Mixing transport, persistence, and domain logic forces heavy mocks for simple unit tests.
- **Minimal refactor:** Separate pure domain rules from transport/persistence boundary modules and wire them in a composition root.
- **Anti-dogma exception:** Composition roots, CLI entrypoints, bootstrap scripts, and E2E harnesses.

### SOLID-S03
**Seam-Size Growth Prompt** · Tier: `signal`

Fires when a touched file crosses the seam-size threshold (~450 code lines) with substantial PR growth.

- **Why it hurts:** Large files accumulate hidden responsibilities over time until safe refactoring becomes expensive.
- **Minimal refactor:** Extract a cohesive sub-responsibility (parser, validator, formatter, repository) along a natural seam.
- **Anti-dogma exception:** Declarative lookup tables, schemas, or generated registries.

### SOLID-S04
**Oversized Complex Function or Method** · Tier: `signal`

Fires when a single function or method exceeds both the code-line (`>= 80`) and cyclomatic complexity (`>= 12`) thresholds.

- **Why it hurts:** Long, deeply branched functions interleave validation, policy decisions, and I/O orchestration.
- **Minimal refactor:** Extract cohesive helper functions for distinct phases (parse, validate, decide, persist).
- **Anti-dogma exception:** Compact table-driven parsers or state machines where splitting hurts clarity.

### SOLID-S05
**High Dependency Fan-Out / God Orchestrator** · Tier: `signal`

Fires when a constructor injects `>= 7` collaborators or a non-composition file imports `>= 15` local runtime modules.

- **Why it hurts:** High fan-out modules change whenever almost any subsystem changes and become brittle integration hubs.
- **Minimal refactor:** Group related collaborators behind a cohesive domain service or split the workflow into pipeline stages.
- **Anti-dogma exception:** Composition roots, DI containers, CLI routers, and barrel files.

### SOLID-S06
**Disjoint Functional Module Cohesion** · Tier: `signal`

Detects modules exporting multiple disjoint groups of functions with no overlapping local calls or dependency clusters.

- **Why it hurts:** Grab-bag `utils.ts` files grow unboundedly and pull unrelated transitive dependencies into callers.
- **Minimal refactor:** Split unrelated exported function groups into topic-focused modules.
- **Anti-dogma exception:** Intentional public SDK entrypoints or thin re-export barrels.

---

## Open/Closed Principle (O)

### SOLID-O01
**Shotgun-Surgery / Growing Branch Dispatch** · Tier: `signal`

Fires when a PR adds branches across multiple related `switch`/`if-else` chains or grows a non-exhaustive chain beyond the threshold.

- **Why it hurts:** Adding a new variant requires editing multiple scattered chains, risking missed cases.
- **Minimal refactor:** Replace repeated variant switches with a handler registry/map or polymorphic strategy.
- **Anti-dogma exception:** A single exhaustive `switch` over a small, closed discriminated union.

### SOLID-O02
**Polymorphic Type-Tag Dispatch in Consumer** · Tier: `rule`

Fires when a consumer branches on `instanceof` across multiple concrete subtypes or inspects `constructor.name`.

- **Why it hurts:** Every new subtype forces edits across consumers instead of extending via polymorphism.
- **Minimal refactor:** Move the variant-specific operation onto the shared interface or base contract.

```ts
// Before
if (shape instanceof Circle) return Math.PI * shape.r ** 2;
if (shape instanceof Rect) return shape.w * shape.h;

// After
interface Shape { area(): number; }
const total = shapes.reduce((sum, s) => sum + s.area(), 0);
```

- **Anti-dogma exception:** Boundary serializers, HTTP error mappers, or AST visitors over a closed grammar.

### SOLID-O03
**Hardcoded Concrete Provider / Driver Branching** · Tier: `signal`

Fires when business logic branches directly on hardcoded vendor/driver literals (e.g., `sqlite`/`pg`/`s3`/`stripe`).

- **Why it hurts:** Business modules must be edited whenever a new provider or storage backend is introduced.
- **Minimal refactor:** Define a narrow port interface and select the concrete adapter once in your composition root or factory.
- **Anti-dogma exception:** Explicit adapter factories, provider registries, and bootstrap wiring files.

---

## Liskov Substitution Principle (L)

### SOLID-L01
**Refused Bequest / Throwing Override** · Tier: `law`

Fires when a subclass or interface implementation throws `NotImplemented` / `UnsupportedOperation` from a contract method.

- **Why it hurts:** Callers expecting the base contract crash at runtime when given this subtype.
- **Minimal refactor:** Split the optional capability into a narrower interface so classes only implement contracts they honor.

```ts
// Before
class ReadOnlyStore implements Store {
  read(id: string) { return this.rows.get(id); }
  write() { throw new Error('Not implemented'); }
}

// After
interface ReadableStore { read(id: string): Row | null; }
interface WritableStore extends ReadableStore { write(row: Row): void; }
```

### SOLID-L02
**Contract Bypass Cast on Override** · Tier: `law`

Fires when an overriding/implementing method uses `@ts-expect-error`, `@ts-ignore`, or unsafe `any` casts to bypass contract compatibility.

- **Why it hurts:** Silences compiler checks for broken parameter or return-type variance.
- **Minimal refactor:** Align the subclass signature with the contract or parameterize the base contract cleanly.

### SOLID-L03
**Ignored Parameter on Override** · Tier: `signal`

Fires when an overriding or implementing contract method ignores declared parameter(s).

- **Why it hurts:** Often signals a subtype forced to fit a contract whose semantics it cannot honor.
- **Minimal refactor:** Honor the parameter, split the contract, or prefix intentionally unused parameters with `_`.

### SOLID-L04
**Caller-Side Capability Sniffing on Contract** · Tier: `rule`

Fires when a caller checks `"member" in dep` or `typeof dep.member === "function"` on a typed behavioral contract.

- **Why it hurts:** Callers must know about inconsistent subtype quirks instead of relying on the contract uniformly.
- **Minimal refactor:** Extract an explicit capability interface (e.g., `BatchableStore`) or define safe default behavior on the contract.

### SOLID-L05
**Silent No-Op Subclass Override** · Tier: `signal`

Fires when a concrete subclass overrides a base class method with an empty no-op body.

- **Why it hurts:** Silently weakens inherited postconditions (such as audit logging or validation).
- **Minimal refactor:** Favor composition over inheritance, or inject an explicit Null Object collaborator.
- **Anti-dogma exception:** Explicit Null Object / Noop / Fake implementations.

---

## Interface Segregation Principle (I)

### SOLID-I01
**No-Op Interface Implementation** · Tier: `rule`

Fires when a class implements an interface using empty no-op method bodies.

- **Why it hurts:** Proves the interface is forcing implementers to carry capabilities they do not support.
- **Minimal refactor:** Segregate the fat interface into focused role interfaces.
- **Anti-dogma exception:** Explicit Null Object / Noop / Fake test doubles.

### SOLID-I02
**Fat Parameter / Context Coupling** · Tier: `signal`

Fires when a function or constructor accepts a wide behavioral interface/context while reading very few members.

- **Why it hurts:** Couples the unit to unrelated members and forces bloated mocks in tests.
- **Minimal refactor:** Narrow the parameter type to only the required members (e.g., `Pick<Context, "clock" | "logger">`).
- **Anti-dogma exception:** Framework-mandated handler signatures (e.g., HTTP middleware `ctx`).

### SOLID-I03
**Bloated Interface Growth** · Tier: `signal`

Fires when an exported behavioral interface or abstract class exceeds the method-count threshold (`>= 8` methods). When repository callers access disjoint method subsets, `solid-principles-check` computes concrete **caller-usage role splits**.

- **Why it hurts:** Wide interfaces force unrelated implementers and callers to recompile/adapt together.
- **Minimal refactor:** Split along actual caller usage clusters (e.g., `AccountReader` vs `AccountAdmin`).

### SOLID-I04
**Optional-Method Behavioral Interface** · Tier: `signal`

Fires when a behavioral interface marks many methods optional (`method?(): void`).

- **Why it hurts:** Signals an unsegregated bag of opt-in capabilities where callers must defensively guard every call.
- **Minimal refactor:** Split optional capability groups into focused role interfaces and compose via intersections where needed.

### SOLID-I05
**Boolean Flag / Wide Positional Parameter List** · Tier: `signal`

Fires when an exported function accepts `>= 2` boolean control flags or `>= 6` positional parameters.

- **Why it hurts:** Boolean flag combinations hide multiple distinct modes behind unreadable call sites (`sync(id, true, false)`).
- **Minimal refactor:** Split distinct modes into named functions or introduce a typed options object.

---

## Dependency Inversion Principle (D)

### SOLID-D01
**Circular Dependency** · Tier: `law`

Fires when a PR introduces a new runtime dependency edge participating in a cycle (type-only imports are excluded).

- **Why it hurts:** Causes fragile module initialization order, undefined imports, and tightly coupled subsystems.
- **Minimal refactor:** Extract shared contracts/types into a lower-level module or invert one edge via dependency injection.

### SOLID-D02
**Configured Layer Boundary Violation** · Tier: `law`

Fires when a module imports from a layer disallowed by `layers` in `solid.config.json`.

- **Why it hurts:** Erodes intentional architectural boundaries (e.g., domain importing infrastructure adapters).
- **Minimal refactor:** Depend on an abstraction in an allowed layer and wire concrete implementations in the composition root.

### SOLID-D03
**Concrete Volatility Instantiation** · Tier: `signal`

Fires when business logic directly instantiates volatile I/O or external clients (`new PrismaClient()`, `new S3Client()`, `new Redis()`, etc.).

- **Why it hurts:** Prevents deterministic unit testing and locks domain logic to a single infrastructure implementation.
- **Minimal refactor:** Inject a narrow port or client via constructor/function parameters; instantiate in the composition root.

### SOLID-D04
**Stable-Dependencies Drift** · Tier: `signal`

Fires when a high-fan-in stable module newly depends on an unstable leaf module.

- **Why it hurts:** Changes in volatile leaf code ripple outward to every dependent of the stable module.
- **Minimal refactor:** Invert the dependency via a callback/interface owned by the stable module.

### SOLID-D05
**Direct Ambient / Infrastructure Coupling in Domain Logic** · Tier: `signal`

Fires when domain or service code directly reads `process.env` or invokes concrete I/O/framework singletons instead of injecting configuration or ports.

- **Why it hurts:** Creates hidden global state that makes unit testing order-dependent and tightly couples domain logic to runtime infrastructure.
- **Minimal refactor:** Parse `process.env` once in a config loader at startup and inject plain config values or port abstractions.

### SOLID-D06
**Hidden Module-Level Mutable Singleton State** · Tier: `signal`

Fires when a module mutates top-level mutable state (`let ...` / module-scoped `Map`/`Set` mutations) inside exported functions.

- **Why it hurts:** Implicit global state leaks across concurrent requests and tests.
- **Minimal refactor:** Encapsulate state inside an instantiated class/factory or accept an explicit store dependency.
