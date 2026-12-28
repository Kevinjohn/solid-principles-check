import path from 'node:path';

/**
 * Zero-dependency glob matcher supporting *, **, ?, and nested {a,b} brace expansion
 * with compiled RegExp memoization.
 */

const REGEX_CACHE = new Map();

export function normalizePath(filePath) {
  const value = String(filePath);
  return (path.sep === '\\' ? value.replaceAll('\\', '/') : value).replace(/^\.\//, '');
}

function expandBraces(pattern, level = 0) {
  if (level > 32) throw new Error('Glob brace nesting exceeds 32 levels.');
  const open = pattern.indexOf('{');
  if (open === -1) return [pattern];

  let depth = 0;
  let close = -1;
  const parts = [];
  let partStart = open + 1;

  for (let i = open; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        parts.push(pattern.slice(partStart, i));
        close = i;
        break;
      }
    } else if (ch === ',' && depth === 1) {
      parts.push(pattern.slice(partStart, i));
      partStart = i + 1;
    }
  }

  if (close === -1) {
    return [pattern];
  }

  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const expanded = [];
  const tails = expandBraces(suffix, level + 1);
  for (const part of parts) {
    const alternatives = expandBraces(part, level + 1);
    if (expanded.length + alternatives.length * tails.length > 1024) throw new Error('Glob has more than 1024 alternatives.');
    for (const tail of tails) {
      for (const inner of alternatives) {
        expanded.push(`${prefix}${inner}${tail}`);
      }
    }
  }
  return expanded;
}

function compileSingleGlob(pattern) {
  let regex = '';
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];

    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }

    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }

    if (/[.+^$|()[\]\\{}]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
    i += 1;
  }

  return regex;
}

export function globToRegExp(pattern) {
  const normalized = normalizePath(pattern);
  const cached = REGEX_CACHE.get(normalized);
  if (cached) return cached;

  const alternatives = expandBraces(normalized).map(compileSingleGlob);
  const compiled = new RegExp(`^(?:${alternatives.join('|')})$`);
  if (REGEX_CACHE.size >= 512) REGEX_CACHE.delete(REGEX_CACHE.keys().next().value);
  REGEX_CACHE.set(normalized, compiled);
  return compiled;
}

export function matchesAnyGlob(relPath, patterns = []) {
  if (!patterns || patterns.length === 0) return false;
  const normalized = normalizePath(relPath);
  let matched = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    const value = negated ? pattern.slice(1) : pattern;
    if (value && globToRegExp(value).test(normalized)) matched = !negated;
  }
  return matched;
}
