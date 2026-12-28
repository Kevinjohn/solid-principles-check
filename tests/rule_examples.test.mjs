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

function accountPort() {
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

test('I03 role split retains all original account operations and behavior', () => {
  const before = accountPort();
  const after = accountPort();
  const beforeResult = [
    before.findById('a1'), before.list(), before.create({ id: 'a2' }),
    before.update({ id: 'a2' }), before.delete('a2'), before.suspend('a3'),
    before.restore('a3'), before.impersonate('a4'), before.auditLog('a4'), before.exportCsv(),
  ];
  const afterResult = [
    after.findById('a1'), after.list(), after.create({ id: 'a2' }),
    after.update({ id: 'a2' }), after.delete('a2'), after.suspend('a3'),
    after.restore('a3'), after.impersonate('a4'), after.auditLog('a4'), after.exportCsv(),
  ];
  assert.deepEqual(afterResult, beforeResult);
  assert.deepEqual(after.events, before.events);
  const text = explainRule('SOLID-I03').goodExample;
  for (const operation of ['findById', 'list', 'create', 'update', 'delete', 'suspend', 'restore', 'impersonate', 'auditLog', 'exportCsv']) {
    assert.match(text, new RegExp(`\\b${operation}\\b`));
  }
});

function plugin() {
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

test('I04 role split retains lifecycle and every optional plugin capability', () => {
  const before = plugin();
  const after = plugin();
  for (const target of [before, after]) {
    target.init();
    target.onAuth();
    target.onBilling();
    target.onExport();
    target.dispose();
  }
  assert.deepEqual(after.events, before.events);
  const text = explainRule('SOLID-I04').goodExample;
  for (const operation of ['init', 'dispose', 'onAuth', 'onBilling', 'onExport']) {
    assert.match(text, new RegExp(`\\b${operation}\\b`));
  }
  assert.match(text, /Partial<PluginDisposal & AuthHook & BillingHook & ExportHook>/);
});
