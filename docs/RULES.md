<!-- Generated from src/core/explain.mjs via `pnpm run docs:rules`. Do not edit by hand. -->
# SOLID Principles Check: Rule Reference

Every rule in `solid-principles-check` belongs to one of three severity tiers:

- **Law (`error`):** A mechanical finding eligible for `--fail-on error`, such as a runtime dependency cycle or forbidden layer import. Validate these decisions on your own history before requiring the check.
- **Rule (`warning`):** A warning about a pattern such as subtype dispatch or an empty interface implementation. Review local exceptions before opting into `--fail-on warning`.
- **Signal (`note`):** An advisory question for the reviewer. Signals never set the mechanical failure threshold.

Run `solid-principles-check explain <RULE-ID>` in your terminal at any time to view any rule offline.
Executable project examples for all 25 rules are covered in `tests/project_examples.test.mjs`; each asserts its exact finding identity and matched controls.

---

## Single Responsibility Principle (S)

### SOLID-S01
**Disjoint Cohesion Clusters** · Tier: `signal` · Severity: `note`

Class or module has disjoint method/state clusters that may indicate multiple responsibilities.

- **Why it hurts:** When a class contains methods that touch completely disjoint sets of fields, changes for one actor risk breaking or bloating an unrelated actor.
- **Minimal refactor:** Split each disconnected state-and-behavior cluster into its own focused class or module.
- **Anti-dogma exceptions:** Small facade/coordinator classes whose explicit job is delegating across collaborators, or pure data-holder DTOs. This abbreviated sketch is illustrative and does not meet the detector’s evidence threshold by itself.

```ts
// Before (problematic)
class OrderManager {
  db; mailer;
  saveOrder(o) { return this.db.insert(o); }
  sendReceipt(addr) { return this.mailer.send(addr); }
}

// After (clean)
class OrderRepository { constructor(db) { this.db = db; } save(o) { return this.db.insert(o); } }
class OrderNotifier { constructor(mailer) { this.mailer = mailer; } sendReceipt(addr) { return this.mailer.send(addr); } }
```

### SOLID-S02
**Mixed Architectural Concerns** · Tier: `signal` · Severity: `note`

File imports across multiple distinct architectural concern buckets (e.g. DB, HTTP, FS, UI).

- **Why it hurts:** A single file importing across DB, HTTP, FS, and UI concerns mixes transport, persistence, and domain rules, making unit tests require heavy mocks.
- **Minimal refactor:** Keep domain logic pure and move I/O adapters (HTTP handlers, DB queries, file readers) to separate boundary files.
- **Anti-dogma exceptions:** Composition roots, CLI entrypoints, bootstrap files, and end-to-end test harnesses. The sketch shows concern categories, while a detector fixture must provide live imports and references.

```ts
// Before (problematic)
import fs from 'node:fs';
import express from 'express';
import pg from 'pg';
// route handler doing SQL + disk writes + domain pricing

// After (clean)
// pricing.ts (pure domain), orderRepo.ts (pg), orderRoutes.ts (express)
// wired together in src/index.ts
```

### SOLID-S03
**Seam-Size Growth Prompt** · Tier: `signal` · Severity: `note`

Touched file crossed the seam-size prompt threshold with substantial PR growth.

- **Why it hurts:** A rapidly growing file crossing 500 code lines is often accumulating multiple responsibilities before anyone notices.
- **Minimal refactor:** Review whether a cohesive sub-responsibility (parser, validator, formatter, repository) can be extracted along a natural seam.
- **Anti-dogma exceptions:** Declarative tables, generated schemas, or lookup catalogs where length does not reflect mixed behavioral actors. This is a threshold sketch, not a standalone detector fixture. Detection requires a qualifying change in a Git history.

```ts
// Before (problematic)
// 600-line service.ts that grew +120 lines in one PR with validation, persistence, and email templates

// After (clean)
// Extract emailTemplates.ts and orderValidator.ts while keeping service.ts focused on orchestration
```

### SOLID-S04
**Oversized Complex Function or Method** · Tier: `signal` · Severity: `note`

