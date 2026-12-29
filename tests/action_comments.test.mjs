import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listAllIssueComments, postOrUpdatePrComment, scopedCommentMarker, PostingError } from '../scripts/post-pr-comment.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts/post-pr-comment.mjs');
const CHECKER = path.join(ROOT, 'bin/solid-principles-check.mjs');
const NODE = process.execPath;

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function runCli(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [SCRIPT], { encoding: 'utf8', env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function startApi({ head = 'head-1', comments = [], commentsStatus = 200, headStatus = 200, userStatus = 200, writeStatus = 201, writeBody = '', writeHeaders = {}, headBarrier = null, pageForever = false } = {}) {
  let currentHead = head;
  let headBarrierUsed = false;
  let mutableComments = comments.map((comment) => ({ ...comment }));
  const writes = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname.endsWith('/comments')) {
      if (commentsStatus !== 200) {
        res.writeHead(commentsStatus, { 'content-type': 'text/plain' });
        res.end(writeBody || 'forbidden');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', link: pageForever ? `<http://127.0.0.1:${server.address().port}/comments?page=next>; rel="next"` : '' });
      res.end(JSON.stringify(mutableComments));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/user') {
      if (userStatus !== 200) {
        res.writeHead(userStatus, { 'content-type': 'text/plain' });
        res.end('actor unavailable');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ login: 'release-user' }));
      return;
    }
    if (req.method === 'GET' && url.pathname.endsWith('/pulls/7')) {
      if (headBarrier && !headBarrierUsed) {
        headBarrierUsed = true;
        headBarrier.requested.resolve();
        await headBarrier.release.promise;
      }
      if (headStatus !== 200) {
        res.writeHead(headStatus, { 'content-type': 'text/plain' });
        res.end(writeBody || 'forbidden');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ head: { sha: currentHead } }));
      return;
    }
    if (req.method === 'POST' || req.method === 'PATCH') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      writes.push({ method: req.method, url: url.pathname, body });
      if (writeStatus >= 300) {
        res.writeHead(writeStatus, { 'content-type': 'text/plain', ...writeHeaders });
        res.end(writeBody || (writeStatus === 403 ? 'Resource not accessible by integration' : 'synthetic failure'));
        return;
      }
      res.writeHead(writeStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 8 }));
      if (req.method === 'POST') mutableComments.push({ id: 8, body: body.body, user: { login: 'release-user', type: 'User' } });
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    apiBase: `http://127.0.0.1:${server.address().port}`,
    writes,
    setHead(value) { currentHead = value; },
    close() { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); },
  };
}

test('sticky markers are separated by target and configuration', () => {
  assert.notEqual(scopedCommentMarker('packages/a', 'config-a.json'), scopedCommentMarker('packages/b', 'config-a.json'));
  assert.notEqual(scopedCommentMarker('packages/a', 'config-a.json'), scopedCommentMarker('packages/a', 'config-b.json'));
});

test('comment creation checks the expected head and posts a scoped marker', async (t) => {
  const api = await startApi();
  t.after(() => api.close());
  const outcome = await postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: '<!-- solid-principles-check -->\nsummary', expectedHead: 'head-1', target: 'packages/a', config: 'policy.json', apiBase: api.apiBase });
  assert.equal(outcome.action, 'created');
  assert.equal(api.writes.length, 1);
  assert.ok(api.writes[0].body.body.startsWith(scopedCommentMarker('packages/a', 'policy.json')));
});

test('a head update held at the API barrier is rejected without a write', async (t) => {
  const requested = deferred();
  const release = deferred();
  const api = await startApi({ headBarrier: { requested, release: release.promise } });
  t.after(() => api.close());
  const posting = postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: api.apiBase });
  await requested.promise;
  api.setHead('head-2');
  release.resolve();
  const outcome = await posting;
  assert.deepEqual(outcome, { action: 'skipped', reason: 'stale-head', expectedHead: 'head-1', currentHead: 'head-2' });
  assert.equal(api.writes.length, 0);
});

