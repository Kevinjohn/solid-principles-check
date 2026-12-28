import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid, formatReport, STICKY_COMMENT_MARKER } from '../src/index.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function writeFiles(dir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

test('Diff delta handles renames, shrinking cycles, worsening interfaces, Unicode paths, noprefix, and shotgun surgery', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-git-delta-'));
  try {
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test User']);
    // Adversarial user git config: diff.noprefix=true!
    git(dir, ['config', 'diff.noprefix', 'true']);

    const lines499 = Array.from({ length: 499 }, (_, i) => `export const x${i} = ${i};`).join('\n');

    await writeFiles(dir, {
      'solid.config.json': JSON.stringify({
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
      // A shared named type and the same new variant link the two changes.
      'src/events.ts': "export interface Event { kind: 'a' | 'b' | 'c' }",
      'src/formatter.ts': `
import type { Event } from './events.js';
export function formatKind(event: Event) {
  switch (event.kind) {
    case 'a': return 'A';
    case 'b': return 'B';
    default: return '?';
  }
}
`,
      'src/parser.ts': `
import type { Event } from './events.js';
export function parseKind(event: Event) {
  switch (event.kind) {
    case 'a': return 1;
    case 'b': return 2;
    default: return 0;
  }
}
`,
      // Unrelated switches with identical parameter names -> MUST NOT trigger shotgun surgery
      'src/env_cfg.ts': `export function envName(env: string) { switch (env) { case 'a': return 1; default: return 0; } }`,
      'src/theme_cfg.ts': `export function themeName(env: string) { switch (env) { case 'a': return 1; default: return 0; } }`,
      // 499-line file (PR adds 1 line -> 500 lines, +0% growth -> MUST NOT trigger SOLID-S03!)
      'src/almost_big.ts': lines499,
      // Exported 10-method interface (PR grows it to 12 -> MUST surface as delta: 'worsened'!)
      'src/wide.ts': `export interface Wide { m1(): void; m2(): void; m3(): void; m4(): void; m5(): void; m6(): void; m7(): void; m8(): void; m9(): void; m10(): void; }`,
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
      // 5. Expand correlated `kind` switches in formatter.ts + parser.ts (MUST trigger shotgun surgery!)
      'src/formatter.ts': `
import type { Event } from './events.js';
export function formatKind(event: Event) {
  switch (event.kind) {
    case 'a': return 'A';
    case 'b': return 'B';
    case 'c': return 'C';
    default: return '?';
  }
}
`,
      'src/parser.ts': `
import type { Event } from './events.js';
export function parseKind(event: Event) {
  switch (event.kind) {
    case 'a': return 1;
    case 'b': return 2;
    case 'c': return 3;
    default: return 0;
  }
}
`,
      // 6. Expand unrelated `env` & `theme` switches (MUST NOT trigger shotgun surgery!)
      'src/env_cfg.ts': `export function envName(env: string) { switch (env) { case 'a': return 1; case 'b': return 2; default: return 0; } }`,
      'src/theme_cfg.ts': `export function themeName(env: string) { switch (env) { case 'a': return 1; case 'b': return 2; default: return 0; } }`,
      // 7. Add 1 line to 499-line file (500 lines, +0% growth -> MUST NOT trigger S03!)
      'src/almost_big.ts': `${lines499}\nexport const x499 = 499;\n`,
      // 8. Worsen Wide interface from 10 -> 12 methods (MUST trigger delta: 'worsened'!)
      'src/wide.ts': `export interface Wide { m1(): void; m2(): void; m3(): void; m4(): void; m5(): void; m6(): void; m7(): void; m8(): void; m9(): void; m10(): void; m11(): void; m12(): void; }`,
      // 9. Disallowed domain -> infra edge (MUST trigger SOLID-D02!)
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
    // 499 -> 500 (+0%) must stay silent
    assert.equal(
      advisory.findings.some((f) => f.ruleId === 'SOLID-S03' && f.file === 'src/almost_big.ts'),
      false,
      'Adding 1 line to 499-line file (+0%) must NOT trigger SOLID-S03',
    );
    // Unrelated same-name switches must stay silent
    assert.equal(
      advisory.findings.some((f) => f.ruleId === 'SOLID-O01' && (f.file === 'src/env_cfg.ts' || f.file === 'src/theme_cfg.ts')),
      false,
      'Unrelated switches must NOT trigger shotgun surgery',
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
    // Correlated `kind` shotgun surgery caught
    const shotgun = advisory.findings.filter((f) => f.ruleId === 'SOLID-O01');
    assert.equal(shotgun.length, 2, 'Expected correlated shotgun surgery on formatter.ts and parser.ts');
    // Worsened interface delta caught
    const wide = advisory.findings.find((f) => f.ruleId === 'SOLID-I03' && f.file === 'src/wide.ts');
    assert.ok(wide, 'Expected worsened SOLID-I03 when Wide grew 10 -> 12 methods');
    assert.equal(wide.delta, 'worsened');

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