Function or method exceeds both code-line and cyclomatic complexity thresholds, suggesting tangled responsibilities.

- **Why it hurts:** Functions that are both long (>=80 code lines) and deeply branched (cyclomatic complexity >=12) interleave validation, orchestration, and edge-case handling.
- **Minimal refactor:** Extract cohesive helper functions for distinct phases (parse, validate, transform, persist) so each piece has one clear reason to change.
- **Anti-dogma exceptions:** Compact table-driven parsers or state machines where splitting destroys readability. The abbreviated sketch does not satisfy the size and complexity thresholds, so it cannot demonstrate a detector result.

```ts
// Before (problematic)
export function syncAccount(input) {
  // 110 lines: validate payload, normalize fields, branch on 8 plan states, write DB, emit webhooks
}

// After (clean)
export function syncAccount(input) {
  const normalized = normalizeAccountInput(input);
  const transition = resolvePlanTransition(normalized);
  return persistAndNotify(transition);
}
```

### SOLID-S05
**High Dependency Fan-Out / God Orchestrator** · Tier: `signal` · Severity: `note`

Class constructor injects too many collaborators or non-composition module imports too many local modules.

- **Why it hurts:** A class constructor with >=7 injected collaborators or a non-composition file with >=15 local runtime imports is usually acting as a God orchestrator.
- **Minimal refactor:** Group related collaborators behind a cohesive domain service or split the workflow into smaller pipeline stages.
- **Anti-dogma exceptions:** Explicit composition roots, DI containers, CLI routers, and barrel index files. The abbreviated constructor demonstrates the idea but is not a detector-threshold fixture.

```ts
// Before (problematic)
class CheckoutService {
  constructor(cart, tax, promo, shipping, billing, fraud, audit, mailer) {}
}

// After (clean)
class CheckoutService {
  constructor(pricingEngine, paymentGateway, orderFulfillment) {}
}
```

### SOLID-S06
**Disjoint Functional Module Cohesion** · Tier: `signal` · Severity: `note`

Module exports multiple disjoint groups of functions with non-overlapping dependencies or call graphs.

- **Why it hurts:** A functional module exporting unrelated clusters of functions with zero shared local calls or imports acts as a grab-bag "utils" dumping ground.
- **Minimal refactor:** Split unrelated exported function clusters into topic-focused modules (e.g., dateFormatting.ts vs cryptoTokens.ts).
- **Anti-dogma exceptions:** Intentional public SDK entrypoints or thin re-export barrels. These abbreviated functions are illustrative only and do not meet the detector threshold.

```ts
// Before (problematic)
// helpers.ts
export function formatInvoiceDate(d) { ... }
export function verifyWebhookHmac(sig) { ... }

// After (clean)
// invoiceDates.ts + webhookSecurity.ts
```

## Open/Closed Principle (O)

### SOLID-O01
**Shotgun-Surgery / Growing Branch Dispatch** · Tier: `signal` · Severity: `note`

PR adds branches across multiple related switch/if-else chains or grows a non-exhaustive chain beyond the branch threshold.

- **Why it hurts:** Adding a new variant by editing multiple switch/if-else chains across files (shotgun surgery) causes missed cases and regression bugs.
- **Minimal refactor:** Replace repeated variant dispatch with a handler registry/map or polymorphic strategy keyed by variant.
- **Anti-dogma exceptions:** A single exhaustive switch over a small, closed discriminated union (where TypeScript never-checks every case).

```ts
// Before (problematic)
// Repeated in billing.ts, notifications.ts, and exports.ts:
switch (channel) { case 'email': ... case 'sms': ... case 'push': ... }

// After (clean)
const channelHandlers = { email: emailChannel, sms: smsChannel, push: pushChannel };
channelHandlers[channel].deliver(payload);
```

### SOLID-O02
**Polymorphic Type-Tag Dispatch in Consumer** · Tier: `rule` · Severity: `warning`

Consumer branches on instanceof across multiple concrete subtypes or constructor.name instead of polymorphic behavior.

