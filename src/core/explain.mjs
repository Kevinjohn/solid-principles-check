import { RULE_CATALOG } from './ir.mjs';

export const RULES_DOC_BASE_URL = 'https://github.com/Kevinjohn/solid-principles-check/blob/1d76df583e8f87723c33c76d3a99f31210d59427/docs/RULES.md';

export const RULE_GUIDES = Object.freeze({
  'SOLID-S01': {
    why: 'Groups of methods connected by state, calls or imports may serve different callers. Shared logging alone is weak evidence of a shared responsibility.',
    fix: 'Check which callers change together before separating groups. Keep intentional coordinators together.',
    badExample: `class OrderManager {
  db; mailer;
  saveOrder(o) { return this.db.insert(o); }
  sendReceipt(addr) { return this.mailer.send(addr); }
}`,
    goodExample: `class OrderRepository { constructor(db) { this.db = db; } save(o) { return this.db.insert(o); } }
class OrderNotifier { constructor(mailer) { this.mailer = mailer; } sendReceipt(addr) { return this.mailer.send(addr); } }`,
    exceptions: 'Small facade/coordinator classes whose explicit job is delegating across collaborators, or pure data-holder DTOs. This abbreviated sketch is illustrative and does not meet the detector’s evidence threshold by itself.',
  },
  'SOLID-S02': {
    why: 'Direct use of several recognized infrastructure categories can force a test to set up unrelated dependencies. The default threshold is three categories.',
    fix: 'Keep domain logic pure and move I/O adapters (HTTP handlers, DB queries, file readers) to separate boundary files.',
    badExample: `import fs from 'node:fs';
import express from 'express';
import pg from 'pg';
// route handler doing SQL + disk writes + domain pricing`,
    goodExample: `// pricing.ts (pure domain), orderRepo.ts (pg), orderRoutes.ts (express)
// wired together in src/index.ts`,
    exceptions: 'Composition roots, CLI entrypoints, bootstrap files, and end-to-end test harnesses. The sketch shows concern categories, while a detector fixture must provide live imports and references.',
  },
  'SOLID-S03': {
    why: 'By default a new file needs 500 code lines. An existing file needs at least 500 lines and 20% growth. A full scan prompts at 1,000 lines. These are reading costs, not evidence of unrelated responsibilities.',
    fix: 'Look for a cohesive section with distinct callers, state, or an independently testable behavior before splitting.',
    badExample: `// 600-line service.ts that grew +120 lines in one PR with validation, persistence, and email templates`,
    goodExample: `// Extract emailTemplates.ts and orderValidator.ts while keeping service.ts focused on orchestration`,
    exceptions: 'A file containing only a single literal object or array declaration or default export is skipped. Check generated schemas and catalogs for executable behavior before suggesting a split.',
  },
  'SOLID-S04': {
    why: 'Functions that are both long (>=80 code lines) and deeply branched (cyclomatic complexity >=12) can interleave validation, orchestration, and edge-case handling. In a diff, an existing signal worsens with at least two additional points of complexity or at least two additional code lines at flat complexity.',
    fix: 'Look for a cohesive, independently testable step in the changed paths. Cover its behavior before extracting it and preserve any performance-sensitive fast path.',
    badExample: `export function syncAccount(input) {
  // 110 lines: validate payload, normalize fields, branch on 8 plan states, write DB, emit webhooks
}`,
    goodExample: `export function syncAccount(input) {
  const normalized = normalizeAccountInput(input);
  const transition = resolvePlanTransition(normalized);
  return persistAndNotify(transition);
}`,
    exceptions: 'Compact table-driven parsers or state machines where splitting destroys readability. The abbreviated sketch does not satisfy the size and complexity thresholds, so it cannot demonstrate a detector result.',
  },
  'SOLID-S05': {
    why: 'Seven constructor parameters or fifteen distinct resolved local runtime dependencies can make setup harder. A parameter count cannot tell whether the parameters are injected services.',
    fix: 'Group related collaborators behind a cohesive domain service or split the workflow into smaller pipeline stages.',
    badExample: `class CheckoutService {
  constructor(cart, tax, promo, shipping, billing, fraud, audit, mailer) {}
}`,
    goodExample: `class CheckoutService {
  constructor(pricingEngine, paymentGateway, orderFulfillment) {}
}`,
    exceptions: 'Explicit composition roots, DI containers, CLI routers, and barrel index files. The abbreviated constructor demonstrates the idea but is not a detector-threshold fixture.',
  },
  'SOLID-S06': {
    why: 'Several groups of exported functions may serve different clients. The checker uses shared imports and traced calls, so dynamic connections can be missing.',
    fix: 'Split unrelated exported function clusters into topic-focused modules (e.g., dateFormatting.ts vs cryptoTokens.ts).',
    badExample: `// helpers.ts
export function formatInvoiceDate(d) { ... }
export function verifyWebhookHmac(sig) { ... }`,
    goodExample: `// invoiceDates.ts + webhookSecurity.ts`,
    exceptions: 'Intentional public SDK entrypoints or thin re-export barrels. These abbreviated functions are illustrative only and do not meet the detector threshold.',
  },
  'SOLID-O01': {
    why: 'A growing dispatch can make variants easy to miss if several sites must change together. A single protocol parser may be the right place for all cases.',
    fix: 'Check whether other sites repeat this decision. Keep a cohesive parser together and test unknown inputs. Consider shared handlers only for repeated, independently extensible variants.',
    badExample: `// Repeated in billing.ts, notifications.ts, and exports.ts:
switch (channel) { case 'email': ... case 'sms': ... case 'push': ... }`,
    goodExample: `const channelHandlers = { email: emailChannel, sms: smsChannel, push: pushChannel };
channelHandlers[channel].deliver(payload);`,
    exceptions: 'A single exhaustive switch with a TypeScript never check, literal classification of JavaScript runtime types, and isolated string dispatch that populates one fresh local result.',
  },
  'SOLID-O02': {
    why: 'Consumers branching on instanceof across multiple subtypes or constructor.name break whenever a new subtype is added.',
    fix: 'Move the variant-specific operation onto the shared interface/base contract so callers invoke it polymorphically.',
    badExample: `if (shape instanceof Circle) return Math.PI * shape.r ** 2;
else if (shape instanceof Rect) return shape.w * shape.h;`,
    goodExample: `interface Shape { area(): number; }
function totalArea(shapes: Shape[]) { return shapes.reduce((s, x) => s + x.area(), 0); }`,
    exceptions: 'Boundary serializers, error-to-HTTP mappers, or AST node visitors traversing a closed language grammar.',
  },
  'SOLID-O03': {
    why: 'Selecting between infrastructure dependencies inside a service can force business logic to change whenever a new option appears. A provider name on its own is insufficient evidence.',
    fix: 'Define a narrow port (e.g., StoragePort) and select the concrete adapter once in your composition root or factory.',
    badExample: `if (driver === 's3') await uploadS3(file);
else if (driver === 'gcs') await uploadGcs(file);
else await writeLocal(file);`,
    goodExample: `await this.storagePort.put(file.key, file.bytes); // concrete adapter chosen in composition root`,
    exceptions: 'The rule skips recognized composition roots and boundary paths, including UI files. All .jsx and .tsx files count as UI, regardless of directory.',
  },
  'SOLID-L01': {
    why: 'Throwing NotImplementedError/UnsupportedOperationError from an overridden contract method breaks callers that rely on the base contract.',
    fix: 'Split the optional capability into a separate narrower interface so implementations only implement contracts they truly support.',
    badExample: `class ReadOnlyStore implements Store {
  read(id) { return this.rows.get(id); }
  write() { throw new Error('Not implemented'); }
}`,
    goodExample: `interface ReadableStore { read(id: string): Row | null; }
interface WritableStore extends ReadableStore { write(row: Row): void; }`,
    exceptions: 'Unimplemented test stubs in test directories (already skipped by default).',
  },
  'SOLID-L02': {
    why: 'A suppressed TS2416 diagnostic can hide an incompatible override from callers. An unrelated cast or a suppression inside the method body does not establish a signature mismatch.',
    fix: 'Align the subclass signature with the base contract or redesign the base type to express the real variance.',
    badExample: `class StrictCache extends BaseCache {
  // @ts-expect-error incompatible return type
  get(key: string): number { return 42; }
}`,
    goodExample: `class StrictCache extends BaseCache<number> {
  get(key: string): number { return 42; }
}`,
    exceptions: 'Documented workaround for broken third-party .d.ts typings (record with a solid-ignore departure + reason).',
  },
  'SOLID-L03': {
    why: 'Ignoring parameters declared by an inherited contract often signals a forced fit where the subtype cannot honor the contract semantics.',
    fix: 'Check whether the parameter belongs on the contract; if unused intentionally by a no-op/fallback, prefix with `_` or split the contract.',
    badExample: `class MemoryLimiter implements RateLimiter {
  check(key: string, cost: number) { return this.hits.get(key) < 10; } // silently ignores cost
}`,
    goodExample: `class MemoryLimiter implements RateLimiter {
  check(key: string, cost: number) { return (this.hits.get(key) ?? 0) + cost <= 10; }
}`,
    exceptions: 'Standard callback signatures or explicit `_unused` parameters.',
  },
  'SOLID-L04': {
    why: 'A caller branches on a required capability that one local implementation declares and another lacks. A guard alone is advisory.',
    fix: 'Make the capability optional when absence is expected, or implement it consistently before removing the guard.',
    badExample: `interface Store { save(): void; flushBatch(): void; }
class Buffered implements Store { save() {} flushBatch() { this.save(); } }
// @ts-expect-error The legacy adapter lacks a required operation.
class Legacy implements Store { save() {} }
function flush(store: Store) {
  if (typeof store.flushBatch === 'function') store.flushBatch();
  else store.save();
}`,
    goodExample: `interface Store { save(): void; flushBatch?(): void; }
function flush(store: Store) {
  if (typeof store.flushBatch === 'function') store.flushBatch();
  else store.save();
}`,
    exceptions: 'Declared optional capabilities and validation of untrusted data.',
  },
  'SOLID-L05': {
    why: 'Overriding a base class method with an empty no-op body silently drops inherited behavior and surprises callers expecting the base postcondition.',
    fix: 'Prefer composition over inheritance, or make the hook explicitly optional on a narrow interface instead of overriding with a blank body.',
    badExample: `class PreviewExporter extends BaseExporter {
  writeAuditLog() {} // silently skips required audit trail
}`,
    goodExample: `class Exporter { constructor(private audit: AuditSink) {} } // inject NoopAuditSink explicitly`,
    exceptions: 'Explicit Null Object implementations (e.g., NoopLogger, NullMetrics, FakeNotifier).',
  },
  'SOLID-I01': {
    why: 'A required interface method with an empty body can indicate that an implementation has no meaningful capability for part of its contract. Review the intended contract and use a matched implementation control before concluding the interface is too wide.',
    fix: 'Split the fat interface into smaller role interfaces so each class implements only the roles it supports.',
    badExample: `class WebhookOnlyChannel implements NotificationChannel {
  sendEmail() {}
  sendSms() {}
  sendWebhook(p) { return post(p); }
}`,
    goodExample: `interface WebhookSender { sendWebhook(p: Payload): Promise<void>; }
class WebhookOnlyChannel implements WebhookSender {
  sendWebhook(p) { return post(p); }
}`,
    exceptions: 'Explicit Null Object / Noop / Fake test doubles. Empty bodies show no-op behavior, but syntax alone cannot establish that the interface is too wide. A detector example should pair the intended finding with a matched non-empty implementation control.',
  },
  'SOLID-I02': {
    why: 'Accepting a wide service/interface/context object while using only 1-2 members couples the function to unrelated changes and bloats test setup.',
    fix: 'Check all callers, destructuring, and escapes before narrowing the parameter. If the object is forwarded intact, keep the full type until its downstream use is known.',
    badExample: `function formatGreeting(ctx: AppContext) { return \`Hi \${ctx.currentUser.name}\`; }`,
    goodExample: `function formatGreeting(user: { name: string }) { return \`Hi \${user.name}\`; }`,
    exceptions: 'Framework middleware signatures (e.g., Express/Adonis HttpContext) where the signature is fixed by the framework.',
  },
  'SOLID-I03': {
    why: 'An exported contract with ten or more methods can increase test setup. Caller groups are evidence from recognized typed uses and can be incomplete.',
    fix: 'Compare each reported group with the real consumers before extracting a narrower role. Without caller evidence, review the width only.',
    badExample: `export interface AccountPort {
  findById(); list(); create(); update(); delete();
  suspend(); restore(); impersonate(); auditLog(); exportCsv();
}`,
    goodExample: `export interface AccountReader { findById(); list(); }
export interface AccountWriter { create(); update(); delete(); }
export interface AccountAdmin { suspend(); restore(); impersonate(); auditLog(); exportCsv(); }
export type AccountPort = AccountReader & AccountWriter & AccountAdmin;`,
    exceptions: 'Standard protocol adapters that faithfully mirror an external specification.',
  },
  'SOLID-I04': {
    why: 'A behavioral interface with many optional methods (`foo?(): void`) signals an unsegregated grab-bag of opt-in capabilities.',
    fix: 'Extract optional capability groups into dedicated role interfaces and compose them via intersection types where needed.',
    badExample: `export interface Plugin {
  init(): void;
  onAuth?(): void;
  onBilling?(): void;
  onExport?(): void;
}`,
    goodExample: `export interface PluginLifecycle { init(): void; }
export interface PluginDisposal { dispose(): void; }
export interface AuthHook { onAuth(): void; }
export interface BillingHook { onBilling(): void; }
export interface ExportHook { onExport(): void; }
export type Plugin = PluginLifecycle & Partial<PluginDisposal & AuthHook & BillingHook & ExportHook>;`,
    exceptions: 'Declarative configuration option bags (data DTOs without behavioral methods).',
  },
  'SOLID-I05': {
    why: 'Two boolean flags used in branches or six positional parameters can make call sites hard to read. A signature made up entirely of recognized coordinates is exempt from the positional check.',
    fix: 'Review call sites for confusing modes or arguments. Use named functions or an options object where they improve clarity.',
    badExample: `export function exportUsers(orgId: string, includeDeleted: boolean, maskEmails: boolean, dryRun: boolean) {}`,
    goodExample: `export function exportUsers(orgId: string, options: ExportUsersOptions = {}) {}`,
    exceptions: 'Low-level mathematical, graphics, or coordinate functions with natural positional arguments.',
  },
  'SOLID-D01': {
    why: 'Eager cycles can expose partly initialized modules. A cycle does not guarantee a runtime failure, and a deferred import alone cannot establish one.',
    fix: 'Extract the shared types or helper contract into a lower-level module that both sides depend on, or invert one edge via dependency injection.',
    badExample: `// auth.ts imports users.ts, and users.ts imports auth.ts at runtime`,
    goodExample: `// auth.ts and users.ts both depend on identityTypes.ts; composition root wires collaborators`,
    exceptions: 'Type-only imports (`import type`) are already excluded and never trigger SOLID-D01.',
  },
  'SOLID-D02': {
    why: 'Importing across a forbidden architectural boundary violates your repo’s explicit layer contract in solid.config.json.',
    fix: 'Move the shared abstraction into an allowed lower layer or inject the concrete implementation from the composition root.',
    badExample: `// src/core/billing.ts imports src/adapters/stripeClient.ts when core disallows adapters`,
    goodExample: `// src/core/billing.ts depends on PaymentPort; src/index.ts injects StripeClient`,
    exceptions: 'Documented migration bridges tracked in solid.config.json departures with an owner and expiry.',
  },
  'SOLID-D03': {
    why: 'Instantiating volatile I/O clients (`new PrismaClient()`, `new S3Client()`, `new Redis()`) inside domain logic prevents deterministic unit testing and locks in one vendor.',
    fix: 'Accept the client or a narrow port through constructor/function parameters and instantiate it in the composition root.',
    badExample: `export class BillingService {
  async charge(id) { const stripe = new Stripe(key); return stripe.charges.create(id); }
}`,
    goodExample: `export class BillingService {
  constructor(private payments: PaymentGateway) {}
  charge(id) { return this.payments.charge(id); }
}`,
    exceptions: 'Factories, adapter modules, and composition roots.',
  },
  'SOLID-D04': {
    why: 'Instability is outgoing dependencies divided by incoming plus outgoing dependencies. By default the source has at least five callers and instability at most 0.35. The target has at most two callers and instability at least 0.7. This measures the local graph, not historical change frequency.',
    fix: 'Check the listed edges and their direction. If consumers depend on unnecessary details, move the shared contract to a separate module or inject a callback.',
    badExample: `// core/ir.ts (20 callers) imports reporters/markdown.ts (one caller, four dependencies)`,
    goodExample: `// reporters/markdown.ts imports core/ir.ts; core/ir.ts no longer depends on the formatter`,
    exceptions: 'Intentional top-level facades or entrypoints.',
  },
  'SOLID-D05': {
    why: 'Reading process.env, calling global fetch, or importing concrete framework singletons can hide a runtime dependency from callers.',
    fix: 'If this is business or domain logic, pass the needed value or a narrow port in from its caller. If this is an intentional config or boundary module, keep the ambient access there and pass resolved values inward.',
    badExample: `export function calculateExpiry(now: Date) {
  const ttl = Number(process.env.SESSION_TTL_MS);
  return new Date(now.getTime() + ttl);
}`,
    goodExample: `export function calculateExpiry(now: Date, sessionTtlMs: number) {
  return new Date(now.getTime() + sessionTtlMs);
}`,
    exceptions: 'Recognized boundary, infrastructure, configuration, UI and CLI paths are skipped. The checker also recognizes a narrow settings adapter that maps a fixed list of environment keys into a fresh record. Other paths can still contain intentional boundaries. All .jsx and .tsx files count as UI, regardless of directory. Standard runtime environment variables (NODE_ENV, NO_COLOR, FORCE_COLOR, TERM, CI, DEBUG, TZ, TMPDIR, HOME, PATH) are ignored.',
  },
  'SOLID-D06': {
    why: 'A write to a module binding can share data between callers. Lazy initialization of a stateless helper does not by itself establish a leak.',
    fix: 'Check whether a later call can observe data from an earlier one. Scope caller-specific state to the request or instance. Keep stateless reuse local.',
    badExample: `let currentTenant = null;
export function setTenant(id) { currentTenant = id; }`,
    goodExample: `export function createTenantScope(initialTenant = null) { ... }`,
    exceptions: 'Local shadowing, recognized Map lookup and population patterns, and composition roots are exempt. A guarded, unshadowed TextEncoder initialization used for encoding in the same function is exempt. Other writes are still checked.',
  },
});

