import { resolveContractMembers, resolveSymbolInScope } from '../core/contracts.mjs';
import { createFinding } from '../core/ir.mjs';
import {
  isNoopClassName,
  isOptionsLikeTypeName,
  LIFECYCLE_HOOK_NAMES,
} from '../core/taxonomy.mjs';

function getClassContractTargets(cls) {
  const targets = [];
  if (cls.extendsName) targets.push(cls.extendsName);
  for (const impl of cls.implementsNames) targets.push(impl);
  return targets;
}

function classifyMethodContractConfidence(cls, method, contractInfo) {
  if (method.isPrivate) return 'none';
  if (method.hasOverrideKeyword) return 'confirmed';
  if (contractInfo.knownMembers.has(method.name)) return 'confirmed';
  if (contractInfo.totalTargets > 0 && contractInfo.resolvedCount === contractInfo.totalTargets) {
    return 'none';
  }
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
        const contractInfo = resolveContractMembers(file, getClassContractTargets(cls), headIR);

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
        const contractInfo = resolveContractMembers(file, getClassContractTargets(cls), headIR);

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
        const contractInfo = resolveContractMembers(file, getClassContractTargets(cls), headIR);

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

export const lspCapabilitySniffingRule = Object.freeze({
  id: 'SOLID-L04',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const fn of file.functions) {
        if (fn.isTypeGuard) continue;
        const seen = new Set();
        for (const sniff of fn.capabilitySniffs ?? []) {
          if (isOptionsLikeTypeName(sniff.paramType)) continue;
          if (/(?:Result|Choices|Intent|Outcome|Response|Request|Context|Metadata|Input|State)$/u.test(sniff.paramType ?? '')) {
            continue;
          }

          // For `'prop' in param`, avoid flagging idiomatic TypeScript discriminated-union narrowing on data types:
          // require the parameter type to resolve to a behavioral interface/class with methods (or use `typeof p.fn === 'function'`).
          if (sniff.kind === 'in-operator') {
            const resolved = resolveSymbolInScope(file, sniff.paramType, headIR);
            const isBehavioralContract = Boolean(
              resolved &&
                ((resolved.kind === 'interface' && !resolved.decl.isDataOnly) || resolved.kind === 'class'),
            );
            if (!isBehavioralContract) continue;
          }

          const key = `${sniff.paramName}:${sniff.memberName}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const exprDesc =
            sniff.kind === 'in-operator'
              ? `'${sniff.memberName}' in ${sniff.paramName}`
              : `typeof ${sniff.paramName}.${sniff.memberName} === 'function'`;

          findings.push(
            createFinding({
              ruleId: 'SOLID-L04',
              file: file.path,
              line: sniff.line,
              symbol: fn.name,
              detailKey: `sniff:${key}`,
              message: `"${fn.name}" probes capability on typed parameter "${sniff.paramName}: ${sniff.paramType}" via (${exprDesc}).`,
              whyItHurts:
                'Runtime feature-sniffing on a typed contract means subtypes are not uniformly substitutable (LSP) or the contract bundles optional capabilities (ISP).',
              minimalRefactor:
                'Model the optional capability as a separate segregated interface or guarantee it on the base contract.',
            }),
          );
        }
      }
    }

    return findings;
  },
});

export const lspSilentNoopOverrideRule = Object.freeze({
  id: 'SOLID-L05',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const cls of file.classes) {
        if (cls.isAbstract || !cls.extendsName) continue;
        if (isNoopClassName(cls.name)) continue;

        const contractInfo = resolveContractMembers(file, [cls.extendsName], headIR);

        for (const method of cls.methods) {
          if (method.isStatic || method.isAbstract || method.isPrivate) continue;
          if (!method.isEmptyNoop) continue;
          if (LIFECYCLE_HOOK_NAMES.has(method.name)) continue;

          const confidence = classifyMethodContractConfidence(cls, method, contractInfo);
          if (confidence !== 'confirmed') continue;

          findings.push(
            createFinding({
              ruleId: 'SOLID-L05',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              message: `Subclass "${cls.name}" overrides "${cls.extendsName}.${method.name}" with an empty no-op body.`,
              whyItHurts:
                'Silently neutralizing an inherited method weakens the base class postcondition and surprises callers expecting base behavior.',
              minimalRefactor:
                'Prefer composition over inheritance or split the base contract so this subtype does not inherit unsupported behavior.',
            }),
          );
        }
      }
    }

    return findings;
  },
});

export const lspRules = Object.freeze([
  lspRefusedBequestRule,
  lspContractBypassRule,
  lspBehavioralNarrowingRule,
  lspCapabilitySniffingRule,
  lspSilentNoopOverrideRule,
]);