- **Why it hurts:** Consumers branching on instanceof across multiple subtypes or constructor.name break whenever a new subtype is added.
- **Minimal refactor:** Move the variant-specific operation onto the shared interface/base contract so callers invoke it polymorphically.
- **Anti-dogma exceptions:** Boundary serializers, error-to-HTTP mappers, or AST node visitors traversing a closed language grammar.

```ts
// Before (problematic)
if (shape instanceof Circle) return Math.PI * shape.r ** 2;
else if (shape instanceof Rect) return shape.w * shape.h;

// After (clean)
interface Shape { area(): number; }
function totalArea(shapes: Shape[]) { return shapes.reduce((s, x) => s + x.area(), 0); }
```

### SOLID-O03
**Hardcoded Concrete Provider / Driver Branching** · Tier: `signal` · Severity: `note`

Business logic branches directly on hardcoded infrastructure/provider names (e.g. sqlite/pg/s3/stripe) instead of using an abstraction.

- **Why it hurts:** Domain logic branching on concrete vendor names ("stripe", "s3", "postgres", "sqlite") forces business files to change whenever a provider is added.
- **Minimal refactor:** Define a narrow port (e.g., StoragePort) and select the concrete adapter once in your composition root or factory.
- **Anti-dogma exceptions:** Explicit adapter factories, provider registries, and bootstrap wiring files.

```ts
// Before (problematic)
if (driver === 's3') await uploadS3(file);
else if (driver === 'gcs') await uploadGcs(file);
else await writeLocal(file);

// After (clean)
await this.storagePort.put(file.key, file.bytes); // concrete adapter chosen in composition root
```

## Liskov Substitution Principle (L)

### SOLID-L01
**Refused Bequest / Throwing Override** · Tier: `law` · Severity: `error`

Subclass or implementation throws NotImplemented/Unsupported for an inherited contract method.

- **Why it hurts:** Throwing NotImplementedError/UnsupportedOperationError from an overridden contract method breaks callers that rely on the base contract.
- **Minimal refactor:** Split the optional capability into a separate narrower interface so implementations only implement contracts they truly support.
- **Anti-dogma exceptions:** Unimplemented test stubs in test directories (already skipped by default).

```ts
// Before (problematic)
class ReadOnlyStore implements Store {
  read(id) { return this.rows.get(id); }
  write() { throw new Error('Not implemented'); }
}

// After (clean)
interface ReadableStore { read(id: string): Row | null; }
interface WritableStore extends ReadableStore { write(row: Row): void; }
```

### SOLID-L02
**Contract Bypass Cast on Override** · Tier: `law` · Severity: `error`

Overriding or implementing method uses @ts-expect-error, @ts-ignore, or unsafe any casts to bypass contract compatibility.

- **Why it hurts:** Suppressing type errors (@ts-expect-error, @ts-ignore, or `as any`) inside an override hides incompatible parameter or return types from callers.
- **Minimal refactor:** Align the subclass signature with the base contract or redesign the base type to express the real variance.
- **Anti-dogma exceptions:** Documented workaround for broken third-party .d.ts typings (record with a solid-ignore departure + reason).

```ts
// Before (problematic)
class StrictCache extends BaseCache {
  // @ts-expect-error incompatible return type
  get(key: string): number { return 42; }
}

// After (clean)
class StrictCache extends BaseCache<number> {
  get(key: string): number { return 42; }
}
```

### SOLID-L03
**Ignored Parameter on Override** · Tier: `signal` · Severity: `note`

Overriding or implementing contract method ignores declared parameter(s).

- **Why it hurts:** Ignoring parameters declared by an inherited contract often signals a forced fit where the subtype cannot honor the contract semantics.
- **Minimal refactor:** Check whether the parameter belongs on the contract; if unused intentionally by a no-op/fallback, prefix with `_` or split the contract.
- **Anti-dogma exceptions:** Standard callback signatures or explicit `_unused` parameters.

```ts
// Before (problematic)
class MemoryLimiter implements RateLimiter {
  check(key: string, cost: number) { return this.hits.get(key) < 10; } // silently ignores cost
}

// After (clean)
class MemoryLimiter implements RateLimiter {
  check(key: string, cost: number) { return (this.hits.get(key) ?? 0) + cost <= 10; }
}
```