export function ruleDocUrl(ruleId) {
  const id = String(ruleId ?? '').toUpperCase();
  if (!Object.hasOwn(RULE_CATALOG, id)) return RULES_DOC_BASE_URL;
  return `${RULES_DOC_BASE_URL}#${id.toLowerCase()}`;
}

export function explainRule(ruleId) {
  const id = String(ruleId ?? '').trim().toUpperCase();
  if (!Object.hasOwn(RULE_CATALOG, id)) return null;
  const meta = RULE_CATALOG[id];
  const guide = RULE_GUIDES[id];
  return {
    ...meta,
    ...guide,
    docUrl: ruleDocUrl(id),
  };
}

export function formatRuleExplanation(ruleId) {
  const info = explainRule(ruleId);
  if (!info) return null;

  const lines = [
    `${info.id} — ${info.title}`,
    `Principle: ${info.principle} | Tier: ${info.tier} | Severity: ${info.severity}`,
    `Summary: ${info.shortDescription}`,
    '',
    'Why it hurts:',
    `  ${info.why}`,
    '',
    'Minimal refactor:',
    `  ${info.fix}`,
    '',
    'Before (problematic):',
    ...info.badExample.split('\n').map((l) => `  ${l}`),
    '',
    'After (clean):',
    ...info.goodExample.split('\n').map((l) => `  ${l}`),
    '',
    'Anti-dogma exceptions:',
    `  ${info.exceptions}`,
    '',
    `Docs: ${info.docUrl}`,
  ];
  return `${lines.join('\n')}\n`;
}

