import fs from 'node:fs/promises';
import { computeFingerprint, RULE_CATALOG } from '../core/ir.mjs';

const MAX_CONTEXT_CHARS = 36000;
const MAX_SHARDS = 4;
const VALID_PRINCIPLES = new Set(['S', 'O', 'L', 'I', 'D']);
const VALID_IMPACTS = new Set(['high', 'medium', 'low']);

const REVIEWER_SYSTEM_PROMPT = `You are a pragmatic Principal Software Architect performing a read-only SOLID principles PR review.
Apply these strict anti-dogma filters to EVERY candidate:
1. Concrete harm test: name a real bug, testability failure, or maintenance cost caused by this PR. Never flag textbook SOLID violations with zero practical harm.
2. YAGNI test: NEVER recommend extracting an interface for a single stable concrete implementation unless it crosses an I/O, external, or testing seam.
3. Closed-union test: NEVER flag an exhaustive switch over a small closed discriminated union.
4. Scope test: ONLY critique code touched or directly coupled to this PR.

Return strict JSON ONLY matching:
{
  "candidates": [
    {
      "ruleId": "SOLID-S01",
      "principle": "S",
      "impact": "high" | "medium" | "low",
      "file": "path/to/file.ts",
      "line": 42,
      "endLine": 80,
      "symbol": "ClassName.method",
      "message": "Concise concrete finding",
      "evidence": ["path:line detail"],
      "whyItHurts": "Concrete failure mode or maintenance cost",
      "minimalRefactor": "Minimal actionable refactor"
    }
  ],
  "dismissedSignals": [
    { "ruleId": "SOLID-O01", "file": "path/to/file.ts", "line": 10, "reason": "1-line dismissal reason" }
  ]
}`;

const HOSTILE_VERIFIER_SYSTEM_PROMPT = `You are an adversarial code review verifier. Your job is to DISPROVE false-positive SOLID findings.
For each candidate finding, try hard to disprove it by checking:
- Is this actually one cohesive actor or an intentional composition root / factory / infra adapter / null object?
- Would the suggested refactor add speculative indirection without a real seam or second implementation (YAGNI)?
- Is this an exhaustive closed union where switch is cleaner than polymorphism?
- Does the evidence actually appear in the provided diff context?

Mark a candidate "verified" ONLY if it survives your adversarial scrutiny with clear concrete harm.
Return strict JSON ONLY matching:
{
  "verdicts": [
    { "index": 0, "verdict": "verified" | "disproved", "reason": "1-line rationale" }
  ]
}`;

export async function loadDefaultRubrics() {
  try {
    return await fs.readFile(new URL('../../skills/solid-pr-review/rubrics.md', import.meta.url), 'utf8');
  } catch {
    return '';
  }
}

function subsystemKeyForFile(filePath) {
  const parts = String(filePath).split('/');
  if (parts.length <= 1) return '.';
  return parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0];
}

function buildCompactReviewPayload(baseResult, allowedFileSet = null, maxChars = MAX_CONTEXT_CHARS) {
  const prep = baseResult.prepareContext ?? {};
  const changedEntries = Object.entries(prep.changedContext ?? {}).filter(
    ([filePath]) => !allowedFileSet || allowedFileSet.has(filePath),
  );
  const filesPayload = [];
  const truncatedFiles = [];
  let usedChars = 0;

  for (const [filePath, meta] of changedEntries) {
    const excerpt = typeof meta.diffExcerpt === 'string' ? meta.diffExcerpt.slice(0, 3500) : null;
    const entry = {
      file: filePath,
      language: meta.language,
      codeLines: meta.codeLines,
      classes: meta.classes,
      interfaces: meta.interfaces,
      functions: meta.functions,
      diffExcerpt: excerpt,
    };
    const serializedLen = JSON.stringify(entry).length;
    if (usedChars + serializedLen > maxChars && filesPayload.length > 0) {
      truncatedFiles.push(filePath);
      continue;
    }
    usedChars += serializedLen;
    filesPayload.push(entry);
  }

  const mechanicalFindings = baseResult.findings
    .filter((f) => !allowedFileSet || allowedFileSet.has(f.file))
    .map((f) => ({
      ruleId: f.ruleId,
      principle: f.principle,
      tier: f.tier,
      file: f.file,
      line: f.line,
      symbol: f.symbol,
      message: f.message,
    }));

  return {
    payload: {
      mode: baseResult.mode,
      diff: baseResult.diff,
      mechanicalFindings,
      changedFiles: filesPayload,
      deletedFiles: prep.deletedFiles ?? [],
    },
    truncatedFiles,
  };
}

function buildSubsystemShards(baseResult) {
  const changedPaths = Object.keys(baseResult.prepareContext?.changedContext ?? {});
  const bySubsystem = new Map();
  for (const filePath of changedPaths) {
    const key = subsystemKeyForFile(filePath);
    if (!bySubsystem.has(key)) bySubsystem.set(key, []);
    bySubsystem.get(key).push(filePath);
  }

  const groups = [...bySubsystem.entries()].sort((a, b) => b[1].length - a[1].length);
  if (groups.length <= 1) return null;

  // Merge smallest tail groups into at most MAX_SHARDS buckets so cost stays bounded.
  const shards = groups.slice(0, MAX_SHARDS).map(([name, files]) => ({ name, files: [...files] }));
  for (let i = MAX_SHARDS; i < groups.length; i += 1) {
    shards[shards.length - 1].files.push(...groups[i][1]);
  }
  return shards;
}

