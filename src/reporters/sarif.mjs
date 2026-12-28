import fs from 'node:fs';
import path from 'node:path';
import { ruleDocUrl } from '../core/explain.mjs';
import { RULE_CATALOG } from '../core/ir.mjs';

const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
})();

function mapSarifLevel(tier) {
  if (tier === 'law') return 'error';
  if (tier === 'rule') return 'warning';
  return 'note';
}

export function encodeArtifactUri(relPath) {
  return (path.sep === '\\' ? String(relPath).replaceAll('\\', '/') : String(relPath))
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function formatSarifReport(result, options = {}) {
  const toolVersion = typeof options === 'string' ? options : PKG_VERSION;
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
      locations: typeof finding.file === 'string' && finding.file.length > 0 && Number.isInteger(finding.line) && finding.line > 0 ? [
        {
          physicalLocation: {
            artifactLocation: {
              uri: encodeArtifactUri(finding.file),
              uriBaseId: '%SRCROOT%',
            },
            region: {
              startLine: finding.line,
              ...(Number.isInteger(finding.endLine) && finding.endLine >= finding.line ? { endLine: finding.endLine } : {}),
            },
          },
        },
      ] : [],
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
        properties: {
          analysisStatus: result.analysisStatus ?? 'unknown',
          exitCode: result.exitCode ?? null,
          shouldFail: result.shouldFail ?? null,
          coverage: result.coverage ?? null,
          comparison: result.diff ?? null,
          policyImpacts: result.policyImpacts ?? [],
          reviewIncomplete: result.llmReview?.incomplete ?? null,
        },
      },
    ],
  };

  return `${JSON.stringify(sarif, null, 2)}\n`;
}
