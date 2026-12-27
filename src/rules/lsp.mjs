import { createFinding } from '../core/ir.mjs';

/**
 * Resolves known contract member names for a class's extends/implements targets
 * by inspecting the current file and its resolved local imports.
 */
function resolveContractMembers(file, cls, headIR) {
  const targetNames = [];
  if (cls.extendsName) targetNames.push(cls.extendsName);
  for (const impl of cls.implementsNames) targetNames.push(impl);

  if (targetNames.length === 0) {
    return { knownMembers: new Set(), resolvedCount: 0, totalTargets: 0 };
  }

  const candidateFiles = [file];
  for (const imp of file.imports) {
    if (imp.resolvedPath) {
      const targetFile = headIR.byPath.get(imp.resolvedPath);
      if (targetFile) candidateFiles.push(targetFile);
    }
  }

  const knownMembers = new Set();
  let resolvedCount = 0;

  for (const name of targetNames) {
    let found = false;
    for (const f of candidateFiles) {
      const iface = f.interfaces.find((i) => i.name === name);
      if (iface) {
        found = true;
        for (const m of iface.methods) knownMembers.add(m);
        for (const p of iface.properties) knownMembers.add(p);
      }
      const baseCls = f.classes.find((c) => c.name === name);
      if (baseCls) {
        found = true;
        for (const m of baseCls.methods) {
          if (!m.isPrivate && !m.isStatic) knownMembers.add(m.name);
        }
      }
      if (found) break;
    }
    if (found) resolvedCount += 1;
  }

  return { knownMembers, resolvedCount, totalTargets: targetNames.length };
}

function classifyMethodContractConfidence(cls, method, contractInfo) {
  if (method.isPrivate) return 'none';
  if (method.hasOverrideKeyword) return 'confirmed';
  if (contractInfo.knownMembers.has(method.name)) return 'confirmed';
  // If every base/implemented type was resolved and this method isn't on any of them, it is NOT a contract method!
  if (contractInfo.totalTargets > 0 && contractInfo.resolvedCount === contractInfo.totalTargets) {
    return 'none';
  }
  // External/unresolved base or interface: cannot prove contract membership statically -> advisory signal only.
  if (contractInfo.totalTargets > 0) {
    return 'uncertain';
  }
  return 'none';
}

export const lspRefusedBequestRule = Object.freeze({
  id: 'SOLID-L01',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      // Generic (non-AST) stub signals are ALWAYS advisory signals, never CI-blocking laws!
      for (const gs of file.genericSignals ?? []) {
        if (gs.ruleId !== 'SOLID-L01') continue;
        findings.push(
          createFinding({
            ruleId: 'SOLID-L01',
            tierOverride: 'signal',
            file: file.path,
            line: gs.line,
            symbol: `${file.path}:${gs.line}`,
            message: `Unimplemented placeholder "${gs.snippet}" detected (advisory signal — verify whether this violates a subtype contract).`,
            whyItHurts:
              'If this placeholder sits on a concrete subtype/implementation, callers holding the base contract may hit runtime crashes.',
            minimalRefactor:
              'If intentional on an abstract base/trait, mark abstract or document; if on a concrete subtype, narrow the interface.',
          }),
        );
      }

      for (const cls of file.classes) {
        if (cls.isAbstract) continue;
        const contractInfo = resolveContractMembers(file, cls, headIR);

        for (const method of cls.methods) {
          if (method.isAbstract || method.isStatic) continue;
          if (!method.throwsNotImplemented) continue;

          const confidence = classifyMethodContractConfidence(cls, method, contractInfo);
          if (confidence === 'none') continue;

          const contract = cls.extendsName || cls.implementsNames.join(', ') || 'base contract';
          findings.push(
            createFinding({
              ruleId: 'SOLID-L01',
              tierOverride: confidence === 'confirmed' ? 'law' : 'signal',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              message: `"${cls.name}.${method.name}" throws NotImplemented/Unsupported while inheriting from ${contract}.`,
              whyItHurts:
                'Callers holding the base type or interface cannot safely substitute this subtype without hitting runtime crashes.',
              minimalRefactor:
                'Split the capability into a narrower interface (ISP) or stop inheriting from a base type whose contract this class cannot honor.',
            }),
          );
        }
      }
    }

    return findings;
  },
});

export const lspContractBypassRule = Object.freeze({
  id: 'SOLID-L02',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const cls of file.classes) {
        if (cls.isAbstract) continue;
        const contractInfo = resolveContractMembers(file, cls, headIR);

        for (const method of cls.methods) {
          if (method.isAbstract || method.isStatic) continue;
          if (!method.contractBypass) continue;

          const confidence = classifyMethodContractConfidence(cls, method, contractInfo);
          if (confidence === 'none') continue;

          findings.push(
            createFinding({
              ruleId: 'SOLID-L02',
              tierOverride: confidence === 'confirmed' ? 'law' : 'signal',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              message: `"${cls.name}.${method.name}" bypasses contract type checking (${method.contractBypass}).`,
              whyItHurts:
                'Silencing type-checker diagnostics on an override hides incompatible parameter or return contracts that break substitutability.',
              minimalRefactor:
                'Align the override signature and return type with the base contract, or adjust the abstraction cleanly.',
            }),
          );
        }
      }
    }

    return findings;
  },
});

export const lspBehavioralNarrowingRule = Object.freeze({
  id: 'SOLID-L03',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const cls of file.classes) {
        if (cls.isAbstract) continue;
        const contractInfo = resolveContractMembers(file, cls, headIR);

        for (const method of cls.methods) {
          if (method.isAbstract || method.isStatic) continue;
          if (method.throwsNotImplemented || method.isEmptyNoop) continue;
          if (method.unusedParams.length === 0) continue;

          const confidence = classifyMethodContractConfidence(cls, method, contractInfo);
          if (confidence !== 'confirmed') continue;

          findings.push(
            createFinding({
              ruleId: 'SOLID-L03',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              worseningMetric: method.unusedParams.length,
              message: `Contract method "${cls.name}.${method.name}" ignores declared parameter(s): ${method.unusedParams.join(', ')}.`,
              whyItHurts:
                'Silently dropping base-contract inputs can violate caller expectations about filtering, scoping, or side effects.',
              minimalRefactor:
                'Verify the subtype truly satisfies the base contract; prefix intentionally unused parameters with "_" or narrow the contract.',
              metrics: { unusedParams: method.unusedParams },
            }),
          );
        }
      }
    }

    return findings;
  },
});

export const lspRules = Object.freeze([lspRefusedBequestRule, lspContractBypassRule, lspBehavioralNarrowingRule]);