test('follow-up updates only the authenticated author comment for the matching scope', async (t) => {
  const targetMarker = scopedCommentMarker('packages/a', 'policy.json');
  const api = await startApi({ comments: [
    { id: 3, body: `${targetMarker}\nold`, user: { login: 'other[bot]', type: 'Bot' } },
    { id: 2, body: `${targetMarker} extra\nnot an exact marker line`, user: { login: 'release-user', type: 'User' } },
    { id: 5, body: `${scopedCommentMarker('packages/b', 'policy.json')}\nother target`, user: { login: 'release-user', type: 'User' } },
    { id: 6, body: `${scopedCommentMarker('packages/a', 'other.json')}\nother config`, user: { login: 'release-user', type: 'User' } },
  ] });
  t.after(() => api.close());
  const created = await postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'first', expectedHead: 'head-1', target: 'packages/a', config: 'policy.json', apiBase: api.apiBase });
  assert.equal(created.action, 'created');
  const updated = await postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'second', expectedHead: 'head-1', target: 'packages/a', config: 'policy.json', apiBase: api.apiBase });
  assert.equal(updated.action, 'updated');
  assert.equal(api.writes.length, 2);
  assert.match(api.writes[1].url, /issues\/comments\/8$/);
  assert.equal(api.writes[1].body.body, `${targetMarker}\nsecond`);
});

test('cannot claim or update a bot comment when the token actor cannot be verified', async (t) => {
  const marker = scopedCommentMarker('.', '');
  const api = await startApi({ userStatus: 403, comments: [
    { id: 3, body: `${marker}\nold`, user: { login: 'github-actions[bot]', type: 'Bot' } },
  ] });
  t.after(() => api.close());
  const outcome = await postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'new', expectedHead: 'head-1', apiBase: api.apiBase });
  assert.deepEqual(outcome, { action: 'skipped', reason: 'missing-authenticated-actor' });
  assert.equal(api.writes.length, 0);
});

test('a stale overlapping run cannot overwrite the result for a newer head', async (t) => {
  const requested = deferred();
  const release = deferred();
  const marker = scopedCommentMarker('.', '');
  const api = await startApi({
    comments: [{ id: 8, body: `${marker}\nnewer result`, user: { login: 'release-user', type: 'User' } }],
    headBarrier: { requested, release: release.promise },
  });
  t.after(() => api.close());
  const oldRun = postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'stale result', expectedHead: 'head-1', apiBase: api.apiBase });
  await requested.promise;
  api.setHead('head-2');
  const newRun = postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'newer result', expectedHead: 'head-2', apiBase: api.apiBase });
  assert.equal((await newRun).action, 'updated');
  release.resolve();
  const outcome = await oldRun;
  assert.equal(outcome.reason, 'stale-head');
  assert.equal(api.writes.length, 1);
  assert.equal(api.writes[0].method, 'PATCH');
  assert.match(api.writes[0].body.body, /newer result/);
});

test('pagination exhaustion has its own failure classification', async (t) => {
  const api = await startApi({ pageForever: true });
  t.after(() => api.close());
  await assert.rejects(listAllIssueComments(api.apiBase, 'owner/repo', 7, 'token'), (error) => {
    assert.ok(error instanceof PostingError);
    assert.equal(error.reason, 'pagination-failed', error.message);
    return true;
  });
});

test('403 from listing or head lookup is not misclassified as write permission denial', async (t) => {
  for (const options of [{ commentsStatus: 403, writeBody: 'Resource not accessible by integration' }, { headStatus: 403, writeBody: 'Resource not accessible by integration' }]) {
    const api = await startApi(options);
    t.after(() => api.close());
    await assert.rejects(postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: api.apiBase }), (error) => error.reason === 'http-403');
    assert.equal(api.writes.length, 0);
  }
});

test('only explicit write-permission evidence becomes a read-only skip', async (t) => {
  const permissionDenied = await startApi({ writeStatus: 403, writeBody: 'Resource not accessible by integration' });
  t.after(() => permissionDenied.close());
  const skipped = await postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: permissionDenied.apiBase });
  assert.deepEqual(skipped, { action: 'skipped-readonly', reason: 'permission-denied', status: 403 });
  assert.equal(permissionDenied.writes.length, 1);

  const unrelated = await startApi({ writeStatus: 403, writeBody: 'Branch protection requires additional review' });
  t.after(() => unrelated.close());
  await assert.rejects(postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: unrelated.apiBase }), (error) => error.reason === 'http-403');
});

