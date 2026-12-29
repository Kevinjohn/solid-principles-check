import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

async function scan(t, source) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'solid-dispatch-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeFile(path.join(repoRoot, 'package.json'), '{"type":"module"}');
  await writeFile(path.join(repoRoot, 'src.ts'), source);
  const result = await checkSolid({ repoRoot, scanAll: true });
  assert.equal(result.analysisStatus, 'complete');
  return result.findings.filter(({ ruleId }) => ruleId === 'SOLID-O01');
}

test('O01 exempts structurally finite typeof dispatch', async (t) => {
  const findings = await scan(t, `export function describe(value) {
    switch (typeof value) {
      case 'undefined': return 'undefined';
      case 'object': return 'object';
      case 'boolean': return 'boolean';
      case 'number': return 'number';
      case 'string': return 'string';
      case 'function': return 'function';
      default: return 'other';
    }
  }`);
  assert.deepEqual(findings, []);
});

test('O01 exempts typeof classification with a literal NaN refinement and empty default', async (t) => {
  const findings = await scan(t, `export function describe(value) {
    switch (typeof value) {
      case 'undefined': return 'undefined';
      case 'object': return 'object';
      case 'boolean': return 'boolean';
      case 'number': return Number.isNaN(value) ? 'NaN' : 'number';
      case 'string': return 'string';
      case 'function': return 'Function';
      default:
    }
  }`);
  assert.deepEqual(findings, []);
});

test('O01 keeps typeof branches with effectful statements visible', async (t) => {
  const findings = await scan(t, `export function describe(value) {
    switch (typeof value) {
      case 'undefined': console.log(value); return 'undefined';
      case 'object': return 'object';
      case 'boolean': return 'boolean';
      case 'number': return 'number';
      case 'string': return 'string';
      case 'function': return 'function';
    }
  }`);
  assert.equal(findings.length, 1);
});

test('O01 exempts branches that populate one locally created returned parser result', async (t) => {
  const findings = await scan(t, `export function parseAttribute(name, value) {
    const result = {};
    switch (name) {
      case 'max-age': result.maxAge = Number(value); break;
      case 'same-site': result.sameSite = value; break;
      case 'http-only': result.httpOnly = true; break;
      case 'secure': result.secure = true; break;
      case 'path': result.path = value; break;
    }
    return result;
  }`);
  assert.deepEqual(findings, []);
});

test('O01 exempts localized if-chain parser writes to one returned object', async (t) => {
  const findings = await scan(t, `export function parseAttribute(name, value) {
    const result = {};
    if (name === 'max-age') result.maxAge = Number(value);
    else if (name === 'same-site') result.sameSite = value;
    else if (name === 'http-only') result.httpOnly = true;
    else if (name === 'secure') result.secure = true;
    else if (name === 'path') result.path = value;
    return result;
  }`);
  assert.deepEqual(findings, []);
});

test('O01 still reports dispatches calling separate providers', async (t) => {
  const findings = await scan(t, `export function deliver(channel, value) {
    switch (channel) {
      case 'email': return email(value);
      case 'sms': return sms(value);
      case 'push': return push(value);
      case 'webhook': return webhook(value);
      case 'fax': return fax(value);
    }
  }`);
  assert.equal(findings.length, 1);
});

test('O01 reports typeof branches routing values to handlers', async (t) => {
  const findings = await scan(t, `export function route(value) {
    switch (typeof value) {
      case 'undefined': return onUndefined(value);
      case 'object': return onObject(value);
      case 'boolean': return onBoolean(value);
      case 'number': return onNumber(value);
      case 'string': return onString(value);
      case 'function': return onFunction(value);
    }
  }`);
  assert.equal(findings.length, 1);
});

test('O01 still reports parser-like branches mutating caller-owned output', async (t) => {
  const findings = await scan(t, `export function parseAttribute(name, value, output) {
    switch (name) {
      case 'max-age': output.maxAge = Number(value); break;
      case 'same-site': output.sameSite = value; break;
      case 'http-only': output.httpOnly = true; break;
      case 'secure': output.secure = true; break;
      case 'path': output.path = value; break;
    }
    return output;
  }`);
  assert.equal(findings.length, 1);
});

test('O01 keeps local accumulator dispatch visible when a branch calls an injected handler', async (t) => {
  const findings = await scan(t, `export function parseAttribute(name, value, handlers) {
    const result = {};
    switch (name) {
      case 'max-age': result.maxAge = handlers.maxAge(value); break;
      case 'same-site': result.sameSite = handlers.sameSite(value); break;
      case 'http-only': result.httpOnly = handlers.httpOnly(value); break;
      case 'secure': result.secure = handlers.secure(value); break;
      case 'path': result.path = handlers.path(value); break;
    }
    return result;
  }`);
  assert.equal(findings.length, 1);
});

test('O01 retains behavior selected through closures and tagged templates', async (t) => {
  for (const action of ['() => handlers.run()', 'handlers.run`mail`']) {
    const branches = ['a', 'b', 'c', 'd', 'e'].map(key =>
      `case '${key}': result.handler = ${action.replace('run', key)}; break;`);
    const findings = await scan(t, `export function dispatch(key, handlers) {
      const result = {};
      switch (key) { ${branches.join('\n')} }
      return result;
    }`);
    assert.equal(findings.length, 1);
  }
});

test('O01 keeps parser branches that shadow the returned accumulator visible', async (t) => {
  const findings = await scan(t, `export function parseAttribute(name, value) {
    const result = {};
    switch (name) {
      case 'max-age': { const result = {}; result.maxAge = value; break; }
      case 'same-site': result.sameSite = value; break;
      case 'http-only': result.httpOnly = true; break;
      case 'secure': result.secure = true; break;
      case 'path': result.path = value; break;
    }
    return result;
  }`);
  assert.equal(findings.length, 1);
});

test('O01 keeps typed dispatch growth visible when branches populate a returned object', async (t) => {
  const findings = await scan(t, `type Attribute = 'max-age' | 'same-site' | 'http-only' | 'secure' | 'path';
  export function parseAttribute(name: Attribute, value: string) {
    const result = {};
    switch (name) {
      case 'max-age': result.maxAge = Number(value); break;
      case 'same-site': result.sameSite = value; break;
      case 'http-only': result.httpOnly = true; break;
      case 'secure': result.secure = true; break;
      case 'path': result.path = value; break;
    }
    return result;
  }`);
  assert.equal(findings.length, 1);
});

test('O01 reports additional writes in a local parser dispatch', async (t) => {
  const findings = await scan(t, `export function parseAttribute(name, value, target) {
    const result = {};
    if (name === 'max-age') result.maxAge = Number(value);
    else if (name === 'same-site') result.sameSite = value;
    else if (name === 'http-only') result.httpOnly = true;
    else if (name === 'secure') result.secure = true;
    else if (name === 'path') result.path = value;
    else target.misses++;
    return result;
  }`);
  assert.equal(findings.length, 1);
});

test('O01 distinguishes a shadowed Number from a built-in classifier', async (t) => {
  const findings = await scan(t, `export function describe(input, Number) {
    switch (typeof input) {
      case 'undefined': return 'undefined';
      case 'object': return 'object';
      case 'number': return Number.isNaN(input) ? 'NaN' : 'number';
      case 'function': return 'function';
      case 'string': return 'string';
    }
  }`);
  assert.equal(findings.length, 1);
});
