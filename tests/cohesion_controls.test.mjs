import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkSolid } from '../src/index.mjs';

async function scan(files, updates) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'solid-cohesion-'));
  try {
    for (const [name, contents] of Object.entries(files)) {
      const file = path.join(repoRoot, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents);
    }
    if (updates) {
      if (Object.keys(files).length === 0) {
        const baseline = path.join(repoRoot, '.baseline');
        await writeFile(baseline, 'baseline');
      }
      const git = (...args) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
      git('init', '-q');
      git('add', '.');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture baseline');
      for (const [name, contents] of Object.entries(updates)) {
        const file = path.join(repoRoot, name);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, contents);
      }
    }
    return await checkSolid({ repoRoot, scanAll: !updates, diffSpec: updates ? 'HEAD' : null, failOn: 'warning' });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test('S04 requires both length and complexity at the configured thresholds', async () => {
  const fn = (filler, branches) => `export function work(value) {\n${Array.from({ length: branches }, (_, i) => `if (value === ${i}) value++;`).join('\n')}\n${Array.from({ length: filler }, (_, i) => `value += ${i};`).join('\n')}\nreturn value;\n}`;
  const result = await scan({
    'src/work.ts': [fn(68, 11), fn(70, 10)].join('\n'),
  });
  const s04 = result.findings.filter(({ ruleId }) => ruleId === 'SOLID-S04');
  assert.deepEqual(s04.map(({ symbol, metrics }) => [symbol, metrics.complexity]), [['work', 12]]);
  assert.ok(s04[0].message.includes('80 code lines'));
});

test('S04 requires at least two added code lines at flat complexity for an existing risky function', async () => {
  const fn = (filler) => `export function work(value) {\n${Array.from({ length: 11 }, (_, i) => `if (value === ${i}) value++;`).join('\n')}\n${Array.from({ length: filler }, (_, i) => `value += ${i};`).join('\n')}\nreturn value;\n}`;
  const [smallGrowth, largerGrowth] = await Promise.all([
    scan({ 'src/work.ts': fn(68) }, { 'src/work.ts': fn(69) }),
    scan({ 'src/work.ts': fn(68) }, { 'src/work.ts': fn(70) }),
  ]);
  assert.ok(!smallGrowth.findings.some(({ ruleId }) => ruleId === 'SOLID-S04'));
  const s04 = largerGrowth.findings.find(({ ruleId, symbol }) => ruleId === 'SOLID-S04' && symbol === 'work');
  assert.ok(s04);
  assert.equal(s04.metrics.complexity, 12);
  assert.equal(s04.metrics.codeLines, 82);
  assert.equal(s04.previousMetrics.codeLines, 80);
  assert.equal(s04.previousMetrics.complexity, 12);
  assert.equal(s04.metrics.baseCodeLines, 80);
  assert.equal(s04.metrics.baseComplexity, 12);
  assert.equal(s04.metrics.complexityChange, 0);
  assert.equal(s04.metrics.codeLineChange, 2);
  assert.match(s04.message, /from 80 to 82 code lines \(\+2\) and complexity 12 to 12 \(\+0\)/);
});