const PRINCIPLE_SECTIONS = Object.freeze([
  ['S', 'Single Responsibility Principle (S)'],
  ['O', 'Open/Closed Principle (O)'],
  ['L', 'Liskov Substitution Principle (L)'],
  ['I', 'Interface Segregation Principle (I)'],
  ['D', 'Dependency Inversion Principle (D)'],
]);

/**
 * Generates docs/RULES.md directly from RULE_CATALOG and RULE_GUIDES
 * so documentation and `solid-principles-check explain` never drift.
 */
export function renderRulesMarkdown() {
  const lines = [
    '<!-- Generated from src/core/explain.mjs via `pnpm run docs:rules`. Do not edit by hand. -->',
    '# SOLID Principles Check: Rule Reference',
    '',
    'Every rule in `solid-principles-check` belongs to one of three severity tiers:',
    '',
    '- **Law (`error`):** A mechanical finding eligible for `--fail-on error`, such as a runtime dependency cycle or forbidden layer import. Validate these decisions on your own history before requiring the check.',
    '- **Rule (`warning`):** A warning about a pattern such as subtype dispatch or an empty interface implementation. Review local exceptions before opting into `--fail-on warning`.',
    '- **Signal (`note`):** An advisory question for the reviewer. Signals never set the mechanical failure threshold.',
    '',
    'Run `solid-principles-check explain <RULE-ID>` in your terminal at any time to view any rule offline.',
    'Run `node --test tests/project_examples.test.mjs` in a checkout after `pnpm install --frozen-lockfile` for executable examples of all 25 checks. Each has a trigger, a near miss and a correction. The short sketches below illustrate design choices. They can omit imports, history or threshold-sized code and do not establish equivalent runtime behavior.',
    '',
    '---',
  ];

  for (const [principleKey, heading] of PRINCIPLE_SECTIONS) {
    lines.push('', `## ${heading}`);
    const rules = Object.values(RULE_CATALOG).filter((r) => r.principle === principleKey);
    for (const meta of rules) {
      const guide = RULE_GUIDES[meta.id];
      lines.push(
        '',
        `### ${meta.id}`,
        `**${meta.title}** · Tier: \`${meta.tier}\` · Severity: \`${meta.severity}\``,
        '',
        meta.shortDescription,
        '',
        `- **Why it hurts:** ${guide.why}`,
        `- **Minimal refactor:** ${guide.fix}`,
        `- **Anti-dogma exceptions:** ${guide.exceptions}`,
        '',
        '```ts',
        '// Example before a change',
        guide.badExample,
        '',
        '// Possible change',
        guide.goodExample,
        '```',
      );
    }
  }

  return `${lines.join('\n')}\n`;
}
