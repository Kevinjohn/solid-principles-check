import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

const pad = (prefix, count) => Array.from({ length: count }, (_, i) => `const ${prefix}${i} = ${i};`).join('\n');
const cases = {
  'SOLID-S01': {
    file: 'src/order_manager.ts',
    bad: `export class OrderManager {\n  private email = ''; private invoiceTotal = 0; private passwordHash = ''; private taxRate = 0.2;\n  setEmail(value) { ${pad('a', 40)} this.email = value; return this.email + a0; }\n  formatReceipt() { return this.email + ' receipt'; }\n  resetPassword(value) { ${pad('b', 40)} this.passwordHash = value; return this.passwordHash + b0; }\n  verifyPassword() { return Boolean(this.passwordHash); }\n  addCharge(value) { ${pad('c', 40)} this.invoiceTotal += value; return this.invoiceTotal + c0; }\n  computeTax() { ${pad('d', 40)} return this.invoiceTotal * this.taxRate + d0; }\n}`,
    clean: `export class OrderManager {\n  private db;\n  saveOrder(o) { ${pad('x', 30)} return this.db.insert(o) + x0; }\n  updateOrder(o) { ${pad('y', 30)} return this.db.update(o) + y0; }\n  loadOrder(id) { ${pad('z', 30)} return this.db.get(id) + z0; }\n  deleteOrder(id) { ${pad('q', 30)} return this.db.delete(id) + q0; }\n}`,
  },
  'SOLID-S02': {
    file: 'src/domain/report.ts',
    bad: `import { PrismaClient } from '@prisma/client';\nimport { S3Client } from '@aws-sdk/client-s3';\nimport { send } from '@sendgrid/mail';\nconst db = new PrismaClient();\nconst storage = new S3Client({});\nexport async function publish(id: string) { const row = await db.item.findUnique({ where: { id } }); await storage.send(row); return send(row); }`,
    clean: `import { PrismaClient } from '@prisma/client';\nconst db = new PrismaClient();\nexport async function load(id: string) { return db.item.findUnique({ where: { id } }); }`,
  },
  'SOLID-S03': {
    file: 'src/service.ts', history: true,
    base: `export const existing = 1;\n${pad('b', 280)}`,
    bad: `export const existing = 1;\n${Array.from({ length: 1100 }, (_, i) => `export const head${i} = ${i};`).join('\n')}`,
    clean: `export const existing = 1;\n${pad('h', 280)}`,
  },
  'SOLID-S04': {
    file: 'src/sync.ts',
    bad: `export function syncAccount(input) {\n${Array.from({ length: 14 }, (_, i) => `if (input.step === ${i}) { input.count += ${i}; }`).join('\n')}\n${Array.from({ length: 80 }, (_, i) => `const phase${i} = input.count + ${i};`).join('\n')}\nreturn input.count;\n}`,
    clean: `export function syncAccount(input) {\nreturn validateAndPersist(input);\n}\nfunction validateAndPersist(input) { return input.count; }`,
  },
  'SOLID-S05': {
    file: 'src/checkout.ts',
    bad: `export class CheckoutService { constructor(cart, tax, promo, shipping, billing, fraud, audit, mailer) {} }`,
    clean: `export class CheckoutService { constructor(pricing, fulfillment) {} }`,
  },
  'SOLID-S06': {
    file: 'src/helpers.ts',
    bad: `import { parse } from 'date-fns';\nimport { createHash, createHmac } from 'node:crypto';\nexport function formatInvoiceDate(d) { return parse(d); }\nexport function parseInvoiceDate(d) { return parse(d); }\nexport function validateInvoiceDate(d) { return Boolean(parse(d)); }\nexport function verifyWebhookHmac(sig) { return createHmac('sha256', sig); }\nexport function rotateWebhookSecret(s) { return createHash('sha256').update(s); }\nexport function hashWebhook(s) { return createHash('sha1').update(s); }\n${pad('p', 160)}`,
    clean: `export function formatInvoiceDate(d) { return new Date(d).toISOString(); }\nexport function parseInvoiceDate(d) { return new Date(d); }\nexport function validateInvoiceDate(d) { return Boolean(d); }`,
  },
  'SOLID-O01': {
    file: 'src/channel.ts',
    bad: `export function deliver(channel, value) {\nswitch (channel) { case 'email': return email(value); case 'sms': return sms(value); case 'push': return push(value); case 'webhook': return webhook(value); case 'fax': return fax(value); default: return null; }\n}`,
    clean: `const handlers = { email, sms, push, webhook, fax };\nexport function deliver(channel, value) { return handlers[channel](value); }`,
  },
  'SOLID-O02': {
    file: 'src/area.ts',
    bad: `export function area(shape) {\nif (shape instanceof Circle) return Math.PI * shape.radius ** 2;\nif (shape instanceof Rectangle) return shape.width * shape.height;\nreturn 0;\n}`,
    clean: `export function area(shape) { return shape.area(); }`,
  },
  'SOLID-O03': {
    file: 'src/domain/storage_service.ts',
    bad: `import pg from 'pg';\nimport { S3Client } from '@aws-sdk/client-s3';\nexport function store(provider, value) {\nswitch (provider) { case 'pg': return pg.query(value); case 's3': return S3Client.send(value); default: return null; }\n}`,
    clean: `export function store(storagePort, value) { return storagePort.put(value); }`,
  },
  'SOLID-L01': {
    file: 'src/storage.ts',
    bad: `export abstract class Store { abstract read(id: string): string; abstract write(id: string, value: string): void; }\nexport class ReadOnlyStore extends Store { read(id: string) { return id; } write() { throw new Error('Not implemented'); } }`,
    clean: `export abstract class ReadableStore { abstract read(id: string): string; }\nexport class MemoryStore extends ReadableStore { read(id: string) { return id; } }`,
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
    bad: `export interface Store { save(): void; }\nexport function flush(store: Store) { if ('flushBatch' in store && typeof store.flushBatch === 'function') store.flushBatch(); }`,
    clean: `export interface FlushableStore { flush(): void; }\nexport function flush(store: FlushableStore) { store.flush(); }`,
  },
  'SOLID-L05': {
    file: 'src/exporter.ts',
    bad: `export class BaseExporter { constructor(private auditSink) {} writeAuditLog() { this.auditSink.write(); } }\nexport class PreviewExporter extends BaseExporter { writeAuditLog() {} }`,
    clean: `export class Exporter { constructor(private auditSink) {} writeAuditLog() { return this.auditSink.write(); } }`,
  },
  'SOLID-I01': {
    file: 'src/notification.ts',
    bad: `export interface NotificationChannel {\n/**\n * @remarks Must send the requested email.\n */\nsendEmail(): Promise<void>;\n/**\n * @remarks Must send the requested SMS.\n */\nsendSms(): Promise<void>;\nsendWebhook(): Promise<void>;\n}\nexport class WebhookOnlyChannel implements NotificationChannel {\nsendEmail() {}\nsendSms() {}\nsendWebhook() { return post(); }\n}`,
    clean: `export interface WebhookSender { sendWebhook(): Promise<void>; }\nexport class WebhookOnlyChannel implements WebhookSender { sendWebhook() { return post(); } }`,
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
    clean: `export function exportUsers(orgId: string, options: { includeDeleted?: boolean; maskEmails?: boolean; dryRun?: boolean } = {}) { return Boolean(orgId && options); }`,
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
    clean: `export const registry = { rules: [] };`,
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
  'SOLID-S03': [{ line: 1, symbol: 'src/service.ts', tier: 'signal' }],
  'SOLID-S04': [{ line: 1, symbol: 'syncAccount', tier: 'signal' }],
  'SOLID-S05': [{ line: 1, symbol: 'CheckoutService', tier: 'signal' }],
  'SOLID-S06': [{ line: 1, symbol: 'src/helpers.ts', tier: 'signal' }],
  'SOLID-O01': [{ line: 2, symbol: 'deliver:switch(channel)', tier: 'signal' }],
  'SOLID-O02': [{ line: 2, symbol: 'area', tier: 'rule' }],
  'SOLID-O03': [{ line: 4, symbol: 'store:provider(provider)', tier: 'signal' }],
  'SOLID-L01': [{ line: 2, symbol: 'ReadOnlyStore.write', tier: 'law' }],
  'SOLID-L02': [{ line: 4, symbol: 'StrictCache.get', tier: 'law' }],
  'SOLID-L03': [{ line: 2, symbol: 'MemoryLimiter.check', tier: 'signal' }],
  'SOLID-L04': [{ line: 2, symbol: 'flush', tier: 'rule' }],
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
  'SOLID-S03': `export const existing = 1;\n${Array.from({ length: 998 }, (_, i) => `export const near${i} = ${i};`).join('\n')}`,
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
}

async function scan(project) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-rule-project-'));
  try {
    await writeProject(root, project);
    return await checkSolid({ repoRoot: root, scanAll: true, failOn: 'none' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

for (const [ruleId, fixture] of Object.entries(cases)) {
  test(`${ruleId} documentation project has exact positive, near-miss and corrected outcomes`, async () => {
    const positive = await scan({ ...fixture, content: fixture.bad });
    const matches = positive.findings.filter((finding) => finding.ruleId === ruleId && finding.file === fixture.file);
    const expectedCount = ruleId === 'SOLID-I01' ? 2 : 1;
    assert.equal(matches.length, expectedCount, `expected ${expectedCount} ${ruleId} finding(s) in ${fixture.file}; got ${JSON.stringify(positive.findings)}`);
    assert.deepEqual(matches.map(({ line, symbol, tier }) => ({ line, symbol, tier })), expectedFindings[ruleId]);

    const nearMiss = await scan({ ...fixture, content: nearMisses[ruleId] });
    assert.equal(nearMiss.findings.some((finding) => finding.ruleId === ruleId && finding.file === fixture.file), false,
      `near miss unexpectedly produced ${ruleId}: ${JSON.stringify(nearMiss.findings)}`);
    const corrected = await scan({ ...fixture, content: fixture.clean });
    assert.equal(corrected.findings.some((finding) => finding.ruleId === ruleId && finding.file === fixture.file), false,
      `correction retained ${ruleId}: ${JSON.stringify(corrected.findings)}`);
  });
}
