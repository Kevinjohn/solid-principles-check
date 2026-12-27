#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderRulesMarkdown } from '../src/core/explain.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_PATH = path.join(REPO_ROOT, 'docs/RULES.md');

await fs.writeFile(OUT_PATH, renderRulesMarkdown(), 'utf8');
process.stdout.write(`Generated ${OUT_PATH}\n`);
