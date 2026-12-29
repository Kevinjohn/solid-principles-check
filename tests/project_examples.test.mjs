import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid, explainRule } from '../src/index.mjs';

const pad = (prefix, count) => Array.from({ length: count }, (_, i) => `const ${prefix}${i} = ${i};`).join('\n');
const cases = {
  'SOLID-S01': {
    file: 'src/order_manager.ts',
    bad: `export class OrderManager {\n  private email = ''; private invoiceTotal = 0; private passwordHash = ''; private taxRate = 0.2;\n  setEmail(value) { ${pad('a', 40)} this.email = value; return this.email + a0; }\n  formatReceipt() { return this.email + ' receipt'; }\n  resetPassword(value) { ${pad('b', 40)} this.passwordHash = value; return this.passwordHash + b0; }\n  verifyPassword() { return Boolean(this.passwordHash); }\n  addCharge(value) { ${pad('c', 40)} this.invoiceTotal += value; return this.invoiceTotal + c0; }\n  computeTax() { ${pad('d', 40)} return this.invoiceTotal * this.taxRate + d0; }\n}`,
    clean: `export class ContactProfile { private email = ''; setEmail(value) { this.email = value; return this.email + 0; } formatReceipt() { return this.email + ' receipt'; } }\nexport class PasswordManager { private passwordHash = ''; resetPassword(value) { this.passwordHash = value; return this.passwordHash + 0; } verifyPassword() { return Boolean(this.passwordHash); } }\nexport class InvoiceManager { private invoiceTotal = 0; private taxRate = 0.2; addCharge(value) { this.invoiceTotal += value; return this.invoiceTotal + 0; } computeTax() { return this.invoiceTotal * this.taxRate + 0; } }`,
  },
  'SOLID-S02': {
    file: 'src/domain/report.ts',
    bad: `import { PrismaClient } from '@prisma/client';\nimport { S3Client } from '@aws-sdk/client-s3';\nimport { send } from '@sendgrid/mail';\nconst db = new PrismaClient();\nconst storage = new S3Client({});\nexport async function publish(id: string) { const row = await db.item.findUnique({ where: { id } }); await storage.send(row); return send(row); }`,
    clean: `export async function publish(id, { db, storage, mailer }) { const row = await db.item.findUnique({ where: { id } }); await storage.send(row); return mailer.send(row); }`,
  },
  'SOLID-S03': {
    file: 'src/service.ts', history: true,
    base: `export const existing = 1;\n${pad('b', 280)}`,
    bad: `export const existing = 1;\n${Array.from({ length: 1100 }, (_, i) => `export const head${i} = ${i};`).join('\n')}`,
    clean: `export const existing = 1;\nexport * from './service_parts/part0.js';\nexport * from './service_parts/part1.js';\nexport * from './service_parts/part2.js';\nexport * from './service_parts/part3.js';`,
    cleanFiles: Object.fromEntries(Array.from({ length: 4 }, (_, part) => [
      `src/service_parts/part${part}.ts`, Array.from({ length: 275 }, (_, index) => {
        const name = part * 275 + index;
        return `export const head${name} = ${name};`;
      }).join('\n'),
    ])),
  },
  'SOLID-S04': {
    file: 'src/sync.ts',
    bad: `export function syncAccount(input) {\n${Array.from({ length: 14 }, (_, i) => `if (input.step === ${i}) { input.count += ${i}; }`).join('\n')}\n${Array.from({ length: 80 }, (_, i) => `const phase${i} = input.count + ${i};`).join('\n')}\nreturn input.count;\n}`,
    clean: `const stepIncrements = new Map(${JSON.stringify(Array.from({ length: 14 }, (_, step) => [step, step]))});\nexport function syncAccount(input) {\n  if (stepIncrements.has(input.step)) input.count += stepIncrements.get(input.step);\n  return input.count;\n}`,
  },
  'SOLID-S05': {
    file: 'src/checkout.ts',
    bad: `export class CheckoutService { constructor(cart, tax, promo, shipping, billing, fraud, audit, mailer) {} }`,
    clean: `export class CheckoutService { constructor({ cart, tax, promo, shipping, billing, fraud, audit, mailer }) { Object.assign(this, { cart, tax, promo, shipping, billing, fraud, audit, mailer }); } }`,
  },
  'SOLID-S06': {
    file: 'src/helpers.ts',
    bad: `import { parse } from 'date-fns';\nimport { createHash, createHmac } from 'node:crypto';\nexport function formatInvoiceDate(d) { return parse(d); }\nexport function parseInvoiceDate(d) { return parse(d); }\nexport function validateInvoiceDate(d) { return Boolean(parse(d)); }\nexport function verifyWebhookHmac(sig) { return createHmac('sha256', sig); }\nexport function rotateWebhookSecret(s) { return createHash('sha256').update(s); }\nexport function hashWebhook(s) { return createHash('sha1').update(s); }\n${pad('p', 160)}`,
    clean: `export { formatInvoiceDate, parseInvoiceDate, validateInvoiceDate } from './date_helpers.js';\nexport { verifyWebhookHmac, rotateWebhookSecret, hashWebhook } from './webhook_helpers.js';`,
    cleanFiles: {
      'src/date_helpers.ts': `import { parse } from 'date-fns';\nexport function formatInvoiceDate(d) { return parse(d); }\nexport function parseInvoiceDate(d) { return parse(d); }\nexport function validateInvoiceDate(d) { return Boolean(parse(d)); }`,
      'src/webhook_helpers.ts': `import { createHash, createHmac } from 'node:crypto';\nexport function verifyWebhookHmac(sig) { return createHmac('sha256', sig); }\nexport function rotateWebhookSecret(s) { return createHash('sha256').update(s); }\nexport function hashWebhook(s) { return createHash('sha1').update(s); }`,
    },
  },
  'SOLID-O01': {
    file: 'src/channel.ts',
    bad: `export function deliver(channel, value) {\nswitch (channel) { case 'email': return email(value); case 'sms': return sms(value); case 'push': return push(value); case 'webhook': return webhook(value); case 'fax': return fax(value); default: return null; }\n}`,
    clean: `const handlers = { email, sms, push, webhook, fax };\nexport function deliver(channel, value) { return Object.hasOwn(handlers, channel) ? handlers[channel](value) : null; }`,
  },
  'SOLID-O02': {
    file: 'src/area.ts',
    bad: `export function area(shape) {\nif (shape instanceof Circle) return Math.PI * shape.radius ** 2;\nif (shape instanceof Rectangle) return shape.width * shape.height;\nreturn 0;\n}`,
    clean: `export function area(shape) { return typeof shape?.area === 'function' ? shape.area() : 0; }`,
  },
  'SOLID-O03': {
    file: 'src/domain/storage_service.ts',
    bad: `import pg from 'pg';\nimport { S3Client } from '@aws-sdk/client-s3';\nexport function store(provider, value) {\nswitch (provider) { case 'pg': return pg.query(value); case 's3': return S3Client.send(value); default: return null; }\n}`,
    clean: `export function store(provider, value, storagePort) {\nif (provider === 'pg' || provider === 's3') return storagePort.put(value);\nreturn null;\n}`,
  },
  'SOLID-L01': {
    file: 'src/storage.ts',
    bad: `export abstract class Store { abstract read(id: string): string; abstract write(id: string, value: string): void; }\nexport class ReadOnlyStore extends Store { read(id: string) { return id; } write() { throw new Error('Not implemented'); } }`,
    clean: `export abstract class ReadableStore { abstract read(id: string): string; }\nexport class ReadOnlyStore extends ReadableStore { read(id: string) { return id; } write(id: string, value: string) { throw new Error('Not implemented'); } }`,
  },
  'SOLID-L02': {
    file: 'src/cache.ts',
    bad: `export abstract class BaseCache { abstract get(key: string): string; }\nexport class StrictCache extends BaseCache {\n// @ts-expect-error incompatible return contract\nget(key: string): number { return 42; }\n}`,
    clean: `export abstract class BaseCache { abstract get(key: string): string; }\nexport class StrictCache extends BaseCache { get(key: string): string { return '42'; } }`,
  },
  'SOLID-L03': {
    file: 'src/limiter.ts',
    bad: `export interface RateLimiter { check(key: string, cost: number): boolean; }\nexport class MemoryLimiter implements RateLimiter { hits = new Map(); check(key: string, cost: number) { return (this.hits.get(key) ?? 0) < 10; } }`,
    clean: `export interface RateLimiter { check(key: string, cost: number): boolean; }\nexport class MemoryLimiter implements RateLimiter { hits = new Map(); check(key: string, cost: number) { return (this.hits.get(key) ?? 0) + cost <= 10; } }`,
  },
  'SOLID-L04': {
    file: 'src/flush.ts',
    bad: explainRule('SOLID-L04').badExample,
    clean: explainRule('SOLID-L04').goodExample,
  },
  'SOLID-L05': {
    file: 'src/exporter.ts',
    bad: `export class BaseExporter { constructor(private auditSink) {} writeAuditLog() { this.auditSink.write(); } }\nexport class PreviewExporter extends BaseExporter { writeAuditLog() {} }`,
    clean: `export class BaseExporter { constructor(private auditSink) {} writeAuditLog() { return this.auditSink.write(); } }\nexport class PreviewExporter extends BaseExporter {}`,
  },
  'SOLID-I01': {
    file: 'src/notification.ts',
    bad: `export interface NotificationChannel {\n/**\n * @remarks Must send the requested email.\n */\nsendEmail(): Promise<void>;\n/**\n * @remarks Must send the requested SMS.\n */\nsendSms(): Promise<void>;\nsendWebhook(): Promise<void>;\n}\nexport class WebhookOnlyChannel implements NotificationChannel {\nsendEmail() {}\nsendSms() {}\nsendWebhook() { return post(); }\n}`,
    clean: `export interface WebhookSender { sendWebhook(): Promise<void>; }\nexport class WebhookOnlyChannel implements WebhookSender { sendEmail() {} sendSms() {} sendWebhook() { return post(); } }`,
  },
  'SOLID-I02': {
    file: 'src/greeting.ts',
    bad: `export interface AppContext { currentUser: { name: string }; log(): void; now(): Date; get(): void; send(): void; read(): void; count(): void; enabled(): boolean; write(): void; enqueue(): void; }\nexport function formatGreeting(ctx: AppContext) { return 'Hi ' + ctx.currentUser.name; }`,
    clean: `export function formatGreeting(user: { name: string }) { return 'Hi ' + user.name; }`,
  },
  'SOLID-I03': {
    file: 'src/account_port.ts',
    bad: `export interface AccountPort { findById(); list(); create(); update(); delete(); suspend(); restore(); impersonate(); auditLog(); exportCsv(); }`,
    clean: `export interface AccountReader { findById(); list(); }\nexport interface AccountWriter { create(); update(); delete(); }\nexport interface AccountAdmin { suspend(); restore(); impersonate(); auditLog(); exportCsv(); }`,
  },
  'SOLID-I04': {
    file: 'src/plugin.ts',
    bad: `export interface Plugin { init(): void; onAuth?(): void; onBilling?(): void; onExport?(): void; }`,
    clean: `export interface PluginLifecycle { init(): void; }\nexport interface AuthHook { onAuth(): void; }\nexport interface BillingHook { onBilling(): void; }\nexport interface ExportHook { onExport(): void; }`,
  },
  'SOLID-I05': {
    file: 'src/export_users.ts',
    bad: `export function exportUsers(orgId: string, includeDeleted: boolean, maskEmails: boolean, dryRun: boolean) { if (includeDeleted) { if (maskEmails) return !dryRun; } return false; }`,
    clean: `export function exportUsers(orgId: string, options: { includeDeleted?: boolean; maskEmails?: boolean; dryRun?: boolean } = {}) { if (options.includeDeleted) { if (options.maskEmails) return !options.dryRun; } return false; }`,
  },
  'SOLID-D01': {
    file: 'src/auth.ts',
    files: { 'src/users.ts': `import { authenticate } from './auth.js'; export const loadUser = () => authenticate();` },
    bad: `import { loadUser } from './users.js'; export const authenticate = () => loadUser();`,
    clean: `export const authenticate = () => 'ok';`,
  },
  'SOLID-D02': {
    file: 'src/domain/order.ts',
    config: { layers: [{ name: 'domain', include: ['src/domain/**'], disallow: ['infra'] }, { name: 'infra', include: ['src/infra/**'], disallow: [] }] },
    files: { 'src/infra/db.ts': `export const runQuery = () => 'ok';` },
    bad: `import { runQuery } from '../infra/db.js'; export const load = () => runQuery();`,
    clean: `export interface OrderRepo { load(): string; } export const load = (repo: OrderRepo) => repo.load();`,
  },
  'SOLID-D03': {
    file: 'src/domain/billing_service.ts',
    bad: `import { PrismaClient } from '@prisma/client'; export class BillingService { private db = new PrismaClient(); charge(id) { return this.db.charge(id); } }`,
    clean: `export class BillingService { constructor(private payments: PaymentGateway) {} charge(id) { return this.payments.charge(id); } }`,
  },
  'SOLID-D04': {
    file: 'src/core/registry.ts',
    files: { ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`src/consumer${i}.ts`, `import { registry } from './core/registry.js'; export const item${i} = registry;`])), 'src/reporters/markdown.ts': `import { format } from './format.js'; import { escape } from './escape.js'; import { render } from './render.js'; export const renderMarkdown = () => format(escape(render()));`, 'src/reporters/format.ts': `export const format = (x) => x;`, 'src/reporters/escape.ts': `export const escape = (x) => x;`, 'src/reporters/render.ts': `export const render = () => 'md';` },
    bad: `import { renderMarkdown } from '../reporters/markdown.js'; export const registry = { renderMarkdown };`,
    clean: `export const registry = { rules: [], renderMarkdown: () => 'md' };`,
  },
  'SOLID-D05': {
    file: 'src/domain/session.ts',
    bad: `export function calculateExpiry(now: Date) { const ttl = Number(process.env.SESSION_TTL_MS); return new Date(now.getTime() + ttl); }`,
    clean: `export function calculateExpiry(now: Date, sessionTtlMs: number) { return new Date(now.getTime() + sessionTtlMs); }`,
  },
  'SOLID-D06': {
    file: 'src/tenant.ts',
    bad: `let currentTenant = null; export function setTenant(id) { currentTenant = id; } export function getTenant() { return currentTenant; }`,
    clean: `export function createTenantScope(initialTenant = null) { let currentTenant = initialTenant; return { setTenant(id) { currentTenant = id; }, getTenant() { return currentTenant; } }; }`,
  },
};

