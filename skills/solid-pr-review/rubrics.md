# Pragmatic SOLID Review Rubrics

Use these rubrics during Step 2 of `solid-pr-review`. Each principle defines **what genuinely hurts** versus **dogmatic false positives to reject**.

---

## S — Single Responsibility Principle

> *"A module or class should have one primary reason to change (one actor or cohesive concern)."*

- **Flag when:**
  - A PR bolts an unrelated concern onto an existing class/module (e.g., adding email formatting, HTTP retries, or billing math inside an authentication service).
  - Disjoint clusters of methods (`SOLID-S01`) operate on separate state/dependencies and serve different callers.
  - A non-composition-root file mixes persistence, transport, filesystem, and domain rules (`SOLID-S02`).
- **Do NOT flag when:**
  - A file is simply long but cohesive (e.g., a single parser, a single state machine, a data table, or a well-structured test suite).
  - Splitting would create tiny pass-through forwarding files with no real seam.
  - The file is a composition root (`main`, `server`, `container`, `cli`, `index`).

---

## O — Open/Closed Principle

> *"Real variation axes should be extensible without repeatedly editing existing dispatch logic."*

- **Flag when:**
  - A PR edits `switch`/`if-else` blocks across multiple files to add one new provider/channel/format (shotgun surgery — `SOLID-O01`).
  - A consumer branches on `instanceof` or `constructor.name` across concrete subtypes (`SOLID-O02`) instead of calling a shared contract method.
- **Do NOT flag when:**
  - A `switch` handles a **closed, finite discriminated union** in one localized place (e.g., AST node kinds, HTTP status classes, reducer actions) — exhaustive `switch` is *better* than polymorphism there.
  - There is only 1–2 variants today with no evidence of a third coming (YAGNI).
  - `instanceof` is used inside an error boundary (`catch`) or a TypeScript type guard (`x is Foo`).

---

## L — Liskov Substitution Principle

> *"Any subtype or implementation must be safely substitutable wherever its base type or interface is expected."*

- **Flag when:**
  - A subtype throws `NotImplemented` / `Unsupported` for an inherited method (`SOLID-L01`).
  - An override silences type incompatibilities with `@ts-expect-error`, `@ts-ignore`, or `as any` (`SOLID-L02`).
  - A subtype silently strengthens preconditions (rejects inputs the base accepts), weakens postconditions (returns `null`/partial state callers don't expect), ignores filter/scope parameters (`SOLID-L03`), or breaks a documented invariant.
- **Do NOT flag when:**
  - An abstract base class declares placeholder hooks meant to be overridden.
  - Test doubles/fakes intentionally stub irrelevant methods in unit tests.

---

## I — Interface Segregation Principle

> *"Callers should not be forced to depend on methods or fields they do not use."*

- **Flag when:**
  - A concrete class implements an interface with empty no-op methods just to satisfy the compiler (`SOLID-I01`).
  - A pure domain helper takes a massive framework context or service object (`HttpContext`, `AppContainer`, 10+ member interface) while only reading 1–2 fields (`SOLID-I02`), forcing callers and tests to mock the world.
  - A behavioral interface accumulates unrelated roles (e.g., read + write + admin + metrics in one contract — `SOLID-I03`).
- **Do NOT flag when:**
  - The type is a pure data DTO, config/options bag (`*Options`, `*Config`, `*Props`), or framework-mandated handler signature.
  - The class is an intentional Null Object / Noop adapter (`NoopLogger`, `NullCache`).
  - The function legitimately forwards the parameter to collaborators.

---

## D — Dependency Inversion Principle

> *"High-level policy should not depend directly on volatile low-level infrastructure."*

- **Flag when:**
  - The PR introduces a new runtime circular dependency (`SOLID-D01`).
  - A module violates configured layer boundaries (`SOLID-D02`).
  - Domain/business logic directly instantiates volatile I/O clients (`new PgClient()`, `new Axios()`, `new S3Client()`) instead of accepting a narrow dependency (`SOLID-D03`), making unit tests require live infrastructure.
  - A stable, heavily-imported core module starts importing a volatile leaf module (`SOLID-D04`).
- **Do NOT flag when:**
  - Instantiating pure value objects (`Date`, `Map`, `URL`, `Error`, domain value objects/DTOs).
  - Wiring concrete implementations inside a composition root, factory, builder, or CLI entrypoint.
  - Depending on a stable, pure utility library (e.g. `path`, `zod`, date math) — DIP targets *volatile* details, not every concrete symbol.
