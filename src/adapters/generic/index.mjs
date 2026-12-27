import path from 'node:path';
import { parseInlineIgnores } from '../../core/departures.mjs';
import {
  createFileIR,
  createStructuralIR,
  isCompositionRootPath,
  isGeneratedSource,
  isTestFilePath,
} from '../../core/ir.mjs';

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

// Anchored at statement start (ignoring string literals and comments) so prose/strings never match.
const GENERIC_STUB_STATEMENT_RE =
  /^(?:raise\s+NotImplementedError\b|throw\s+new\s+(?:UnsupportedOperationException|NotImplementedException)\b|unimplemented!\s*\(|todo!\s*\(|panic\(\s*["']not implemented["']\s*\))/i;

const ABSTRACT_CONTEXT_RE = /@(?:abc\.)?abstractmethod\b|\babstract\s+(?:class|def|func|fn|public|protected|virtual)\b|\btrait\s+\w+|\binterface\s+\w+/i;

// Requires whitespace or '(' immediately after switch/match so `match_result = fn()` never matches!
const GENERIC_SWITCH_RE = /^\s*(?:switch|match)(?:\s+|\s*\()([^:{)]+)/;
const GENERIC_CASE_RE = /^\s*(?:case\b|when\b)/;

function analyzeGenericFile(relPath, sourceText) {
  const ext = path.extname(relPath).toLowerCase();
  const language = EXTENSION_LANGUAGE[ext] ?? 'generic';
  const lines = sourceText.split(/\r?\n/);

  let codeLines = 0;
  const genericSignals = [];
  const switches = [];
  let activeSwitch = null;
  let inPythonTripleQuote = false;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const trimmed = line.trim();

    if (language === 'python') {
      const tripleCount = (trimmed.match(/"""|'''/g) ?? []).length;
      if (tripleCount % 2 === 1) {
        inPythonTripleQuote = !inPythonTripleQuote;
        continue;
      }
      if (inPythonTripleQuote || tripleCount >= 2) continue;
    }

    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    codeLines += 1;

    if (GENERIC_STUB_STATEMENT_RE.test(trimmed)) {
      const recentWindow = lines.slice(Math.max(0, idx - 4), idx).join('\n');
      if (!ABSTRACT_CONTEXT_RE.test(recentWindow)) {
        genericSignals.push({
          ruleId: 'SOLID-L01',
          line: idx + 1,
          snippet: trimmed,
        });
      }
    }

    const switchMatch = GENERIC_SWITCH_RE.exec(line);
    if (switchMatch) {
      if (activeSwitch && activeSwitch.branchCount > 0) {
        switches.push(activeSwitch);
      }
      activeSwitch = {
        discriminant: switchMatch[1].trim(),
        branchCount: 0,
        isExhaustiveNeverDefault: false,
        line: idx + 1,
        endLine: idx + 1,
        inFunction: path.basename(relPath),
      };
      continue;
    }

    if (activeSwitch) {
      if (GENERIC_CASE_RE.test(line)) {
        activeSwitch.branchCount += 1;
        activeSwitch.endLine = idx + 1;
      } else if (trimmed === '}' && activeSwitch.branchCount > 0) {
        switches.push(activeSwitch);
        activeSwitch = null;
      }
    }
  }

  if (activeSwitch && activeSwitch.branchCount > 0) {
    switches.push(activeSwitch);
  }

  return createFileIR({
    path: relPath,
    language,
    adapter: 'generic',
    totalLines: lines.length,
    codeLines,
    isTest: isTestFilePath(relPath),
    isGenerated: isGeneratedSource(sourceText),
    isCompositionRoot: isCompositionRootPath(relPath),
    imports: [],
    classes: [],
    interfaces: [],
    functions: [],
    switches,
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
  async analyze({ files, sourceMap }) {
    const fileIRs = [];
    for (const relPath of files) {
      const sourceText = sourceMap.get(relPath);
      if (typeof sourceText !== 'string') continue;
      const ext = path.extname(relPath).toLowerCase();
      if (!Object.hasOwn(EXTENSION_LANGUAGE, ext)) continue;
      fileIRs.push(analyzeGenericFile(relPath, sourceText));
    }
    return createStructuralIR(fileIRs);
  },
});