const expectedFindings = {
  'SOLID-S01': [{ line: 1, symbol: 'OrderManager', tier: 'signal' }],
  'SOLID-S02': [{ line: 1, symbol: 'src/domain/report.ts', tier: 'signal' }],
  'SOLID-S03': [{ line: 2, symbol: 'src/service.ts', tier: 'signal' }],
  'SOLID-S04': [{ line: 1, symbol: 'syncAccount', tier: 'signal' }],
  'SOLID-S05': [{ line: 1, symbol: 'CheckoutService', tier: 'signal' }],
  'SOLID-S06': [{ line: 1, symbol: 'src/helpers.ts', tier: 'signal' }],
  'SOLID-O01': [{ line: 2, symbol: 'deliver:switch(channel)', tier: 'signal' }],
  'SOLID-O02': [{ line: 2, symbol: 'area', tier: 'rule' }],
  'SOLID-O03': [{ line: 4, symbol: 'store:provider(provider)', tier: 'signal' }],
  'SOLID-L01': [{ line: 2, symbol: 'ReadOnlyStore.write', tier: 'law' }],
  'SOLID-L02': [{ line: 4, symbol: 'StrictCache.get', tier: 'law' }],
  'SOLID-L03': [{ line: 2, symbol: 'MemoryLimiter.check', tier: 'signal' }],
  'SOLID-L04': [{ line: 6, symbol: 'flush', tier: 'rule' }],
  'SOLID-L05': [{ line: 2, symbol: 'PreviewExporter.writeAuditLog', tier: 'signal' }],
  'SOLID-I01': [
    { line: 13, symbol: 'WebhookOnlyChannel.sendEmail', tier: 'rule' },
    { line: 14, symbol: 'WebhookOnlyChannel.sendSms', tier: 'rule' },
  ],
  'SOLID-I02': [{ line: 2, symbol: 'formatGreeting(ctx)', tier: 'signal' }],
  'SOLID-I03': [{ line: 1, symbol: 'AccountPort', tier: 'signal' }],
  'SOLID-I04': [{ line: 1, symbol: 'Plugin', tier: 'signal' }],
  'SOLID-I05': [{ line: 1, symbol: 'exportUsers', tier: 'signal' }],
  'SOLID-D01': [{ line: 1, symbol: 'src/auth.ts -> src/users.ts', tier: 'law' }],
  'SOLID-D02': [{ line: 1, symbol: 'domain->infra', tier: 'law' }],
  'SOLID-D03': [{ line: 1, symbol: 'BillingService.field:db', tier: 'signal' }],
  'SOLID-D04': [{ line: 1, symbol: 'src/reporters/markdown.ts', tier: 'signal' }],
  'SOLID-D05': [{ line: 1, symbol: 'calculateExpiry', tier: 'signal' }],
  'SOLID-D06': [{ line: 1, symbol: 'currentTenant', tier: 'signal' }],
};