function normalizeCandidate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const principle = String(raw.principle ?? '').toUpperCase();
  const impact = String(raw.impact ?? 'low').toLowerCase();
  if (!VALID_PRINCIPLES.has(principle) || !VALID_IMPACTS.has(impact)) return null;
  if (typeof raw.file !== 'string' || !raw.file.trim() || typeof raw.message !== 'string' || !raw.message.trim()) {
    return null;
  }

  const ruleId =
    typeof raw.ruleId === 'string' && Object.hasOwn(RULE_CATALOG, raw.ruleId.toUpperCase())
      ? raw.ruleId.toUpperCase()
      : `SOLID-${principle}01`;
  const meta = RULE_CATALOG[ruleId];
  const line = Math.max(1, Number(raw.line) || 1);
  const endLine = Math.max(line, Number(raw.endLine) || line);
  const severity = impact === 'high' ? 'error' : impact === 'medium' ? 'warning' : 'note';
  const tier = impact === 'high' ? 'rule' : 'signal';

  return {
    id: computeFingerprint({ ruleId, file: raw.file.trim(), symbol: raw.symbol ?? null, detailKey: `llm:${line}` }),
    ruleId,
    principle,
    tier,
    severity,
    impact,
    title: meta?.title ?? `SOLID (${principle}) Semantic Finding`,
    source: 'llm',
    verdict: impact === 'low' ? 'unverified-low' : 'pending',
    file: raw.file.trim(),
    line,
    endLine,
    symbol: typeof raw.symbol === 'string' ? raw.symbol : null,
    delta: 'new',
    message: raw.message.trim(),
    evidence: Array.isArray(raw.evidence) ? raw.evidence.map(String) : [],
    whyItHurts: typeof raw.whyItHurts === 'string' ? raw.whyItHurts.trim() : '',
    minimalRefactor: typeof raw.minimalRefactor === 'string' ? raw.minimalRefactor.trim() : '',
  };
}

function recomputeSummary(active, suppressed, resolved) {
  const byPrinciple = { S: 0, O: 0, L: 0, I: 0, D: 0 };
  let laws = 0;
  let rules = 0;
  let signals = 0;

  for (const item of active) {
    byPrinciple[item.principle] = (byPrinciple[item.principle] ?? 0) + 1;
    if (item.tier === 'law') laws += 1;
    else if (item.tier === 'rule') rules += 1;
    else signals += 1;
  }

  return {
    totalActive: active.length,
    laws,
    rules,
    signals,
    suppressed: suppressed.length,
    resolved: resolved.length,
    byPrinciple,
  };
}

function computeShouldFail(findings, failOn) {
  if (failOn === 'error') return findings.some((f) => f.tier === 'law');
  if (failOn === 'warning') return findings.some((f) => f.tier === 'law' || f.tier === 'rule');
  return false;
}

async function executePass1Shards({ baseResult, llmClient, systemPrompt, mode, maxContextChars }) {
  const initial = buildCompactReviewPayload(baseResult, null, maxContextChars);
  const shouldShard = mode === 'sharded-by-subsystem' || initial.truncatedFiles.length > 0;
  const shards = shouldShard ? buildSubsystemShards(baseResult) : null;

  if (!shards) {
    const pass1 = await llmClient.callJson({
      system: systemPrompt,
      user: `Review the following pre-indexed SOLID signals and PR diff context:\n\n${JSON.stringify(initial.payload, null, 2)}`,
    });
    return {
      shardCount: 1,
      allChangedFiles: initial.payload.changedFiles,
      truncatedFiles: initial.truncatedFiles,
      rawCandidates: Array.isArray(pass1?.candidates) ? pass1.candidates.map(normalizeCandidate).filter(Boolean) : [],
      dismissedSignals: Array.isArray(pass1?.dismissedSignals) ? [...pass1.dismissedSignals] : [],
    };
  }

  const shardBuilt = shards.map((s) => ({
    name: s.name,
    ...buildCompactReviewPayload(baseResult, new Set(s.files), maxContextChars),
  }));

  const responses = await Promise.all(
    shardBuilt.map((s) =>
      llmClient.callJson({
        system: systemPrompt,
        user: `Review subsystem shard "${s.name}" using the pre-indexed SOLID signals and PR diff context:\n\n${JSON.stringify(s.payload, null, 2)}`,
      }),
    ),
  );

  const seenCand = new Set();
  const rawCandidates = [];
  const dismissedSignals = [];
  const allChangedFiles = [];
  const truncatedFiles = [];

  for (let i = 0; i < shardBuilt.length; i += 1) {
    allChangedFiles.push(...shardBuilt[i].payload.changedFiles);
    truncatedFiles.push(...shardBuilt[i].truncatedFiles);
    const res = responses[i];
    for (const raw of Array.isArray(res?.candidates) ? res.candidates : []) {
      const normalized = normalizeCandidate(raw);
      if (!normalized) continue;
      const key = `${normalized.ruleId}::${normalized.file}::${normalized.line}`;
      if (seenCand.has(key)) continue;
      seenCand.add(key);
      rawCandidates.push(normalized);
    }
    if (Array.isArray(res?.dismissedSignals)) {
      dismissedSignals.push(...res.dismissedSignals);
    }
  }

  return { shardCount: shardBuilt.length, allChangedFiles, truncatedFiles, rawCandidates, dismissedSignals };
}