test('rate-limit and server responses retain distinct classifications', async (t) => {
  const limited = await startApi({ writeStatus: 429, writeBody: 'secondary limit' });
  t.after(() => limited.close());
  await assert.rejects(postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: limited.apiBase }), (error) => error.reason === 'rate-limited' && error.status === 429);

  const serverFailure = await startApi({ writeStatus: 503, writeBody: 'service unavailable' });
  t.after(() => serverFailure.close());
  await assert.rejects(postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: serverFailure.apiBase }), (error) => error.reason === 'server-error' && error.status === 503);

  const primaryLimit = await startApi({ writeStatus: 403, writeBody: 'Forbidden', writeHeaders: { 'x-ratelimit-remaining': '0' } });
  t.after(() => primaryLimit.close());
  await assert.rejects(postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: primaryLimit.apiBase }), (error) => error.reason === 'rate-limited' && error.status === 403);
});

test('stalled requests terminate at the configured deadline', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = () => new Promise(() => {});
  await assert.rejects(postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: 'http://test.local', timeoutMs: 10 }), (error) => error.reason === 'request-timeout');
});

test('the default workflow token updates only its own comment without the user endpoint', async t => {
  const action = await fs.readFile(path.join(ROOT, 'action.yml'), 'utf8');
  assert.ok(action.includes('USE_ACTIONS_BOT: ${{ inputs.token == github.token }}'));
  const marker = scopedCommentMarker('.', '');
  const api = await startApi({ userStatus: 403, comments: [
    { id: 1, body: marker, user: { login: 'other[bot]', type: 'Bot' } },
    { id: 2, body: marker, user: { login: 'github-actions[bot]', type: 'Bot' } },
  ] });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-workflow-actor-'));
  t.after(async () => { await api.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const env = {
    ...process.env, GITHUB_TOKEN: 'synthetic', GITHUB_REPOSITORY: 'owner/repo', PR_NUMBER: '7',
    PR_HEAD_SHA: 'head-1', GITHUB_API_URL: api.apiBase, GITHUB_OUTPUT: path.join(dir, 'output'),
    JSON_FILE: path.join(dir, 'report.json'), MARKDOWN_FILE: path.join(dir, 'report.md'),
    TARGET: '.', CONFIG: '', USE_ACTIONS_BOT: 'true',
  };
  await fs.writeFile(env.JSON_FILE, JSON.stringify({
    schemaVersion: '1.0', reportType: 'mechanical', analysisStatus: 'complete',
    targetPrefix: '', configPath: 'solid.config.json', diff: { headCommit: 'head-1' },
    summary: { totalActive: 1, resolved: 0 },
  }));
  await fs.writeFile(env.MARKDOWN_FILE, 'changed');
  const result = await runCli(env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await fs.readFile(env.GITHUB_OUTPUT, 'utf8'), 'status=updated\n');
  assert.deepEqual(api.writes.map(w => [w.method, w.url]), [['PATCH', '/repos/owner/repo/issues/comments/2']]);
  await fs.writeFile(env.GITHUB_OUTPUT, '');
  const custom = await runCli({ ...env, USE_ACTIONS_BOT: 'false' });
  assert.equal(custom.status, 0, custom.stderr);
  assert.equal(await fs.readFile(env.GITHUB_OUTPUT, 'utf8'), 'status=missing-authenticated-actor\n');
  assert.equal(api.writes.length, 1);
});

test('CLI validates report scope and writes a status output for a successful post', async (t) => {
  const api = await startApi();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-comment-cli-'));
  t.after(async () => { await api.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const reportFile = path.join(dir, 'report.json');
  const markdownFile = path.join(dir, 'report.md');
  const outputFile = path.join(dir, 'github-output');
  await fs.writeFile(reportFile, JSON.stringify({
    schemaVersion: '1.0', reportType: 'mechanical', analysisStatus: 'complete',
    targetPrefix: 'packages/a/', configPath: 'solid.config.json',
    diff: { headCommit: 'head-1' }, summary: { totalActive: 1, resolved: 0 },
  }));
  await fs.writeFile(markdownFile, 'summary');
  const env = {
    ...process.env, GITHUB_TOKEN: 'synthetic', GITHUB_REPOSITORY: 'owner/repo', PR_NUMBER: '7', PR_HEAD_SHA: 'head-1',
    GITHUB_API_URL: api.apiBase, GITHUB_OUTPUT: outputFile, JSON_FILE: reportFile, MARKDOWN_FILE: markdownFile,
    TARGET: 'packages/a', CONFIG: '',
  };
  const result = await runCli(env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await fs.readFile(outputFile, 'utf8'), 'status=created\n');
  assert.equal(api.writes.length, 1);

  await fs.writeFile(outputFile, '');
  const mismatched = JSON.parse(await fs.readFile(reportFile, 'utf8'));
  mismatched.diff.headCommit = 'different-head';
  await fs.writeFile(reportFile, JSON.stringify(mismatched));
  const skipped = await runCli(env);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(await fs.readFile(outputFile, 'utf8'), 'status=scope-mismatch\n');
  assert.equal(api.writes.length, 1, 'a report for a different evaluated head is not posted');

  await fs.writeFile(outputFile, '');
  mismatched.diff.headCommit = 'head-1';
  mismatched.analysisStatus = 'unsupported';
  await fs.writeFile(reportFile, JSON.stringify(mismatched));
  const unsupported = await runCli(env);
  assert.equal(unsupported.status, 0, unsupported.stderr);
  assert.equal(await fs.readFile(outputFile, 'utf8'), 'status=unsupported-analysis\n');
  assert.equal(api.writes.length, 1, 'unsupported analysis is not posted');
});

test('CLI posts a real explicit-config report with workspace-relative comment scope', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-comment-config-scope-'));
  const repoDir = path.join(dir, 'workspace');
  await fs.mkdir(repoDir);
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'action-test@example.invalid');
  git(repoDir, 'config', 'user.name', 'Action Config Test');
  await fs.writeFile(path.join(repoDir, 'index.ts'), 'export const value = 42;\n');
  await fs.writeFile(path.join(repoDir, 'policy.json'), '{}\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'base');
  const base = git(repoDir, 'rev-parse', 'HEAD');
  await fs.writeFile(path.join(repoDir, 'index.ts'), 'export const value = 43;\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'update');
  const head = git(repoDir, 'rev-parse', 'HEAD');
  const workspace = await fs.realpath(repoDir);
  const api = await startApi({ head });
  t.after(async () => { await api.close(); await fs.rm(dir, { recursive: true, force: true }); });

  const reportFile = path.join(dir, 'report.json');
  const markdownFile = path.join(dir, 'report.md');
  const outputFile = path.join(dir, 'github-output');
  execFileSync(NODE, [
    CHECKER, 'check', '--target', '.', '--diff', `${base}..${head}`, '--config', 'policy.json', '--fail-on', 'none',
    '--json-out', reportFile, '--markdown-out', markdownFile,
  ], { cwd: repoDir, encoding: 'utf8' });
  const report = JSON.parse(await fs.readFile(reportFile, 'utf8'));
  assert.equal(report.configPath, path.join(workspace, 'policy.json'));
  const env = {
    ...process.env, GITHUB_TOKEN: 'synthetic', GITHUB_REPOSITORY: 'owner/repo', PR_NUMBER: '7', PR_HEAD_SHA: head,
    GITHUB_API_URL: api.apiBase, GITHUB_OUTPUT: outputFile, JSON_FILE: reportFile, MARKDOWN_FILE: markdownFile,
    GITHUB_WORKSPACE: workspace, TARGET: '.', CONFIG: 'policy.json', COMMENT_ON_CLEAN: 'true',
  };

  const posted = await runCli(env);
  assert.equal(posted.status, 0, posted.stderr);
  assert.equal(await fs.readFile(outputFile, 'utf8'), 'status=created\n');
  assert.equal(api.writes.length, 1);
  assert.ok(api.writes[0].body.body.startsWith(scopedCommentMarker('.', 'policy.json')));

  await fs.writeFile(outputFile, '');
  const mismatched = await runCli({ ...env, CONFIG: 'other.json' });
  assert.equal(mismatched.status, 0, mismatched.stderr);
  assert.equal(await fs.readFile(outputFile, 'utf8'), 'status=scope-mismatch\n');
  assert.equal(api.writes.length, 1);

  await fs.writeFile(outputFile, '');
  const outsideInput = await runCli({ ...env, CONFIG: '../outside/policy.json' });
  assert.equal(outsideInput.status, 0, outsideInput.stderr);
  assert.equal(await fs.readFile(outputFile, 'utf8'), 'status=scope-mismatch\n');
  assert.equal(api.writes.length, 1);

  await fs.writeFile(outputFile, '');
  await fs.writeFile(reportFile, JSON.stringify({ ...report, configPath: path.resolve(repoDir, '..', 'outside.json') }));
  const outsideReport = await runCli({ ...env, CONFIG: '' });
  assert.equal(outsideReport.status, 0, outsideReport.stderr);
  assert.equal(await fs.readFile(outputFile, 'utf8'), 'status=scope-mismatch\n');
  assert.equal(api.writes.length, 1);
});

test('CLI reports a failed API write through GITHUB_OUTPUT without exposing response text', async (t) => {
  const api = await startApi({ writeStatus: 503, writeBody: 'private upstream detail' });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-comment-failure-'));
  t.after(async () => { await api.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const reportFile = path.join(dir, 'report.json');
  const markdownFile = path.join(dir, 'report.md');
  const outputFile = path.join(dir, 'github-output');
  await fs.writeFile(reportFile, JSON.stringify({
    schemaVersion: '1.0', reportType: 'mechanical', analysisStatus: 'complete',
    targetPrefix: '', configPath: 'solid.config.json', diff: { headCommit: 'head-1' }, summary: { totalActive: 1, resolved: 0 },
  }));
  await fs.writeFile(markdownFile, 'summary');
  const result = await runCli({
    ...process.env, GITHUB_TOKEN: 'synthetic', GITHUB_REPOSITORY: 'owner/repo', PR_NUMBER: '7', PR_HEAD_SHA: 'head-1',
    GITHUB_API_URL: api.apiBase, GITHUB_OUTPUT: outputFile, JSON_FILE: reportFile, MARKDOWN_FILE: markdownFile,
    TARGET: '.', CONFIG: '',
  });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /private upstream detail/);
  assert.equal(await fs.readFile(outputFile, 'utf8'), 'status=server-error\n');
});

test('posting failure stays separate from a report that already exceeded its threshold', async (t) => {
  const api = await startApi({ writeStatus: 503, writeBody: 'private upstream detail' });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-comment-threshold-'));
  t.after(async () => { await api.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const reportFile = path.join(dir, 'report.json');
  const markdownFile = path.join(dir, 'report.md');
  const outputFile = path.join(dir, 'github-output');
  const report = {
    schemaVersion: '1.0', reportType: 'mechanical', analysisStatus: 'complete',
    targetPrefix: '', configPath: 'solid.config.json', diff: { headCommit: 'head-1' },
    shouldFail: true, exitCode: 1, summary: { totalActive: 1, resolved: 0 },
  };
  await fs.writeFile(reportFile, JSON.stringify(report));
  await fs.writeFile(markdownFile, 'summary');
  const result = await runCli({
    ...process.env, GITHUB_TOKEN: 'synthetic', GITHUB_REPOSITORY: 'owner/repo', PR_NUMBER: '7', PR_HEAD_SHA: 'head-1',
    GITHUB_API_URL: api.apiBase, GITHUB_OUTPUT: outputFile, JSON_FILE: reportFile, MARKDOWN_FILE: markdownFile,
    TARGET: '.', CONFIG: '',
  });
  assert.equal(result.status, 1);
  assert.equal(await fs.readFile(outputFile, 'utf8'), 'status=server-error\n');
  assert.deepEqual(JSON.parse(await fs.readFile(reportFile, 'utf8')), report);
  assert.equal(api.writes.length, 1);
});

test('clean and resolved-only runs update owned comments without creating duplicates', async t => {
  const api = await startApi();
  t.after(() => api.close());
  const post = (body, extra = {}) => postOrUpdatePrComment({
    token: 'token', repo: 'owner/repo', prNumber: 7, expectedHead: 'head-1',
    apiBase: api.apiBase, target: 'packages/a', totalActive: 0, body, ...extra,
  });
  assert.equal((await post('clean')).reason, 'clean-pr');
  assert.equal(api.writes.length, 0);
  assert.equal((await post('fixed', { totalResolved: 1 })).action, 'created');
  assert.equal((await post('another fix', { totalResolved: 1 })).action, 'updated');
  assert.equal((await post('clean again')).action, 'updated');
  assert.equal((await post('opt in', { target: 'packages/b', commentOnClean: true })).action, 'created');
  assert.deepEqual(api.writes.map(write => write.method), ['POST', 'PATCH', 'PATCH', 'POST']);
  assert.ok(api.writes[2].body.body.endsWith('clean again'));
  assert.ok(api.writes[3].body.body.startsWith(scopedCommentMarker('packages/b', '')));
});

test('default workflow scope survives adding and removing the root config', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-default-scope-'));
  const api = await startApi();
  t.after(async () => { await api.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const env = {
    ...process.env, GITHUB_TOKEN: 'synthetic', GITHUB_REPOSITORY: 'owner/repo', PR_NUMBER: '7',
    PR_HEAD_SHA: 'head-1', GITHUB_API_URL: api.apiBase, GITHUB_OUTPUT: path.join(dir, 'output'),
    JSON_FILE: path.join(dir, 'report.json'), MARKDOWN_FILE: path.join(dir, 'report.md'),
    GITHUB_WORKSPACE: dir, TARGET: '.', CONFIG: '', USE_ACTIONS_BOT: 'false',
  };
  await fs.writeFile(env.MARKDOWN_FILE, 'summary');
  for (const [configPath, action] of [[null, 'created'], [path.join(dir, 'solid.config.json'), 'updated'], [null, 'updated']]) {
    await fs.writeFile(env.JSON_FILE, JSON.stringify({
      schemaVersion: '1.0', reportType: 'mechanical', analysisStatus: 'complete',
      targetPrefix: '', configPath, diff: { headCommit: 'head-1' }, summary: { totalActive: 1 },
    }));
    const result = await runCli(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await fs.readFile(env.GITHUB_OUTPUT, 'utf8'), `status=${action}\n`);
    await fs.writeFile(env.GITHUB_OUTPUT, '');
  }
  assert.deepEqual(api.writes.map(write => write.method), ['POST', 'PATCH', 'PATCH']);
  for (const write of api.writes) assert.ok(write.body.body.startsWith(scopedCommentMarker('.', '')));
  await fs.writeFile(env.JSON_FILE, JSON.stringify({
    schemaVersion: '1.0', reportType: 'mechanical', analysisStatus: 'complete', targetPrefix: '',
    configPath: path.join(dir, 'solid.config.json'), diff: { headCommit: 'head-1' }, summary: { totalActive: 1 },
  }));
  const explicit = await runCli({ ...env, CONFIG: 'solid.config.json' });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(await fs.readFile(env.GITHUB_OUTPUT, 'utf8'), 'status=created\n');
  assert.ok(api.writes[3].body.body.startsWith(scopedCommentMarker('.', 'solid.config.json')));
});

test('pagination rejects foreign and credential-bearing links before forwarding authorization', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  for (const next of ['https://foreign.example/comments', 'https://user:pass@api.example/comments', 'not a URL']) {
    const requests = [];
    globalThis.fetch = async (url, options) => {
      requests.push({ url, authorization: options.headers.Authorization });
      return new Response('[]', { status: 200, headers: { link: `<${next}>; rel="next"` } });
    };
    await assert.rejects(listAllIssueComments('https://api.example', 'owner/repo', 7, 'synthetic'),
      error => error instanceof PostingError && error.reason === 'pagination-failed');
    assert.deepEqual(requests, [{
      url: 'https://api.example/repos/owner/repo/issues/7/comments?per_page=100',
      authorization: 'Bearer synthetic',
    }]);
  }
});

test('pagination follows same-origin links', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(url);
    const headers = requests.length === 1 ? { link: '<https://api.example/comments?page=2>; rel="next"' } : {};
    return new Response(JSON.stringify([{ id: requests.length }]), { status: 200, headers });
  };
  assert.deepEqual(await listAllIssueComments('https://api.example', 'owner/repo', 7, 'synthetic'), [{ id: 1 }, { id: 2 }]);
  assert.equal(requests[1], 'https://api.example/comments?page=2');
});