const nearMisses = {
  'SOLID-S01': `export class OrderManager { private db; save(o) { return this.db.save(o); } update(o) { return this.db.update(o); } find(id) { return this.db.find(id); } remove(id) { return this.db.remove(id); } }`,
  'SOLID-S02': `import { PrismaClient } from '@prisma/client'; const db = new PrismaClient(); export const load = (id) => db.item.findUnique({ where: { id } });`,
  'SOLID-S03': `export const existing = 1;\n${Array.from({ length: 180 }, (_, i) => `export const near${i} = ${i};`).join('\n')}`,
  'SOLID-S04': `export function sync(input) {\n${Array.from({ length: 13 }, (_, i) => `if (input.step === ${i}) input.count += ${i};`).join('\n')}\n${Array.from({ length: 55 }, (_, i) => `const near${i} = input.count + ${i};`).join('\n')}\nreturn input.count;\n}`,
  'SOLID-S05': `export class CheckoutService { constructor(cart, tax, shipping, billing, fraud, audit) {} }`,
  'SOLID-S06': `export function formatDate(d) { return new Date(d).toISOString(); } export function parseDate(d) { return new Date(d); }`,
  'SOLID-O01': `export function deliver(channel, value) { switch (channel) { case 'email': return email(value); case 'sms': return sms(value); case 'push': return push(value); case 'webhook': return webhook(value); default: return null; } }`,
  'SOLID-O02': `export function area(shape) { if (shape instanceof Circle) return shape.area(); return 0; }`,
  'SOLID-O03': `import pg from 'pg'; export function store(provider, value) { if (provider === 'pg') return pg.query(value); return null; }`,
  'SOLID-L01': `export abstract class Store { abstract read(id: string): string; abstract write(id: string): void; } export class ReadOnlyStore extends Store { read(id) { return id; } write(id) { if (id) throw new Error('disabled'); } }`,
  'SOLID-L02': `export abstract class BaseCache { abstract get(key: string): string; } export class StrictCache extends BaseCache { get(key: string): string { return key; } }`,
  'SOLID-L03': `export interface RateLimiter { check(key: string, cost: number): boolean; } export class MemoryLimiter implements RateLimiter { check(key: string, cost: number) { return this.hits.get(key) + cost <= 10; } }`,
  'SOLID-L04': `export function flush(value: unknown) { if (value && typeof value === 'object' && 'flushBatch' in value) return value.flushBatch; }`,
  'SOLID-L05': `export class BaseExporter { writeAuditLog() { return audit(); } } export class PreviewExporter extends BaseExporter { writeAuditLog() { return super.writeAuditLog(); } }`,
  'SOLID-I01': `export interface Logger { info(message: string): void; close(): void; } export class NoopLogger implements Logger { info() {} close() {} }`,
  'SOLID-I02': `export interface AppContext { currentUser: { name: string }; logger: { log(): void }; clock: { now(): Date }; database: { get(): void }; mailer: { send(): void }; cache: { read(): void }; metrics: { count(): void }; featureFlags: { enabled(): boolean }; audit: { write(): void }; queue: { enqueue(): void }; } export function formatGreeting(ctx: AppContext) { ctx.logger.log(); return ctx.currentUser.name; }`,
  'SOLID-I03': `export interface AccountPort { findById(); list(); create(); update(); delete(); suspend(); restore(); impersonate(); auditLog(); }`,
  'SOLID-I04': `export interface Plugin { init(): void; onAuth?(): void; onBilling?(): void; }`,
  'SOLID-I05': `export function exportUsers(orgId: string, includeDeleted: boolean, maskEmails: boolean, dryRun: boolean) { if (includeDeleted) return true; return false; }`,
  'SOLID-D01': `export const authenticate = () => 'ok';`,
  'SOLID-D02': `export const load = () => 'ok';`,
  'SOLID-D03': `export class BillingService { constructor(private payments: PaymentGateway) {} charge(id) { return this.payments.charge(id); } }`,
  'SOLID-D04': `export const registry = { rules: [] };`,
  'SOLID-D05': `export function calculateExpiry(now: Date, sessionTtlMs: number) { return new Date(now.getTime() + sessionTtlMs); }`,
  'SOLID-D06': `export function createTenantScope(initialTenant = null) { let currentTenant = initialTenant; return { setTenant(id) { currentTenant = id; }, getTenant() { return currentTenant; } }; }`,
};

