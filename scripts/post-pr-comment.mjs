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

async function listAllIssueComments(apiBase, repo, prNumber, token) {
  const all = [];
  let nextUrl = `${apiBase}/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
  let pages = 0;

  while (nextUrl && pages < 50) {
    const { data, link } = await githubRequest(nextUrl, token);
    if (Array.isArray(data)) {
      all.push(...data);
    }
    nextUrl = parseNextLink(link);
    pages += 1;
  }

  return all;
}

function isOwnedStickyComment(comment, expectedLogin = null) {
  if (!comment || typeof comment.body !== 'string') return false;
  if (!comment.body.trimStart().startsWith(STICKY_COMMENT_MARKER)) return false;

  const user = comment.user;
  if (!user) return false;
  if (expectedLogin && user.login === expectedLogin) return true;
  if (user.type === 'Bot') return true;
  if (typeof user.login === 'string' && user.login.endsWith('[bot]')) return true;
  return false;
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
}) {
  if (!token || !repo || !prNumber) {
    return { action: 'skipped', reason: 'missing-credentials' };
  }

  const safeBody = clampCommentBody(body);

  let existing;
  try {
    existing = await listAllIssueComments(apiBase, repo, prNumber, token);
  } catch (error) {
    if (error.status === 403) {
      return { action: 'skipped-readonly', status: 403, message: error.message };
    }
    throw error;
  }

  let sticky = existing.find((c) => isOwnedStickyComment(c, expectedLogin));
  if (!sticky && !expectedLogin && existing.some((c) => typeof c?.body === 'string' && c.body.trimStart().startsWith(STICKY_COMMENT_MARKER))) {
    const detectedLogin = await resolveAuthenticatedLogin(apiBase, token);
    if (detectedLogin) {
      sticky = existing.find((c) => isOwnedStickyComment(c, detectedLogin));
    }
  }

  if (!sticky && totalActive === 0 && totalResolved === 0 && !commentOnClean) {
    return { action: 'skipped', reason: 'clean-pr' };
  }

  try {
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
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com';

  if (!token || !repo || !prNumber || !markdownFile) {
    process.stdout.write('Skipping PR comment: missing GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, or MARKDOWN_FILE.\n');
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