### SOLID-L04
**Caller-Side Capability Sniffing on Contract** · Tier: `rule` · Severity: `warning`

Caller checks a typed capability. A warning requires local implementations that differ on a required operation.

- **Why it hurts:** A caller branches on a required capability that one local implementation declares and another lacks. A guard alone is advisory.
- **Minimal refactor:** Make the capability optional when absence is expected, or implement it consistently before removing the guard.
- **Anti-dogma exceptions:** Declared optional capabilities and validation of untrusted data.

```ts
// Before (problematic)
interface Store { save(): void; flushBatch(): void; }
class Buffered implements Store { save() {} flushBatch() { this.save(); } }
// @ts-expect-error The legacy adapter lacks a required operation.
class Legacy implements Store { save() {} }
function flush(store: Store) {
  if (typeof store.flushBatch === 'function') store.flushBatch();
  else store.save();
}

// After (clean)
interface Store { save(): void; flushBatch?(): void; }
function flush(store: Store) {
  if (typeof store.flushBatch === 'function') store.flushBatch();
  else store.save();
}
```

### SOLID-L05
**Silent No-Op Subclass Override** · Tier: `signal` · Severity: `note`

Concrete subclass overrides a base class method with an empty no-op body, weakening inherited behavior.

- **Why it hurts:** Overriding a base class method with an empty no-op body silently drops inherited behavior and surprises callers expecting the base postcondition.
- **Minimal refactor:** Prefer composition over inheritance, or make the hook explicitly optional on a narrow interface instead of overriding with a blank body.
- **Anti-dogma exceptions:** Explicit Null Object implementations (e.g., NoopLogger, NullMetrics, FakeNotifier).

```ts
// Before (problematic)
class PreviewExporter extends BaseExporter {
  writeAuditLog() {} // silently skips required audit trail
}

// After (clean)
class Exporter { constructor(private audit: AuditSink) {} } // inject NoopAuditSink explicitly
```

## Interface Segregation Principle (I)

### SOLID-I01
**No-Op Interface Implementation** · Tier: `rule` · Severity: `warning`

Class implements an interface with empty no-op contract method bodies, suggesting an over-wide contract.

- **Why it hurts:** A required interface method with an empty body can indicate that an implementation has no meaningful capability for part of its contract. Review the intended contract and use a matched implementation control before concluding the interface is too wide.
- **Minimal refactor:** Split the fat interface into smaller role interfaces so each class implements only the roles it supports.
- **Anti-dogma exceptions:** Explicit Null Object / Noop / Fake test doubles. Empty bodies show no-op behavior, but syntax alone cannot establish that the interface is too wide. A detector example should pair the intended finding with a matched non-empty implementation control.

```ts
// Before (problematic)
class WebhookOnlyChannel implements NotificationChannel {
  sendEmail() {}
  sendSms() {}
  sendWebhook(p) { return post(p); }
}

// After (clean)
interface WebhookSender { sendWebhook(p: Payload): Promise<void>; }
class WebhookOnlyChannel implements WebhookSender {
  sendWebhook(p) { return post(p); }
}
```

### SOLID-I02
**Fat Parameter / Context Coupling** · Tier: `signal` · Severity: `note`

Function or constructor depends on a wide behavioral object/interface while reading very few members.

- **Why it hurts:** Accepting a wide service/interface/context object while using only 1-2 members couples the function to unrelated changes and bloats test setup.
- **Minimal refactor:** Narrow the parameter type to only the members used (e.g., `Pick<AppContext, "logger" | "clock">` or a focused port).
- **Anti-dogma exceptions:** Framework middleware signatures (e.g., Express/Adonis HttpContext) where the signature is fixed by the framework.

```ts
// Before (problematic)
function formatGreeting(ctx: AppContext) { return `Hi ${ctx.currentUser.name}`; }

// After (clean)
function formatGreeting(user: { name: string }) { return `Hi ${user.name}`; }
```

