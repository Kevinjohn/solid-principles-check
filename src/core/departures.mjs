import { migrationAdvice } from './migration.mjs';
import { RULE_CATALOG } from './ir.mjs';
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
    if (parsed && (parsed.ruleId === '*' || Object.hasOwn(RULE_CATALOG, parsed.ruleId))) {
      ignores.push({ ...parsed, endLine: parsed.line + comment.text.split(/\r?\n/).length - 1 });
    } else if (/^(?:\/\/|\/\*\*?|#)\s*solid-ignore(?:-file)?\(/i.test(comment.text.trim())) {
      const migration = parsed && migrationAdvice(parsed.ruleId);
      ignores.push({ invalid: true, line: comment.line, ...(migration && { requiresMigration: true }), reason: migration || 'Expected a known rule ID or * and a non-empty reason.' });
    }
  }
  return ignores;
}

function matchInlineIgnore(finding, fileIR) {
  if (!fileIR || !fileIR.inlineIgnores || fileIR.inlineIgnores.length === 0) {
    return null;
  }

  for (const directive of fileIR.inlineIgnores) {
    const ruleMatches = directive.ruleId === '*' || directive.ruleId === finding.ruleId;
    if (!ruleMatches) continue;

    if (directive.fileWide) {
      return { type: 'inline-file', reason: directive.reason, line: directive.line };
    }
    if ((directive.endLine ?? directive.line) + 1 === finding.line) {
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
      owner: dep.owner,
      expiresAt: dep.expiresAt,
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
