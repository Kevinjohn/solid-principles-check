import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { postOrUpdatePrComment, scopedCommentMarker } from '../scripts/post-pr-comment.mjs';
import { mergeConfig } from '../src/core/config.mjs';
import { globToRegExp } from '../src/core/glob.mjs';
import { formatReport, STICKY_COMMENT_MARKER } from '../src/index.mjs';
import { encodeArtifactUri } from '../src/reporters/sarif.mjs';
import { findCircularSCCs } from '../src/rules/dip.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = path.join(REPO_ROOT, 'bin/solid-principles-check.mjs');

test('globToRegExp supports wildcards inside {a,b} braces without throwing', () => {
  const re1 = globToRegExp('src/{*.test.ts,*.spec.ts}');
  assert.equal(re1.test('src/foo.test.ts'), true);
  assert.equal(re1.test('src/bar.spec.ts'), true);
  assert.equal(re1.test('src/baz.ts'), false);

  const re2 = globToRegExp('{src/**,lib/**}');
  assert.equal(re2.test('src/a/b.ts'), true);
  assert.equal(re2.test('lib/x.js'), true);
  assert.equal(re2.test('test/x.js'), false);
});

test('mergeConfig rejects malformed disallow strings, unknown rules, unknown thresholds, and supports rules off', () => {
  assert.throws(
    () => mergeConfig({ layers: [{ name: 'domain', include: ['src/**'], disallow: 'infra' }] }),
    /must be an array/,
  );
  assert.throws(
    () => mergeConfig({ layers: [{ name: 'domain', include: ['src/**'], disallow: ['nonexistent'] }] }),
    /unknown layer/,
  );
  assert.throws(
    () => mergeConfig({ thresholds: { functionMaxLines: '500' } }),
    /non-negative finite number/,
  );
  assert.throws(
    () => mergeConfig({ rules: { 'SOLID-Z99': 'off' } }),
    /unknown rule ID/,
  );
  const valid = mergeConfig({ rules: { 'SOLID-S04': 'off' } });
  assert.equal(valid.rules['SOLID-S04'], 'off');
});

test('Iterative Tarjan SCC handles 15,000-node chain without stack overflow', () => {
  const adj = new Map();
  const n = 15000;
  for (let i = 0; i < n; i += 1) {
    adj.set(`m${i}.ts`, i + 1 < n ? new Set([`m${i + 1}.ts`]) : new Set());
  }
  const cycles = findCircularSCCs(adj);
  assert.deepEqual(cycles, []);
});

test('Reporters: SARIF encodes [id].tsx URIs, Markdown escapes HTML/XSS, and suppression-only reports list departures', () => {
  assert.equal(encodeArtifactUri('app/users/[id]/my page.tsx'), 'app/users/%5Bid%5D/my%20page.tsx');

  const suppressionOnly = {
    mode: 'all',
    analyzedFiles: 1,
    discoveredFiles: 1,
    changedFiles: ['app/users/[id]/page.tsx'],
    failOn: 'none',
    summary: { totalActive: 0, laws: 0, rules: 0, signals: 0, suppressed: 1, byPrinciple: { S: 0, O: 0, L: 0, I: 0, D: 0 } },
    findings: [],
    suppressed: [
      {
        id: 'SOLID-L01::app/users/[id]/page.tsx::Foo.bar::',
        ruleId: 'SOLID-L01',
        principle: 'L',
        tier: 'law',
        file: 'app/users/[id]/page.tsx',
        line: 5,
        endLine: 7,
        departure: { reason: '</details><img src=x onerror=alert(1)>' },
      },
    ],
  };

  const md = formatReport('markdown', suppressionOnly);
  assert.ok(md.includes('Documented Departures (1)'), 'Suppression-only markdown must still render departures');
  assert.ok(!md.includes('<img '), 'HTML tags in departure reasons must be escaped');
  assert.ok(md.includes('&lt;img '), 'Escaped HTML entities expected');

  const term = formatReport('terminal', suppressionOnly);
  assert.ok(term.includes('Suppressed by departures (1)'), 'Suppression-only terminal report must still list departures');

  assert.throws(() => formatReport('toString', suppressionOnly), /Unsupported report format/);
});

