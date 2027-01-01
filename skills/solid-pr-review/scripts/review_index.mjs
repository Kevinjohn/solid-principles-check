// Navigation only. Source lines and the existing citation rules remain authoritative.
const label = value => JSON.stringify(String(value)).replace(/[\u2028\u2029]/g, ' ');

const records = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];

function describe(lead, supplied) {
  if (!supplied(lead.line)) return;
  switch (lead.ruleId) {
    case 'SOLID-I02':
      if (typeof lead.member !== 'string' || typeof lead.parameter !== 'string' ||
          !Number.isSafeInteger(lead.requiredCount) || lead.requiredCount < 2) return;
      return `L${lead.line} — single member ${label(lead.member)} from ${label(lead.parameter)} (${lead.requiredCount} required members)`;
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
    'Read every assigned file. These leads are partial navigation hints. Missing hints prove nothing. Verify each against source and cite snapshot line numbers.', '');
  // Optional navigation hints may be absent or malformed in an imported bundle.
  function source(file) {
    if (typeof file !== 'string') return;
    const entry = Object.hasOwn(context.changedContext, file) ? context.changedContext[file]
      : Object.hasOwn(context.additionalContext ?? {}, file) && context.additionalContext[file];
    return entry?.sourceLines;
  }
  function supplied(file, line) {
    return Number.isSafeInteger(line) && line > 0 && source(file)?.[line - 1]?.line === line;
  }
  // Existing class and contract records use compiler lines. A snapshot row
  // can contain extra TypeScript line breaks inside a string or comment.
  const compilerLines = new Map();
  function contractLine({ file, line }) {
    if (!Number.isSafeInteger(line) || line < 1) return;
    const rows = source(file);
    if (!rows) return;
    if (!compilerLines.has(file)) {
      const numbers = [];
      for (const row of rows) {
        numbers.push(row.line);
        for (const _ of row.text.matchAll(/[\r\u2028\u2029]/g)) numbers.push(row.line);
      }
      compilerLines.set(file, numbers);
    }
    return compilerLines.get(file)[line - 1];
  }
  for (const group of groups) {
    for (const file of group.files) {
      const entry = context.changedContext[file];
      rows.set(file, lines.length);
      lines.push('- ' + label(file));
      const contracts = [];
      const inherited = new Map();
      let unresolved = 0;
      let unavailable = 0;
      for (const cls of records(entry.classes)) {
        const origin = contractLine({ file, line: cls.line });
        if (!origin) continue;
        for (const target of records(cls.contracts)) {
          if (target.resolved !== true) {
            unresolved++;
            continue;
          }
          const line = contractLine(target);
          if (line) contracts.push(`L${origin} → ${label(target.file)}:${line}`);
          else unavailable++;
          for (const member of records(target.members)) {
            if (member.file === target.file || typeof member.file !== 'string') continue;
            const key = `L${origin} → ${label(member.file)}`;
            if (!inherited.has(key)) inherited.set(key, null);
            const location = contractLine(member);
            if (location && (!inherited.get(key) || location < inherited.get(key))) {
              inherited.set(key, location);
            }
          }
        }
      }
      for (const [key, line] of inherited) {
        if (line) contracts.push(key + ':' + line);
        else unavailable++;
      }
      examples(lines, 'Contracts', contracts);
      if (unresolved || unavailable) lines.push(`  - Contract gaps — ${unresolved} unresolved, ${unavailable} unavailable`);
      const sites = records(entry.callSites).filter(site => supplied(site.file, site.line) && supplied(file, site.declarationLine));
      const ordinary = sites.filter(site => !Object.hasOwn(site, 'fieldReadLine') && !Object.hasOwn(site, 'constructorWriteLine'));
      const location = site => `${label(site.file)}:${site.line} → L${site.declarationLine}`;
      examples(lines, 'Calls to declarations', ordinary.filter(site => !site.viaContract).map(location));
      examples(lines, 'Possible calls via contract', ordinary.filter(site => site.viaContract === true).map(location));
      examples(lines, 'Calls to methods reading fields assigned by changed constructors',
        sites.filter(site => !site.viaContract && supplied(file, site.fieldReadLine) && supplied(file, site.constructorWriteLine))
          .map(site => `${location(site)} (reads L${site.fieldReadLine}, constructor assignment L${site.constructorWriteLine})`));
      if (Number.isSafeInteger(entry.omittedCallSites) && entry.omittedCallSites > 0) {
        lines.push(`  - Call sites without supplied source — ${entry.omittedCallSites}`);
      }

      const leads = records(entry.reviewLeads);
      if (entry.sourceKind === 'changed' && leads.length) {
        const touched = line => entry.changeRanges.some(r => r.start <= line && line <= r.end) ||
          entry.deletionRanges?.some(r => r.start === line || r.end === line) || entry.bindingLines?.includes(line) ||
          entry.affectedLines?.includes(line);
        const priority = lead => touched(lead.line) ? 0 : touched(lead.declarationLine) ? 1 : 2;
        leads.sort((a, b) => priority(a) - priority(b));
      }
      for (const [id, title] of [['SOLID-I02', 'Structured inputs'], ['SOLID-D05', 'Environment'], ['SOLID-D06', 'Shared bindings']]) {
        examples(lines, title, leads.filter(lead => lead.ruleId === id)
          .map(lead => describe(lead, line => supplied(file, line))).filter(Boolean));
      }
    }
  }
  lines.push('');
  return rows;
}
