#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadScope, requireThat } from './scope.mjs';
import { checkReview, verifyDecisions } from './review.mjs';
import { assemble, markdown, unclear } from './result.mjs';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => writeFileSync(file,
  typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

function run([command, bundle, pin, directory, departures, ...extra]) {
  requireThat(['init', 'queue', 'build'].includes(command) && directory && !extra.length,
    'Usage: node report.mjs init|queue|build BUNDLE CHECKER_SHA RUN_DIRECTORY [DEPARTURES]');
  const scope = loadScope(bundle, pin, departures);
  const reviewFile = join(directory, 'review.json');
  const verificationFile = join(directory, 'verify.json');
  if (command === 'init') {
    mkdirSync(directory, { mode: 0o700 });
    return write(reviewFile, { generation: scope.generation, groups: scope.groups });
  }
  const review = read(reviewFile);
  const checked = checkReview(scope, review);
  if (command === 'queue') return write(verificationFile, checked.queue);
  const verified = verifyDecisions(checked, read(verificationFile), review.groups);
  const report = assemble(scope, review, checked.queue.reviewHash, verified);
  const result = join(directory, 'result');
  requireThat(!existsSync(result), 'This review is already built. Use a fresh run directory.');
  const staged = mkdtempSync(join(directory, '.building-'));
  write(join(staged, 'findings.json'), report);
  write(join(staged, 'report.md'), markdown(report));
  write(join(staged, 'unclear.md'), unclear(report));
  renameSync(staged, result);
}

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
