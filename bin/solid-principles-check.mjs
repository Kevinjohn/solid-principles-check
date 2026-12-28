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
  if (!force) {
    try {
      await fs.access(dest);
      process.stderr.write(`solid.config.json already exists at ${dest}. Pass --force to overwrite.\n`);
      process.exitCode = 2;
      return;
    } catch {
      // Does not exist yet; proceed.
    }
  }

  const starter = {
    ignore: ['dist/**', 'build/**', 'coverage/**', '**/*.generated.*'],
    failOn: 'none',
    rules: {},
    layers: [],
    departures: [],
  };
  await fs.writeFile(dest, `${JSON.stringify(starter, null, 2)}\n`, 'utf8');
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

async function writeReports(result, rawResult, primaryFormat, values) {
  const primaryOutput = formatReport(primaryFormat, result);
  if (values.out) {
    await writeOutput(values.out, primaryOutput);
  } else {
    process.stdout.write(primaryOutput);
  }

  if (values['sarif-out']) await writeOutput(values['sarif-out'], formatReport('sarif', result));
  if (values['markdown-out']) await writeOutput(values['markdown-out'], formatReport('markdown', result));
  if (values['json-out']) await writeOutput(values['json-out'], formatReport('json', result));
  if (values['prepare-out']) await writeOutput(values['prepare-out'], formatReport('json', rawResult));
}

function parseCliArgs() {
  return parseArgs({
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
}

async function runAnalysisCommand(command, values) {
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

  const tiers = parseTierFilter(values.tier);
  const principles = parsePrincipleFilter(values.principle);
  const top = parseTopLimit(values.top);

  const rawResult =
    command === 'review'
      ? await reviewSolid({
          ...baseOptions,
          provider: values.provider,
          model: values.model ?? null,
          apiKey: values['api-key'] ?? null,
          baseUrl: values['base-url'] ?? null,
          forceLlm: values['force-llm'],
          allowMissingKey: values['allow-missing-key'] || process.env.SOLID_LLM_ALLOW_MISSING_KEY === 'true',
        })
      : await checkSolid(baseOptions);

  const result = filterCheckResult(rawResult, { tiers, principles, top });
  await writeReports(result, rawResult, primaryFormat, values);
  if (!isPrepare && result.shouldFail) {
    process.exitCode = 1;
  }
}

async function main() {
  const { positionals, values } = parseCliArgs();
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
