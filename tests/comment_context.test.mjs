import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { checkSolid } from '../src/index.mjs';
import { extractCommentsFromSource } from '../src/adapters/ts-js/ast_utils.mjs';

function extract(fileName, text) {
  const kind = /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  return extractCommentsFromSource(sourceFile, text).map(comment => ({ text: comment.text, line: comment.line }));
}

test('directive-shaped text inside JSX, quoted attributes, strings, and template tails is not extracted as comments', () => {
  const text = [
    'const ordinary = "// solid-ignore(SOLID-L01): string text";',
    'const template = `',
    '// solid-ignore(SOLID-L01): template tail',
    '`;',
    'const view = <section title="// solid-ignore(SOLID-L01): attribute text">',
    '// solid-ignore(SOLID-L01): JSX text',
    '</section>;',
  ].join('\n');
  assert.deepEqual(extract('fixture.tsx', text), []);
});

test('real line and block comments are extracted, including before the first token', () => {
  const text = [
    '// solid-ignore(SOLID-L01): first-token exception',
    'export const first = 1;',
    '/* solid-ignore(SOLID-S01): block exception */',
    'export const second = 2;',
  ].join('\n');
  assert.deepEqual(extract('fixture.ts', text), [
    { text: '// solid-ignore(SOLID-L01): first-token exception', line: 1 },
    { text: '/* solid-ignore(SOLID-S01): block exception */', line: 3 },
  ]);
  assert.deepEqual(extract('block-first.ts', '/* solid-ignore(SOLID-L01): first block token */\nexport const value = 1;'), [
    { text: '/* solid-ignore(SOLID-L01): first block token */', line: 1 },
  ]);
});

test('only actual comments suppress findings in the public API', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-comment-context-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sources = {
    'jsx.tsx': `export interface JsxPort { run(): void; }\nconst view = <div>// solid-ignore(SOLID-L01): JSX text</div>;\nexport class JsxRefusal implements JsxPort { run(): void { throw new Error('Not implemented'); } }\n`,
    'attribute.tsx': `export interface AttributePort { run(): void; }\nconst view = <div title="// solid-ignore(SOLID-L01): attribute text" />;\nexport class AttributeRefusal implements AttributePort { run(): void { throw new Error('Not implemented'); } }\n`,
    'string.ts': `export interface StringPort { run(): void; }\nconst text = "// solid-ignore(SOLID-L01): string text";\nexport class StringRefusal implements StringPort { run(): void { throw new Error('Not implemented'); } }\n`,
    'template.ts': `export interface TemplatePort { run(): void; }\nconst text = \`\n// solid-ignore(SOLID-L01): template tail\n\`;\nexport class TemplateRefusal implements TemplatePort { run(): void { throw new Error('Not implemented'); } }\n`,
    'real.ts': `export interface RealPort { run(): void; }\nexport class RealRefusal implements RealPort {\n  // solid-ignore(SOLID-L01): real line comment\n  run(): void { throw new Error('Not implemented'); }\n}\n`,
    'block.ts': `export interface BlockPort { run(): void; }\nexport class BlockRefusal implements BlockPort {\n  /* solid-ignore(SOLID-L01): real block comment */\n  run(): void { throw new Error('Not implemented'); }\n}\n`,
  };
  for (const [file, text] of Object.entries(sources)) await fs.writeFile(path.join(root, file), text);

  const report = await checkSolid({ repoRoot: root, scanAll: true, failOn: 'error' });
  assert.equal(report.analysisStatus, 'complete');
  assert.deepEqual(report.findings.map(item => [item.file, item.symbol]), [
    ['attribute.tsx', 'AttributeRefusal.run'],
    ['jsx.tsx', 'JsxRefusal.run'],
    ['string.ts', 'StringRefusal.run'],
    ['template.ts', 'TemplateRefusal.run'],
  ]);
  assert.deepEqual(report.suppressed.map(item => [item.file, item.symbol, item.departure?.type]), [
    ['block.ts', 'BlockRefusal.run', 'inline'],
    ['real.ts', 'RealRefusal.run', 'inline'],
  ]);
  assert.equal(report.exitCode, 1);
});
