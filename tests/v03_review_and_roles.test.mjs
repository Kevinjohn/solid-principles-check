import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkSolid,
  explainRule,
  formatReport,
  RULE_CATALOG,
} from '../src/index.mjs';
import { postOrUpdatePrComment } from '../scripts/post-pr-comment.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin/solid-principles-check.mjs');

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('v0.3: data-driven ISP caller-role clustering suggests concrete Role 1 vs Role 2 splits', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-isp-roles-'));
  try {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'src/ports.ts'),
      `export interface AccountPort {
  findById(id: string): Promise<string | null>;
  listUsers(): Promise<string[]>;
  countUsers(): Promise<number>;
  getProfile(id: string): Promise<string>;
  getPreferences(id: string): Promise<string>;
  suspendUser(id: string): Promise<void>;
  deleteUser(id: string): Promise<void>;
  rotateApiKey(id: string): Promise<string>;
  impersonate(id: string): Promise<void>;
  exportAuditCsv(): Promise<string>;
}
`,
    );

    await fs.writeFile(
      path.join(dir, 'src/readerA.ts'),
      `import type { AccountPort } from './ports.js';
export async function loadDashboard(port: AccountPort, id: string) {
  const user = await port.findById(id);
  const all = await port.listUsers();
  return { user, total: all.length, count: await port.countUsers() };
}
`,
    );

    await fs.writeFile(
      path.join(dir, 'src/readerB.ts'),
      `import type { AccountPort } from './ports.js';
export async function loadProfile(port: AccountPort, id: string) {
  return [await port.findById(id), await port.getProfile(id)];
}
`,
    );

    await fs.writeFile(
      path.join(dir, 'src/adminA.ts'),
      `import type { AccountPort } from './ports.js';
export async function lockAccount(port: AccountPort, id: string) {
  await port.suspendUser(id);
  await port.rotateApiKey(id);
}
`,
    );

    await fs.writeFile(
      path.join(dir, 'src/adminB.ts'),
      `import type { AccountPort } from './ports.js';
export async function purgeAccount(port: AccountPort, id: string) {
  await port.suspendUser(id);
  await port.deleteUser(id);
  return port.exportAuditCsv();
}
`,
    );

    const result = await checkSolid({ repoRoot: dir, scanAll: true });
    const i03 = result.findings.find((f) => f.ruleId === 'SOLID-I03' && f.symbol === 'AccountPort');
    assert.ok(i03, 'Expected SOLID-I03 finding for AccountPort');
    assert.ok(Array.isArray(i03.metrics?.callerRoles), 'Expected metrics.callerRoles');
    assert.equal(i03.metrics.callerRoles.length, 2, 'Expected 2 disjoint caller roles');
    assert.match(i03.minimalRefactor, /Role 1 \(\d+ callers?\): \[/);
    assert.match(i03.minimalRefactor, /Role 2 \(\d+ callers?\): \[/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v0.3: diff mode celebrates resolved SOLID debt in JSON, Terminal, Markdown, and PR comments', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-resolved-'));
  try {
    runGit(dir, ['init', '-b', 'main']);
    runGit(dir, ['config', 'user.email', 'test@example.com']);
    runGit(dir, ['config', 'user.name', 'Test User']);

    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    // Base commit has BOTH a runtime cycle (SOLID-D01) and a throwing override (SOLID-L01)
    await fs.writeFile(path.join(dir, 'src/a.ts'), `import { b } from './b.js';\nexport const a = () => b();\n`);
    await fs.writeFile(path.join(dir, 'src/b.ts'), `import { a } from './a.js';\nexport const b = () => a();\n`);
    await fs.writeFile(
      path.join(dir, 'src/store.ts'),
      `export interface Store { read(id: string): string; write(id: string, v: string): void; }
export class ReadOnlyStore implements Store {
  read(id: string) { return id; }
  write() { throw new Error('Not implemented'); }
}
`,
    );
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-m', 'base with debt']);

    // PR commit breaks the cycle and fixes ReadOnlyStore by segregating the interface
    await fs.writeFile(path.join(dir, 'src/a.ts'), `import { b } from './b.js';\nexport const a = () => b();\n`);
    await fs.writeFile(path.join(dir, 'src/b.ts'), `export const b = () => 'clean';\n`);
    await fs.writeFile(
      path.join(dir, 'src/store.ts'),
      `export interface ReadableStore { read(id: string): string; }
export class ReadOnlyStore implements ReadableStore {
  read(id: string) { return id; }
}
`,
    );
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-m', 'resolve cycle and refused bequest']);

    const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
    assert.equal(result.summary.totalActive, 0, 'Clean refactor PR should have 0 active findings');
    assert.ok(result.summary.resolved >= 2, `Expected >=2 resolved findings, got ${result.summary.resolved}`);
    const resolvedIds = new Set(result.resolved.map((r) => r.ruleId));
    assert.ok(resolvedIds.has('SOLID-D01'), 'Expected resolved SOLID-D01');
    assert.ok(resolvedIds.has('SOLID-L01'), 'Expected resolved SOLID-L01');

    const term = formatReport('terminal', result);
    assert.match(term, /Resolved in this PR \(/);
    assert.match(term, /SOLID-D01/);

    const md = formatReport('markdown', result);
    assert.match(md, /### Resolved SOLID Debt \(/);
    assert.match(md, /\*\*Resolved:\*\* \d+/);
    assert.match(md, /docs\/RULES\.md#solid-d01/);

    // Verify PR commenter posts celebratory comment even when totalActive === 0
    const requests = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      requests.push({ url, method: init?.method ?? 'GET' });
      if (url.endsWith('/pulls/1')) return Response.json({ head: { sha: 'current-head' } });
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ id: 99 }), { status: 201, headers: { 'content-type': 'application/json' } });
    };
    try {
      const outcome = await postOrUpdatePrComment({
        token: 'tok',
        repo: 'org/repo',
        prNumber: '1',
        expectedHead: 'current-head',
        expectedLogin: 'github-actions[bot]',
        body: md,
        totalActive: 0,
        totalResolved: result.summary.resolved,
        commentOnClean: false,
      });
      assert.equal(outcome.action, 'created');
      assert.deepEqual(requests.map(r => r.method), ['GET', 'GET', 'POST']);
      assert.ok(requests.at(-1).url.endsWith('/issues/1/comments'));
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v0.3: explain command covers all 25 rules and rejects unknown IDs with exit code 2', () => {
  for (const ruleId of Object.keys(RULE_CATALOG)) {
    const info = explainRule(ruleId);
    assert.ok(info, `Missing guide for ${ruleId}`);
    assert.ok(info.why && info.fix && info.badExample && info.goodExample && info.exceptions);
    assert.ok(info.docUrl.endsWith(`#${ruleId.toLowerCase()}`));
  }

  const out = execFileSync(process.execPath, [CLI_PATH, 'explain', 'solid-d01'], { encoding: 'utf8' });
  assert.match(out, /SOLID-D01 — Circular Dependency/);
  assert.match(out, /Before \(problematic\):/);
  assert.match(out, /docs\/RULES\.md#solid-d01/);

  let exitCode = 0;
  try {
    execFileSync(process.execPath, [CLI_PATH, 'explain', 'SOLID-NOPE'], { stdio: 'pipe' });
  } catch (err) {
    exitCode = err.status;
  }
  assert.equal(exitCode, 2);
});

test('v0.3: dogfood self-check achieves 0 laws, 0 rules, AND 0 signals across all 25 rules', async () => {
  const result = await checkSolid({ repoRoot: REPO_ROOT, scanAll: true });
  assert.equal(result.summary.laws, 0, `Expected 0 laws, got ${JSON.stringify(result.findings)}`);
  assert.equal(result.summary.rules, 0, `Expected 0 rules, got ${JSON.stringify(result.findings)}`);
  assert.equal(result.summary.signals, 0, `Expected 0 signals, got ${JSON.stringify(result.findings)}`);
});
