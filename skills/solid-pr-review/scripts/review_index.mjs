// Navigation only. Source lines and the existing citation rules remain authoritative.
const label = value => JSON.stringify(String(value)).replace(/[\u2028\u2029]/g, ' ');

const records = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];

function describe(lead, supplied) {
  if (!supplied(lead.line)) return;
  switch (lead.ruleId) {
    case 'SOLID-I02':
      if (typeof lead.member !== 'string' || typeof lead.parameter !== 'string' ||
          !Number.isSafeInteger(lead.requiredCount) || lead.requiredCount < 2) return;
      return `L${lead.line} — only ${label(lead.member)} read from ${label(lead.parameter)} (${lead.requiredCount} required members)`;
    case 'SOLID-D05':
      return `L${lead.line} — environment access`;
    case 'SOLID-D06':
      if (typeof lead.binding !== 'string' || !supplied(lead.declarationLine) ||
          !['read', 'write', 'read/write'].includes(lead.access)) return;
      return `L${lead.line} — ${lead.access} ${label(lead.binding)} declared at L${lead.declarationLine}`;
  }
}

function examples(lines, title, items) {
  const unique = [...new Set(items)];
  if (!unique.length) return;
  const more = unique.length > 3 ? ` (+${unique.length - 3} more in bundle.json)` : '';
  lines.push(`  - ${title} — ${unique.slice(0, 3).join(', ')}${more}`);
}

export function appendReviewIndex(lines, context, groups) {
  const rows = new Map();
  if (context.evidenceMode !== 'full-local' || !groups.length) return rows;
  lines.push('## Review index', '',
    'Read every assigned file. Check leads against source before drawing conclusions. Cite source lines, not Markdown offsets.', '');
  // Optional navigation hints may be absent or malformed in an imported bundle.
  function supplied(file, line) {
    if (typeof file !== 'string' || !Number.isSafeInteger(line) || line < 1) return false;
    const entry = Object.hasOwn(context.changedContext, file) ? context.changedContext[file] : context.additionalContext?.[file];
    return entry?.sourceLines?.[line - 1]?.line === line;
  }
  for (const group of groups) {
    for (const file of group.files) {
      const entry = context.changedContext[file];
      rows.set(file, lines.length);
      lines.push('- ' + label(file));
      const contracts = [];
      for (const cls of records(entry.classes)) {
        for (const target of records(cls.contracts)) {
          if (target.resolved !== true || !supplied(file, cls.line)) continue;
          if (supplied(target.file, target.line)) contracts.push(`L${cls.line} → ${label(target.file)}:${target.line}`);
          for (const member of records(target.members)) {
            if (member.file !== target.file && supplied(member.file, member.line)) {
              contracts.push(`L${cls.line} → ${label(member.file)}:${member.line}`);
            }
          }
        }
      }
      examples(lines, 'Contracts', contracts);
      examples(lines, 'Calls to declarations', records(entry.callSites)
        .filter(site => supplied(site.file, site.line) && supplied(file, site.declarationLine))
        .map(site => `${label(site.file)}:${site.line} → L${site.declarationLine}`));
      const leads = records(entry.reviewLeads);
      for (const id of ['SOLID-I02', 'SOLID-D05', 'SOLID-D06']) {
        examples(lines, id, leads.filter(lead => lead.ruleId === id)
          .map(lead => describe(lead, line => supplied(file, line))).filter(Boolean));
      }
    }
  }
  lines.push('');
  return rows;
}
