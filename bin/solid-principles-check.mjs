#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  checkSolid,
  filterCheckResult,
  formatReport,
  formatRuleExplanation,
  parsePrincipleFilter,
  parseTierFilter,
  parseTopLimit,
  reviewSolid,
  RULE_CATALOG,
} from '../src/index.mjs';

const HELP_TEXT = `solid-principles-check — Framework-agnostic SOLID principles PR checker

Usage:
  solid-principles-check check [options]
  solid-principles-check review [options]
  solid-principles-check prepare [options]
  solid-principles-check explain <RULE-ID>
  solid-principles-check rules
  solid-principles-check init [--target <dir>] [--force]

Options:
  --target <dir>          Repository root or subdirectory to analyze (default: cwd)
  --diff <range>          Git diff range (e.g. origin/main...HEAD, A..B, or "auto")
  --all                   Scan all analyzable files instead of diff scope (cannot combine with --diff)
  --config <path>         Path to solid.config.json
  --format <fmt>          Output format: terminal | json | markdown | sarif (default: terminal)
  --out <file>            Write primary report to file instead of stdout
  --sarif-out <file>      Also write SARIF 2.1.0 report to file
  --markdown-out <file>   Also write Markdown PR comment to file
  --json-out <file>       Also write JSON report to file
  --prepare-out <file>    Also write full prepareContext signal bundle for Layer 2 review
  --fail-on <mode>        Exit 1 policy: none | error | warning (default: config or none)
  --tier <list>           Filter findings by tier(s): law,rule,signal
  --principle <list>      Filter findings by SOLID principle(s): S,O,L,I,D
  --top <N>               Limit displayed findings to the top N items (never hides CI failures)

Layer 2 review options (for "review" command):
  --provider <name>       LLM provider: auto | anthropic | openai | gemini | openai-compatible
  --model <name>          Model override (or set SOLID_LLM_MODEL)
  --api-key <key>         API key override (prefer ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / SOLID_LLM_API_KEY)
  --base-url <url>        Custom base URL for OpenAI-compatible endpoints (e.g. Ollama, OpenRouter)
  --force-llm             Run Layer 2 LLM passes even when Layer 1 recommends skip-clean
  --allow-missing-key     Skip Layer 2 cleanly if no LLM API key is available (e.g. fork PRs)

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
    process.stderr.write(`Unknown rule ID "${ruleArg}". Run "solid-principles-check rules" to list valid IDs.\n`);
    process.exitCode = 2;
    return;
  }
  process.stdout.write(formatted);
}

async function writeReports(viewResult, machineResult, primaryFormat, values, { writeStdout = true, color = undefined, prepareResult = machineResult, writeSideFiles = true } = {}) {
  const primaryResult = primaryFormat === 'json' || primaryFormat === 'sarif' ? machineResult : viewResult;
  const primaryOutput = formatReport(primaryFormat, primaryResult, { color });
  if (values.out) {
    await writeOutput(values.out, primaryOutput);
  } else if (writeStdout) {
    process.stdout.write(primaryOutput);
  }

  if (writeSideFiles) {
    if (values['sarif-out']) await writeOutput(values['sarif-out'], formatReport('sarif', machineResult));
    if (values['markdown-out']) await writeOutput(values['markdown-out'], formatReport('markdown', viewResult));
    if (values['json-out']) await writeOutput(values['json-out'], formatReport('json', machineResult));
    if (values['prepare-out']) await writeOutput(values['prepare-out'], formatReport('json', prepareResult));
  }
}

const COMMAND_OPTIONS = {
  check: new Set(['target', 'diff', 'all', 'config', 'format', 'out', 'sarif-out', 'markdown-out', 'json-out', 'prepare-out', 'fail-on', 'tier', 'principle', 'top', 'help']),
  review: new Set(['target', 'diff', 'all', 'config', 'format', 'out', 'sarif-out', 'markdown-out', 'json-out', 'prepare-out', 'fail-on', 'tier', 'principle', 'top', 'provider', 'model', 'api-key', 'base-url', 'force-llm', 'allow-missing-key', 'help']),
  prepare: new Set(['target', 'diff', 'all', 'config', 'fail-on', 'out', 'help']),
  init: new Set(['target', 'force', 'help']),
  explain: new Set(['help']),
  rules: new Set(['help']),
};

function validateCommandOptions(command, values, explicitOptions = new Set()) {
  const allowed = COMMAND_OPTIONS[command];
  if (!allowed) return true;
  const relevant = {
    target: values.target !== process.cwd(), diff: values.diff !== undefined, all: values.all,
    config: values.config !== undefined, format: values.format !== 'terminal', out: values.out !== undefined,
    'sarif-out': values['sarif-out'] !== undefined, 'markdown-out': values['markdown-out'] !== undefined,
    'json-out': values['json-out'] !== undefined, 'prepare-out': values['prepare-out'] !== undefined,
    'fail-on': values['fail-on'] !== undefined, tier: values.tier !== undefined, principle: values.principle !== undefined,
    top: values.top !== undefined, provider: values.provider !== 'auto', model: values.model !== undefined,
    'api-key': values['api-key'] !== undefined, 'base-url': values['base-url'] !== undefined,
    'force-llm': values['force-llm'], 'allow-missing-key': values['allow-missing-key'], force: values.force,
  };
  const invalid = Object.entries(relevant).find(([name, present]) => (present || explicitOptions.has(name)) && !allowed.has(name));
  if (invalid) {
    process.stderr.write(`Option --${invalid[0]} is not valid for the ${command} command.\n`);
    process.exitCode = 2;
    return false;
  }
  return true;
}

function parseCliArgs() {
  const parsed = parseArgs({
    allowPositionals: true,
    options: {
      target: { type: 'string', default: process.cwd() },
      diff: { type: 'string' },
      all: { type: 'boolean', default: false },
      config: { type: 'string' },
      format: { type: 'string', default: 'terminal' },
      out: { type: 'string' },
      'sarif-out': { type: 'string' },
      'markdown-out': { type: 'string' },
      'json-out': { type: 'string' },
      'prepare-out': { type: 'string' },
      'fail-on': { type: 'string' },
      tier: { type: 'string' },
      principle: { type: 'string' },
      top: { type: 'string' },
      provider: { type: 'string', default: 'auto' },
      model: { type: 'string' },
      'api-key': { type: 'string' },
      'base-url': { type: 'string' },
      'force-llm': { type: 'boolean', default: false },
      'allow-missing-key': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  parsed.explicitOptions = new Set(process.argv.slice(2).flatMap((arg) => arg.startsWith('--') ? [arg.slice(2).split('=')[0]] : []));
  return parsed;
}

function withoutSourceBundle({ prepareContext, reviewPolicy, ...report }) {
  report.reportType = report.llmReview ? 'review' : 'mechanical';
  if (prepareContext) report.recommendedReviewMode = prepareContext.recommendedReviewMode;
  return report;
}

async function runAnalysisCommand(command, values) {
  for (const [option, value] of Object.entries(values)) {
    if (typeof value === 'string' && !value.trim()) throw new Error('Empty option --' + option + ' is invalid.');
  }
  if (values.all && values.diff) {
    process.stderr.write('Cannot combine --all with --diff. Choose one scope.\n');
    process.exitCode = 2;
    return;
  }

  const isPrepare = command === 'prepare';
  const primaryFormat = isPrepare ? 'json' : values.format;
  const baseOptions = {
    repoRoot: values.target,
    diffSpec: values.diff ?? null,
    scanAll: values.all,
    configPath: values.config ?? null,
    failOn: values['fail-on'],
    includePrepareContext: isPrepare || Boolean(values['prepare-out']),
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
  const viewOf = report => filterCheckResult(report, { tiers, principles, top });
  const color = values.out ? false : undefined;
  if (command !== 'review') {
    const raw = await checkSolid(baseOptions);
    const report = isPrepare ? raw : withoutSourceBundle(raw);
    await writeReports(viewOf(report), report, primaryFormat, values, { color, prepareResult: raw });
    process.exitCode = isPrepare && raw.exitCode !== 2 ? 0 : raw.exitCode;
    return;
  }

  let mechanical;
  const persist = async raw => {
    const report = withoutSourceBundle(raw);
    await writeReports(viewOf(report), report, primaryFormat, values, {
      writeStdout: false, color, prepareResult: raw,
    });
    // Persistence failures are command errors, never provider failures.
    mechanical = report;
    process.exitCode = report.exitCode;
  };
  let reviewed;
  try {
    reviewed = withoutSourceBundle(await reviewSolid({
      ...baseOptions, provider: values.provider, model: values.model ?? null,
      apiKey: values['api-key'] ?? null, baseUrl: values['base-url'] ?? null,
      forceLlm: values['force-llm'],
      allowMissingKey: values['allow-missing-key'] || process.env.SOLID_LLM_ALLOW_MISSING_KEY === 'true',
      onMechanicalResult: persist,
      onReviewDestination({ provider, origin, scope, eligibleFiles }) {
        process.stderr.write('Review destination ' + provider + ' at ' + origin + '. Scope ' + scope + ', ' +
          eligibleFiles + ' eligible file(s). Requests can include paths, metadata, findings and selected source lines.\n');
      },
    }));
  } catch (error) {
    if (!mechanical) throw error;
    reviewed = { ...mechanical, reportType: 'review', llmReview: {
      provider: values.provider, model: values.model ?? null, incomplete: true,
      passes: 0, verifiedCount: 0, disprovedCount: 0, error: error.message,
    } };
  }
  if (reviewed.llmReview?.error) process.stderr.write('Layer 2 review failed: ' + reviewed.llmReview.error + '\n');
  // The primary report and PR summary include review status. Keep the separate
  // JSON, SARIF and preparation files as the original mechanical evidence.
  const view = viewOf(reviewed);
  await writeReports(view, reviewed, primaryFormat, values, { color, writeSideFiles: false });
  if (values['markdown-out']) await writeOutput(values['markdown-out'], formatReport('markdown', view));
  process.exitCode = mechanical.exitCode;
}

async function main() {
  const { positionals, values, explicitOptions } = parseCliArgs();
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
  if (!validateCommandOptions(command, values, explicitOptions)) return;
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
  if (command !== 'check' && command !== 'prepare' && command !== 'review') {
    process.stderr.write(`Unknown command "${command}". Run with --help for usage.\n`);
    process.exitCode = 2;
    return;
  }

  await runAnalysisCommand(command, values);
}

main().catch((error) => {
  process.stderr.write(`solid-principles-check error: ${error.message}\n`);
  process.exitCode = 2;
});
