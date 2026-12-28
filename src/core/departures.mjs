import { matchesAnyGlob } from './glob.mjs';

const LINE_COMMENT_IGNORE_RE =
  /^(?:\/\/|#)\s*solid-ignore(-file)?\(\s*(SOLID-[SOLDI]\d{2}|\*)\s*\)\s*:\s*(.+)$/i;

const BLOCK_COMMENT_IGNORE_RE =
  /^\/\*\*?\s*solid-ignore(-file)?\(\s*(SOLID-[SOLDI]\d{2}|\*)\s*\)\s*:\s*([\s\S]+?)\s*\*\/$/i;

function parseCommentDirective(commentText, lineNumber) {
  const trimmed = commentText.trim();
  const lineMatch = LINE_COMMENT_IGNORE_RE.exec(trimmed);
  if (lineMatch) {
    const reason = lineMatch[3].trim();
    if (!reason) return null;
    return {
      ruleId: lineMatch[2].toUpperCase(),
      reason,
      fileWide: Boolean(lineMatch[1]),
      line: lineNumber,
    };
  }

  const blockMatch = BLOCK_COMMENT_IGNORE_RE.exec(trimmed);
  if (blockMatch) {
    const reason = blockMatch[3].replace(/\s*\*\s*/g, ' ').trim();
    if (!reason) return null;
    return {
      ruleId: blockMatch[2].toUpperCase(),
      reason,
      fileWide: Boolean(blockMatch[1]),
      line: lineNumber,
    };
  }

  return null;
}

/**
 * Parses inline directives from AST-extracted comment tokens (preferred: never matches string literals).
 */
export function parseInlineIgnoresFromComments(comments) {
  const ignores = [];
  for (const comment of comments) {
    const parsed = parseCommentDirective(comment.text, comment.line);
    if (parsed) ignores.push(parsed);
  }
  return ignores;
}

/**
 * Fallback line-anchored parser for generic/non-AST languages: only matches standalone comment lines
 * (cannot be triggered by string literals mid-line).
 */
export function parseInlineIgnores(sourceText) {
  const ignores = [];
  const lines = sourceText.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx].trim();
    if (!trimmed.startsWith('//') && !trimmed.startsWith('#') && !trimmed.startsWith('/*')) {
      continue;
    }
    const parsed = parseCommentDirective(trimmed, idx + 1);
    if (parsed) ignores.push(parsed);
  }

  return ignores;
}

function matchInlineIgnore(finding, fileIR) {
  if (!fileIR || !fileIR.inlineIgnores || fileIR.inlineIgnores.length === 0) {
    return null;
  }

  const endLine = finding.endLine || finding.line;
  for (const directive of fileIR.inlineIgnores) {
    const ruleMatches = directive.ruleId === '*' || directive.ruleId === finding.ruleId;
    if (!ruleMatches) continue;

    if (directive.fileWide) {
      return { type: 'inline-file', reason: directive.reason, line: directive.line };
    }
    // Wildcard line-level ignores stay tightly anchored near the finding's start line
    // so a single-line `solid-ignore(*)` never suppresses an entire class or file.
    const maxLine = directive.ruleId === '*' ? finding.line + 1 : endLine;
    if (directive.line >= finding.line - 2 && directive.line <= maxLine) {
      return { type: 'inline', reason: directive.reason, line: directive.line };
    }
  }

  return null;
}

function matchConfigDeparture(finding, departures) {
  for (const dep of departures) {
    const ruleMatches = dep.rule === '*' || dep.rule === finding.ruleId;
    if (!ruleMatches) continue;
    if (!matchesAnyGlob(finding.file, [dep.path])) continue;
    if (dep.symbol && finding.symbol !== dep.symbol) continue;
    return {
      type: 'config',
      id: dep.id,
      reason: dep.reason,
    };
  }
  return null;
}

export function applyDepartures(findings, fileIRMap, configDepartures = []) {
  const active = [];
  const suppressed = [];

  for (const finding of findings) {
    const fileIR = fileIRMap.get(finding.file);
    const matched = matchInlineIgnore(finding, fileIR) ?? matchConfigDeparture(finding, configDepartures);
    if (matched) {
      suppressed.push({
        ...finding,
        departure: matched,
      });
    } else {
      active.push(finding);
    }
  }

  return { active, suppressed };
}
