import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkSolid } from '../src/index.mjs';
import ts from 'typescript';
import { detectMutableSingletons } from '../src/adapters/ts-js/pattern_detectors.mjs';

async function scan(files) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'solid-dependencies-'));
  try {
    await Promise.all(Object.entries(files).map(async ([name, contents]) => {
      const target = path.join(repoRoot, name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, contents);
    }));
    const report = await checkSolid({ repoRoot, scanAll: true, failOn: 'warning' });
    assert.equal(report.analysisStatus, 'complete');
    return report;
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test('D05 skips finite env-to-options mapping while retaining unrelated ambient reads', async () => {
  const { findings } = await scan({
    'src/billing/pricing.js': `export function createOptions() {
  const options = {};
  for (const name of ['debug', 'encoding']) {
    const envKey = \`DOTENV_CONFIG_\${name.toUpperCase()}\`;
    const value = process.env[envKey];
    if (value !== undefined) options[name] = value;
  }
  return options;
}
export function calculatePrice() { return Number(process.env.TAX_RATE); }`,
    'tsconfig.json': `{"compilerOptions":{"lib":["ES2022","DOM"]},"include":["src/**/*"]}`,
  });
  const d05 = findings.filter(finding => finding.ruleId === 'SOLID-D05');
  assert.deepEqual(d05.map(({ symbol, metrics }) => [symbol, metrics.access]), [
    ['calculatePrice', 'process.env.TAX_RATE'],
  ]);
});

test('D05 keeps calculated, nested and alias-mutated env reads visible', async () => {
  const { findings } = await scan({
    'src/billing/options.js': `export function readOptions() {
  const options = {};
  for (const key of ['API_KEY']) if (process.env[key] !== undefined) options[key] = process.env[key];
  return options;
}
export function calculate(price) { return { price: Number(process.env.VAT) * price }; }
export function readSibling() { return { one: process.env.KEY, two: process.env.KEY + 'x' }; }
export function readNested() { function nested() { return process.env.EXTRA; } return {}; }
export function readAlias() { const options = {}; const alias = options; alias.key = process.env.KEY; return options; }`,
  });
  const d05 = findings.filter(finding => finding.ruleId === 'SOLID-D05');
  assert.deepEqual(d05.map(({ symbol, metrics }) => [symbol, metrics.access]).sort(), [
    ['calculate', 'process.env.VAT'],
    ['readAlias', 'process.env.KEY'],
    ['readNested.nested', 'process.env.EXTRA'],
    ['readSibling', 'process.env.KEY'],
  ]);
});

test('D05 retains a computed environment read controlling a side effect or domain calculation', async () => {
  const { findings } = await scan({
    'src/pricing.ts': `function Number(value: string) { return calculatePrice(value); }
export function charge() {
  const result = {};
  for (const key of ['STANDARD', 'REDUCED']) result[key] = Number(process.env[key]);
  return result;
}
export function rates() {
  const result = {};
  for (const key of ['STANDARD', 'REDUCED']) {
    if (recordAccess(process.env[key])) result[key] = process.env[key];
  }
  return result;
}
export function prices() {
  const result = {};
  for (const key of ['STANDARD', 'REDUCED']) result[key] = computePrice(process.env[key]);
  return result;
}`,
  });
  assert.deepEqual(findings.filter(f => f.ruleId === 'SOLID-D05').map(f => f.symbol), ['charge', 'rates', 'prices']);
});

test('D06 accepts an unshadowed runtime TextEncoder for a lazy cache', async () => {
  const { findings } = await scan({
    'src/encoding.js': `let encoder;
export function encodeText(value) {
  encoder ??= new TextEncoder();
  return encoder.encode(value);
}
let currentTenant = null;
export function setTenant(value) { currentTenant = value; }`,
    'tsconfig.json': `{"compilerOptions":{"lib":["ES2022","DOM"]},"include":["src/**/*"]}`,
  });
  const d06 = findings.filter(finding => finding.ruleId === 'SOLID-D06');
  assert.deepEqual(d06.map(finding => finding.symbol), ['currentTenant']);
});

test('D06 requires a direct encoding call by the owner of the cached binding', async () => {
  const { findings } = await scan({
    'src/encoders.ts': `let nested, reference;
export function first() {
  nested ??= new TextEncoder();
  function later() { return nested.encode('x'); }
  return nested;
}
export function second() {
  reference ??= new TextEncoder();
  return reference.encode;
}`,
  });
  assert.deepEqual(findings.filter(f => f.ruleId === 'SOLID-D06').map(f => f.symbol), ['nested', 'reference']);
});

test('D06 retains state when the assigned constructor is locally shadowed', async () => {
  const { findings } = await scan({
    'src/encoding.js': `let encoder;
class TextEncoder {}
export function encodeText(value) {
  encoder ??= new TextEncoder();
  return encoder.encode(value);
}`,
    'tsconfig.json': `{"compilerOptions":{"lib":["ES2022","DOM"]},"include":["src/**/*"]}`,
  });
  assert.equal(findings.filter(finding => finding.ruleId === 'SOLID-D06').length, 1);
});

test('D06 excludes a lazy cache when TextEncoder resolves to the TypeScript platform declaration', async () => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'solid-dip-types-'));
  try {
    const file = path.join(repoRoot, 'encoder.ts');
    await writeFile(file, `let encoder: TextEncoder | undefined;\nexport function encodeText(value: string) { encoder ??= new TextEncoder(); return encoder.encode(value); }`);
    const program = ts.createProgram([file], {
      target: ts.ScriptTarget.ES2022,
      lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
      skipLibCheck: true,
    });
    const findings = detectMutableSingletons(program.getSourceFile(file), program.getTypeChecker());
    assert.deepEqual(findings, []);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test('D06 exempts a guarded platform encoder but retains reassignment by callers', async () => {
  const { findings } = await scan({
    'src/encoding.ts': `let encoder: TextEncoder;
let replaced: TextEncoder;
export function encode(value: string) {
  if (!encoder) { encoder = new TextEncoder(); }
  if (!replaced) { replaced = new TextEncoder(); }
  return [encoder.encode(value), replaced.encode(value)];
}
export function replace(value: TextEncoder) { replaced = value; }`,
  });
  const d06 = findings.filter(finding => finding.ruleId === 'SOLID-D06');
  assert.deepEqual(d06.map(finding => finding.symbol), ['replaced']);
  assert.deepEqual(d06[0].metrics.mutationSites.map(site => site.owner), ['replace']);
});
