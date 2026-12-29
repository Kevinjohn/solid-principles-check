#!/usr/bin/env node
/**
 * Posts or updates a scoped sticky PR comment after confirming its report and head.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STICKY_COMMENT_MARKER } from '../src/reporters/markdown.mjs';

const MAX_GITHUB_COMMENT_CHARS = 65000;
const MAX_COMMENT_PAGES = 50;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;

export class PostingError extends Error {
  constructor(reason, message, { status = null } = {}) {
    super(message);
    this.name = 'PostingError';
    this.reason = reason;
    this.status = status;
  }
}

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/i.exec(part.trim());
    if (match) return match[1];
  }
  return null;
}

function responseFailureReason(response, responseBody = '', method = 'GET') {
  const status = response.status;
  const remaining = response.headers.get('x-ratelimit-remaining');
  const retryAfter = response.headers.get('retry-after');
  const rateLimited = status === 429 || (status === 403 && (remaining === '0' || retryAfter || /rate limit/i.test(responseBody)));
  if (rateLimited) return 'rate-limited';
  if (status === 403 && ['POST', 'PATCH'].includes(method) && /resource not accessible by integration|write access .* not granted|write permission.*denied|permission to .*write.*denied/i.test(responseBody)) {
    return 'permission-denied';
  }
  if (status >= 500) return 'server-error';
  if (status === 403) return 'http-403';
  if (status === 429 || retryAfter) return 'rate-limited';
  return `http-${status}`;
}

async function githubRequest(url, token, options = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('GitHub request deadline exceeded'));
  }, timeoutMs);
  try {
    const request = fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'solid-principles-check',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    const response = await Promise.race([
      request,
      new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })),
    ]);

    if (!response.ok) {
      const body = await response.text();
      const reason = responseFailureReason(response, body, options.method ?? 'GET');
      throw new PostingError(reason, `GitHub API request failed with HTTP ${response.status}.`, { status: response.status });
    }

    return { data: await response.json(), link: response.headers.get('link') };
  } catch (error) {
    if (error instanceof PostingError) throw error;
    if (timedOut || controller.signal.aborted) {
      throw new PostingError('request-timeout', `GitHub API request exceeded ${timeoutMs} ms.`);
    }
    throw new PostingError('network-error', 'GitHub API request could not be completed.');
  } finally {
    clearTimeout(timer);
  }
}

export async function listAllIssueComments(apiBase, repo, prNumber, token, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
  const all = [];
  let nextUrl = `${apiBase}/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
  let pages = 0;

  while (nextUrl && pages < MAX_COMMENT_PAGES) {
    const { data, link } = await githubRequest(nextUrl, token, {}, timeoutMs);
    if (Array.isArray(data)) all.push(...data);
    nextUrl = parseNextLink(link);
    if (nextUrl) {
      let next;
      try {
        next = new URL(nextUrl);
      } catch {
        throw new PostingError('pagination-failed', 'GitHub comment pagination returned an invalid URL.');
      }
      if (next.origin !== new URL(apiBase).origin || next.username || next.password) {
        throw new PostingError('pagination-failed', 'GitHub comment pagination returned an untrusted URL.');
      }
      nextUrl = next.href;
    }
    pages += 1;
  }

  if (nextUrl) throw new PostingError('pagination-failed', `GitHub comment pagination exceeded ${MAX_COMMENT_PAGES} pages.`);
  return all;
}

function normalizeTarget(target) {
  const value = String(target || '.').replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (value === '.' || value === '') return '';
  if (value.startsWith('/') || value.split('/').some((part) => part === '..')) return null;
  return value;
}

function normalizeConfig(config) {
  const value = String(config ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
  if (value.startsWith('/') || value.split('/').some((part) => part === '..')) return null;
  return value;
}

function configScopeFromWorkspace(inputConfig, reportConfig, workspaceRoot) {
  const root = path.resolve(workspaceRoot);
  const relativePath = (value) => {
    if (value === null || value === undefined || value === '') return '';
    if (typeof value !== 'string') return null;
    const resolved = path.resolve(root, value);
    const relative = path.relative(root, resolved);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
    return relative.split(path.sep).join('/');
  };

  const requested = relativePath(inputConfig);
  const reported = relativePath(reportConfig);
  if (requested === null || reported === null) return null;
  if (requested && requested !== reported) return null;
  // The workflow's requested scope stays stable when the default file appears or disappears.
  return requested;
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

async function readPullRequestHead(apiBase, repo, prNumber, token, timeoutMs) {
  const { data } = await githubRequest(`${apiBase}/repos/${repo}/pulls/${prNumber}`, token, {}, timeoutMs);
  return data?.head?.sha ?? null;
}

function clampCommentBody(body) {
  if (body.length <= MAX_GITHUB_COMMENT_CHARS) return body;
  const notice = '\n\n---\n_Comment truncated to fit GitHub API limits._\n';
  return `${body.slice(0, MAX_GITHUB_COMMENT_CHARS - notice.length)}${notice}`;
}

async function resolveAuthenticatedLogin(apiBase, token, timeoutMs) {
  try {
    const { data } = await githubRequest(`${apiBase}/user`, token, {}, timeoutMs);
    return typeof data?.login === 'string' ? data.login : null;
  } catch (error) {
    if (error.status === 401 || error.status === 403) return null;
    throw error;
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
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
}) {
  if (!token || !repo || !prNumber) return { action: 'skipped', reason: 'missing-credentials' };
  if (!expectedHead) return { action: 'skipped', reason: 'missing-expected-head' };
  const normalizedTarget = normalizeTarget(target);
  const normalizedConfig = normalizeConfig(config);
  if (normalizedTarget === null || normalizedConfig === null) return { action: 'skipped', reason: 'scope-mismatch' };

  const marker = scopedCommentMarker(normalizedTarget, normalizedConfig);
  const scopedBody = body.trimStart().startsWith(STICKY_COMMENT_MARKER)
    ? `${marker}${body.trimStart().slice(STICKY_COMMENT_MARKER.length)}`
    : `${marker}\n${body}`;
  const safeBody = clampCommentBody(scopedBody);

  const existing = await listAllIssueComments(apiBase, repo, prNumber, token, { timeoutMs });
  const authenticatedLogin = expectedLogin ?? await resolveAuthenticatedLogin(apiBase, token, timeoutMs);
  if (!authenticatedLogin) return { action: 'skipped', reason: 'missing-authenticated-actor' };
  const sticky = existing.find((comment) => isOwnedStickyComment(comment, authenticatedLogin, marker));

  if (!sticky && totalActive === 0 && totalResolved === 0 && !commentOnClean) {
    return { action: 'skipped', reason: 'clean-pr' };
  }

  const currentHead = await readPullRequestHead(apiBase, repo, prNumber, token, timeoutMs);
  if (currentHead !== expectedHead) return { action: 'skipped', reason: 'stale-head', expectedHead, currentHead };
  try {
    if (sticky) {
      const patchUrl = `${apiBase}/repos/${repo}/issues/comments/${sticky.id}`;
      await githubRequest(patchUrl, token, {
        method: 'PATCH',
        body: JSON.stringify({ body: safeBody }),
      }, timeoutMs);
      return { action: 'updated', commentId: sticky.id };
    }

    const postUrl = `${apiBase}/repos/${repo}/issues/${prNumber}/comments`;
    const { data: created } = await githubRequest(postUrl, token, {
      method: 'POST',
      body: JSON.stringify({ body: safeBody }),
    }, timeoutMs);
    return { action: 'created', commentId: created.id };
  } catch (error) {
    if (error.reason === 'permission-denied') return { action: 'skipped-readonly', reason: error.reason, status: error.status };
    throw error;
  }
}

function expectedTargetPrefix(target) {
  const normalized = normalizeTarget(target);
  return normalized === null || normalized === '' ? normalized : `${normalized}/`;
}

function validateCliReport(report, { expectedHead, target, configScope }) {
  if (!report || report.reportType !== 'mechanical' || report.schemaVersion !== '1.0') return 'unsupported-report';
  if (report.analysisStatus !== 'complete') return report.analysisStatus === 'unsupported' ? 'unsupported-analysis' : 'incomplete-analysis';
  if (report.diff?.headCommit !== expectedHead) return 'scope-mismatch';
  const wantedTarget = expectedTargetPrefix(target);
  const reportTarget = String(report.targetPrefix ?? '');
  if (wantedTarget === null || reportTarget !== wantedTarget) return 'scope-mismatch';
  if (configScope === null) return 'scope-mismatch';
  return null;
}

async function writePostingStatus(status) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  await fs.appendFile(outputPath, `status=${status}\n`, 'utf8');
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

  let status = 'failure';
  try {
    if (!token || !repo || !prNumber || !markdownFile || !jsonFile || !expectedHead) {
      status = 'missing-input';
      process.stdout.write('Skipping PR comment: missing credentials, PR number, expected head, or report.\n');
      return;
    }

    const report = JSON.parse(await fs.readFile(jsonFile, 'utf8'));
    const configScope = configScopeFromWorkspace(config, report.configPath, process.env.GITHUB_WORKSPACE || process.cwd());
    const validationFailure = validateCliReport(report, { expectedHead, target, configScope });
    if (validationFailure) {
      status = validationFailure;
      process.stdout.write(`Skipping PR comment (${status}).\n`);
      return;
    }

    const body = await fs.readFile(markdownFile, 'utf8');
    const outcome = await postOrUpdatePrComment({
      token,
      repo,
      prNumber,
      body,
      totalActive: report?.summary?.totalActive ?? 1,
      totalResolved: report?.summary?.resolved ?? 0,
      commentOnClean,
      // The workflow installation token has a fixed actor and no user endpoint.
      expectedLogin: process.env.USE_ACTIONS_BOT === 'true' ? 'github-actions[bot]' : null,
      apiBase,
      expectedHead,
      target,
      config: configScope,
    });

    status = outcome.reason ?? outcome.action;
    if (outcome.action === 'skipped-readonly') {
      process.stdout.write('::warning::Could not post the PR comment because GitHub denied comment-write permission. Review the job summary or SARIF artifact instead.\n');
      return;
    }
    if (outcome.action === 'skipped') {
      process.stdout.write(`Skipping PR comment (${outcome.reason}).\n`);
      return;
    }
    process.stdout.write(`${outcome.action === 'updated' ? 'Updated' : 'Created'} sticky PR comment #${outcome.commentId}.\n`);
  } catch (error) {
    status = error instanceof PostingError ? error.reason : 'failure';
    process.stderr.write(`post-pr-comment error: ${error.message}\n`);
    process.exitCode = 1;
  } finally {
    await writePostingStatus(status);
  }
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) runCli();