test('CLI rejects --all + --diff, extra positionals, invalid --format toString, and init works', async () => {
  const runExpectFail = (args) => {
    try {
      execFileSync(process.execPath, [CLI_BIN, ...args], { encoding: 'utf8', stdio: 'pipe' });
      assert.fail(`Expected CLI to fail for args: ${args.join(' ')}`);
    } catch (error) {
      return { status: error.status, stderr: String(error.stderr) };
    }
  };

  const conflict = runExpectFail(['check', '--all', '--diff', 'HEAD']);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /Cannot combine --all with --diff/);

  const protoFormat = runExpectFail(['check', '--all', '--format', 'toString']);
  assert.equal(protoFormat.status, 2);
  assert.match(protoFormat.stderr, /Unsupported report format/);

  const extraPos = runExpectFail(['check', 'extra']);
  assert.equal(extraPos.status, 2);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-init-'));
  try {
    execFileSync(process.execPath, [CLI_BIN, 'init', '--target', tmp], { encoding: 'utf8' });
    const raw = JSON.parse(await fs.readFile(path.join(tmp, 'solid.config.json'), 'utf8'));
    assert.equal(raw.failOn, 'none');

    // Second init without --force must fail with exit 2
    const second = runExpectFail(['init', '--target', tmp]);
    assert.equal(second.status, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('postOrUpdatePrComment handles fork 403, pagination, human quote spoofing, and >65KB truncation', async () => {
  const calls = [];
  let mode = 'paginated';

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      calls.push({ method: req.method, url: req.url, body: bodyStr });

      if (req.method === 'GET' && req.url.startsWith('/repos/o/r/pulls/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ head: { sha: 'current-head' } }));
        return;
      }

      if (mode === 'fork-403' && req.method === 'POST') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Resource not accessible by integration' }));
        return;
      }

      if (req.method === 'GET' && req.url.includes('/comments')) {
        if (mode === 'paginated' && !req.url.includes('page=2')) {
          const base = `http://127.0.0.1:${server.address().port}`;
          res.writeHead(200, {
            'Content-Type': 'application/json',
            Link: `<${base}/repos/o/r/issues/1/comments?per_page=100&page=2>; rel="next"`,
          });
          // Page 1 contains a HUMAN quoting the marker -> MUST be ignored!
          res.end(
            JSON.stringify([
              { id: 10, user: { login: 'alice', type: 'User' }, body: `${scopedCommentMarker(".", "")}\nquoted by human` },
            ]),
          );
          return;
        }
        if (mode === 'paginated' && req.url.includes('page=2')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              { id: 99, user: { login: 'github-actions[bot]', type: 'Bot' }, body: `${scopedCommentMarker(".", "")}\nold bot comment` },
            ]),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }

      if (req.method === 'PATCH' || req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: req.method === 'PATCH' ? 99 : 123 }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Pagination + ignore human comment on page 1 + PATCH bot comment #99 on page 2 + clamp huge body
    mode = 'paginated';
    const hugeBody = `${STICKY_COMMENT_MARKER}\n${'x'.repeat(70000)}`;
    const updated = await postOrUpdatePrComment({
      token: 'tok',
      repo: 'o/r',
      expectedHead: 'current-head',
      expectedLogin: 'github-actions[bot]',
      prNumber: '1',
      body: hugeBody,
      totalActive: 1,
      apiBase,
    });
    assert.equal(updated.action, 'updated');
    assert.equal(updated.commentId, 99);
    const patchCall = calls.find((c) => c.method === 'PATCH');
    assert.ok(patchCall);
    const sent = JSON.parse(patchCall.body);
    assert.ok(sent.body.length <= 65000, 'Comment body must be clamped <= 65000 chars');

    // 2. Fork PR HTTP 403 returns skipped-readonly without throwing!
    mode = 'fork-403';
    const forkOutcome = await postOrUpdatePrComment({
      token: 'tok',
      repo: 'o/r',
      expectedHead: 'current-head',
      expectedLogin: 'github-actions[bot]',
      prNumber: '2',
      body: `${STICKY_COMMENT_MARKER}\nhello`,
      totalActive: 1,
      apiBase,
    });
    assert.equal(forkOutcome.action, 'skipped-readonly');
    assert.equal(forkOutcome.status, 403);

    // 3. Clean PR with no existing sticky comment is skipped
    mode = 'empty';
    const cleanOutcome = await postOrUpdatePrComment({
      token: 'tok',
      repo: 'o/r',
      expectedHead: 'current-head',
      expectedLogin: 'github-actions[bot]',
      prNumber: '3',
      body: `${STICKY_COMMENT_MARKER}\nclean`,
      totalActive: 0,
      commentOnClean: false,
      apiBase,
    });
    assert.equal(cleanOutcome.action, 'skipped');
    assert.equal(cleanOutcome.reason, 'clean-pr');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
