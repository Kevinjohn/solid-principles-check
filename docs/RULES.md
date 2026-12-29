<!-- Generated from src/core/explain.mjs via `pnpm run docs:rules`. Do not edit by hand. -->
# SOLID Principles Check: Rule Reference

Every rule in `solid-principles-check` belongs to one of three severity tiers:

- **Law (`error`):** A mechanical finding eligible for `--fail-on error`, such as a runtime dependency cycle or forbidden layer import. Validate these decisions on your own history before requiring the check.
- **Rule (`warning`):** A warning about a pattern such as subtype dispatch or an empty interface implementation. Review local exceptions before opting into `--fail-on warning`.
- **Signal (`note`):** An advisory question for the reviewer. Signals never set the mechanical failure threshold.

Run `solid-principles-check explain <RULE-ID>` in your terminal at any time to view any rule offline.
Run `node --test tests/project_examples.test.mjs` in a checkout after `pnpm install --frozen-lockfile` for executable examples of all 25 checks. Each has a trigger, a near miss and a correction. The short sketches below illustrate design choices. They can omit imports, history or threshold-sized code and do not establish equivalent runtime behavior.

---

## Single Responsibility Principle (S)

### SOLID-S01
**Disjoint Cohesion Clusters** · Tier: `signal` · Severity: `note`

Class or module has disjoint method/state clusters that may indicate multiple responsibilities.

- **Why it hurts:** Groups of methods connected by state, calls or imports may serve different callers. Shared logging alone is weak evidence of a shared responsibility.
- **Minimal refactor:** Check which callers change together before separating groups. Keep intentional coordinators together.
- **Anti-dogma exceptions:** Small facade/coordinator classes whose explicit job is delegating across collaborators, or pure data-holder DTOs. This abbreviated sketch is illustrative and does not meet the detector’s evidence threshold by itself.

```ts
// Example before a change
class OrderManager {
  db; mailer;
  saveOrder(o) { return this.db.insert(o); }
  sendReceipt(addr) { return this.mailer.send(addr); }
}

// Possible change
class OrderRepository { constructor(db) { this.db = db; } save(o) { return this.db.insert(o); } }
class OrderNotifier { constructor(mailer) { this.mailer = mailer; } sendReceipt(addr) { return this.mailer.send(addr); } }
```

### SOLID-S02
**Mixed Architectural Concerns** · Tier: `signal` · Severity: `note`

File uses runtime imports from several recognized categories such as databases, HTTP, file systems and UI.

- **Why it hurts:** Direct use of several recognized infrastructure categories can force a test to set up unrelated dependencies. The default threshold is three categories.
- **Minimal refactor:** Keep domain logic pure and move I/O adapters (HTTP handlers, DB queries, file readers) to separate boundary files.
- **Anti-dogma exceptions:** Composition roots, CLI entrypoints, bootstrap files, and end-to-end test harnesses. The sketch shows concern categories, while a detector fixture must provide live imports and references.

```ts
// Example before a change
import fs from 'node:fs';
import express from 'express';
import pg from 'pg';
// route handler doing SQL + disk writes + domain pricing

// Possible change
// pricing.ts (pure domain), orderRepo.ts (pg), orderRoutes.ts (express)
// wired together in src/index.ts
```

### SOLID-S03
**Seam-Size Growth Prompt** · Tier: `signal` · Severity: `note`

File meets the growth or new-file threshold in a comparison, or the higher size threshold in a full scan.

- **Why it hurts:** By default a new file needs 500 code lines. An existing file needs at least 500 lines and 20% growth. A full scan prompts at 1,000 lines. These are reading costs, not evidence of unrelated responsibilities.
- **Minimal refactor:** Look for a cohesive section with distinct callers, state, or an independently testable behavior before splitting.
- **Anti-dogma exceptions:** A file containing only a single literal object or array declaration or default export is skipped. Check generated schemas and catalogs for executable behavior before suggesting a split.

