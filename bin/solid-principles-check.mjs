#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { checkSolid, formatReport, RULE_CATALOG } from '../src/index.mjs';

const HELP_TEXT = `solid-principles-check — Framework-agnostic SOLID principles PR checker

Usage:
  solid-principles-check check [options]
  solid-principles-check prepare [options]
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

async function main() {
  const { positionals, values } = parseArgs({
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
      force: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (positionals.length > 1) {
    process.stderr.write(`Unexpected extra positional argument(s): ${positionals.slice(1).join(' ')}\n`);
    process.exitCode = 2;
    return;
  }

  const command = positionals[0] ?? 'check';
  if (values.help || command === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (command === 'rules') {
    process.stdout.write(formatRulesTable());
    return;
  }

  if (command === 'init') {
    await handleInit(values.target, values.force);
    return;
  }

  if (command !== 'check' && command !== 'prepare') {
    process.stderr.write(`Unknown command "${command}". Run with --help for usage.\n`);
    process.exitCode = 2;
    return;
  }

  if (values.all && values.diff) {
    process.stderr.write('Cannot combine --all with --diff. Choose one scope.\n');
    process.exitCode = 2;
    return;
  }

  const isPrepare = command === 'prepare';
  const primaryFormat = isPrepare ? 'json' : values.format;

  const result = await checkSolid({
    repoRoot: values.target,
    diffSpec: values.diff ?? null,
    scanAll: values.all,
    configPath: values.config ?? null,
    failOn: values['fail-on'],
    includePrepareContext: isPrepare || Boolean(values['prepare-out']),
  });

  const primaryOutput = formatReport(primaryFormat, result);

  if (values.out) {
    await writeOutput(values.out, primaryOutput);
  } else {
    process.stdout.write(primaryOutput);
  }

  if (values['sarif-out']) {
    await writeOutput(values['sarif-out'], formatReport('sarif', result));
  }
  if (values['markdown-out']) {
    await writeOutput(values['markdown-out'], formatReport('markdown', result));
  }
  if (values['json-out']) {
    await writeOutput(values['json-out'], formatReport('json', result));
  }
  if (values['prepare-out']) {
    await writeOutput(values['prepare-out'], formatReport('json', result));
  }

  if (!isPrepare && result.shouldFail) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  process.stderr.write(`solid-principles-check error: ${error.message}\n`);
  process.exitCode = 2;
});
