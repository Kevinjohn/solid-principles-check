import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tsJsAdapter } from '../src/adapters/ts-js/index.mjs';
import { mergeConfig } from '../src/core/config.mjs';
import { formatJsonReport } from '../src/reporters/json.mjs';
import { formatMarkdownReport } from '../src/reporters/markdown.mjs';
import { formatSarifReport } from '../src/reporters/sarif.mjs';
import { formatTerminalReport } from '../src/reporters/terminal.mjs';
import { ispBloatedInterfaceRule } from '../src/rules/isp.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO_ROOT, 'bin/solid-principles-check.mjs');

function finding(overrides = {}) {
  return {
    ruleId: 'SOLID-I03', principle: 'I', tier: 'signal', file: 'src/api.ts', line: 12, endLine: 30,
    message: 'This interface serves separate caller roles.',
    evidence: ['ReaderStore calls [read, list].', 'WriterStore calls [create, update].'],
    whyItHurts: 'Changes to one caller role can break unrelated users.',
    minimalRefactor: 'Split Reader and Writer contracts.',
    metrics: { callerRoles: [{ methods: ['read', 'list'], callerCount: 2 }, { methods: ['create', 'update'], callerCount: 1 }], totalCallSites: 3 },
    ...overrides,
  };
}

function report(overrides = {}) {
  return {
    schemaVersion: '1.0', reportType: 'mechanical', mode: 'diff',
    diff: { baseRef: 'main', headRef: 'feature', baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40) },
    changedFiles: ['src/api.ts'], failOn: 'error', shouldFail: true, exitCode: 1, analysisStatus: 'complete',
    summary: { laws: 1, rules: 0, signals: 1, suppressed: 0, resolved: 0 },
    findings: [
      { ruleId: 'SOLID-L01', principle: 'L', tier: 'law', file: 'src/api.ts', line: 4, endLine: 8, message: 'Required write operation unconditionally refuses work.' },
      finding(),
    ], resolved: [], suppressed: [], policyImpacts: [],
    coverage: { omissions: [{ file: 'src/api.ts', stage: 'policy', reason: 'invalid-inline-ignore', line: 41, message: 'Unknown rule identifier.' }], unsupportedCodeFiles: [], nonCodeChangedFiles: [] },
    ...overrides,
  };
}

test('mechanical Markdown and terminal show typed caller roles, empty-role guard, and exact exclusions', () => {
  const markdown = formatMarkdownReport(report());
  assert.match(markdown, /Caller role 1 \(2 caller\(s\)\): `read`, `list`/);
  assert.match(markdown, /Caller role 2 \(1 caller\(s\)\): `create`, `update`/);
  assert.match(markdown, /Split Reader and Writer contracts/);
  assert.match(markdown, /invalid-inline-ignore/);
  assert.match(markdown, /Unknown rule identifier/);
  const empty = formatMarkdownReport(report({ findings: [finding({ metrics: {} })], coverage: { omissions: [], unsupportedCodeFiles: [], nonCodeChangedFiles: [] } }));
  assert.doesNotMatch(empty, /Caller role|Caller sites observed/);
  assert.match(formatTerminalReport(report(), { color: false }), /Caller role 2 \(1 caller\(s\)\): create, update/);
});

test('repeated signals share advice while retaining every site, cause and distinct recommendation', () => {
  const input = report({
    findings: [
      finding(),
      finding({ line: 42, endLine: 43, message: 'Second interface', evidence: ['Second caller.'],
        cause: { kind: 'source', files: ['src/change.ts'] } }),
      finding({ line: 54, endLine: 55, minimalRefactor: 'Inspect the logger separately.' }),
      finding({ file: 'src/other.ts' }),
    ],
    summary: { laws: 0, rules: 0, signals: 4, resolved: 0, suppressed: 0 },
    exitCode: 0, shouldFail: false,
  });
  const original = formatJsonReport(input);
  for (const output of [formatMarkdownReport(input), formatTerminalReport(input, { color: false })]) {
    assert.equal(output.split('Split Reader and Writer contracts.').length - 1, 2);
    assert.match(output, /src\/api.ts:42-43/);
    assert.match(output, /Second interface/);
    assert.match(output, /Second caller/);
    assert.match(output, /src\/change.ts/);
    assert.match(output, /Inspect the logger separately/);
  }
  assert.equal(formatJsonReport(input), original);
});

test('Markdown keeps advice when the first matching block exceeds the comment limit', () => {
  const markdown = formatMarkdownReport(report({ findings: [
    finding({ evidence: ['x'.repeat(56000)] }),
    finding({ line: 42, endLine: 43 }),
  ] }));
  assert.match(markdown, /1 active block/);
  assert.match(markdown, /src\/api.ts:42-43/);
  assert.match(markdown, /Split Reader and Writer contracts/);
});

