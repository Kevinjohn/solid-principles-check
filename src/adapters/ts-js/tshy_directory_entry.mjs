import path from 'node:path';

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function isSourcePath(filePath) {
  return SOURCE_EXTENSIONS.includes(path.posix.extname(filePath).toLowerCase()) &&
    !/\.d\.(?:ts|mts|cts)$/i.test(filePath);
}

function safeRelativeTarget(target) {
  if (typeof target !== 'string' || !target.startsWith('./') || target.includes('\\') || /%2e/i.test(target)) return null;
  const relative = target.slice(2);
  return relative.split('/').some(part => !part || part === '.' || part === '..' || part === 'node_modules')
    ? null : relative;
}

function oneExplicitSource(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value).filter(([condition]) => condition === 'default' || condition === 'source');
  if (entries.length !== 1) return null;
  return oneExplicitSource(entries[0][1]);
}

/** Resolve only a source mapping explicitly declared by tshy metadata. */
export function resolveTshyDirectorySource(pkg, sources, directory, mainPath) {
  const tshy = pkg?.tshy;
  if (!tshy || typeof tshy !== 'object' || !tshy.exports || typeof tshy.exports !== 'object') return null;
  const hasRootBundle = Boolean(tshy.bundle && typeof tshy.bundle['.'] === 'string');
  if (tshy.main !== true && !hasRootBundle) return null;
  let key = '.';
  const visited = new Set();
  while (tshy.bundle && typeof tshy.bundle === 'object' && typeof tshy.bundle[key] === 'string') {
    if (visited.has(key)) return null;
    visited.add(key);
    const next = tshy.bundle[key];
    if (!next.startsWith('.')) return null;
    key = next;
  }
  const target = safeRelativeTarget(oneExplicitSource(tshy.exports[key]));
  if (!target) return null;
  const resolved = path.posix.join(directory, target);
  if (!isSourcePath(resolved) || !sources.has(resolved)) return null;
  const mainStem = path.posix.basename(mainPath).replace(/\.(?:js|jsx|mjs|cjs)$/i, '').replace(/\.min$/i, '');
  return mainStem === path.posix.parse(resolved).name ? resolved : null;
}
