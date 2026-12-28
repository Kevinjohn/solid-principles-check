import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkSolid, reviewSolid } from '../src/index.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'solid-deleted-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Review fixture', '-c', 'user.email=review@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + join(root, 'no-hooks'), ...args,
  ], { cwd: root, encoding: 'utf8' }).trim();
  const put = (file, source) => {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source + '\n');
  };
  git('init', '-q', '-b', 'main');
  put('a.ts', 'import "./foo"; export const result = 1;');
  put('foo.ts', 'export const x = 1;');
  put('foo/index.ts', 'import "../a";');
  put('src/ignored.test.ts', 'export const testOnly = true;');
  put('unsupported.py', 'value = 1');
  put('README.md', 'documentation');
  git('add', '-f', '.');
  git('commit', '-qm', 'base');
  git('rm', 'foo.ts');
  git('rm', 'src/ignored.test.ts', 'unsupported.py', 'README.md');
  git('commit', '-qm', 'delete direct resolution');
  return root;
}

test('deleted source is named as unavailable while unchanged caller context is reviewed', async t => {
  const repoRoot = fixture(t);
  const mechanical = await checkSolid({ repoRoot, diffSpec: 'HEAD~1...HEAD', failOn: 'error', includePrepareContext: true });
  assert.equal(mechanical.shouldFail, true);
  assert.deepEqual(mechanical.findings.map(item => [item.ruleId, item.file]), [['SOLID-D01', 'a.ts']]);
  assert.ok(mechanical.prepareContext.changedContext['a.ts'], 'the affected unchanged caller remains available');
  assert.ok(mechanical.prepareContext.omittedFiles.some(item =>
    item.file === 'foo.ts' && item.reason === 'deleted-source-unavailable'));
  assert.equal(mechanical.prepareContext.omittedFiles.some(item =>
    ['src/ignored.test.ts', 'unsupported.py', 'README.md'].includes(item.file)), false);

  const requests = [];
  const reviewed = await reviewSolid({
    repoRoot,
    diffSpec: 'HEAD~1...HEAD',
    failOn: 'error',
    forceLlm: true,
    llmClient: {
      provider: 'offline-fixture',
      model: 'local',
      async callJson(request) {
        requests.push(request);
        return { candidates: [], dismissedSignals: [] };
      },
    },
  });

  assert.equal(reviewed.shouldFail, mechanical.shouldFail, 'review availability does not alter the mechanical gate');
  assert.equal(reviewed.llmReview.incomplete, true);
  assert.ok(reviewed.llmReview.omissions.some(item =>
    item.file === 'foo.ts' && item.reason === 'deleted-source-unavailable' && item.stage === 'source'));
  assert.equal(reviewed.llmReview.omissions.some(item =>
    ['src/ignored.test.ts', 'unsupported.py', 'README.md'].includes(item.file)), false);
  assert.equal(requests.length, 1, 'available caller context still reaches the optional reviewer');
  assert.match(requests[0].user, /deleted-source-unavailable/);
  assert.match(requests[0].user, /import/);
  assert.match(requests[0].user, /sourceLines/);
  assert.doesNotMatch(requests[0].user, /export const x = 1;/, 'deleted source contents are never sent');
  const payloadMatch = /<untrusted_pr_diff>([\s\S]*?)<\/untrusted_pr_diff>/.exec(requests[0].user);
  assert.ok(payloadMatch);
  const payload = JSON.parse(payloadMatch[1]);
  assert.deepEqual(payload.omissions, [{ file: 'foo.ts', reason: 'deleted-source-unavailable' }]);
});
