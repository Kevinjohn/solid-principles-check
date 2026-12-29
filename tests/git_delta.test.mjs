import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid, formatReport, STICKY_COMMENT_MARKER } from '../src/index.mjs';
import { resolveScope } from '../src/core/diff.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('Typechanges do not shift subsequent diff hunks in either direction', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-typechange-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  await writeFiles(dir, { 'a.txt': 'old\n', 'b café.ts': 'one\ntwo\nthree\n', 'd.ts': 'one\ntwo\nthree\n' });
  await fs.symlink('a.txt', path.join(dir, 'c.txt'));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  await fs.rm(path.join(dir, 'a.txt'));
  await fs.symlink('b café.ts', path.join(dir, 'a.txt'));
  await fs.rm(path.join(dir, 'c.txt'));
  await writeFiles(dir, { 'c.txt': 'new\n', 'b café.ts': 'one\nchanged\nthree\n', 'd.ts': 'one\ntwo\nchanged\n' });
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'mixed changes']);
  const status = git(dir, ['diff', '--name-status', 'HEAD~1', 'HEAD']);
  assert.match(status, /^T\ta\.txt$/m);
  assert.match(status, /^T\tc\.txt$/m);
  const forward = await resolveScope({ repoRoot: dir, diffSpec: 'HEAD~1..HEAD' });
  assert.deepEqual(forward.changedLinesByFile.get('b café.ts'), [{ start: 2, end: 2 }]);
  assert.deepEqual(forward.changedLinesByFile.get('d.ts'), [{ start: 3, end: 3 }]);
  const reverse = await resolveScope({ repoRoot: dir, diffSpec: 'HEAD..HEAD~1' });
  assert.deepEqual(reverse.changedLinesByFile.get('b café.ts'), [{ start: 2, end: 2 }]);
  assert.deepEqual(reverse.changedLinesByFile.get('d.ts'), [{ start: 3, end: 3 }]);
});