```ts
// Example before a change
// 600-line service.ts that grew +120 lines in one PR with validation, persistence, and email templates

// Possible change
// Extract emailTemplates.ts and orderValidator.ts while keeping service.ts focused on orchestration
```

### SOLID-S04
**Oversized Complex Function or Method** · Tier: `signal` · Severity: `note`

Function or method meets both the code-line and cyclomatic complexity thresholds.

- **Why it hurts:** Functions that are both long (>=80 code lines) and deeply branched (cyclomatic complexity >=12) can interleave validation, orchestration, and edge-case handling. In a diff, an existing signal worsens with at least two additional points of complexity or at least two additional code lines at flat complexity.
- **Minimal refactor:** Look for a cohesive, independently testable step in the changed paths. Cover its behavior before extracting it and preserve any performance-sensitive fast path.
- **Anti-dogma exceptions:** Compact table-driven parsers or state machines where splitting destroys readability. The abbreviated sketch does not satisfy the size and complexity thresholds, so it cannot demonstrate a detector result.

```ts
// Example before a change
export function syncAccount(input) {
  // 110 lines: validate payload, normalize fields, branch on 8 plan states, write DB, emit webhooks
}

// Possible change
export function syncAccount(input) {
  const normalized = normalizeAccountInput(input);
  const transition = resolvePlanTransition(normalized);
  return persistAndNotify(transition);
}
```

### SOLID-S05
**High Dependency Fan-Out / God Orchestrator** · Tier: `signal` · Severity: `note`

A wide constructor parameter list or many distinct resolved local runtime imports warrant a closer look.

- **Why it hurts:** Seven constructor parameters or fifteen distinct resolved local runtime dependencies can make setup harder. A parameter count cannot tell whether the parameters are injected services.
- **Minimal refactor:** Group related collaborators behind a cohesive domain service or split the workflow into smaller pipeline stages.
- **Anti-dogma exceptions:** Explicit composition roots, DI containers, CLI routers, and barrel index files. The abbreviated constructor demonstrates the idea but is not a detector-threshold fixture.

```ts
// Example before a change
class CheckoutService {
  constructor(cart, tax, promo, shipping, billing, fraud, audit, mailer) {}
}

// Possible change
class CheckoutService {
  constructor(pricingEngine, paymentGateway, orderFulfillment) {}
}
```

### SOLID-S06
**Disjoint Functional Module Cohesion** · Tier: `signal` · Severity: `note`

Module exports multiple disjoint groups of functions with non-overlapping dependencies or call graphs.

- **Why it hurts:** Several groups of exported functions may serve different clients. The checker uses shared imports and traced calls, so dynamic connections can be missing.
- **Minimal refactor:** Split unrelated exported function clusters into topic-focused modules (e.g., dateFormatting.ts vs cryptoTokens.ts).
- **Anti-dogma exceptions:** Intentional public SDK entrypoints or thin re-export barrels. These abbreviated functions are illustrative only and do not meet the detector threshold.

```ts
// Example before a change
// helpers.ts
export function formatInvoiceDate(d) { ... }
export function verifyWebhookHmac(sig) { ... }

// Possible change
// invoiceDates.ts + webhookSecurity.ts
```

## Open/Closed Principle (O)

### SOLID-O01
**Shotgun-Surgery / Growing Branch Dispatch** · Tier: `signal` · Severity: `note`

PR adds branches across multiple related switch/if-else chains or grows a non-exhaustive chain beyond the branch threshold.

- **Why it hurts:** A growing dispatch can make variants easy to miss if several sites must change together. A single protocol parser may be the right place for all cases.
- **Minimal refactor:** Check whether other sites repeat this decision. Keep a cohesive parser together and test unknown inputs. Consider shared handlers only for repeated, independently extensible variants.
- **Anti-dogma exceptions:** A single exhaustive switch with a TypeScript never check, literal classification of JavaScript runtime types, and isolated string dispatch that populates one fresh local result.