### SOLID-I03
**Bloated Interface Growth** · Tier: `signal` · Severity: `note`

Exported behavioral interface or abstract class exceeds the method-count threshold.

- **Why it hurts:** Exported interfaces with >= 10 methods force every implementer and mock to absorb unrelated capabilities.
- **Minimal refactor:** Split along the caller-usage roles reported by solid-principles-check (e.g., separate ReadPort, WritePort, and AdminPort).
- **Anti-dogma exceptions:** Standard protocol adapters that faithfully mirror an external specification.

```ts
// Before (problematic)
export interface AccountPort {
  findById(); list(); create(); update(); delete();
  suspend(); restore(); impersonate(); auditLog(); exportCsv();
}

// After (clean)
export interface AccountReader { findById(); list(); }
export interface AccountWriter { create(); update(); delete(); }
export interface AccountAdmin { suspend(); restore(); impersonate(); auditLog(); exportCsv(); }
export type AccountPort = AccountReader & AccountWriter & AccountAdmin;
```

### SOLID-I04
**Optional-Method Behavioral Interface** · Tier: `signal` · Severity: `note`

Behavioral interface marks many methods optional, signaling unsegregated opt-in capabilities.

- **Why it hurts:** A behavioral interface with many optional methods (`foo?(): void`) signals an unsegregated grab-bag of opt-in capabilities.
- **Minimal refactor:** Extract optional capability groups into dedicated role interfaces and compose them via intersection types where needed.
- **Anti-dogma exceptions:** Declarative configuration option bags (data DTOs without behavioral methods).

```ts
// Before (problematic)
export interface Plugin {
  init(): void;
  onAuth?(): void;
  onBilling?(): void;
  onExport?(): void;
}

// After (clean)
export interface PluginLifecycle { init(): void; }
export interface PluginDisposal { dispose(): void; }
export interface AuthHook { onAuth(): void; }
export interface BillingHook { onBilling(): void; }
export interface ExportHook { onExport(): void; }
export type Plugin = PluginLifecycle & Partial<PluginDisposal & AuthHook & BillingHook & ExportHook>;
```

### SOLID-I05
**Boolean Flag / Wide Positional Parameter List** · Tier: `signal` · Severity: `note`

Public function accepts multiple boolean control flags or excessive positional parameters instead of focused operations.

- **Why it hurts:** Public functions taking >=2 boolean control flags or >=6 positional parameters hide multiple behaviors behind cryptic call sites (`run(x, true, false, true)`).
- **Minimal refactor:** Split distinct modes into named functions or accept a clearly typed options object.
- **Anti-dogma exceptions:** Low-level mathematical, graphics, or coordinate functions with natural positional arguments.

```ts
// Before (problematic)
export function exportUsers(orgId: string, includeDeleted: boolean, maskEmails: boolean, dryRun: boolean) {}

// After (clean)
export function exportUsers(orgId: string, options: ExportUsersOptions = {}) {}
```

## Dependency Inversion Principle (D)

### SOLID-D01
**Circular Dependency** · Tier: `law` · Severity: `error`

PR introduces a new runtime dependency edge that participates in a circular dependency cycle.

- **Why it hurts:** Runtime circular dependencies cause undefined imports, fragile module initialization order, and tangled architectural boundaries.
- **Minimal refactor:** Extract the shared types or helper contract into a lower-level module that both sides depend on, or invert one edge via dependency injection.
- **Anti-dogma exceptions:** Type-only imports (`import type`) are already excluded and never trigger SOLID-D01.

```ts
// Before (problematic)
// auth.ts imports users.ts, and users.ts imports auth.ts at runtime

// After (clean)
// auth.ts and users.ts both depend on identityTypes.ts; composition root wires collaborators
```

### SOLID-D02
**Configured Layer Boundary Violation** · Tier: `law` · Severity: `error`

Module imports from a layer disallowed by solid.config.json.

- **Why it hurts:** Importing across a forbidden architectural boundary violates your repo’s explicit layer contract in solid.config.json.
- **Minimal refactor:** Move the shared abstraction into an allowed lower layer or inject the concrete implementation from the composition root.
- **Anti-dogma exceptions:** Documented migration bridges tracked in solid.config.json departures with an owner and expiry.