const expectedReasons = {
  'SOLID-S01': 'Disjoint clusters of methods touching separate fields or dependencies often signal two unrelated actors sharing one class.',
  'SOLID-S02': 'Combining transport, persistence, filesystem, or UI concerns in one module couples unrelated failure modes and complicates testing.',
  'SOLID-S03': 'Rapid file growth above the seam threshold is a strong prompt to check whether a new responsibility was bolted on.',
  'SOLID-S04': 'Long, heavily-branched functions typically blend validation, state orchestration, and side effects into one untestable block.',
  'SOLID-S05': 'A wide constructor signature can make initialization difficult to read and test.',
  'SOLID-S06': 'Functional "grab-bag" modules bundle unrelated capabilities and pull unnecessary transitive dependencies into callers.',
  'SOLID-O01': 'A growing dispatch can make variants easy to miss if several sites must change together. A single protocol parser may be the right place for all cases.',
  'SOLID-O02': 'Downcasting a polymorphic parameter to concrete subtypes couples the consumer to every implementation and breaks Open/Closed.',
  'SOLID-O03': 'Embedding concrete backend/vendor names in business logic violates Open/Closed and Dependency Inversion whenever a new provider is added.',
  'SOLID-L01': 'Callers holding the base type or interface cannot safely substitute this subtype without hitting runtime crashes.',
  'SOLID-L02': 'Silencing type-checker diagnostics on an override hides incompatible parameter or return contracts that break substitutability.',
  'SOLID-L03': 'Silently dropping base-contract inputs can violate caller expectations about filtering, scoping, or side effects.',
  'SOLID-L04': 'One local implementor lacks the required operation used by this branch. Other callers may assume it is available.',
  'SOLID-L05': 'Silently neutralizing an inherited method weakens the base class postcondition and surprises callers expecting base behavior.',
  'SOLID-I01': 'Callers relying on the documented effect can observe its absence.',
  'SOLID-I02': 'Depending on a wide context or service interface forces callers and tests to construct far more surface than the function actually needs.',
  'SOLID-I03': 'Wide behavioral interfaces couple every implementor and test double to unrelated operations.',
  'SOLID-I04': 'Optional methods may be intentional extension points. Where callers repeatedly guard for the same capabilities, the contract may describe several roles.',
  'SOLID-I05': 'Boolean flag parameters and wide positional argument lists couple callers to internal mode branches and make call sites unreadable.',
  'SOLID-D01': 'Initialization can depend on module load order. Check which values are consumed during startup.',
  'SOLID-D02': 'This import crosses an explicitly configured architecture boundary.',
  'SOLID-D03': 'Hard-coding volatile I/O or external client construction inside business logic makes unit testing brittle and prevents swapping adapters.',
  'SOLID-D04': 'Instability is the fraction of outgoing local runtime edges among incoming and outgoing local edges. It does not measure observed change frequency. Check whether this dependency belongs behind a stable interface.',
  'SOLID-D05': 'Reading process.env, calling global fetch, or importing concrete framework singletons can hide a runtime dependency from callers.',
  'SOLID-D06': 'A write to a module binding can share data between callers. Lazy initialization of a stateless helper does not by itself establish a leak.',
};

