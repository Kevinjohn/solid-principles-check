#!/usr/bin/env node
import { existsSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, loadScope, requireThat } from './scope.mjs';
import { checkReview, verifyDecisions } from './review.mjs';
import { validateResolutions } from './history.mjs';
import { assemble, limits, markdown, unclear } from './result.mjs';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => writeFileSync(file,
  typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

export function run([command, bundle, pin, directory, ...options], { resume = false, validateOnly = false, requireResolutions = false,
  launcherResolutionHash, previousFile: launcherPreviousFile } = {}) {
  const usage = 'Usage: node report.mjs init|queue|build BUNDLE CHECKER_SHA RUN_DIRECTORY [DEPARTURES] [--previous FILE (build only)]';
  requireThat(['init', 'queue', 'build'].includes(command) && bundle && pin && directory, usage);
  let previousFile;
  const previousIndex = options.indexOf('--previous');
  if (previousIndex !== -1) {
    requireThat(command === 'build' && previousIndex === options.length - 2 && options[previousIndex + 1] &&
      !options[previousIndex + 1].startsWith('--'), usage);
    previousFile = options[previousIndex + 1];
    options = options.slice(0, previousIndex);
  }
  requireThat(options.length <= 1 && (!options.length || !options[0].startsWith('--')), usage);
  const [departures] = options;
  const scope = loadScope(bundle, pin, departures);
  const reviewFile = join(directory, 'review.json');
  const verificationFile = join(directory, 'verify.json');
  if (command === 'init') {
    mkdirSync(directory, { mode: 0o700 });
    return write(reviewFile, { generation: scope.generation, groups: scope.groups });
  }
  const review = read(reviewFile);
  const checked = checkReview(scope, review);
  if (command === 'queue') {
    if (launcherResolutionHash !== undefined) {
      const resolutionsFile = join(directory, 'resolutions.json');
      const previous = launcherPreviousFile ? read(launcherPreviousFile) : null;
      const resolutions = existsSync(resolutionsFile) ? read(resolutionsFile) : null;
      requireThat(previous && resolutions && launcherResolutionHash === digest(resolutions),
        'Launcher resolution record changed or is missing. Restore the original resolutions.json or start a fresh run.');
      validateResolutions(resolutions, previous, scope, review, limits(scope));
      checked.queue.resolutionHash = launcherResolutionHash;
    }
    return write(verificationFile, checked.queue);
  }
  const verification = read(verificationFile);
  const resolutionsFile = join(directory, 'resolutions.json');
  const previous = previousFile ? read(previousFile) : null;
  requireThat(!previousFile || previous, 'Expected a previous findings.json report.');
  const resolutions = existsSync(resolutionsFile) ? read(resolutionsFile) : null;
  const { resolutionHash, ...decisionRecord } = verification;
  if (requireResolutions || resolutionHash !== undefined) {
    requireThat(previous && resolutions && resolutionHash === digest(resolutions),
      'Launcher resolution record changed or is missing. Restore the original resolutions.json or start a fresh run.');
  }
  const verified = verifyDecisions(checked, decisionRecord, review.groups);
  const report = assemble(scope, review, checked.queue.reviewHash, verified, { previous, resolutions });
  const result = join(directory, 'result');
  if (validateOnly || (resume && existsSync(result))) {
    requireThat(digest(read(join(result, 'findings.json'))) === digest(report) &&
      readFileSync(join(result, 'report.md'), 'utf8') === markdown(report) &&
      readFileSync(join(result, 'unclear.md'), 'utf8') === unclear(report),
    'Completed review changed. Check the original checker version or use a fresh run directory.');
    return report;
  }
  requireThat(!existsSync(result), 'This review is already built. Use a fresh run directory.');
  const staged = mkdtempSync(join(directory, '.building-'));
  try {
    write(join(staged, 'findings.json'), report);
    write(join(staged, 'report.md'), markdown(report));
    write(join(staged, 'unclear.md'), unclear(report));
    renameSync(staged, result);
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && existsSync(resolve(process.argv[1])) && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