```ts
// Example before a change
// Repeated in billing.ts, notifications.ts, and exports.ts:
switch (channel) { case 'email': ... case 'sms': ... case 'push': ... }

// Possible change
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
// Example before a change
if (shape instanceof Circle) return Math.PI * shape.r ** 2;
else if (shape instanceof Rect) return shape.w * shape.h;

// Possible change
interface Shape { area(): number; }
function totalArea(shapes: Shape[]) { return shapes.reduce((s, x) => s + x.area(), 0); }
```

### SOLID-O03
**Hardcoded Concrete Provider / Driver Branching** · Tier: `signal` · Severity: `note`

A domain or service module branches on recognized provider names and uses distinct infrastructure dependencies.

- **Why it hurts:** Selecting between infrastructure dependencies inside a service can force business logic to change whenever a new option appears. A provider name on its own is insufficient evidence.
- **Minimal refactor:** Define a narrow port (e.g., StoragePort) and select the concrete adapter once in your composition root or factory.
- **Anti-dogma exceptions:** The rule skips recognized composition roots and boundary paths, including UI files. All .jsx and .tsx files count as UI, regardless of directory.

```ts
// Example before a change
if (driver === 's3') await uploadS3(file);
else if (driver === 'gcs') await uploadGcs(file);
else await writeLocal(file);

// Possible change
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
// Example before a change
class ReadOnlyStore implements Store {
  read(id) { return this.rows.get(id); }
  write() { throw new Error('Not implemented'); }
}

// Possible change
interface ReadableStore { read(id: string): Row | null; }
interface WritableStore extends ReadableStore { write(row: Row): void; }
```

### SOLID-L02
**Suppressed Override Signature Mismatch** · Tier: `law` · Severity: `error`

Removing a suppression on an override exposes a TypeScript signature incompatibility (TS2416).

- **Why it hurts:** A suppressed TS2416 diagnostic can hide an incompatible override from callers. An unrelated cast or a suppression inside the method body does not establish a signature mismatch.
- **Minimal refactor:** Align the subclass signature with the base contract or redesign the base type to express the real variance.
- **Anti-dogma exceptions:** Documented workaround for broken third-party .d.ts typings (record with a solid-ignore departure + reason).

```ts
// Example before a change
class StrictCache extends BaseCache {
  // @ts-expect-error incompatible return type
  get(key: string): number { return 42; }
}

// Possible change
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
// Example before a change
class MemoryLimiter implements RateLimiter {
  check(key: string, cost: number) { return this.hits.get(key) < 10; } // silently ignores cost
}

// Possible change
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
// Example before a change
interface Store { save(): void; flushBatch(): void; }
class Buffered implements Store { save() {} flushBatch() { this.save(); } }
// @ts-expect-error The legacy adapter lacks a required operation.
class Legacy implements Store { save() {} }
function flush(store: Store) {
  if (typeof store.flushBatch === 'function') store.flushBatch();
  else store.save();
}

// Possible change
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
// Example before a change
class PreviewExporter extends BaseExporter {
  writeAuditLog() {} // silently skips required audit trail
}

// Possible change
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
// Example before a change
class WebhookOnlyChannel implements NotificationChannel {
  sendEmail() {}
  sendSms() {}
  sendWebhook(p) { return post(p); }
}

// Possible change
interface WebhookSender { sendWebhook(p: Payload): Promise<void>; }
class WebhookOnlyChannel implements WebhookSender {
  sendWebhook(p) { return post(p); }
}
```

### SOLID-I02
**Fat Parameter / Context Coupling** · Tier: `signal` · Severity: `note`

Function or constructor depends on a wide behavioral object/interface while reading very few members.

- **Why it hurts:** Accepting a wide service/interface/context object while using only 1-2 members couples the function to unrelated changes and bloats test setup.
- **Minimal refactor:** Check all callers, destructuring, and escapes before narrowing the parameter. If the object is forwarded intact, keep the full type until its downstream use is known.
- **Anti-dogma exceptions:** Framework middleware signatures (e.g., Express/Adonis HttpContext) where the signature is fixed by the framework.

