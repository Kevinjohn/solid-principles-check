import { formatJsonReport } from './json.mjs';
import { formatMarkdownReport, STICKY_COMMENT_MARKER } from './markdown.mjs';
import { formatSarifReport } from './sarif.mjs';
import { formatTerminalReport } from './terminal.mjs';

const REPORTERS = Object.freeze({
  terminal: formatTerminalReport,
  json: formatJsonReport,
  markdown: formatMarkdownReport,
  sarif: formatSarifReport,
});

export function formatReport(format, result, options = {}) {
  if (typeof format !== 'string' || !Object.hasOwn(REPORTERS, format)) {
    throw new Error(
      `Unsupported report format "${format}". Expected one of: ${Object.keys(REPORTERS).join(', ')}.`,
    );
  }
  return REPORTERS[format](result, options);
}

export { formatJsonReport, formatMarkdownReport, formatSarifReport, formatTerminalReport, STICKY_COMMENT_MARKER };
