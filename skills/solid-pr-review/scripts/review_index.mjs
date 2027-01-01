// Navigation only. Source lines and the existing citation rules remain authoritative.
const label = value => JSON.stringify(String(value)).replace(/[\u2028\u2029]/g, ' ');

function describe(lead) {
  switch (lead.ruleId) {
    case 'SOLID-I02':
      return `L${lead.line} — only ${label(lead.member)} read from ${label(lead.parameter)} (${lead.requiredCount} required members)`;
    case 'SOLID-D05':
      return `L${lead.line} — environment access`;
    case 'SOLID-D06':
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
  const supplied = file => Object.hasOwn(context.changedContext, file) || Object.hasOwn(context.additionalContext ?? {}, file);
  for (const group of groups) {
    for (const file of group.files) {
      const entry = context.changedContext[file];
      rows.set(file, lines.length);
      lines.push('- ' + label(file));
      const contracts = [];
      for (const cls of entry.classes ?? []) {
        for (const target of cls.contracts ?? []) {
          if (!target.resolved) continue;
          if (supplied(target.file)) contracts.push(`L${cls.line} → ${label(target.file)}:${target.line}`);
          for (const member of target.members) {
            if (member.file !== target.file && supplied(member.file)) {
              contracts.push(`L${cls.line} → ${label(member.file)}:${member.line}`);
            }
          }
        }
      }
      examples(lines, 'Contracts', contracts);
      examples(lines, 'Calls to declarations', (entry.callSites ?? []).map(site =>
        `${label(site.file)}:${site.line} → L${site.declarationLine}`));
      for (const id of ['SOLID-I02', 'SOLID-D05', 'SOLID-D06']) {
        examples(lines, id, (entry.reviewLeads ?? []).filter(lead => lead.ruleId === id).map(describe));
      }
    }
  }
  lines.push('');
  return rows;
}
