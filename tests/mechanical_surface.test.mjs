import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as checker from '../src/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(root, 'bin/solid-principles-check.mjs');

function invoke(args, status) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return result;
}

test('the help, public exports and installed dependency surface stay mechanical', async () => {
  const help = invoke(['--help'], 0).stdout;
  assert.deepEqual([...help.matchAll(/^  solid-principles-check (\w+)/gm)].map(m => m[1]),
    ['check', 'prepare', 'explain', 'rules', 'init', 'gate']);
  const gateHelp = help.split('Gate options:')[1].split('Check and prepare options:')[0];
  for (const flag of ['review', 'target', 'expected-base', 'expected-head', 'repository-id', 'review-id', 'expected-previous-hash']) {
    assert.ok(gateHelp.includes('  --' + flag + ' '), flag);
  }
  assert.match(invoke(['review'], 2).stderr, /Unknown command "review"/);
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies), ['typescript']);
  assert.deepEqual(pkg.exports, { '.': './src/index.mjs' });
  assert.deepEqual(Object.keys(checker).sort(), [
    'AdapterRegistry', 'DEFAULT_CONFIG', 'DEFAULT_RULES', 'RULE_CATALOG', 'STICKY_COMMENT_MARKER',
    'checkSolid', 'createDefaultRegistry', 'explainRule', 'filterCheckResult',
    'formatReport', 'formatRuleExplanation', 'loadConfig', 'mergeConfig', 'parsePrincipleFilter',
    'parseTierFilter', 'parseTopLimit', 'renderRulesMarkdown', 'ruleDocUrl', 'tsJsAdapter',
  ].sort());
});

test('one check can write a private skill bundle without exposing its source or changing the gate', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-surface-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'consumer');
  await fs.mkdir(project);
  const policy = JSON.parse(await fs.readFile(path.join(root, 'solid.config.json'), 'utf8'));
  assert.deepEqual(policy.layers.map(layer => layer.name), ['core', 'adapters', 'rules', 'reporters', 'profile-defaults', 'profiles']);
  await fs.writeFile(path.join(project, 'solid.config.json'), JSON.stringify(policy));
  // These files have no matching layer. The self-check must still evaluate their runtime cycle.
  await fs.writeFile(path.join(project, 'a.js'), "import './b.js';\n// private context marker\n");
  await fs.writeFile(path.join(project, 'b.js'), "import './a.js';\n");
  const args = ['--all', '--target', project, '--fail-on', 'error'];
  const bundle = path.join(dir, 'change.json');
  const result = invoke(['check', ...args, '--format', 'json', '--prepare-out', bundle], 1);
  const machine = JSON.parse(result.stdout);
  assert.equal(machine.reportType, 'mechanical');
  assert.equal(machine.analysisStatus, 'complete');
  assert.equal(machine.shouldFail, true);
  assert.deepEqual(machine.findings.map(item => item.ruleId), ['SOLID-D01']);
  assert.equal(machine.prepareContext, undefined);
  assert.equal(machine.reviewPolicy, undefined);
  assert.doesNotMatch(result.stdout, /private context marker/);
  const separate = JSON.parse(invoke(['prepare', ...args], 0).stdout);
  for (const prepared of [JSON.parse(await fs.readFile(bundle, 'utf8')), separate]) {
    assert.equal(prepared.reportType, 'preparation');
    assert.equal(prepared.exitCode, 1);
    assert.deepEqual(prepared.findings, machine.findings);
    assert.ok(prepared.reviewPolicy);
    assert.equal(prepared.prepareContext.recommendedReviewMode, 'single-pass');
    assert.deepEqual(prepared.prepareContext.changedContext['a.js'].sourceLines[1],
      { line: 2, text: '// private context marker' });
  }
});

test('profiles and branch input discovery can load without initialising TypeScript', () => {
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    await import('./src/profiles/default.mjs');
    await import('./src/adapters/ts-js/branch_inputs.mjs');
    if (require.cache[require.resolve('typescript')]) throw new Error('Compiler was loaded eagerly');
  `], { cwd: root, encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
});

test('the repository policy protects the profile boundary in both directions', async t => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-profile-policy-'));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  await fs.copyFile(path.join(root, 'solid.config.json'), path.join(repoRoot, 'solid.config.json'));
  for (const [file, source] of Object.entries({
    'core/shared.mjs': "import '../profiles/default.mjs';",
    'rules/bypass.mjs': "import '../profiles/ts-js.mjs';",
    'profiles/default.mjs': "export * from './ts-js.mjs';",
    'profiles/ts-js.mjs': "import '../adapters/analyser.mjs';",
    'adapters/analyser.mjs': 'export const value = 1;',
  })) {
    const dest = path.join(repoRoot, 'src', file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, source);
  }
  const result = await checker.checkSolid({ repoRoot, scanAll: true });
  assert.deepEqual(result.findings.map(item => [item.ruleId, item.file]), [
    ['SOLID-D02', 'src/profiles/ts-js.mjs'],
    ['SOLID-D02', 'src/rules/bypass.mjs'],
  ]);
});