```ts
// Example before a change
function formatGreeting(ctx: AppContext) { return `Hi ${ctx.currentUser.name}`; }

// Possible change
function formatGreeting(user: { name: string }) { return `Hi ${user.name}`; }
```

### SOLID-I03
**Bloated Interface Growth** · Tier: `signal` · Severity: `note`

Exported behavioral interface or abstract class exceeds the method-count threshold.

- **Why it hurts:** An exported contract with ten or more methods can increase test setup. Caller groups are evidence from recognized typed uses and can be incomplete.
- **Minimal refactor:** Compare each reported group with the real consumers before extracting a narrower role. Without caller evidence, review the width only.
- **Anti-dogma exceptions:** Standard protocol adapters that faithfully mirror an external specification.

```ts
// Example before a change
export interface AccountPort {
  findById(); list(); create(); update(); delete();
  suspend(); restore(); impersonate(); auditLog(); exportCsv();
}

// Possible change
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
// Example before a change
export interface Plugin {
  init(): void;
  onAuth?(): void;
  onBilling?(): void;
  onExport?(): void;
}

// Possible change
export interface PluginLifecycle { init(): void; }
export interface PluginDisposal { dispose(): void; }
export interface AuthHook { onAuth(): void; }
export interface BillingHook { onBilling(): void; }
export interface ExportHook { onExport(): void; }
export type Plugin = PluginLifecycle & Partial<PluginDisposal & AuthHook & BillingHook & ExportHook>;
```

### SOLID-I05
**Boolean Flag / Wide Positional Parameter List** · Tier: `signal` · Severity: `note`

An exported function branches on multiple boolean flags or takes a wide list of positional parameters.

- **Why it hurts:** Two boolean flags used in branches or six positional parameters can make call sites hard to read. A signature made up entirely of recognized coordinates is exempt from the positional check.
- **Minimal refactor:** Review call sites for confusing modes or arguments. Use named functions or an options object where they improve clarity.
- **Anti-dogma exceptions:** Low-level mathematical, graphics, or coordinate functions with natural positional arguments.

```ts
// Example before a change
export function exportUsers(orgId: string, includeDeleted: boolean, maskEmails: boolean, dryRun: boolean) {}

// Possible change
export function exportUsers(orgId: string, options: ExportUsersOptions = {}) {}
```

## Dependency Inversion Principle (D)

### SOLID-D01
**Circular Dependency** · Tier: `law` · Severity: `error`

A cycle of eager runtime dependencies exists in the inventory or gains a cyclic edge in a comparison.

- **Why it hurts:** Eager cycles can expose partly initialized modules. A cycle does not guarantee a runtime failure, and a deferred import alone cannot establish one.
- **Minimal refactor:** Extract the shared types or helper contract into a lower-level module that both sides depend on, or invert one edge via dependency injection.
- **Anti-dogma exceptions:** Type-only imports (`import type`) are already excluded and never trigger SOLID-D01.

```ts
// Example before a change
// auth.ts imports users.ts, and users.ts imports auth.ts at runtime

// Possible change
// auth.ts and users.ts both depend on identityTypes.ts; composition root wires collaborators
```

### SOLID-D02
**Configured Layer Boundary Violation** · Tier: `law` · Severity: `error`

Module imports from a layer disallowed by solid.config.json.

- **Why it hurts:** Importing across a forbidden architectural boundary violates your repo’s explicit layer contract in solid.config.json.
- **Minimal refactor:** Move the shared abstraction into an allowed lower layer or inject the concrete implementation from the composition root.
- **Anti-dogma exceptions:** Documented migration bridges tracked in solid.config.json departures with an owner and expiry.

```ts
// Example before a change
// src/core/billing.ts imports src/adapters/stripeClient.ts when core disallows adapters

// Possible change
// src/core/billing.ts depends on PaymentPort; src/index.ts injects StripeClient
```

