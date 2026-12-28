import fs from 'node:fs';
import { ruleDocUrl } from '../core/explain.mjs';
import { RULE_CATALOG } from '../core/ir.mjs';

const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
})();

function mapSarifLevel(tier) {
  if (tier === 'law') return 'error';
  if (tier === 'rule') return 'warning';
  return 'note';
}

export function encodeArtifactUri(relPath) {
  return String(relPath)
    .replaceAll('\\', '/')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function formatSarifReport(result, toolVersion = PKG_VERSION) {
  const rules = Object.values(RULE_CATALOG).map((meta) => ({
    id: meta.id,
    name: meta.title.replace(/[^A-Za-z0-9]/g, ''),
    helpUri: ruleDocUrl(meta.id),
    shortDescription: { text: meta.title },
    fullDescription: { text: meta.shortDescription },
    defaultConfiguration: { level: mapSarifLevel(meta.tier) },
    properties: {
      principle: meta.principle,
      tier: meta.tier,
      tags: ['solid', `solid-${meta.principle.toLowerCase()}`, meta.tier],
    },
  }));

  const results = result.findings.map((finding) => {
    const rawLine = Number(finding.line);
    const startLine = Number.isFinite(rawLine) ? Math.max(1, Math.trunc(rawLine)) : 1;
    const rawEnd = Number(finding.endLine);
    const endLine = Number.isFinite(rawEnd) ? Math.max(startLine, Math.trunc(rawEnd)) : startLine;
    const textParts = [finding.message];
    if (finding.minimalRefactor) {
      textParts.push(`Suggestion: ${finding.minimalRefactor}`);
    }
    return {
      ruleId: finding.ruleId,
      level: mapSarifLevel(finding.tier),
      message: { text: textParts.join(' ') },
      partialFingerprints: {
        'solidPrinciplesCheck/v1': finding.id,
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: {
              uri: encodeArtifactUri(finding.file),
              uriBaseId: '%SRCROOT%',
            },
            region: {
              startLine,
              endLine,
            },
          },
        },
      ],
      properties: {
        principle: finding.principle,
        tier: finding.tier,
        source: finding.source ?? 'mechanical',
        verdict: finding.verdict ?? 'mechanical',
        delta: finding.delta,
        symbol: finding.symbol,
      },
    };
  });

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'solid-principles-check',
            version: toolVersion,
            informationUri: 'https://github.com/Kevinjohn/solid-principles-check',
            rules,
          },
        },
        originalUriBaseIds: {
          '%SRCROOT%': {
            description: { text: 'Repository root' },
          },
        },
        results,
      },
    ],
  };

  return `${JSON.stringify(sarif, null, 2)}\n`;
}
