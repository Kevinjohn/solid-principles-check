import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkSolid, formatReport } from '../src/index.mjs';

async function writeProject(repoRoot, files) {
  await Promise.all(Object.entries(files).map(async ([name, contents]) => {
    const file = path.join(repoRoot, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }));
}

async function scan(files, updates, rules) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'solid-analysis-'));
  try {
    await writeProject(repoRoot, files);
    if (!updates) return await checkSolid({ repoRoot, scanAll: true, failOn: 'warning' });
    const git = (...args) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture baseline');
    await writeProject(repoRoot, updates);
    return await checkSolid({ repoRoot, diffSpec: 'HEAD', failOn: 'warning', rules });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test('executable function length excludes comments and nested callback bodies', async () => {
  function workflow(name, lines, branches, nested = false) {
    return `export function ${name}(mode: number) {
      ${nested ? 'const callback = () => {\n' + Array.from({ length: 60 }, () => 'mode += 1;').join('\n') + '\n};' : ''}
      ${Array.from({ length: branches }, (_, i) => `if (mode === ${i}) mode += 1;`).join('\n')}
      ${Array.from({ length: lines - branches - 1 - Number(nested) }, () => 'mode += 2;').join('\n')}
      /* comment\n${'words\n'.repeat(90)}*/
      return mode;
    }`;
  }
  const { findings } = await scan({
    'src/workflow.ts': [workflow('hits', 80, 11), workflow('short', 79, 11, true), workflow('linear', 80, 10)].join('\n'),
  });
  assert.deepEqual(findings.filter(({ ruleId }) => ruleId === 'SOLID-S04').map(({ symbol, metrics }) => [symbol, metrics]),
    [['hits', { codeLines: 80, complexity: 12 }]]);
});

test('inline departures only use real comments across template literal boundaries', async () => {
  const { findings, suppressed } = await scan({
    'src/template.ts': [
      'const marker = `',
      '// solid-ignore(SOLID-L01): text rendered to the user',
      '${String(1)}',
      '// solid-ignore(SOLID-L01): more literal text',
      '`;',
      'export interface Port { run(): void; }',
      'export class TemplateText implements Port {',
      '  run() { throw new Error("Unsupported"); }',
      '}',
      'export class RealComment implements Port {',
      '  // solid-ignore(SOLID-L01): actual compatibility exception',
      '  run() { throw new Error("Unsupported"); }',
      '}',
      'export { marker };',
    ].join('\n'),
  });
  assert.deepEqual(findings.filter(({ ruleId }) => ruleId === 'SOLID-L01').map(({ symbol }) => symbol), ['TemplateText.run']);
  assert.deepEqual(suppressed.filter(({ ruleId }) => ruleId === 'SOLID-L01').map(({ symbol }) => symbol), ['RealComment.run']);
});

test('invalid selected compiler config and missing declared alias make analysis incomplete', async () => {
  const malformed = await scan({
    'tsconfig.json': '{"compilerOptions":{"module":"NodeNext"}}',
    'app/tsconfig.json': '{"compilerOptions":{"module":"unknown"}}',
    'app/main.ts': 'export const value = 1;',
  });
  assert.equal(malformed.exitCode, 2);
  assert.equal(malformed.analysisStatus, 'incomplete');
  assert.ok(malformed.coverage.omissions.some(({ file, stage, reason, required }) =>
    file === 'app/tsconfig.json' && stage === 'project' && reason === 'invalid-compiler-config' && required));
  const missingAlias = await scan({
    'tsconfig.json': '{"compilerOptions":{"paths":{"@local/*":["./src/*"]}}}',
    'src/main.ts': "import '@local/missing'; import 'optional-external'; export const value = 1;",
  });
  assert.equal(missingAlias.exitCode, 2);
  assert.equal(missingAlias.analysisStatus, 'incomplete');
  assert.deepEqual(missingAlias.coverage.omissions.filter(({ reason }) => reason === 'unresolved-local-import')
    .map(({ file, specifier }) => [file, specifier]), [['src/main.ts', '@local/missing']]);
});

test('coverage reports explain absent compiler presets and identify unresolved specifiers on both sides', async () => {
  const result = await scan({
    'tsconfig.json': '{"extends":"@example/tsconfig/web"}',
    'app.ts': "import './missing.js'; export const value = 1;",
  }, { 'app.ts': "import './missing.js'; export const value = 2;" });
  assert.equal(result.exitCode, 2);
  assert.equal(result.analysisStatus, 'incomplete');
  for (const format of ['terminal', 'markdown']) {
    const text = formatReport(format, result, { color: false });
    assert.match(text, /@example\/tsconfig\/web/);
    const lines = text.split('\n');
    for (const side of ['head', 'base']) {
      assert.ok(lines.some(line => line.includes(`(${side})`) && line.includes('./missing.js')), text);
    }
    assert.equal(text.match(/version-matched local config/g)?.length, 1);
    assert.equal(text.match(/package entry point/g)?.length, 1);
  }
  const recovered = await scan({
    'tsconfig.json': '{"extends":"./config/web.json"}',
    'config/web.json': '{"compilerOptions":{"strict":true}}',
    'app.ts': "import './missing.js'; export const value = 1;",
    'missing.ts': 'export {};',
  });
  assert.equal(recovered.exitCode, 0);
  assert.equal(recovered.analysisStatus, 'complete');
  assert.doesNotMatch(formatReport('terminal', recovered), /version-matched local config|package entry point/);
});

test('declared required contracts remain enforceable whether declarations are context or included files', async () => {
  const sources = {
    'src/contracts/port.d.ts': 'export interface Port { write(): void; }',
    'src/adapter.ts': `import type { Port } from './contracts/port.js';
export class Adapter implements Port {
  write() { throw new Error('Unsupported'); }
}`,
  };
  const expectedLaw = [['Adapter.write', 'law', 'src/contracts/port.d.ts']];
  for (const includeDeclaration of [false, true]) {
    const result = await scan(includeDeclaration ? {
      ...sources,
      'solid.config.json': JSON.stringify({ ignore: ['!src/contracts/port.d.ts'] }),
    } : sources);
    assert.equal(result.exitCode, 1);
    assert.equal(result.coverage.head.analyzed.includes('src/contracts/port.d.ts'), includeDeclaration);
    assert.deepEqual(result.findings.filter(({ ruleId }) => ruleId === 'SOLID-L01')
      .map(({ symbol, tier, metrics }) => [symbol, tier, metrics?.contractFile]), expectedLaw);
    assert.deepEqual(result.suppressed, []);
  }
});
