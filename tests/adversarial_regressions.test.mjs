import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkSolid,
  STICKY_COMMENT_MARKER,
} from '../src/index.mjs';
import { parseUnifiedZeroDiff } from '../src/core/diff.mjs';
import { listFilesAtRef } from '../src/core/git.mjs';
import { postOrUpdatePrComment, scopedCommentMarker } from '../scripts/post-pr-comment.mjs';

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function writeFiles(rootDir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(rootDir, relPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

async function withTempWorkspace(files, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-adv-'));
  try {
    await writeFiles(dir, files);
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function withTempGitRepo(baseFiles, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-adv-git-'));
  try {
    runGit(dir, ['init', '-b', 'main']);
    runGit(dir, ['config', 'user.email', 'test@example.com']);
    runGit(dir, ['config', 'user.name', 'Test User']);
    await writeFiles(dir, baseFiles);
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-m', 'base commit']);
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('adversarial: expanding a 2-file cycle (a <-> b) into a 3-file cycle (a -> b -> c -> a) reports SOLID-D01 and does not falsely resolve the 2-file cycle', async () => {
  await withTempGitRepo(
    {
      'src/a.ts': `import { b } from './b.js';\nexport const a = () => b();\n`,
      'src/b.ts': `import { a } from './a.js';\nexport const b = () => a();\n`,
    },
    async (dir) => {
      await writeFiles(dir, {
        'src/b.ts': `import { c } from './c.js';\nexport const b = () => c();\n`,
        'src/c.ts': `import { a } from './a.js';\nexport const c = () => a();\n`,
      });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'expand 2-file cycle to 3-file cycle']);

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      const d01 = result.findings.find((f) => f.ruleId === 'SOLID-D01');
      assert.ok(d01, 'Expected SOLID-D01 finding for expanded 3-file cycle');
      assert.deepEqual(
        [...(d01.metrics?.cycleMembers ?? [])].sort(),
        ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      );
      assert.equal(
        result.resolved.some((r) => r.ruleId === 'SOLID-D01'),
        false,
        `Expanding a cycle must NOT falsely report resolved SOLID-D01, got: ${JSON.stringify(result.resolved)}`,
      );
    },
  );
});

test('adversarial: renaming a file inside a pre-existing cycle or renaming a SOLID-D02 target does not falsely report resolved[]', async () => {
  const filler = Array.from({ length: 12 }, (_, i) => `export const pad${i} = ${i};`).join('\n');
  await withTempGitRepo(
    {
      'solid.config.json': JSON.stringify({
        layers: [
          { name: 'domain', include: ['src/domain/**'], disallow: ['infra'] },
          { name: 'infra', include: ['src/infra/**'], disallow: [] },
        ],
      }),
      'src/cycle_a.ts': `import { b } from './cycle_b.js';\nexport const a = () => b();\n${filler}\n`,
      'src/cycle_b.ts': `import { a } from './cycle_a.js';\nexport const b = () => a();\n${filler}\n`,
      'src/domain/order.ts': `import { runQuery } from '../infra/db.js';\nexport const saveOrder = () => runQuery();\n`,
      'src/infra/db.ts': `export const runQuery = () => 'ok';\n${filler}\n`,
    },
    async (dir) => {
      runGit(dir, ['mv', 'src/cycle_b.ts', 'src/cycle_b_renamed.ts']);
      runGit(dir, ['mv', 'src/infra/db.ts', 'src/infra/postgres_db.ts']);
      await writeFiles(dir, {
        'src/cycle_a.ts': `import { b } from './cycle_b_renamed.js';\nexport const a = () => b();\n${filler}\n`,
        'src/domain/order.ts': `import { runQuery } from '../infra/postgres_db.js';\nexport const saveOrder = () => runQuery();\n`,
      });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'rename files inside pre-existing cycle and D02 target']);

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.equal(result.renamedFiles['src/cycle_b_renamed.ts'], 'src/cycle_b.ts');
      assert.equal(result.renamedFiles['src/infra/postgres_db.ts'], 'src/infra/db.ts');
      assert.deepEqual(
        result.resolved,
        [],
        `Renames of pre-existing D01/D02 debt must NOT appear in resolved[], got: ${JSON.stringify(result.resolved)}`,
      );
      assert.equal(result.findings.some((f) => f.ruleId === 'SOLID-D01'), false);
      assert.equal(result.findings.some((f) => f.ruleId === 'SOLID-D02'), false);
    },
  );
});

test('adversarial: deleting a file whose base finding was suppressed by solid-ignore does not celebrate it in resolved[]', async () => {
  await withTempGitRepo(
    {
      'src/keep.ts': `export const keep = 1;\n`,
      'src/legacy.ts': `export interface Store { read(): string; write(v: string): void; }
export class LegacyReadOnly implements Store {
  read() { return 'ok'; }
  // solid-ignore(SOLID-L01): Legacy shim scheduled for removal
  write(_v: string) { throw new Error('Not implemented'); }
}
`,
    },
    async (dir) => {
      runGit(dir, ['rm', 'src/legacy.ts']);
      runGit(dir, ['commit', '-m', 'delete suppressed legacy file']);

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.deepEqual(result.deletedFiles, ['src/legacy.ts']);
      assert.deepEqual(
        result.resolved,
        [],
        `Deleting a suppressed finding must NOT be celebrated in resolved[], got: ${JSON.stringify(result.resolved)}`,
      );
    },
  );
});

test('adversarial: inherited interface extends catches SOLID-L01 at tier=law', async () => {
  await withTempWorkspace(
    {
      'src/admin_store.ts': `
export interface BaseStore {
  read(key: string): string;
  write(key: string, value: string): void;
}
export interface AdminStore extends BaseStore {
  audit(): string[];
}
export class ReadOnlyAdmin implements AdminStore {
  read(key: string): string { return key; }
  audit(): string[] { return []; }
  write(_key: string, _value: string): void {
    throw new Error('Not implemented');
  }
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const l01 = result.findings.find((f) => f.ruleId === 'SOLID-L01' && f.symbol === 'ReadOnlyAdmin.write');
      assert.ok(l01, 'Expected SOLID-L01 on ReadOnlyAdmin.write inherited via AdminStore extends BaseStore');
      assert.equal(l01.tier, 'law', 'Inherited interface contract must confirm SOLID-L01 as tier=law');
    },
  );
});

test('adversarial: import "." circular dependency is caught by SOLID-D01', async () => {
  await withTempWorkspace(
    {
      'src/pkg/index.ts': `import { helper } from './helper.js';\nexport const root = () => helper();\n`,
      'src/pkg/helper.ts': `import { root } from '.';\nexport const helper = () => root();\n`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const d01 = result.findings.find((f) => f.ruleId === 'SOLID-D01');
      assert.ok(d01, 'Expected SOLID-D01 for circular import "."');
      assert.deepEqual(
        [...(d01.metrics?.cycleMembers ?? [])].sort(),
        ['src/pkg/helper.ts', 'src/pkg/index.ts'],
      );
    },
  );
});

test('adversarial: tsconfig extends and monorepo workspace packages resolve cross-package SOLID-D01 cycles and SOLID-D02 layer violations', async () => {
  await withTempWorkspace(
    {
      'solid.config.json': JSON.stringify({
        layers: [
          { name: 'core', include: ['packages/core/**'], disallow: ['infra'] },
          { name: 'infra', include: ['packages/infra/**'], disallow: [] },
        ],
      }),
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@shared/*': ['packages/shared/src/*'] },
        },
      }),
      'tsconfig.json': JSON.stringify({
        extends: './tsconfig.base.json',
      }),
      'packages/core/package.json': JSON.stringify({
        name: '@acme/core',
        exports: { '.': './dist/index.js' },
      }),
      'packages/core/src/index.ts': `import { infraWork } from '@acme/infra';\nexport const coreWork = () => infraWork();\n`,
      'packages/infra/package.json': JSON.stringify({
        name: '@acme/infra',
        main: './dist/index.js',
      }),
      'packages/infra/src/index.ts': `import { coreWork } from '@acme/core';\nexport const infraWork = () => coreWork();\n`,
      'packages/shared/src/alpha.ts': `import { beta } from '@shared/beta';\nexport const alpha = () => beta();\n`,
      'packages/shared/src/beta.ts': `import { alpha } from '@shared/alpha';\nexport const beta = () => alpha();\n`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const d01 = result.findings.filter((f) => f.ruleId === 'SOLID-D01');
      const d02 = result.findings.filter((f) => f.ruleId === 'SOLID-D02');

      assert.ok(
        d01.some((f) => f.symbol.includes('packages/core/src/index.ts') && f.symbol.includes('packages/infra/src/index.ts')),
        `Expected cross-package workspace SOLID-D01 cycle, got: ${JSON.stringify(d01)}`,
      );
      assert.ok(
        d01.some((f) => f.symbol.includes('packages/shared/src/alpha.ts') && f.symbol.includes('packages/shared/src/beta.ts')),
        `Expected tsconfig extends @shared/* SOLID-D01 cycle, got: ${JSON.stringify(d01)}`,
      );
      assert.ok(
        d02.some((f) => f.file === 'packages/core/src/index.ts' && f.symbol === 'core->infra'),
        `Expected cross-package SOLID-D02 layer violation, got: ${JSON.stringify(d02)}`,
      );
    },
  );
});

test('adversarial: parseUnifiedZeroDiff ignores added lines whose content starts with "++ b/" ("+++ b/" in diff output)', () => {
  const diffText = [
    'diff --git a/src/doc.ts b/src/doc.ts',
    'index 1111111..2222222 100644',
    '--- a/src/doc.ts',
    '+++ b/src/doc.ts',
    '@@ -1,0 +2,3 @@',
    '+const exampleDiff = [',
    '+++ b/fake_injected.ts',
    '+];',
  ].join('\n');

  const parsed = parseUnifiedZeroDiff(diffText);
  assert.equal(parsed.has('fake_injected.ts'), false, 'Added content starting with +++ b/ must not hijack currentFile');
  assert.deepEqual(parsed.get('src/doc.ts'), [{ start: 2, end: 4 }]);
});

test('adversarial: TSX file with apostrophes preserves inline // solid-ignore(SOLID-L01)', async () => {
  await withTempWorkspace(
    {
      'src/Widget.tsx': `
export interface Renderer {
  render(): unknown;
  exportPdf(): void;
}
export class ScreenRenderer implements Renderer {
  render() {
    return <p>Don't panic</p>;
  }
  // solid-ignore(SOLID-L01): Screen widget intentionally omits PDF export
  exportPdf(): void {
    throw new Error('Not implemented');
  }
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      assert.equal(
        result.findings.some((f) => f.ruleId === 'SOLID-L01'),
        false,
        `Expected SOLID-L01 to be suppressed in TSX file with apostrophe, got: ${JSON.stringify(result.findings)}`,
      );
      assert.equal(result.suppressed.length, 1);
      assert.equal(result.suppressed[0].ruleId, 'SOLID-L01');
      assert.equal(result.suppressed[0].departure.type, 'inline');
    },
  );
});

test('adversarial: postOrUpdatePrComment with a PAT (user.type === "User") resolves /user and updates existing sticky comment', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (method === 'GET' && url.endsWith('/pulls/7')) return Response.json({ head: { sha: 'current-head' } });
    if (method === 'GET' && url.includes('/issues/7/comments')) {
      return new Response(
        JSON.stringify([
          {
            id: 555,
            user: { login: 'pat-maintainer', type: 'User' },
            body: `${scopedCommentMarker(".", "")}\nPrevious report`,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'GET' && url.endsWith('/user')) {
      return new Response(
        JSON.stringify({ login: 'pat-maintainer', type: 'User' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'PATCH' && url.endsWith('/issues/comments/555')) {
      return new Response(JSON.stringify({ id: 555 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  try {
    const outcome = await postOrUpdatePrComment({
      token: 'ghp_pat_token',
      repo: 'org/repo',
      prNumber: '7',
      expectedHead: 'current-head',
      body: `${STICKY_COMMENT_MARKER}\nUpdated report`,
      totalActive: 1,
    });
    assert.equal(outcome.action, 'updated');
    assert.equal(outcome.commentId, 555);
    assert.ok(calls.some((c) => c.method === 'GET' && c.url.endsWith('/user')), 'Expected PAT fallback to call /user');
    assert.ok(
      calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/issues/comments/555')),
      'Expected PATCH on existing comment #555',
    );
    assert.equal(calls.some((c) => c.method === 'POST'), false, 'Must not create a duplicate comment');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('adversarial: preparation classifies non-TS code files separately from ordinary assets', async () => {
  await withTempWorkspace(
    {
      'src/app.ts': `export const ok = 1;\n`,
      'scripts/worker.py': `def run():\n    raise NotImplementedError("todo")\n`,
      'cmd/server.go': `package main\nfunc main() {}\n`,
      'README.md': `# Docs\n`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true, includePrepareContext: true });
      assert.deepEqual(result.findings, []);
      assert.deepEqual(result.prepareContext.unsupportedCodeFiles, ['cmd/server.go', 'scripts/worker.py']);
      assert.ok(result.prepareContext.nonCodeChangedFiles.includes('README.md'));
      assert.equal(
        result.prepareContext.recommendedReviewMode,
        'single-pass',
        'unsupported files remain identified for the external preparation consumer',
      );
    },
  );
});

test('Regression 22: nested callbacks do not inflate outer function SOLID-S04 cyclomatic complexity', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-reg-s04-closure-'));
  try {
    const callbacks = Array.from(
      { length: 16 },
      (_, i) => `  app.post('/r${i}', (req: any) => {\n    if (req.a && req.b) return 1;\n    if (req.c || req.d) return 2;\n    return 0;\n  });`,
    ).join('\n');
    await writeFiles(dir, {
      'src/routes.ts': `export function registerRoutes(app: any) {\n${callbacks}\n}\n`,
    });
    const res = await checkSolid({ repoRoot: dir, scanAll: true });
    assert.equal(
      res.findings.some((f) => f.ruleId === 'SOLID-S04' && f.symbol === 'registerRoutes'),
      false,
      'Outer route-registration function with direct CC=1 must not absorb nested callback complexity',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Regression 29: SOLID-S04 includes composition roots (server/src/app.ts), ignores JSX line-wraps (cc +0) and +1 cc edits, and catches +2 cc increases', async () => {
  const makeBigFn = (extraBranches = 0, wrappedJsx = false) => {
    const baseBranches = Array.from(
      { length: 13 },
      (_, i) => `  if (step === ${i}) {\n    score += ${i + 1};\n    score += ${i + 2};\n    score += ${i + 3};\n    score += ${i + 4};\n    score += ${i + 5};\n  }`,
    ).join('\n');
    const added = Array.from(
      { length: extraBranches },
      (_, i) => `  if (step === ${100 + i}) {\n    score += 1;\n  }`,
    ).join('\n');
    const jsx = wrappedJsx
      ? `  return (\n    <section\n      data-score={score}\n      className="panel"\n    >\n      <span>{score}</span>\n    </section>\n  );`
      : `  return <section data-score={score} className="panel"><span>{score}</span></section>;`;
    return `export function renderDashboard(step: number) {\n  let score = 0;\n${baseBranches}\n${added}\n${jsx}\n}\n`;
  };

  const makeBigApp = () => {
    const branches = Array.from(
      { length: 14 },
      (_, i) => `  if (mode === ${i}) {\n    v += ${i + 1};\n    v += ${i + 2};\n    v += ${i + 3};\n    v += ${i + 4};\n    v += ${i + 5};\n  }`,
    ).join('\n');
    return `export function bootstrapApp(mode: number) {\n  let v = 0;\n${branches}\n  return v;\n}\n`;
  };

  await withTempGitRepo(
    {
      'server/src/app.ts': makeBigApp(),
      'src/dashboard/BigView.tsx': makeBigFn(0, false),
    },
    async (dir) => {
      // Composition root paths do not exempt complex functions.
      const baseScan = await checkSolid({ repoRoot: dir, scanAll: true });
      assert.equal(
        baseScan.findings.some((f) => f.ruleId === 'SOLID-S04' && f.file === 'server/src/app.ts'),
        true,
        'SOLID-S04 must include composition root server/src/app.ts',
      );
      assert.ok(
        baseScan.findings.some((f) => f.ruleId === 'SOLID-S04' && f.file === 'src/dashboard/BigView.tsx'),
        'Expected pre-existing SOLID-S04 in BigView.tsx',
      );

      // Pure JSX line-wrap (cc +0, lines increase) -> ignored
      await writeFiles(dir, { 'src/dashboard/BigView.tsx': makeBigFn(0, true) });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'pure JSX line-wrap']);
      const wrapRes = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.equal(
        wrapRes.findings.some((f) => f.ruleId === 'SOLID-S04'),
        false,
        `Pure JSX line-wrap (cc +0) must not trigger SOLID-S04, got: ${JSON.stringify(wrapRes.findings)}`,
      );

      // +1 cc edit -> still ignored (below worseningMinDelta: 2)
      await writeFiles(dir, { 'src/dashboard/BigView.tsx': makeBigFn(1, true) });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'add +1 complexity']);
      const plus1Res = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.equal(
        plus1Res.findings.some((f) => f.ruleId === 'SOLID-S04'),
        false,
        `+1 cc edit on pre-existing large function must not trigger SOLID-S04, got: ${JSON.stringify(plus1Res.findings)}`,
      );

      // +2 cc increase -> caught as worsened
      await writeFiles(dir, { 'src/dashboard/BigView.tsx': makeBigFn(3, true) });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'add +2 complexity']);
      const plus2Res = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      const s04 = plus2Res.findings.find((f) => f.ruleId === 'SOLID-S04' && f.symbol === 'renderDashboard');
      assert.ok(s04, 'Expected +2 cc increase to trigger SOLID-S04');
      assert.equal(s04.delta, 'worsened');
    },
  );
});

test('Regression 32: preparation classifies patches and environment examples as ordinary assets', async () => {
  await withTempGitRepo(
    {
      'src/math.ts': `export const add = (a: number, b: number) => a + b;\n`,
    },
    async (dir) => {
      await writeFiles(dir, {
        'src/math.ts': `export const add = (a: number, b: number) => a + b;\nexport const mul = (a: number, b: number) => a * b;\n`,
        'patches/foo.patch': `--- a/foo.js\n+++ b/foo.js\n@@ -1 +1 @@\n-old\n+new\n`,
        '.env.example': `PORT=3000\nDATABASE_URL=postgres://localhost/app\n`,
      });
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'add patch, env example, and clean helper']);

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD', includePrepareContext: true });
      assert.deepEqual(result.findings, []);
      assert.deepEqual(result.prepareContext.unsupportedCodeFiles, []);
      assert.ok(result.prepareContext.nonCodeChangedFiles.includes('patches/foo.patch'));
      assert.ok(result.prepareContext.nonCodeChangedFiles.includes('.env.example'));
      assert.equal(result.prepareContext.recommendedReviewMode, 'single-pass');
    },
  );
});

test('Regression 33: --diff HEAD compares HEAD..WORKTREE and catches uncommitted edits (not HEAD..HEAD)', async () => {
  await withTempGitRepo(
    {
      'src/store.ts': `export interface Store { read(): string; write(v: string): void; }\n`,
    },
    async (dir) => {
      // Uncommitted edit in worktree introducing SOLID-L01
      await writeFiles(dir, {
        'src/store.ts': `export interface Store { read(): string; write(v: string): void; }
export class ReadOnlyStore implements Store {
  read() { return 'ok'; }
  write(_v: string) { throw new Error('Not implemented'); }
}
`,
      });

      const result = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD' });
      assert.equal(result.diff.baseRef, 'HEAD');
      assert.equal(result.diff.headRef, 'WORKTREE');
      const l01 = result.findings.find((f) => f.ruleId === 'SOLID-L01' && f.symbol === 'ReadOnlyStore.write');
      assert.ok(l01, 'Expected --diff HEAD to compare HEAD..WORKTREE and catch uncommitted SOLID-L01');
      assert.equal(l01.tier, 'law');
    },
  );
});

test('Regression 34: tracked git symlinks (mode 120000) are ignored in --diff commit mode (listFilesAtRef)', async () => {
  await withTempGitRepo(
    {
      'src/real.ts': `export const real = () => 1;\n`,
    },
    async (dir) => {
      await fs.symlink('real.ts', path.join(dir, 'src/link.ts'));
      await fs.symlink('../outside/missing.ts', path.join(dir, 'src/dangling_link.ts'));
      runGit(dir, ['add', 'src/link.ts', 'src/dangling_link.ts']);
      runGit(dir, ['commit', '-m', 'add tracked symlinks']);

      // Confirm git actually stored mode 120000
      const tree = runGit(dir, ['ls-tree', '-r', 'HEAD']);
      assert.match(tree, /^120000 blob [0-9a-f]+\tsrc\/link\.ts$/m);
      assert.match(tree, /^120000 blob [0-9a-f]+\tsrc\/dangling_link\.ts$/m);

      // listFilesAtRef must ignore mode 120000 entries
      const filesAtHead = listFilesAtRef(dir, 'HEAD');
      assert.equal(filesAtHead.includes('src/real.ts'), true);
      assert.equal(filesAtHead.includes('src/link.ts'), false);
      assert.equal(filesAtHead.includes('src/dangling_link.ts'), false);

      // End-to-end --diff commit mode runs cleanly without treating symlink targets as TS source
      await writeFiles(dir, { 'src/added.ts': `export const added = () => 2;\n` });
      runGit(dir, ['add', 'src/added.ts']);
      runGit(dir, ['commit', '-m', 'add clean file alongside symlinks']);

      const diffRes = await checkSolid({ repoRoot: dir, diffSpec: 'HEAD~1...HEAD' });
      assert.deepEqual(diffRes.findings, []);
    },
  );
});

test('Regression 37: abstract class Abs implements BasePort passes BasePort members to concrete subclasses (SOLID-L01 law)', async () => {
  await withTempWorkspace(
    {
      'src/port.ts': `
export interface BasePort {
  read(id: string): string;
  write(id: string, value: string): void;
}
export abstract class Abs implements BasePort {
  read(id: string): string {
    return id;
  }
}
export class ConcreteSub extends Abs {
  write(_id: string, _value: string): void {
    throw new Error('Not implemented');
  }
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const l01 = result.findings.find((f) => f.ruleId === 'SOLID-L01' && f.symbol === 'ConcreteSub.write');
      assert.ok(l01, 'Expected SOLID-L01 on ConcreteSub.write inherited via abstract class Abs implements BasePort');
      assert.equal(l01.tier, 'law', 'Expected ConcreteSub.write SOLID-L01 to be confirmed at tier=law');
    },
  );
});

test('Regression 39: // @ts-expect-error placed between @dec() and method name triggers SOLID-L02 law', async () => {
  await withTempWorkspace(
    {
      'src/repo.ts': `
export interface Repo {
  save(id: string): void;
}
function dec() {
  return (_target: unknown, _key: string, _desc: PropertyDescriptor) => {};
}
export class DecoratedRepo implements Repo {
  @dec()
  // @ts-expect-error incompatible override
  save(id: number): void {
    void id;
  }
}
`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const l02 = result.findings.find((f) => f.ruleId === 'SOLID-L02' && f.symbol === 'DecoratedRepo.save');
      assert.ok(l02, `Expected SOLID-L02 for @ts-expect-error between @dec() and method name, got: ${JSON.stringify(result.findings)}`);
      assert.equal(l02.tier, 'law');
    },
  );
});

test('Regression 40: workspace .mjs/.cjs exports swap to .ts, top-level conditional exports without "." resolve, runtime import beats .d.ts types, and ./dir/ + root ./.. resolve cleanly', async () => {
  await withTempWorkspace(
    {
      // 1) Workspace .mjs / .cjs exports swapping to .ts sources
      'packages/mjs-pkg/package.json': JSON.stringify({
        name: '@acme/mjs-pkg',
        exports: { '.': './dist/index.mjs' },
      }),
      'packages/mjs-pkg/src/index.ts': `import { fromCjs } from '@acme/cjs-pkg';\nexport const fromMjs = () => fromCjs();\n`,
      'packages/cjs-pkg/package.json': JSON.stringify({
        name: '@acme/cjs-pkg',
        exports: { '.': './dist/index.cjs' },
      }),
      'packages/cjs-pkg/src/index.ts': `import { fromMjs } from '@acme/mjs-pkg';\nexport const fromCjs = () => fromMjs();\n`,

      // 2) Top-level conditional exports without "." + runtime import beats checked-in .d.ts types
      'packages/cond-a/package.json': JSON.stringify({
        name: '@acme/cond-a',
        exports: { types: './types/index.d.ts', import: './dist/index.mjs' },
      }),
      'packages/cond-a/types/index.d.ts': `export declare const condA: () => unknown;\n`,
      'packages/cond-a/src/index.ts': `import { condB } from '@acme/cond-b';\nexport const condA = () => condB();\n`,
      'packages/cond-b/package.json': JSON.stringify({
        name: '@acme/cond-b',
        type: 'module',
        exports: { types: './types/index.d.ts', default: './dist/index.cjs' },
      }),
      'packages/cond-b/types/index.d.ts': `export declare const condB: () => unknown;\n`,
      'packages/cond-b/src/index.ts': `import { condA } from '@acme/cond-a';\nexport const condB = () => condA();\n`,

      // 3) Trailing slash import './sub/' + root import '.' + parent-to-root import '..'
      'index.ts': `import { subVal } from './sub/';\nimport { peerVal } from './root_peer.js';\nexport const rootVal = () => [subVal(), peerVal()];\n`,
      'sub/index.ts': `import { rootVal } from '..';\nexport const subVal = () => rootVal();\n`,
      'root_peer.ts': `import { rootVal } from '.';\nexport const peerVal = () => rootVal();\n`,
    },
    async (dir) => {
      const result = await checkSolid({ repoRoot: dir, scanAll: true });
      const cycles = result.findings
        .filter((f) => f.ruleId === 'SOLID-D01')
        .map((f) => [...(f.metrics?.cycleMembers ?? [])].sort());

      assert.ok(
        cycles.some((m) => m.length === 2 && m[0] === 'packages/cjs-pkg/src/index.ts' && m[1] === 'packages/mjs-pkg/src/index.ts'),
        `Expected .mjs/.cjs workspace exports to swap to .ts and detect cycle, got cycles: ${JSON.stringify(cycles)}`,
      );
      assert.ok(
        cycles.some((m) => m.length === 2 && m[0] === 'packages/cond-a/src/index.ts' && m[1] === 'packages/cond-b/src/index.ts'),
        `Expected top-level conditional exports to prefer runtime import over .d.ts types, got cycles: ${JSON.stringify(cycles)}`,
      );
      assert.ok(
        cycles.some((m) => m.length === 3 && m[0] === 'index.ts' && m[1] === 'root_peer.ts' && m[2] === 'sub/index.ts'),
        `Expected ./sub/, root ".", and ".." imports to resolve cleanly, got cycles: ${JSON.stringify(cycles)}`,
      );
    },
  );
});