test('Markdown renders caller roles produced from typed source analysis', async () => {
  const sources = new Map([
    ['src/port.ts', 'export interface Port { read(): void; list(): void; write(): void; close(): void; reset(): void; open(): void; sync(): void; flush(): void; wait(): void; ping(): void; start(): void; stop(): void; }'],
    ['src/readers.ts', "import type { Port } from './port.js'; export function read(port: Port) { port.read(); port.list(); } export function list(port: Port) { port.read(); }"],
    ['src/writers.ts', "import type { Port } from './port.js'; export function write(port: Port) { port.write(); port.close(); }"],
  ]);
  const files = [...sources.keys()];
  const adapted = await tsJsAdapter.analyze({ files, allRepoFiles: files, sourceMap: sources });
  const typedFinding = ispBloatedInterfaceRule.evaluate({ headIR: adapted, config: mergeConfig() })
    .find((item) => item.file === 'src/port.ts');
  assert.ok(typedFinding);
  assert.equal(typedFinding.metrics.callerRoles.length, 2);
  assert.equal(typedFinding.metrics.totalCallSites, 3);
  const markdown = formatMarkdownReport(report({ findings: [typedFinding] }));
  assert.match(markdown, /Caller role 1 \(2 caller\(s\)\): `list`, `read`/);
  assert.match(markdown, /Caller role 2 \(1 caller\(s\)\): `close`, `write`/);
  assert.match(markdown, /Caller sites observed: 3/);
});

test('Markdown preserves exact punctuation in paths and links resolved locations to base', () => {
  const prior = process.env.GITHUB_REPOSITORY;
  process.env.GITHUB_REPOSITORY = 'example/project';
  try {
    const markdown = formatMarkdownReport(report({
      findings: [finding({ file: 'src/a`b|c.ts' })],
      resolved: [{ ruleId: 'SOLID-S04', principle: 'S', tier: 'signal', file: 'src/old.ts', line: 9, endLine: 13, message: 'Was split.', baseCommit: 'a'.repeat(40), headFile: 'src/new.ts' }],
    }));
    assert.match(markdown, /src\/a`b&#124;c\.ts:12-30/);
    assert.match(markdown, /blob\/a{40}\/src\/old\.ts#L9-L13/);
    assert.match(markdown, /Current path: `src\/new\.ts`/);
    assert.match(markdown, /Requested comparison.*main\.\.feature.*effective commits/);
  } finally {
    if (prior === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = prior;
  }
});

test('bounded Markdown preserves laws, whole blocks, and complete counts with thousands of resolutions', () => {
  const resolved = Array.from({ length: 2400 }, (_, index) => ({
    ruleId: 'SOLID-S04', principle: 'S', tier: 'signal', file: `src/old-${index}.ts`, line: 1, endLine: 2,
    message: `Resolved finding number ${index}.`, baseCommit: 'a'.repeat(40),
  }));
  const markdown = formatMarkdownReport(report({
    findings: [{ ruleId: 'SOLID-L01', principle: 'L', tier: 'law', file: 'src/api.ts', line: 4, endLine: 8, message: 'Blocking contract failure.' }],
    resolved, coverage: { omissions: [], unsupportedCodeFiles: [], nonCodeChangedFiles: [] },
  }));
  assert.ok(markdown.length <= 60000, `length ${markdown.length}`);
  assert.ok(markdown.length <= 65000);
  assert.match(markdown, /SOLID-L01/);
  assert.match(markdown, /Comment detail omitted to stay within 60000 characters/);
  assert.match(markdown, /No downloadable complete report URL was supplied/);
  assert.doesNotMatch(markdown, /<details>|<\/details>/);
  const omitted = Number(markdown.match(/(\d+) resolved block\(s\)/)?.[1]);
  const included = (markdown.match(/This finding was present at the base revision/g) ?? []).length;
  assert.equal(included + omitted, 2400);
});

test('serialized mechanical JSON exposes the mechanical schema and separate count fields', () => {
  const parsed = JSON.parse(formatJsonReport(report()));
  assert.equal(parsed.schemaVersion, '1.0');
  assert.equal(parsed.reportType, 'mechanical');
  assert.deepEqual(parsed.summary, { laws: 1, rules: 0, signals: 1, suppressed: 0, resolved: 0 });
  assert.equal(parsed.findings.length, 2);
  assert.equal(parsed.llmReview, undefined);
});

test('mechanical SARIF retains locations and levels without client provenance fields', () => {
  const parsed = JSON.parse(formatSarifReport(report()));
  const sarifResult = parsed.runs[0].results[0];
  assert.equal(sarifResult.level, 'error');
  assert.equal(sarifResult.locations[0].physicalLocation.region.startLine, 4);
  assert.equal(sarifResult.properties.source, undefined);
  assert.equal(sarifResult.properties.verdict, undefined);
  assert.equal(parsed.runs[0].properties.reviewIncomplete, undefined);
});

test('a color-capable CLI prints ANSI to the terminal but saves plain text', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mechanical-report-'));
  try {
    const config = path.join(temp, 'solid.config.json');
    const output = path.join(temp, 'report.txt');
    await fs.writeFile(config, JSON.stringify({ failOn: 'none' }));
    const env = { ...process.env, TERM: 'xterm-256color' };
    delete env.NO_COLOR;
    const args = ['--import', 'data:text/javascript,process.stdout.isTTY%3Dtrue',
      CLI, 'check', '--all', '--target', temp, '--config', config];
    const terminal = execFileSync(process.execPath, args, { env, encoding: 'utf8' });
    assert.match(terminal, /\x1b\[1msolid-principles-check/);
    execFileSync(process.execPath, [...args, '--out', output], { env, encoding: 'utf8' });
    const contents = await fs.readFile(output, 'utf8');
    assert.match(contents, /^solid-principles-check/);
    assert.doesNotMatch(contents, /\x1b\[/);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