async function runHostileVerification({ llmClient, needsVerification, changedFiles, dismissedSignals }) {
  const relevantFileSet = new Set(needsVerification.map((c) => c.file));
  const focusedFiles = changedFiles.filter((f) => relevantFileSet.has(f.file));
  const pass2 = await llmClient.callJson({
    system: HOSTILE_VERIFIER_SYSTEM_PROMPT,
    user: JSON.stringify(
      {
        candidates: needsVerification.map((c, index) => ({ index, ...c })),
        changedFiles: focusedFiles.length > 0 ? focusedFiles : changedFiles,
      },
      null,
      2,
    ),
  });

  const verdictByIndex = new Map();
  for (const v of Array.isArray(pass2?.verdicts) ? pass2.verdicts : []) {
    verdictByIndex.set(Number(v.index), v);
  }

  const verified = [];
  let disprovedCount = 0;
  for (let i = 0; i < needsVerification.length; i += 1) {
    const candidate = needsVerification[i];
    const v = verdictByIndex.get(i);
    if (v && v.verdict === 'verified') {
      verified.push({ ...candidate, verdict: 'verified' });
    } else {
      disprovedCount += 1;
      dismissedSignals.push({
        ruleId: candidate.ruleId,
        file: candidate.file,
        line: candidate.line,
        reason: `Hostile verifier disproved: ${v?.reason ?? 'insufficient concrete harm'}`,
      });
    }
  }
  return { verified, disprovedCount };
}

/**
 * Executes the 2-pass Layer 2 semantic SOLID review (Reviewer -> Fresh Hostile Verifier)
 * with automatic subsystem sharding for large PRs and explicit truncation visibility.
 */
export async function runTwoPassReview({
  baseResult,
  llmClient,
  rubricsText = '',
  force = false,
  maxContextChars = MAX_CONTEXT_CHARS,
}) {
  const mode = baseResult.prepareContext?.recommendedReviewMode ?? 'single-pass';
  if (!force && mode === 'skip-clean') {
    return {
      ...baseResult,
      llmReview: {
        provider: llmClient.provider,
        model: llmClient.model,
        skipped: true,
        reason: 'skip-clean',
        passes: 0,
        shards: 0,
        verifiedCount: 0,
        disprovedCount: 0,
        truncatedFiles: [],
        dismissedSignals: [],
      },
    };
  }

  const rubricsSection = rubricsText ? `\n\n## Pragmatic SOLID Rubrics\n${rubricsText}` : '';
  const systemPrompt = `${REVIEWER_SYSTEM_PROMPT}${rubricsSection}`;

  const pass1Out = await executePass1Shards({ baseResult, llmClient, systemPrompt, mode, maxContextChars });
  const needsVerification = pass1Out.rawCandidates.filter((c) => c.impact === 'high' || c.impact === 'medium');
  const lowCandidates = pass1Out.rawCandidates.filter((c) => c.impact === 'low');

  let verifiedHighMedium = [];
  let disprovedCount = 0;
  let passes = 1;

  if (needsVerification.length > 0) {
    passes = 2;
    const verification = await runHostileVerification({
      llmClient,
      needsVerification,
      changedFiles: pass1Out.allChangedFiles,
      dismissedSignals: pass1Out.dismissedSignals,
    });
    verifiedHighMedium = verification.verified;
    disprovedCount = verification.disprovedCount;
  }

  const semanticFindings = [...verifiedHighMedium, ...lowCandidates];
  const existingKeys = new Set(baseResult.findings.map((f) => `${f.ruleId}::${f.file}::${f.line}`));
  const uniqueSemantic = semanticFindings.filter((f) => !existingKeys.has(`${f.ruleId}::${f.file}::${f.line}`));

  const mergedFindings = [...baseResult.findings, ...uniqueSemantic];
  const updatedSummary = recomputeSummary(mergedFindings, baseResult.suppressed, baseResult.resolved ?? []);

  return {
    ...baseResult,
    shouldFail: computeShouldFail(mergedFindings, baseResult.failOn),
    summary: updatedSummary,
    findings: mergedFindings,
    llmReview: {
      provider: llmClient.provider,
      model: llmClient.model,
      skipped: false,
      passes,
      shards: pass1Out.shardCount,
      verifiedCount: verifiedHighMedium.length,
      lowCount: lowCandidates.length,
      disprovedCount,
      truncatedFiles: pass1Out.truncatedFiles,
      dismissedSignals: pass1Out.dismissedSignals,
    },
  };
}
