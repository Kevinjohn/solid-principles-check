import assert from 'node:assert/strict';
import test from 'node:test';
import { listAllIssueComments, postOrUpdatePrComment, scopedCommentMarker } from '../scripts/post-pr-comment.mjs';

async function startApi({ head = 'head-1', comments = [], commentsForbidden = false, headForbidden = false, writesForbidden = false } = {}) {
  const writes = [];
  let mutableComments = comments.map((comment) => ({ ...comment }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if ((!options.method || options.method === 'GET') && url.pathname.endsWith('/comments') && url.searchParams.get('per_page') === '100') {
      return new Response(commentsForbidden ? 'forbidden' : JSON.stringify(mutableComments), { status: commentsForbidden ? 403 : 200, headers: { link: '' } });
    }
    if ((!options.method || options.method === 'GET') && url.pathname === '/user') {
      return new Response(JSON.stringify({ login: 'release-user' }), { status: 200 });
    }
    if ((!options.method || options.method === 'GET') && url.pathname.endsWith('/pulls/7')) {
      return new Response(headForbidden ? 'forbidden' : JSON.stringify({ head: { sha: head } }), { status: headForbidden ? 403 : 200 });
    }
    if (options.method === 'POST' || options.method === 'PATCH') {
      const body = JSON.parse(options.body);
      writes.push({ method: options.method, url: url.pathname, body });
      if (writesForbidden) return new Response('forbidden', { status: 403 });
      if (options.method === 'POST') mutableComments.push({ id: 8, body: body.body, user: { login: 'release-user', type: 'User' } });
      return new Response(JSON.stringify({ id: 8 }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  return { apiBase: 'https://test.github.local', writes, get comments() { return mutableComments; }, close: () => { globalThis.fetch = originalFetch; } };
}

test('sticky markers are separated by target and configuration', () => {
  assert.notEqual(scopedCommentMarker('packages/a', 'config-a.json'), scopedCommentMarker('packages/b', 'config-a.json'));
  assert.notEqual(scopedCommentMarker('packages/a', 'config-a.json'), scopedCommentMarker('packages/a', 'config-b.json'));
});

test('comment creation checks the expected head and posts a scoped marker', async (t) => {
  const api = await startApi();
  t.after(api.close);
  const outcome = await postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: '<!-- solid-principles-check -->\nsummary', expectedHead: 'head-1', target: 'packages/a', config: 'policy.json', apiBase: api.apiBase });
  assert.equal(outcome.action, 'created');
  assert.equal(api.writes.length, 1);
  assert.ok(api.writes[0].body.body.startsWith(scopedCommentMarker('packages/a', 'policy.json')));
});

test('a stale evaluated head is rejected without a write', async (t) => {
  const api = await startApi({ head: 'head-2' });
  t.after(api.close);
  const outcome = await postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: api.apiBase });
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
  t.after(api.close);
  const created = await postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'first', expectedHead: 'head-1', target: 'packages/a', config: 'policy.json', apiBase: api.apiBase });
  assert.equal(created.action, 'created');
  const updated = await postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'second', expectedHead: 'head-1', target: 'packages/a', config: 'policy.json', apiBase: api.apiBase });
  assert.equal(updated.action, 'updated');
  assert.equal(api.writes.length, 2);
  assert.match(api.writes[1].url, /issues\/comments\/8$/);
  assert.equal(api.writes[1].body.body, `${targetMarker}\nsecond`);
});


test('comment listing fails explicitly when pagination exceeds its cap', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response('[]', { status: 200, headers: { link: '<https://test.github.local/comments?page=next>; rel="next"' } });
  };
  await assert.rejects(listAllIssueComments('https://test.github.local', 'owner/repo', 7, 'token'), /pagination exceeded 50 pages/);
  assert.equal(requests, 50);
});


test('403 from comment listing is not classified as a read-only posting outcome', async (t) => {
  const api = await startApi({ commentsForbidden: true });
  t.after(api.close);
  await assert.rejects(postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: api.apiBase }), /GitHub API 403/);
  assert.equal(api.writes.length, 0);
});

test('403 from PR head lookup is not classified as a read-only posting outcome', async (t) => {
  const api = await startApi({ headForbidden: true });
  t.after(api.close);
  await assert.rejects(postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: api.apiBase }), /GitHub API 403/);
  assert.equal(api.writes.length, 0);
});

test('403 from a comment write is reported as read-only', async (t) => {
  const api = await startApi({ writesForbidden: true });
  t.after(api.close);
  const outcome = await postOrUpdatePrComment({ token: 'token', repo: 'owner/repo', prNumber: 7, body: 'summary', expectedHead: 'head-1', apiBase: api.apiBase });
  assert.equal(outcome.action, 'skipped-readonly');
  assert.equal(outcome.status, 403);
  assert.equal(api.writes.length, 1);
});
