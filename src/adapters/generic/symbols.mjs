import { isOptionsLikeTypeName } from '../../core/taxonomy.mjs';

const AMBIENT_PATTERNS = [
  { kind: 'env', re: /\bos\.(?:environ|getenv)\b/ },
  { kind: 'env', re: /\bos\.Getenv\b/ },
  { kind: 'env', re: /\bProcessInfo\.processInfo\.environment\b/ },
  { kind: 'env', re: /\bSystem\.getenv\b/ },
  { kind: 'env', re: /\benv::var(?:_os)?\b/ },
  { kind: 'env', re: /\bEnvironment\.GetEnvironmentVariable\b/ },
  { kind: 'env', re: /\bENV\s*\[/ },
  { kind: 'env', re: /\$_ENV\b|\bgetenv\s*\(/ },
];

const COMPLEXITY_TOKENS_RE = /\b(?:if|elif|else\s+if|for|while|case|catch|except|rescue|and|or)\b|&&|\|\|/g;
const BOOL_PARAM_RE = /(?::\s*(?:bool|boolean|Bool)\b|\b(?:bool|boolean|Bool)\s+\w+|=\s*(?:true|false|True|False)\b)/;

function splitTopLevelParams(paramListStr) {
  if (!paramListStr || !paramListStr.trim()) return [];
  const params = [];
  let depth = 0;
  let current = '';
  for (const ch of paramListStr) {
    if (ch === '(' || ch === '[' || ch === '<' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '>' || ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (current.trim()) params.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) params.push(current.trim());
  return params.filter((p) => !/^(?:&?mut\s+)?(?:self|cls|\*args|\*\*kwargs)$/.test(p));
}

function countBraceDelta(line) {
  const scrubbed = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '');
  let delta = 0;
  for (const ch of scrubbed) {
    if (ch === '{') delta += 1;
    else if (ch === '}') delta -= 1;
  }
  return delta;
}

function findBlockEndLine(lines, startIdx, isIndentBased) {
  if (isIndentBased) {
    const baseIndent = lines[startIdx].search(/\S|$/);
    let endIdx = startIdx;
    for (let i = startIdx + 1; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = lines[i].search(/\S|$/);
      if (indent <= baseIndent) break;
      endIdx = i;
    }
    return endIdx;
  }

  let depth = 0;
  let sawOpen = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    const delta = countBraceDelta(lines[i]);
    if (lines[i].includes('{')) sawOpen = true;
    depth += delta;
    if (sawOpen && depth <= 0) return i;
  }
  return startIdx;
}

function measureBlockBody(lines, startIdx, endIdx) {
  let codeLines = 0;
  let complexity = 1;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    codeLines += 1;
    const matches = trimmed.match(COMPLEXITY_TOKENS_RE);
    if (matches) complexity += matches.length;
  }
  return { codeLines, complexity };
}

function matchFunctionHeader(line, language) {
  const trimmed = line.trim();
  if (language === 'python') {
    const m = /^(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(([^)]*)\)/.exec(trimmed);
    if (!m) return null;
    return { name: m[1], paramsStr: m[2], isPrivate: m[1].startsWith('_'), isConstructor: m[1] === '__init__' };
  }
  if (language === 'ruby') {
    const m = /^def\s+(?:self\.)?([A-Za-z0-9_?!]+)(?:\s*\(([^)]*)\))?/.exec(trimmed);
    if (!m) return null;
    return { name: m[1], paramsStr: m[2] ?? '', isPrivate: m[1].startsWith('_'), isConstructor: m[1] === 'initialize' };
  }
  if (language === 'go') {
    const m = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z0-9_]+)\s*\(([^)]*)\)/.exec(trimmed);
    if (!m) return null;
    return { name: m[1], paramsStr: m[2], isPrivate: /^[a-z_]/.test(m[1]), isConstructor: false };
  }
  if (language === 'rust') {
    const m = /^(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)(?:<[^>]+>)?\s*\(([^)]*)\)/.exec(trimmed);
    if (!m) return null;
    return { name: m[1], paramsStr: m[2], isPrivate: !trimmed.startsWith('pub'), isConstructor: m[1] === 'new' };
  }
  if (language === 'swift') {
    const m = /^(?:(?:public|open|internal|private|fileprivate|override|static|class|final)\s+)*func\s+([A-Za-z0-9_]+)(?:<[^>]+>)?\s*\(([^)]*)\)/.exec(trimmed);
    if (!m) return null;
    return { name: m[1], paramsStr: m[2], isPrivate: /\b(?:private|fileprivate)\b/.test(trimmed), isConstructor: false };
  }
  if (language === 'php') {
    const m = /^(?:(?:public|protected|private|static|final)\s+)*function\s+([A-Za-z0-9_]+)\s*\(([^)]*)\)/.exec(trimmed);
    if (!m) return null;
    return { name: m[1], paramsStr: m[2], isPrivate: /\bprivate\b/.test(trimmed), isConstructor: m[1] === '__construct' };
  }
  if (language === 'kotlin') {
    const m = /^(?:(?:public|protected|private|internal|override|suspend|inline)\s+)*fun\s+(?:<[^>]+>\s+)?([A-Za-z0-9_]+)\s*\(([^)]*)\)/.exec(trimmed);
    if (!m) return null;
    return { name: m[1], paramsStr: m[2], isPrivate: /\bprivate\b/.test(trimmed), isConstructor: false };
  }
  if (language === 'java' || language === 'csharp') {
    const m = /^(?:public|protected|private|internal)\s+(?:(?:static|final|async|virtual|override|synchronized)\s+)*[A-Za-z0-9_<>,?\[\]]+\s+([A-Za-z0-9_]+)\s*\(([^)]*)\)\s*(?:throws\s+[^{]+)?\{?$/.exec(trimmed);
    if (!m) return null;
    return { name: m[1], paramsStr: m[2], isPrivate: /\bprivate\b/.test(trimmed), isConstructor: false };
  }
  return null;
}

