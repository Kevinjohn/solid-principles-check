import path from 'node:path';
import { parseInlineIgnores } from '../../core/departures.mjs';
import {
  createFileIR,
  createStructuralIR,
  isCompositionRootPath,
  isGeneratedSource,
  isTestFilePath,
} from '../../core/ir.mjs';
import { buildGenericRepoIndex, extractGenericImports } from './imports.mjs';
import { extractGenericSymbols } from './symbols.mjs';

const EXTENSION_LANGUAGE = Object.freeze({
  '.py': 'python',
  '.go': 'go',
  '.php': 'php',
  '.java': 'java',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.rs': 'rust',
  '.kt': 'kotlin',
  '.swift': 'swift',
});

const GENERIC_STUB_STATEMENT_RE =
  /^(?:raise\s+NotImplementedError\b|throw\s+new\s+(?:UnsupportedOperationException|NotImplementedException)\b|unimplemented!\s*\(|todo!\s*\(|panic\(\s*["']not implemented["']\s*\)|fatalError\(\s*["']not implemented["']\s*\))/i;

const ABSTRACT_CONTEXT_RE =
  /@(?:abc\.)?abstractmethod\b|\babstract\s+(?:class|def|func|fn|public|protected|virtual)\b|\btrait\s+\w+|\binterface\s+\w+|\bprotocol\s+\w+/i;

const GENERIC_SWITCH_RE = /^\s*(?:switch|match)(?:\s+|\s*\()([^:{)]+)/;
const GENERIC_CASE_RE = /^\s*(?:case\b|when\b)/;
const QUOTED_LITERAL_RE = /["']([A-Za-z0-9_.-]+)["']/g;

function isCommentOrBlank(trimmed) {
  return (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*')
  );
}

function advanceSwitchTracker(activeSwitch, line, trimmed, lineNum, relPath, switches) {
  const switchMatch = GENERIC_SWITCH_RE.exec(line);
  if (switchMatch) {
    if (activeSwitch && activeSwitch.branchCount > 0) switches.push(activeSwitch);
    return {
      kind: 'switch',
      discriminant: switchMatch[1].trim(),
      branchCount: 0,
      matchedLiterals: [],
      isExhaustiveNeverDefault: false,
      line: lineNum,
      endLine: lineNum,
      inFunction: path.basename(relPath),
    };
  }

  if (!activeSwitch) return null;

  if (GENERIC_CASE_RE.test(line)) {
    activeSwitch.branchCount += 1;
    activeSwitch.endLine = lineNum;
    for (const m of line.matchAll(QUOTED_LITERAL_RE)) {
      activeSwitch.matchedLiterals.push(m[1]);
    }
    return activeSwitch;
  }
  if (trimmed === '}' && activeSwitch.branchCount > 0) {
    switches.push(activeSwitch);
    return null;
  }
  return activeSwitch;
}

function maskBlockCommentsAndDocstrings(language, lines) {
  if (language !== 'python') return lines;
  const masked = [];
  let inTriple = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const tripleCount = (trimmed.match(/"""|'''/g) ?? []).length;
    if (tripleCount % 2 === 1) {
      inTriple = !inTriple;
      masked.push('');
      continue;
    }
    if (inTriple || tripleCount >= 2) {
      masked.push('');
      continue;
    }
    masked.push(line);
  }
  return masked;
}

function analyzeGenericFile(relPath, sourceText, repoIndex) {
  const ext = path.extname(relPath).toLowerCase();
  const language = EXTENSION_LANGUAGE[ext] ?? 'generic';
  const rawLines = sourceText.split(/\r?\n/);
  const lines = maskBlockCommentsAndDocstrings(language, rawLines);

  let codeLines = 0;
  const genericSignals = [];
  const switches = [];
  let activeSwitch = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (isCommentOrBlank(trimmed)) continue;
    codeLines += 1;

    if (GENERIC_STUB_STATEMENT_RE.test(trimmed)) {
      const recentWindow = lines.slice(Math.max(0, idx - 4), idx).join('\n');
      if (!ABSTRACT_CONTEXT_RE.test(recentWindow)) {
        genericSignals.push({ ruleId: 'SOLID-L01', line: idx + 1, snippet: trimmed });
      }
    }

    activeSwitch = advanceSwitchTracker(activeSwitch, line, trimmed, idx + 1, relPath, switches);
  }

  if (activeSwitch && activeSwitch.branchCount > 0) switches.push(activeSwitch);

  const imports = extractGenericImports({ relPath, language, lines, repoIndex });
  const { functions, interfaces, ambientCouplings } = extractGenericSymbols(language, lines);

  return createFileIR({
    path: relPath,
    language,
    adapter: 'generic',
    totalLines: lines.length,
    codeLines,
    isTest: isTestFilePath(relPath),
    isGenerated: isGeneratedSource(sourceText),
    isCompositionRoot: isCompositionRootPath(relPath),
    imports,
    interfaces,
    functions,
    switches,
    ambientCouplings,
    genericSignals,
    inlineIgnores: parseInlineIgnores(sourceText),
  });
}

export const genericAdapter = Object.freeze({
  id: 'generic',
  extensions: [],
  isFallback: true,
  canHandleExtension(ext) {
    return Object.hasOwn(EXTENSION_LANGUAGE, ext);
  },
  async analyze({ files, allRepoFiles = files, sourceMap }) {
    const repoIndex = buildGenericRepoIndex(allRepoFiles, sourceMap);
    const fileIRs = [];
    for (const relPath of files) {
      const sourceText = sourceMap.get(relPath);
      if (typeof sourceText !== 'string') continue;
      if (!Object.hasOwn(EXTENSION_LANGUAGE, path.extname(relPath).toLowerCase())) continue;
      fileIRs.push(analyzeGenericFile(relPath, sourceText, repoIndex));
    }
    return createStructuralIR(fileIRs);
  },
});