### SOLID-D03
**Concrete Volatility Instantiation** · Tier: `signal` · Severity: `note`

Business-logic unit directly instantiates a volatile I/O or external client instead of injecting it.

- **Why it hurts:** Instantiating volatile I/O clients (`new PrismaClient()`, `new S3Client()`, `new Redis()`) inside domain logic prevents deterministic unit testing and locks in one vendor.
- **Minimal refactor:** Accept the client or a narrow port through constructor/function parameters and instantiate it in the composition root.
- **Anti-dogma exceptions:** Factories, adapter modules, and composition roots.

```ts
// Example before a change
export class BillingService {
  async charge(id) { const stripe = new Stripe(key); return stripe.charges.create(id); }
}

// Possible change
export class BillingService {
  constructor(private payments: PaymentGateway) {}
  charge(id) { return this.payments.charge(id); }
}
```

### SOLID-D04
**Stable-Dependencies Drift** · Tier: `signal` · Severity: `note`

A module with many callers and low dependency instability imports a module with high dependency instability and few callers.

- **Why it hurts:** Instability is outgoing dependencies divided by incoming plus outgoing dependencies. By default the source has at least five callers and instability at most 0.35. The target has at most two callers and instability at least 0.7. This measures the local graph, not historical change frequency.
- **Minimal refactor:** Check the listed edges and their direction. If consumers depend on unnecessary details, move the shared contract to a separate module or inject a callback.
- **Anti-dogma exceptions:** Intentional top-level facades or entrypoints.

```ts
// Example before a change
// core/ir.ts (20 callers) imports reporters/markdown.ts (one caller, four dependencies)

// Possible change
// reporters/markdown.ts imports core/ir.ts; core/ir.ts no longer depends on the formatter
```

### SOLID-D05
**Direct Ambient Infrastructure Access** · Tier: `signal` · Severity: `note`

Code outside recognized boundary paths reads process.env, calls global fetch or imports a framework singleton.

- **Why it hurts:** Reading process.env, calling global fetch, or importing concrete framework singletons can hide a runtime dependency from callers.
- **Minimal refactor:** If this is business or domain logic, pass the needed value or a narrow port in from its caller. If this is an intentional config or boundary module, keep the ambient access there and pass resolved values inward.
- **Anti-dogma exceptions:** Recognized boundary, infrastructure, configuration, UI and CLI paths are skipped. The checker also recognizes a narrow settings adapter that maps a fixed list of environment keys into a fresh record. Other paths can still contain intentional boundaries. All .jsx and .tsx files count as UI, regardless of directory. Standard runtime environment variables (NODE_ENV, NO_COLOR, FORCE_COLOR, TERM, CI, DEBUG, TZ, TMPDIR, HOME, PATH) are ignored.

```ts
// Example before a change
export function calculateExpiry(now: Date) {
  const ttl = Number(process.env.SESSION_TTL_MS);
  return new Date(now.getTime() + ttl);
}

// Possible change
export function calculateExpiry(now: Date, sessionTtlMs: number) {
  return new Date(now.getTime() + sessionTtlMs);
}
```

### SOLID-D06
**Hidden Module-Level Mutable Singleton State** · Tier: `signal` · Severity: `note`

Module mutates top-level singleton state inside functions, creating implicit global coupling.

- **Why it hurts:** A write to a module binding can share data between callers. Lazy initialization of a stateless helper does not by itself establish a leak.
- **Minimal refactor:** Check whether a later call can observe data from an earlier one. Scope caller-specific state to the request or instance. Keep stateless reuse local.
- **Anti-dogma exceptions:** Local shadowing, recognized Map lookup and population patterns, and composition roots are exempt. A guarded, unshadowed TextEncoder initialization used for encoding in the same function is exempt. Other writes are still checked.

```ts
// Example before a change
let currentTenant = null;
export function setTenant(id) { currentTenant = id; }

// Possible change
export function createTenantScope(initialTenant = null) { ... }
```