const expectedEvidence = {
  'SOLID-S01': ['setEmail (fields: email; calls: none; imports: none), formatReceipt (fields: email; calls: none; imports: none)', 'resetPassword (fields: passwordHash; calls: none; imports: none), verifyPassword (fields: passwordHash; calls: none; imports: none)', 'addCharge (fields: invoiceTotal; calls: none; imports: none), computeTax (fields: invoiceTotal, taxRate; calls: none; imports: none)', 'Groups require at least two connected methods. Stateless methods without a recognized dependency and singleton groups do not count.'],
  'SOLID-S02': ['src/domain/report.ts:1 imports "@prisma/client" (db)', 'src/domain/report.ts:2 imports "@aws-sdk/client-s3" (fs)', 'src/domain/report.ts:3 imports "@sendgrid/mail" (mail)'],
  'SOLID-S03': [],
  'SOLID-S04': [],
  'SOLID-S05': [],
  'SOLID-S06': ['[formatInvoiceDate, parseInvoiceDate, validateInvoiceDate] uses import:parse', '[rotateWebhookSecret, hashWebhook] uses import:createHash', 'Only multi-function groups count. The heuristic excludes conventional logging bindings and traces calls to local helpers.'],
  'SOLID-O01': [],
  'SOLID-O02': ['src/area.ts:2 (shape instanceof Circle)', 'src/area.ts:3 (shape instanceof Rectangle)'],
  'SOLID-O03': ['pg selects pg', 's3 selects @aws-sdk/client-s3'],
  'SOLID-L01': [],
  'SOLID-L02': [],
  'SOLID-L03': [],
  'SOLID-L04': ['src/flush.ts:4 · Legacy · flushBatch missing', 'src/flush.ts:2 · Buffered · flushBatch declared'],
  'SOLID-L05': [],
  'SOLID-I01': ['src/notification.ts:5 declares sendEmail', 'src/notification.ts:9 declares sendSms'],
  'SOLID-I02': [],
  'SOLID-I03': ['Counting unit: typed fields count once each (0); consuming methods count once per method using a typed field (0). Untyped and unresolved type uses are outside these counts.', 'Observed 0 forwarded or unresolved typed uses.', 'Unobserved declared methods: findById, list, create, update, delete, suspend, restore, impersonate, auditLog, exportCsv.', 'Shared methods can connect otherwise separate roles: none.'],
  'SOLID-I04': ['Optional methods: onAuth, onBilling, onExport. Ratio 3/4 = 0.750.'],
  'SOLID-I05': [],
  'SOLID-D01': ['src/auth.ts:1 loads src/users.ts', 'src/users.ts:1 loads src/auth.ts'],
  'SOLID-D02': ['solid.config.json disallows runtime dependencies from domain to infra', 'src/domain/order.ts:1 imports ../infra/db.js → src/infra/db.ts'],
  'SOLID-D03': [],
  'SOLID-D04': ['Source edges: src/core/registry.ts -> src/reporters/markdown.ts.', 'Target edges: src/reporters/markdown.ts -> src/reporters/format.ts, src/reporters/markdown.ts -> src/reporters/escape.ts, src/reporters/markdown.ts -> src/reporters/render.ts.'],
  'SOLID-D05': [],
  'SOLID-D06': ['src/tenant.ts:1 in setTenant'],
};