function matchInterfaceHeader(line, language) {
  const trimmed = line.trim();
  if (language === 'go') {
    const m = /^type\s+([A-Za-z0-9_]+)\s+interface\s*\{/.exec(trimmed);
    return m ? { name: m[1], exported: /^[A-Z]/.test(m[1]) } : null;
  }
  if (language === 'swift') {
    const m = /^(?:(?:public|open|internal|private)\s+)?protocol\s+([A-Za-z0-9_]+)/.exec(trimmed);
    return m ? { name: m[1], exported: !/\bprivate\b/.test(trimmed) } : null;
  }
  if (language === 'rust') {
    const m = /^(pub(?:\([^)]+\))?\s+)?trait\s+([A-Za-z0-9_]+)/.exec(trimmed);
    return m ? { name: m[2], exported: Boolean(m[1]) } : null;
  }
  if (language === 'python') {
    const m = /^class\s+([A-Za-z0-9_]+)\s*\([^)]*\b(?:Protocol|ABC)\b[^)]*\)\s*:/.exec(trimmed);
    return m ? { name: m[1], exported: !m[1].startsWith('_') } : null;
  }
  if (language === 'java' || language === 'csharp' || language === 'kotlin' || language === 'php') {
    const m = /^(?:(?:public|internal|protected)\s+)?interface\s+([A-Za-z0-9_]+)/.exec(trimmed);
    return m ? { name: m[1], exported: true } : null;
  }
  return null;
}

const INTERFACE_METHOD_RE = Object.freeze({
  python: /^(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/,
  go: /^([A-Za-z0-9_]+)\s*\(/,
  rust: /^(?:async\s+)?fn\s+([A-Za-z0-9_]+)/,
  swift: /^(?:mutating\s+|static\s+)?func\s+([A-Za-z0-9_]+)/,
  php: /^(?:public\s+)?function\s+([A-Za-z0-9_]+)/,
  kotlin: /^(?:suspend\s+)?fun\s+([A-Za-z0-9_]+)/,
});
const DEFAULT_INTERFACE_METHOD_RE = /^(?:[A-Za-z0-9_<>,?\[\]]+\s+)+([A-Za-z0-9_]+)\s*\(/;

function extractInterfaceMethods(lines, startIdx, endIdx, language) {
  const re = INTERFACE_METHOD_RE[language] ?? DEFAULT_INTERFACE_METHOD_RE;
  const methods = [];
  for (let i = startIdx + 1; i <= endIdx; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    const match = re.exec(trimmed);
    if (match && !match[1].startsWith('__')) {
      methods.push(match[1]);
    }
  }
  return [...new Set(methods)];
}

export function extractGenericSymbols(language, lines) {
  const isIndentBased = language === 'python' || language === 'ruby';
  const functions = [];
  const interfaces = [];
  const ambientCouplings = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }

    for (const { kind, re } of AMBIENT_PATTERNS) {
      const m = re.exec(trimmed);
      if (m) {
        ambientCouplings.push({ kind, detail: m[0], line: i + 1, owner: null });
      }
    }

    const ifaceHeader = matchInterfaceHeader(line, language);
    if (ifaceHeader) {
      const endIdx = findBlockEndLine(lines, i, isIndentBased);
      const methods = extractInterfaceMethods(lines, i, endIdx, language);
      interfaces.push({
        name: ifaceHeader.name,
        line: i + 1,
        endLine: endIdx + 1,
        exported: ifaceHeader.exported,
        methods,
        optionalMethods: [],
        properties: [],
        memberCount: methods.length,
        isDataOnly: methods.length === 0,
        isOptionsLike: isOptionsLikeTypeName(ifaceHeader.name),
      });
      continue;
    }

    const fnHeader = matchFunctionHeader(line, language);
    if (fnHeader) {
      // Skip interface method declarations with no body (ending in `;` or missing `{` in brace languages)
      if (!isIndentBased && trimmed.endsWith(';')) continue;
      const endIdx = findBlockEndLine(lines, i, isIndentBased);
      if (!isIndentBased && endIdx === i && !trimmed.includes('{')) continue;

      const { codeLines, complexity } = measureBlockBody(lines, i, endIdx);
      const params = splitTopLevelParams(fnHeader.paramsStr);
      const booleanParamCount = params.filter((p) => BOOL_PARAM_RE.test(p)).length;

      functions.push({
        name: fnHeader.name,
        line: i + 1,
        endLine: endIdx + 1,
        codeLines,
        complexity,
        isExported: !fnHeader.isPrivate && !fnHeader.isConstructor,
        isPrivate: fnHeader.isPrivate,
        isMethod: false,
        isConstructor: fnHeader.isConstructor,
        isTypeGuard: false,
        booleanParamCount,
        positionalParamCount: params.length,
        params: [],
        instanceofChecks: [],
        capabilitySniffs: [],
        importedUsed: [],
        calledIdentifiers: [],
        instantiations: [],
      });
    }
  }

  return { functions, interfaces, ambientCouplings };
}