async function writeFiles(dir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

test('Diff delta handles renames, shrinking cycles, worsening functions, Unicode paths and noprefix', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-git-delta-'));
  try {
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test User']);
    // Adversarial user git config: diff.noprefix=true!
    git(dir, ['config', 'diff.noprefix', 'true']);

    await writeFiles(dir, {
      'solid.config.json': JSON.stringify({
        thresholds: { functionMaxLines: 1, functionMaxComplexity: 2 },
        layers: [
          { name: 'domain', include: ['src/domain/**'], disallow: ['infra'] },
          { name: 'infra', include: ['src/infra/**'] },
        ],
      }),
      'src/legacy.ts': `
export interface OldContract { go(): void; }
export class LegacyStub implements OldContract {
  go(): void {
    throw new Error('Not implemented');
  }
}
`,
      // Pre-existing 3-module cycle (PR will shrink it to 2 modules -> MUST NOT fail!)
      'src/shrink_a.ts': `import { sb } from './shrink_b.js'; export const sa = () => sb();`,
      'src/shrink_b.ts': `import { sa } from './shrink_a.js'; import { sc } from './shrink_c.js'; export const sb = () => sa() + sc();`,
      'src/shrink_c.ts': `import { sa } from './shrink_a.js'; export const sc = () => sa();`,
      'src/price.ts': 'export function price(n: number) { if (n < 0) return 0; return n; }',
      'src/infra/db.ts': `export const query = () => [];`,
      'src/domain/order.ts': `export const calcTotal = (x: number) => x * 2;`,
    });

    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base commit']);
    git(dir, ['checkout', '-b', 'feat/pr-changes']);

    // 1. Rename src/legacy.ts -> src/renamed_legacy.ts (pre-existing SOLID-L01 MUST NOT fire!)
    git(dir, ['mv', 'src/legacy.ts', 'src/renamed_legacy.ts']);

    await writeFiles(dir, {
      // 2. Brand-new SOLID-L01 in a Unicode filename!
      'src/café.ts': `
export interface Cache { del(k: string): void; }
export class ReadOnlyCache implements Cache {
  del(k: string): void {
    throw new Error('Unsupported operation');
  }
}
`,
      // 3. Shrink shrink_a/b/c cycle by removing shrink_c from shrink_b (NO new edge -> MUST NOT fail!)
      'src/shrink_b.ts': `import { sa } from './shrink_a.js'; export const sb = () => sa();`,
      // 4. Introduce a brand-new cycle new_a <-> new_b (MUST fire!)
      'src/new_a.ts': `import { newB } from './new_b.js'; export const newA = () => newB();`,
      'src/new_b.ts': `import { newA } from './new_a.js'; export const newB = () => newA();`,
      'src/price.ts': 'export function price(n: number) { if (n < 0) return 0; if (n > 20) return 20; if (n === 1) return 2; return n; }',
      'src/domain/order.ts': `
import { query } from '../infra/db.js';
export const calcTotal = (x: number) => query().length + x * 2;
`,
    });

    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'pr changes']);

    const advisory = await checkSolid({
      repoRoot: dir,
      diffSpec: 'main...HEAD',
      includePrepareContext: true,
    });

    assert.equal(advisory.shouldFail, false, 'Default advisory mode must not fail');

    // Renamed pre-existing violation must stay silent
    assert.equal(
      advisory.findings.some((f) => f.file === 'src/renamed_legacy.ts'),
      false,
      'Pre-existing SOLID-L01 in renamed file must NOT be re-reported',
    );
    // Shrinking cycle must stay silent
    assert.equal(
      advisory.findings.some((f) => f.ruleId === 'SOLID-D01' && f.symbol.includes('shrink_a.ts')),
      false,
      'Shrinking a pre-existing cycle must NOT trigger SOLID-D01',
    );
    // Unicode filename under diff.noprefix=true MUST be caught!
    assert.ok(
      advisory.findings.some((f) => f.ruleId === 'SOLID-L01' && f.file === 'src/café.ts'),
      'Expected SOLID-L01 on Unicode file src/café.ts under diff.noprefix=true',
    );
    // New cycle caught
    assert.ok(
      advisory.findings.some((f) => f.ruleId === 'SOLID-D01' && f.symbol.includes('new_a.ts')),
      'Expected new SOLID-D01 cycle on new_a.ts <-> new_b.ts',
    );
    // Layer violation caught
    assert.ok(
      advisory.findings.some((f) => f.ruleId === 'SOLID-D02' && f.file === 'src/domain/order.ts'),
      'Expected SOLID-D02 on src/domain/order.ts',
    );
    const price = advisory.findings.find(f => f.ruleId === 'SOLID-S04' && f.file === 'src/price.ts');
    assert.equal(price.delta, 'worsened');
    assert.equal(price.metrics.complexityChange, 2);

    const md = formatReport('markdown', advisory);
    assert.ok(md.startsWith(STICKY_COMMENT_MARKER));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Explicit headRef reads exact git snapshot even when working tree differs, and subdirectory --target works', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-headref-'));
  try {
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test User']);

    await writeFiles(dir, {
      'pkg/store.ts': `export interface Store { put(v: string): void; }`,
    });
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);

    git(dir, ['checkout', '-b', 'feat/broken']);
    await writeFiles(dir, {
      'pkg/store.ts': `
export interface Store { put(v: string): void; }
export class BadStore implements Store {
  put(v: string): void {
    throw new Error('Not implemented');
  }
}
`,
    });
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'broken tip']);

    // Switch back to main (working tree is CLEAN, does NOT have BadStore!)
    git(dir, ['checkout', 'main']);

    // Evaluating explicit range main...feat/broken with --target pkg MUST analyze feat/broken's git objects!
    const result = await checkSolid({
      repoRoot: path.join(dir, 'pkg'),
      diffSpec: 'main...feat/broken',
      failOn: 'error',
    });

    assert.equal(result.shouldFail, true);
    assert.ok(
      result.findings.some((f) => f.ruleId === 'SOLID-L01' && f.file === 'pkg/store.ts'),
      'Expected SOLID-L01 from feat/broken git snapshot even while checked out on clean main',
    );

    // Leading '-' ref must be rejected (git argument injection defense)
    await assert.rejects(
      () => checkSolid({ repoRoot: dir, diffSpec: '--output=/tmp/pwned..HEAD' }),
      /must not start with "-"/i,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