const expectedMetrics = {
  'SOLID-S03': { baseCodeLines: 281, headCodeLines: 1101 },
  'SOLID-S04': { codeLines: 95, complexity: 15 },
  'SOLID-S05': { constructorParamCount: 8 },
  'SOLID-O01': { branchCount: 5, kind: 'switch' },
  'SOLID-L01': { contractFile: 'src/storage.ts', contractLine: 1 },
  'SOLID-L02': { diagnosticCode: 2416, contractSignature: '(key: string) => string' },
  'SOLID-L03': { unusedParams: ['cost'], contractFile: 'src/limiter.ts' },
  'SOLID-L05': { baseEvidence: ['calls this.auditSink.write'] },
  'SOLID-I02': { interfaceMembers: 10, membersUsed: 1, used: ['currentUser'] },
  'SOLID-I05': { booleanParamCount: 3, branchFlags: ['includeDeleted', 'maskEmails'] },
  'SOLID-D03': { detailKey: 'new:PrismaClient' },
  'SOLID-D05': { classification: 'domain/service', ambientKind: 'process.env', access: 'process.env.SESSION_TTL_MS' },
};

async function writeProject(root, project) {
  for (const [file, content] of Object.entries(project.files ?? {})) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  if (project.config) await fs.writeFile(path.join(root, 'solid.config.json'), JSON.stringify(project.config));
  const target = path.join(root, project.file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, project.content);
  if (project.decoy) {
    for (const [file, content] of Object.entries(project.decoy.files ?? {})) {
      const decoyDependency = path.join(root, file);
      await fs.mkdir(path.dirname(decoyDependency), { recursive: true });
      await fs.writeFile(decoyDependency, content);
    }
    const decoyTarget = path.join(root, project.decoy.file);
    await fs.mkdir(path.dirname(decoyTarget), { recursive: true });
    await fs.writeFile(decoyTarget, project.decoy.content);
  }
}

