#!/usr/bin/env node
import { migrationAdvice } from '../src/core/migration.mjs';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import module from 'node:module';

// Reuse compiled checker and compiler modules between CLI runs when supported.
// Consumer modules are parsed as data and are never loaded by Node.
module.enableCompileCache?.();
const {
  checkSolid,
  filterCheckResult,
  formatReport,
  formatRuleExplanation,
  parsePrincipleFilter,
  parseTierFilter,
  parseTopLimit,
  RULE_CATALOG,
} = await import('../src/index.mjs');

const HELP_TEXT = `solid-principles-check | TypeScript and JavaScript pull request checks

Usage:
  solid-principles-check check [options]
  solid-principles-check prepare [options]
  solid-principles-check explain <RULE-ID>
  solid-principles-check rules
  solid-principles-check init [--target <dir>] [--force]
  solid-principles-check gate --review <run/result/findings.json> [--target <repo>] [--expected-base <SHA> --expected-head <SHA>]

Gate options:
  --review <path>         Completed run's result/findings.json
  --target <dir>          Reviewed checkout (default: cwd)
  --expected-base <SHA>   Trusted PR base commit, paired with --expected-head
  --expected-head <SHA>   Trusted PR head commit, paired with --expected-base
  Portable history requires both expected commits and all three options below:
  --repository-id <ID>    Trusted repository identity for portable review history
  --review-id <ID>        Trusted PR identity paired with --repository-id
  --expected-previous-hash <SHA256|none>  Require this predecessor, or a first review

Check and prepare options:
  --target <dir>          Repository root or subdirectory to analyze (default: cwd)
  --diff <range>          Git diff range (e.g. origin/main...HEAD, A..B, or "auto")
  --all                   Scan all analyzable files instead of diff scope (cannot combine with --diff)
  --compiler-inputs <file>  Commit-specific TypeScript presets for a Git comparison
  --config <path>         Path to solid.config.json
  --format <fmt>          Output format: terminal | json | markdown | sarif (default: terminal)
  --out <file>            Write primary report to file instead of stdout
  --sarif-out <file>      Also write SARIF 2.1.0 report to file
  --markdown-out <file>   Also write Markdown PR comment to file
  --json-out <file>       Also write JSON report to file
  --prepare-out <file>    Also write the source-bearing bundle for the external skill
  --context <file>        Request bounded source ranges for prepare from a prior snapshot
  --full-source           Include full snapshot-consistent source and local context in prepare
  --fail-on <mode>        Threshold: none | error | warning (default: config or none)
                          check exits 1 on breach. prepare records the breach but exits
                          0 on successful preparation. Required gaps exit 2 for both.
  --tier <list>           Filter findings by tier(s): law,rule,signal
  --principle <list>      Filter findings by SOLID principle(s): S,O,L,I,D
  --top <N>               Limit displayed findings to the top N items (never hides CI failures)

  -h, --help              Show this help message
`;

