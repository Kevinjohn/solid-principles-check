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
  if (contractInfo.membersByName?.has(method.name) || contractInfo.knownMembers.has(method.name)) return 'confirmed';
  if (contractInfo.totalTargets > 0 && contractInfo.resolvedCount === contractInfo.totalTargets) {
    return 'none';
  }
  if (contractInfo.totalTargets > 0 || method.hasOverrideKeyword) {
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

      for (const cls of file.classes) {
        const contractInfo = resolveContractMembers(file, getClassContractTargets(cls), headIR, cls.contractEvidence);

        for (const method of cls.methods) {
          if (method.isAbstract || method.isStatic) continue;
          if (!method.throwsNotImplemented) continue;

          const confidence = classifyMethodContractConfidence(cls, method, contractInfo);
          if (confidence === 'none') continue;
          const contractMembers = contractInfo.membersByName?.get(method.name) ?? [];
          if (contractMembers.length > 0 && contractMembers.every((member) => member.optional)) continue;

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
              ...(contractMembers.length > 0
                ? { metrics: { contractFile: contractMembers[0].file, contractLine: contractMembers[0].line, contractOptional: contractMembers[0].optional } }
                : {}),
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
        const contractInfo = resolveContractMembers(file, getClassContractTargets(cls), headIR, cls.contractEvidence);

        for (const method of cls.methods) {
          if (method.isAbstract || method.isStatic) continue;
          if (!method.contractBypass) continue;

          const confidence = classifyMethodContractConfidence(cls, method, contractInfo);
          if (confidence === 'none') continue;
          const contractEvidence = contractInfo.membersByName?.get(method.name) ?? [];
          const incompatibleContract = contractEvidence.find((member) => member.incompatible === true);
          const confirmedIncompatibility = Boolean(incompatibleContract);
          if (confidence === 'confirmed' && !confirmedIncompatibility) continue;

          findings.push(
            createFinding({
              ruleId: 'SOLID-L02',
              tierOverride: confirmedIncompatibility ? 'law' : 'signal',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              message: confirmedIncompatibility
                ? `"${cls.name}.${method.name}" suppresses TypeScript diagnostic TS${incompatibleContract.diagnosticCode} for an incompatible contract signature (${method.contractBypass}).`
                : `"${cls.name}.${method.name}" uses a contract type-check bypass without a confirmed incompatible signature (${method.contractBypass}).`,
              whyItHurts:
                'Silencing type-checker diagnostics on an override hides incompatible parameter or return contracts that break substitutability.',
              minimalRefactor:
                'Align the override signature and return type with the base contract, or adjust the abstraction cleanly.',
              ...(confirmedIncompatibility
                ? { metrics: { diagnosticCode: incompatibleContract.diagnosticCode, diagnosticStart: incompatibleContract.diagnosticStart, diagnosticLength: incompatibleContract.diagnosticLength, contractSignature: incompatibleContract.typeText, contractFile: incompatibleContract.file, contractLine: incompatibleContract.line } }
                : {}),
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
        const contractInfo = resolveContractMembers(file, getClassContractTargets(cls), headIR, cls.contractEvidence);

        for (const method of cls.methods) {
          if (method.isAbstract || method.isStatic) continue;
          if (method.throwsNotImplemented || method.isEmptyNoop) continue;

          const confidence = classifyMethodContractConfidence(cls, method, contractInfo);
          if (confidence !== 'confirmed') continue;

          const contractMembers = contractInfo.membersByName?.get(method.name) ?? [];
          if (contractMembers.length === 0 || contractMembers.every((member) => member.optional)) continue;
          const requiredPositions = new Set(contractMembers.flatMap((member) =>
            (member.parameters?.flat() ?? [])
              .filter((parameter) => !parameter.optional && !parameter.rest)
              .map((parameter) => parameter.index),
          ));
          const unusedParams = (method.parameterBindings ?? [])
            .filter((parameter) => requiredPositions.has(parameter.index) && method.unusedParams.includes(parameter.name))
            .map((parameter) => parameter.name);
          if (unusedParams.length === 0) continue;

          findings.push(
            createFinding({
              ruleId: 'SOLID-L03',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              worseningMetric: unusedParams.length,
              message: `Contract method "${cls.name}.${method.name}" ignores required contract parameter(s): ${unusedParams.join(', ')}.`,
              whyItHurts:
                'Silently dropping base-contract inputs can violate caller expectations about filtering, scoping, or side effects.',
              minimalRefactor:
                'Verify the subtype truly satisfies the base contract; prefix intentionally unused parameters with "_" or narrow the contract.',
              metrics: {
                unusedParams,
                baseParameters: contractMembers.flatMap((member) => member.parameters?.flat() ?? []).filter((parameter) => !parameter.optional && !parameter.rest),
                contractFile: contractMembers[0].file,
                contractLine: contractMembers[0].line,
              },
            }),
          );
        }
      }
    }

    return findings;
  },
});

function indexImplementedCapabilities(headIR) {
  const index = new Map();
  for (const file of headIR.files) {
    if (file.isTest || file.isGenerated) continue;
    for (const cls of file.classes) {
      if (cls.isAbstract) continue;
      for (const target of cls.contractEvidence?.targets ?? []) {
        if (!target.resolved || !['interface', 'type'].includes(target.kind)) continue;
        for (const member of target.members) {
          if (member.optional || !member.parameters.length || !member.contractKey) continue;
          const state = member.declaredOnInstance ? 'declared' : 'missing';
          if (!index.has(member.contractKey)) index.set(member.contractKey, { file: member.file, line: member.line });
          index.get(member.contractKey)[state] ??= { file: file.path, line: cls.line, symbol: cls.name, member: state };
        }
      }
    }
  }
  return index;
}

export const lspCapabilitySniffingRule = Object.freeze({
  id: 'SOLID-L04',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];
    let implementations;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const fn of file.functions) {
        if (fn.isTypeGuard) continue;
        const seen = new Set();
        // A stored boolean probe must not hide a later conditional workaround.
        const probes = [...(fn.capabilitySniffs ?? [])].sort((a, b) => Number(Boolean(b.contractKey)) - Number(Boolean(a.contractKey)));
        for (const sniff of probes) {
          if (isOptionsLikeTypeName(sniff.paramType)) continue;
          if (/(?:Result|Choices|Intent|Outcome|Response|Request|Context|Metadata|Input|State)$/u.test(sniff.paramType ?? '')) {
            continue;
          }

          const resolved = resolveSymbolInScope(file, sniff.paramType, headIR);
          if (
            resolved?.kind === 'interface' &&
            resolved.decl.optionalMethods?.includes(sniff.memberName)
          ) {
            continue;
          }

          // For `'prop' in param`, avoid flagging idiomatic TypeScript discriminated-union narrowing on data types:
          // require the parameter type to resolve to a behavioral interface/class with methods (or use `typeof p.fn === 'function'`).
          if (sniff.kind === 'in-operator') {
            const isBehavioralContract = Boolean(
              resolved &&
                ((resolved.kind === 'interface' && !resolved.decl.isDataOnly) || resolved.kind === 'class'),
            );
            if (!isBehavioralContract) continue;
          }

          const key = `${sniff.paramName}:${sniff.memberName}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const exprDesc = sniff.kind === 'in-operator'
            ? `'${sniff.memberName}' in ${sniff.paramName}`
            : `typeof ${sniff.paramName}.${sniff.memberName} ${sniff.operator ?? '==='} 'function'`;

          if (sniff.contractKey) implementations ??= indexImplementedCapabilities(headIR);
          const evidence = implementations?.get(sniff.contractKey);
          const contrast = evidence?.missing && evidence?.declared ? [evidence.missing, evidence.declared] : null;
          findings.push(
            createFinding({
              ruleId: 'SOLID-L04',
              tierOverride: contrast ? 'rule' : 'signal',
              evidence: contrast?.map(item =>
                `${item.file}:${item.line} · ${item.symbol} · ${sniff.memberName} ${item.member}`) ?? [],
              metrics: contrast ? { contractFile: evidence.file, contractLine: evidence.line, implementations: contrast } : null,
              file: file.path,
              line: sniff.line,
              symbol: fn.name,
              detailKey: `sniff:${key}`,
              message: `"${fn.name}" probes capability on typed parameter "${sniff.paramName}: ${sniff.paramType}" via (${exprDesc}).`,
              whyItHurts: contrast
                ? 'One local implementor lacks the required operation used by this branch. Other callers may assume it is available.'
                : 'The guard may be intentional. A capability check alone does not establish a broken implementation.',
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
        if (!cls.extendsName) continue;
        if (isNoopClassName(cls.name)) continue;

        const contractInfo = resolveContractMembers(file, [cls.extendsName], headIR, cls.contractEvidence);

        for (const method of cls.methods) {
          if (method.isStatic || method.isAbstract || method.isPrivate) continue;
          if (!method.isEmptyNoop) continue;
          if (LIFECYCLE_HOOK_NAMES.has(method.name)) continue;

          const confidence = classifyMethodContractConfidence(cls, method, contractInfo);
          if (confidence !== 'confirmed') continue;

          const contractMembers = contractInfo.membersByName?.get(method.name) ?? [];
          const baseBehavior = contractMembers.find((member) => member.baseBehavior?.evidence?.length > 0);
          if (!baseBehavior) continue;

          findings.push(
            createFinding({
              ruleId: 'SOLID-L05',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              message: `Subclass "${cls.name}" overrides "${cls.extendsName}.${method.name}" with an empty body. The base method at ${baseBehavior.file}:${baseBehavior.baseBehavior.line} ${baseBehavior.baseBehavior.evidence.join(' and ')}.`,
              whyItHurts:
                'Silently neutralizing an inherited method weakens the base class postcondition and surprises callers expecting base behavior.',
              minimalRefactor:
                'Prefer composition over inheritance or split the base contract so this subtype does not inherit unsupported behavior.',
              metrics: {
                baseFile: baseBehavior.file,
                baseLine: baseBehavior.baseBehavior.line,
                baseEndLine: baseBehavior.baseBehavior.endLine,
                baseEvidence: baseBehavior.baseBehavior.evidence,
              },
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
