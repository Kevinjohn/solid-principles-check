#!/usr/bin/env node
/**
 * Posts or updates a single sticky PR comment using the GitHub REST API
 * with zero external dependencies.
 *
 * Hardened for:
 * - Public fork PRs (HTTP 403 read-only token warns and exits 0 without failing CI)
 * - Full pagination via Link: rel="next"
 * - Bot-author verification + start-of-body marker check (prevents human quote hijacking)
 * - 65,000-character body truncation safety net
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STICKY_COMMENT_MARKER } from '../src/reporters/markdown.mjs';

const MAX_GITHUB_COMMENT_CHARS = 65000;
const MAX_COMMENT_PAGES = 50;

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/i.exec(part.trim());
    if (match) return match[1];
  }
  return null;
}

async function githubRequest(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'solid-principles-check',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });

  if (!response.ok) {
    const body = await response.text();
    const error = new Error(`GitHub API ${response.status} ${url}: ${body}`);
    error.status = response.status;
    throw error;
  }

  return {
    data: await response.json(),
    link: response.headers.get('link'),
  };
}

export async function listAllIssueComments(apiBase, repo, prNumber, token) {
  const all = [];
  let nextUrl = `${apiBase}/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
  let pages = 0;

  while (nextUrl && pages < MAX_COMMENT_PAGES) {
    const { data, link } = await githubRequest(nextUrl, token);
    if (Array.isArray(data)) {
      all.push(...data);
    }
    nextUrl = parseNextLink(link);
    pages += 1;
  }

  if (nextUrl) throw new Error(`GitHub comment pagination exceeded ${MAX_COMMENT_PAGES} pages.`);
  return all;
}

function scopedCommentMarker(target, config) {
  const scope = `target=${encodeURIComponent(target || '.')} config=${encodeURIComponent(config || 'default')}`;
  return `${STICKY_COMMENT_MARKER.slice(0, -3)} ${scope} -->`;
}

function isOwnedStickyComment(comment, expectedLogin, marker) {
  return Boolean(
    comment &&
    typeof comment.body === 'string' &&
    comment.body.split(/\r?\n/, 1)[0] === marker &&
    typeof comment.user?.login === 'string' &&
    comment.user.login === expectedLogin,
  );
}

async function readPullRequestHead(apiBase, repo, prNumber, token) {
  const { data } = await githubRequest(`${apiBase}/repos/${repo}/pulls/${prNumber}`, token);
  return data?.head?.sha ?? null;
}

function clampCommentBody(body) {
  if (body.length <= MAX_GITHUB_COMMENT_CHARS) return body;
  const notice = '\n\n---\n_Comment truncated to fit GitHub API limits._\n';
  return `${body.slice(0, MAX_GITHUB_COMMENT_CHARS - notice.length)}${notice}`;
}

async function resolveAuthenticatedLogin(apiBase, token) {
  try {
    const { data } = await githubRequest(`${apiBase}/user`, token);
    return typeof data?.login === 'string' ? data.login : null;
  } catch {
    // Installation tokens (GITHUB_TOKEN) do not have /user access; bot matching handles them.
    return null;
  }
}

export { scopedCommentMarker, isOwnedStickyComment };

export async function postOrUpdatePrComment({
  token,
  repo,
  prNumber,
  body,
  totalActive = 1,
  totalResolved = 0,
  commentOnClean = false,
  apiBase = 'https://api.github.com',
  expectedLogin = null,
  expectedHead = null,
  target = '.',
  config = '',
}) {
  if (!token || !repo || !prNumber) {
    return { action: 'skipped', reason: 'missing-credentials' };
  }

  if (!expectedHead) return { action: 'skipped', reason: 'missing-expected-head' };
  const marker = scopedCommentMarker(target, config);
  const scopedBody = body.trimStart().startsWith(STICKY_COMMENT_MARKER)
    ? `${marker}${body.trimStart().slice(STICKY_COMMENT_MARKER.length)}`
    : `${marker}\n${body}`;
  const safeBody = clampCommentBody(scopedBody);

  let existing;
  try {
    existing = await listAllIssueComments(apiBase, repo, prNumber, token);
  } catch (error) {
    if (error.status === 403) {
      return { action: 'skipped-readonly', status: 403, message: error.message };
    }
    throw error;
  }

  const authenticatedLogin = expectedLogin ?? await resolveAuthenticatedLogin(apiBase, token) ?? 'github-actions[bot]';
  const sticky = existing.find((c) => isOwnedStickyComment(c, authenticatedLogin, marker));

  if (!sticky && totalActive === 0 && totalResolved === 0 && !commentOnClean) {
    return { action: 'skipped', reason: 'clean-pr' };
  }

  try {
    const currentHead = await readPullRequestHead(apiBase, repo, prNumber, token);
    if (currentHead !== expectedHead) return { action: 'skipped', reason: 'stale-head', expectedHead, currentHead };
    if (sticky) {
      const patchUrl = `${apiBase}/repos/${repo}/issues/comments/${sticky.id}`;
      await githubRequest(patchUrl, token, {
        method: 'PATCH',
        body: JSON.stringify({ body: safeBody }),
      });
      return { action: 'updated', commentId: sticky.id };
    }

    const postUrl = `${apiBase}/repos/${repo}/issues/${prNumber}/comments`;
    const { data: created } = await githubRequest(postUrl, token, {
      method: 'POST',
      body: JSON.stringify({ body: safeBody }),
    });
    return { action: 'created', commentId: created.id };
  } catch (error) {
    if (error.status === 403) {
      return { action: 'skipped-readonly', status: 403, message: error.message };
    }
    throw error;
  }
}

async function runCli() {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = process.env.PR_NUMBER;
  const markdownFile = process.env.MARKDOWN_FILE;
  const jsonFile = process.env.JSON_FILE;
  const commentOnClean = process.env.COMMENT_ON_CLEAN === 'true';
  const target = process.env.TARGET || '.';
  const config = process.env.CONFIG || '';
  const expectedHead = process.env.PR_HEAD_SHA || '';
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com';

  if (!token || !repo || !prNumber || !markdownFile || !expectedHead) {
    process.stdout.write('Skipping PR comment: missing credentials, PR number, expected head, or Markdown report.\n');
    return;
  }

  const body = await fs.readFile(markdownFile, 'utf8');
  let totalActive = 1;
  let totalResolved = 0;
  if (jsonFile) {
    const report = JSON.parse(await fs.readFile(jsonFile, 'utf8'));
    totalActive = report?.summary?.totalActive ?? 1;
    totalResolved = report?.summary?.resolved ?? 0;
  }

  const outcome = await postOrUpdatePrComment({
    token,
    repo,
    prNumber,
    body,
    totalActive,
    totalResolved,
    commentOnClean,
    apiBase,
    expectedHead,
    target,
    config,
  });

  if (outcome.action === 'skipped-readonly') {
    process.stdout.write(
      '::warning::Could not post PR comment (HTTP 403 — expected for fork PRs with read-only GITHUB_TOKEN). Review the job summary or SARIF artifact instead.\n',
    );
    return;
  }

  if (outcome.action === 'skipped') {
    process.stdout.write(`Skipping PR comment (${outcome.reason}).\n`);
    return;
  }

  process.stdout.write(`${outcome.action === 'updated' ? 'Updated' : 'Created'} sticky PR comment #${outcome.commentId}.\n`);
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  runCli().catch((error) => {
    process.stderr.write(`post-pr-comment error: ${error.message}\n`);
    process.exitCode = 1;
  });
}
