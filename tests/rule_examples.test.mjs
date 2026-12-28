import assert from 'node:assert/strict';
import test from 'node:test';
import {
  explainRule,
  renderRulesMarkdown,
  RULE_CATALOG,
} from '../src/index.mjs';
import { RULE_GUIDES } from '../src/core/explain.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The generated public reference must stay tied to the same 25 guide entries
// exposed by `explain`, so fixture-backed changes cannot drift from the docs.
test('public rule reference renders every catalog entry from its guide source', async () => {
  const ids = Object.keys(RULE_CATALOG);
  assert.equal(ids.length, 25);
  assert.deepEqual(Object.keys(RULE_GUIDES).sort(), [...ids].sort());
  for (const id of ids) {
    const guide = explainRule(id);
    assert.ok(guide.badExample.trim(), `${id} has a before example`);
    assert.ok(guide.goodExample.trim(), `${id} has an after example`);
    assert.equal(guide.tier, RULE_CATALOG[id].tier, `${id} exposes its catalog tier`);
    assert.ok(guide.docUrl.endsWith(`#${id.toLowerCase()}`), `${id} links to its exact section`);
  }
  assert.equal(await fs.readFile(path.join(repoRoot, 'docs/RULES.md'), 'utf8'), renderRulesMarkdown());
});

function legacyAccountPort() {
  const events = [];
  return {
    findById(id) { events.push(['findById', id]); return { id }; },
    list() { events.push(['list']); return []; },
    create(account) { events.push(['create', account.id]); return account; },
    update(account) { events.push(['update', account.id]); return account; },
    delete(id) { events.push(['delete', id]); return true; },
    suspend(id) { events.push(['suspend', id]); },
    restore(id) { events.push(['restore', id]); },
    impersonate(id) { events.push(['impersonate', id]); },
    auditLog(id) { events.push(['auditLog', id]); return []; },
    exportCsv() { events.push(['exportCsv']); return 'id\\n'; },
    events,
  };
}

function splitAccountPorts() {
  const events = [];
  return {
    reader: {
      findById(id) { events.push(['findById', id]); return { id }; },
      list() { events.push(['list']); return []; },
    },
    writer: {
      create(account) { events.push(['create', account.id]); return account; },
      update(account) { events.push(['update', account.id]); return account; },
      delete(id) { events.push(['delete', id]); return true; },
    },
    admin: {
      suspend(id) { events.push(['suspend', id]); },
      restore(id) { events.push(['restore', id]); },
      impersonate(id) { events.push(['impersonate', id]); },
      auditLog(id) { events.push(['auditLog', id]); return []; },
      exportCsv() { events.push(['exportCsv']); return 'id\\n'; },
    },
    events,
  };
}

test('I03 role split retains all original account operations and behavior', () => {
  const before = legacyAccountPort();
  const after = splitAccountPorts();
  const beforeResult = [
    before.findById('a1'), before.list(), before.create({ id: 'a2' }),
    before.update({ id: 'a2' }), before.delete('a2'), before.suspend('a3'),
    before.restore('a3'), before.impersonate('a4'), before.auditLog('a4'), before.exportCsv(),
  ];
  const afterResult = [
    after.reader.findById('a1'), after.reader.list(), after.writer.create({ id: 'a2' }),
    after.writer.update({ id: 'a2' }), after.writer.delete('a2'), after.admin.suspend('a3'),
    after.admin.restore('a3'), after.admin.impersonate('a4'), after.admin.auditLog('a4'), after.admin.exportCsv(),
  ];
  assert.deepEqual(afterResult, beforeResult);
  assert.deepEqual(after.events, before.events);
  assert.deepEqual(Object.keys(after).filter((key) => key !== 'events').sort(), ['admin', 'reader', 'writer']);
  const text = explainRule('SOLID-I03').goodExample;
  for (const operation of ['findById', 'list', 'create', 'update', 'delete', 'suspend', 'restore', 'impersonate', 'auditLog', 'exportCsv']) {
    assert.match(text, new RegExp(`\\b${operation}\\b`));
  }
});

function legacyPlugin() {
  const events = [];
  return {
    init() { events.push('init'); },
    dispose() { events.push('dispose'); },
    onAuth() { events.push('auth'); },
    onBilling() { events.push('billing'); },
    onExport() { events.push('export'); },
    events,
  };
}

function splitPlugin() {
  const events = [];
  return {
    lifecycle: { init() { events.push('init'); } },
    disposal: { dispose() { events.push('dispose'); } },
    auth: { onAuth() { events.push('auth'); } },
    billing: { onBilling() { events.push('billing'); } },
    export: { onExport() { events.push('export'); } },
    events,
  };
}

test('I04 role split retains lifecycle and every optional plugin capability', () => {
  const before = legacyPlugin();
  const after = splitPlugin();
  for (const target of [before, after]) {
    if (target === before) {
      target.init();
      target.onAuth();
      target.onBilling();
      target.onExport();
      target.dispose();
    } else {
      target.lifecycle.init();
      target.auth.onAuth();
      target.billing.onBilling();
      target.export.onExport();
      target.disposal.dispose();
    }
  }
  assert.deepEqual(after.events, before.events);
  assert.deepEqual(Object.keys(after).filter((key) => key !== 'events').sort(), ['auth', 'billing', 'disposal', 'export', 'lifecycle']);
  const text = explainRule('SOLID-I04').goodExample;
  for (const operation of ['init', 'dispose', 'onAuth', 'onBilling', 'onExport']) {
    assert.match(text, new RegExp(`\\b${operation}\\b`));
  }
  assert.match(text, /interface PluginLifecycle/);
  assert.match(text, /interface PluginDisposal/);
  assert.match(text, /interface AuthHook/);
  assert.match(text, /interface BillingHook/);
  assert.match(text, /interface ExportHook/);
});