async function scan(project, failOn = 'none') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-rule-project-'));
  try {
    if (project.history) {
      await writeProject(root, { ...project, content: project.base, decoy: null });
      const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'Rule example fixture');
      git('config', 'user.email', 'fixture@example.invalid');
      git('add', '.');
      git('commit', '-qm', 'base project');
      await writeProject(root, project);
      git('add', '.');
      git('commit', '-qm', 'example project');
      return await checkSolid({ repoRoot: root, diffSpec: 'HEAD~1...HEAD', failOn });
    }
    await writeProject(root, project);
    return await checkSolid({ repoRoot: root, scanAll: true, failOn });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

for (const [ruleId, fixture] of Object.entries(cases)) {
  test(`${ruleId} documentation project has exact positive, near-miss and corrected outcomes`, async () => {
    const expected = expectedFindings[ruleId];
    const gate = expected.some(({ tier }) => tier === 'law') ? 'error' : 'warning';
    const positive = await scan({ ...fixture, content: fixture.bad }, gate);
    const matches = positive.findings.filter((finding) => finding.ruleId === ruleId && finding.file === fixture.file);
    const expectedCount = expected.length;
    assert.equal(matches.length, expectedCount, `expected ${expectedCount} ${ruleId} finding(s) in ${fixture.file}; got ${JSON.stringify(positive.findings)}`);
    assert.deepEqual(matches.map(({ line, symbol, tier }) => ({ line, symbol, tier })), expectedFindings[ruleId]);
    assert.equal(positive.analysisStatus, 'complete', `positive ${ruleId} project must be fully analyzed`);
    assert.equal(positive.exitCode, expected.some(({ tier }) => tier === 'law' || tier === 'rule') ? 1 : 0,
      `positive ${ruleId} project must have the expected warning-threshold status`);
    assert.deepEqual(matches.flatMap((finding) => finding.evidence ?? []), expectedEvidence[ruleId], `${ruleId} evidence changed`);
    for (const finding of matches) {
      assert.equal(finding.id, JSON.stringify([ruleId, fixture.file, finding.symbol, finding.detailKey ?? null]));
      const evidence = finding.evidence ?? [];
      const metrics = finding.metrics ?? {};
      assert.ok(evidence.length > 0 || Object.keys(metrics).length > 0 || finding.detailKey,
        `${ruleId} needs concrete evidence, metric support or a specific detail key`);
      assert.ok(evidence.every((item) => typeof item === 'string' && item.trim().length > 8), `${ruleId} evidence must be meaningful text`);
      assert.equal(finding.whyItHurts, expectedReasons[ruleId], `${ruleId} reason changed`);
      assert.ok(typeof finding.minimalRefactor === 'string' && finding.minimalRefactor.trim().length > 10, `${ruleId} needs a concrete corrective direction`);
      for (const [key, value] of Object.entries(expectedMetrics[ruleId] ?? {})) {
        assert.deepEqual(key === 'detailKey' ? finding.detailKey : metrics[key], value, `${ruleId} metric ${key} changed`);
      }
    }

    const nearMiss = await scan({ ...fixture, content: nearMisses[ruleId] }, gate);
    assert.equal(nearMiss.findings.some((finding) => finding.ruleId === ruleId && finding.file === fixture.file), false,
      `near miss unexpectedly produced ${ruleId}: ${JSON.stringify(nearMiss.findings)}`);
    assert.equal(nearMiss.analysisStatus, 'complete');
    assert.equal(nearMiss.exitCode, 0, `near miss should clear the configured ${gate} threshold`);
    const corrected = await scan({
      ...fixture,
      content: fixture.clean,
      files: { ...fixture.files, ...fixture.cleanFiles },
    }, gate);
    assert.equal(corrected.findings.some((finding) => finding.ruleId === ruleId && finding.file === fixture.file), false,
      `correction retained ${ruleId}: ${JSON.stringify(corrected.findings)}`);
    assert.equal(corrected.analysisStatus, 'complete');
    assert.equal(corrected.exitCode, 0, `correction should clear the configured ${gate} threshold`);

    const decoyFile = path.posix.join(path.posix.dirname(fixture.file), `decoy_${path.posix.basename(fixture.file)}`);
    let decoy = { file: decoyFile, content: fixture.bad, files: {} };
    if (ruleId === 'SOLID-D01') {
      decoy = {
        file: 'src/decoy_auth.ts',
        content: `import { loadUser } from './decoy_users.js'; export const authenticate = () => loadUser();`,
        files: { 'src/decoy_users.ts': `import { authenticate } from './decoy_auth.js'; export const loadUser = () => authenticate();` },
      };
    } else if (ruleId === 'SOLID-D04') {
      decoy = {
        file: 'src/core/decoy_registry.ts',
        content: fixture.bad,
        files: Object.fromEntries(Array.from({ length: 6 }, (_, index) => [
          `src/decoy_consumer${index}.ts`, `import { registry } from './core/decoy_registry.js'; export const item${index} = registry;`,
        ])),
      };
    }
    const decoyResult = await scan({
      ...fixture,
      content: nearMisses[ruleId],
      decoy,
    });
    assert.equal(decoyResult.findings.some((finding) => finding.ruleId === ruleId && finding.file === fixture.file), false,
      `an unrelated ${ruleId} decoy must not satisfy the intended identity in ${fixture.file}`);
    assert.ok(decoyResult.findings.some((finding) => finding.ruleId === ruleId && finding.file === decoy.file),
      `the decoy control must actually produce ${ruleId} outside ${fixture.file}`);
  });
}