```ts
// Before (problematic)
// src/core/billing.ts imports src/adapters/stripeClient.ts when core disallows adapters

// After (clean)
// src/core/billing.ts depends on PaymentPort; src/index.ts injects StripeClient
```

### SOLID-D03
**Concrete Volatility Instantiation** · Tier: `signal` · Severity: `note`

Business-logic unit directly instantiates a volatile I/O or external client instead of injecting it.

- **Why it hurts:** Instantiating volatile I/O clients (`new PrismaClient()`, `new S3Client()`, `new Redis()`) inside domain logic prevents deterministic unit testing and locks in one vendor.
- **Minimal refactor:** Accept the client or a narrow port through constructor/function parameters and instantiate it in the composition root.
- **Anti-dogma exceptions:** Factories, adapter modules, and composition roots.

```ts
// Before (problematic)
export class BillingService {
  async charge(id) { const stripe = new Stripe(key); return stripe.charges.create(id); }
}

// After (clean)
export class BillingService {
  constructor(private payments: PaymentGateway) {}
  charge(id) { return this.payments.charge(id); }
}
```

### SOLID-D04
**Stable-Dependencies Drift** · Tier: `signal` · Severity: `note`

High-fan-in stable module newly depends on an unstable leaf module.

- **Why it hurts:** When a heavily imported stable module starts depending on a volatile leaf module, changes in the leaf ripple across the whole codebase.
- **Minimal refactor:** Invert the dependency: define a small interface/callback in the stable module and have the leaf implement or register with it.
- **Anti-dogma exceptions:** Intentional top-level facades or entrypoints.

```ts
// Before (problematic)
// core/ir.ts (imported by 20 files) starts importing reporters/markdown.ts

// After (clean)
// reporters/markdown.ts imports core/ir.ts; core/ir.ts stays leaf-free
```

### SOLID-D05
**Direct Ambient / Infrastructure Coupling in Domain Logic** · Tier: `signal` · Severity: `note`

Domain or service module directly reads process.env or calls concrete I/O/framework singletons instead of injecting abstractions.

- **Why it hurts:** Reading process.env or calling concrete I/O/framework singletons directly inside business-logic modules (outside boundary, infra, config, and UI layers) creates hidden global dependencies and brittle tests.
- **Minimal refactor:** Read environment variables once in a config loader at startup and inject plain config values or port abstractions into domain logic.
- **Anti-dogma exceptions:** Boundary, infra, config, UI, and CLI modules are skipped by default, and standard runtime environment variables (NODE_ENV, NO_COLOR, FORCE_COLOR, TERM, CI, DEBUG, TZ, TMPDIR, HOME, PATH) are ignored. A detector fixture must place the direct dependency in a domain module and pair it with an injected near miss.

```ts
// Before (problematic)
export function calculateExpiry(now: Date) {
  const ttl = Number(process.env.SESSION_TTL_MS);
  return new Date(now.getTime() + ttl);
}

// After (clean)
export function calculateExpiry(now: Date, sessionTtlMs: number) {
  return new Date(now.getTime() + sessionTtlMs);
}
```

### SOLID-D06
**Hidden Module-Level Mutable Singleton State** · Tier: `signal` · Severity: `note`

Module mutates top-level singleton state inside functions, creating implicit global coupling.

- **Why it hurts:** Mutating top-level module variables (`let` bindings) or top-level mutable collections (`Map`/`Set`) inside module functions creates hidden global state that leaks between tests and concurrent requests.
- **Minimal refactor:** Encapsulate state inside an instantiated class/factory or pass an explicit state/store dependency.
- **Anti-dogma exceptions:** Local shadowed variables/parameters, pure caches/memo tables (*Cache, *Memo, *Catalog, *Regex, *Compiled), and composition roots are ignored automatically.

```ts
// Before (problematic)
let currentTenant = null;
export function setTenant(id) { currentTenant = id; }

// After (clean)
export function createTenantScope(initialTenant = null) { ... }
```