async function writeOutput(filePath, content) {
  const abs = path.resolve(filePath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
}

function formatRulesTable() {
  const lines = [
    'ID         | Principle | Tier   | Description',
    '-----------|-----------|--------|--------------------------------------------------------------',
  ];
  for (const meta of Object.values(RULE_CATALOG)) {
    lines.push(
      `${meta.id.padEnd(10)} | ${meta.principle.padEnd(9)} | ${meta.tier.padEnd(6)} | ${meta.title}: ${meta.shortDescription}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

async function handleInit(targetDir, force) {
  const dest = path.resolve(targetDir, 'solid.config.json');
  const starter = {
    ignore: ['dist/**', 'build/**', 'coverage/**', '**/*.generated.*'],
    failOn: 'none',
    rules: {},
    layers: [],
    departures: [],
  };
  if (force) {
    await fs.writeFile(dest, `${JSON.stringify(starter, null, 2)}\n`, 'utf8');
  } else {
    try {
      const handle = await fs.open(dest, 'wx');
      try {
        await handle.writeFile(`${JSON.stringify(starter, null, 2)}\n`, 'utf8');
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error.code === 'EEXIST') {
        process.stderr.write(`solid.config.json already exists at ${dest}. Pass --force to overwrite.\n`);
        process.exitCode = 2;
        return;
      }
      throw error;
    }
  }
  process.stdout.write(`Created ${dest}\n`);
}

function handleExplain(ruleArg) {
  if (!ruleArg) {
    process.stderr.write('Usage: solid-principles-check explain <RULE-ID> (e.g. SOLID-D01)\n');
    process.exitCode = 2;
    return;
  }
  const formatted = formatRuleExplanation(ruleArg);
  if (!formatted) {
    process.stderr.write(`Unknown rule ID "${ruleArg}". ${migrationAdvice(ruleArg) || 'Run "solid-principles-check rules" to list valid IDs.'}\n`);
    process.exitCode = 2;
    return;
  }
  process.stdout.write(formatted);
}

async function writeReports(viewResult, machineResult, primaryFormat, values, prepareResult) {
  const primaryResult = primaryFormat === 'json' || primaryFormat === 'sarif' ? machineResult : viewResult;
  const primaryOutput = formatReport(primaryFormat, primaryResult, { color: values.out ? false : undefined });
  if (values.out) {
    await writeOutput(values.out, primaryOutput);
  } else {
    process.stdout.write(primaryOutput);
  }

  if (values['sarif-out']) await writeOutput(values['sarif-out'], formatReport('sarif', machineResult));
  if (values['markdown-out']) await writeOutput(values['markdown-out'], formatReport('markdown', viewResult));
  if (values['json-out']) await writeOutput(values['json-out'], formatReport('json', machineResult));
  if (values['prepare-out']) await writeOutput(values['prepare-out'], formatReport('json', prepareResult));
}

const COMMAND_OPTIONS = {
  check: new Set(['target', 'diff', 'all', 'config', 'compiler-inputs', 'format', 'out', 'sarif-out', 'markdown-out', 'json-out', 'prepare-out', 'fail-on', 'tier', 'principle', 'top', 'help']),
  prepare: new Set(['target', 'diff', 'all', 'config', 'compiler-inputs', 'fail-on', 'out', 'context', 'full-source', 'help']),
  init: new Set(['target', 'force', 'help']),
  explain: new Set(['help']),
  rules: new Set(['help']),
  gate: new Set(['review', 'target', 'expected-base', 'expected-head', 'repository-id', 'review-id', 'expected-previous-hash', 'help']),
};

function validateCommandOptions(command, explicitOptions) {
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) {
    process.stderr.write(`Unknown command "${command}". Run with --help for usage.\n`);
    process.exitCode = 2;
    return false;
  }
  const invalid = [...explicitOptions].find(name => !COMMAND_OPTIONS[command].has(name));
  if (invalid) {
    process.stderr.write(`Option --${invalid} is not valid for the ${command} command.\n`);
    process.exitCode = 2;
    return false;
  }
  return true;
}

function parseCliArgs() {
  const parsed = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      target: { type: 'string', default: process.cwd() },
      diff: { type: 'string' },
      review: { type: 'string' },
      'expected-base': { type: 'string' },
      'expected-head': { type: 'string' },
      'repository-id': { type: 'string' },
      'review-id': { type: 'string' },
      'expected-previous-hash': { type: 'string' },
      all: { type: 'boolean', default: false },
      'compiler-inputs': { type: 'string' },
      config: { type: 'string' },
      format: { type: 'string', default: 'terminal' },
      out: { type: 'string' },
      'sarif-out': { type: 'string' },
      'markdown-out': { type: 'string' },
      'json-out': { type: 'string' },
      'prepare-out': { type: 'string' },
      context: { type: 'string' },
      'full-source': { type: 'boolean', default: false },
      'fail-on': { type: 'string' },
      tier: { type: 'string' },
      principle: { type: 'string' },
      top: { type: 'string' },
      force: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  parsed.explicitOptions = new Set(parsed.tokens.filter(token => token.kind === 'option').map(token => token.name));
  return parsed;
}

function withoutSourceBundle({ prepareContext, reviewPolicy, ...report }) {
  report.reportType = 'mechanical';
  if (prepareContext) report.recommendedReviewMode = prepareContext.recommendedReviewMode;
  return report;
}

async function readContextRequest(file) {
  const limit = 16_384;
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Context request must be a regular file of at most 16384 bytes.');
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit || size !== stat.size) throw new Error('Context request changed while reading or exceeds 16384 bytes.');
    try { return JSON.parse(buffer.toString('utf8', 0, size)); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error('Context request must contain valid JSON.');
    }
  } finally {
    await handle.close();
  }
}

async function runAnalysisCommand(command, values) {
  if (values.all && values.diff) {
    process.stderr.write('Cannot combine --all with --diff. Choose one scope.\n');
    process.exitCode = 2;
    return;
  }

  const isPrepare = command === 'prepare';
  if (values['full-source'] && values.context !== undefined) {
    process.stderr.write('Cannot combine --full-source with --context. Full-source preparation already includes local context.\n');
    process.exitCode = 2;
    return;
  }
  let prepareContextRequest;
  if (values.context !== undefined) {
    if (values.out && path.resolve(values.out) === path.resolve(values.context)) throw new Error('Context request and report paths must differ.');
    prepareContextRequest = await readContextRequest(values.context);
  }
  const primaryFormat = isPrepare ? 'json' : values.format;
  const baseOptions = {
    repoRoot: values.target,
    diffSpec: values.diff ?? null,
    scanAll: values.all,
    compilerInputsPath: values['compiler-inputs'],
    configPath: values.config ?? null,
    failOn: values['fail-on'],
    includePrepareContext: isPrepare || Boolean(values['prepare-out']),
    fullSource: Boolean(values['full-source']),
    prepareContextRequest,
  };

  let tiers;
  let principles;
  let top;
  try {
    tiers = parseTierFilter(values.tier);
    principles = parsePrincipleFilter(values.principle);
    top = parseTopLimit(values.top);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
    return;
  }

  const paths = ['out', 'json-out', 'sarif-out', 'markdown-out', 'prepare-out']
    .filter(key => values[key]).map(key => path.resolve(values[key]));
  if (new Set(paths).size !== paths.length) throw new Error('Use a distinct path for each report.');
  const raw = await checkSolid(baseOptions);
  const report = isPrepare ? raw : withoutSourceBundle(raw);
  const view = filterCheckResult(report, { tiers, principles, top });
  await writeReports(view, report, primaryFormat, values, raw);
  process.exitCode = isPrepare && raw.exitCode !== 2 ? 0 : raw.exitCode;
}

async function main() {
  const { positionals, values, explicitOptions, tokens } = parseCliArgs();
  const command = positionals[0] ?? 'check';
  const maxPositionals = command === 'explain' ? 2 : 1;

  if (positionals.length > maxPositionals) {
    process.stderr.write(`Unexpected extra positional argument(s): ${positionals.slice(maxPositionals).join(' ')}\n`);
    process.exitCode = 2;
    return;
  }

  if (values.help || command === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (!validateCommandOptions(command, explicitOptions)) return;
  for (const [option, value] of Object.entries(values)) {
    if (typeof value === 'string' && !value.trim()) throw new Error('Empty option --' + option + ' is invalid.');
  }
  if (command === 'gate') {
    const { gate } = await import('./gate.mjs');
    const result = gate(values.review, values.target, {
      duplicate: [...explicitOptions].some(name => (name.startsWith('expected-') || name.endsWith('-id')) &&
        tokens.filter(token => token.kind === 'option' && token.name === name).length > 1),
      repositoryId: values['repository-id'], reviewId: values['review-id'], previousHash: values['expected-previous-hash'],
      base: values['expected-base'], head: values['expected-head'],
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    process.exitCode = result.exitCode;
    return;
  }
  if (command === 'rules') {
    process.stdout.write(formatRulesTable());
    return;
  }
  if (command === 'explain') {
    handleExplain(positionals[1]);
    return;
  }
  if (command === 'init') {
    await handleInit(values.target, values.force);
    return;
  }
  await runAnalysisCommand(command, values);
}

main().catch((error) => {
  process.stderr.write(`solid-principles-check error: ${error.message}\n`);
  process.exitCode = 2;
});
