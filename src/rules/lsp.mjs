import { diagnosticLabel } from '../profiles/default.mjs';
import { resolveContractMembers } from '../core/contracts.mjs';
import { createFinding } from '../core/ir.mjs';

function requiresOperation(member, method) {
  if (member.optional || member.name !== method.name) return false;
  if (method.accessor === 'get') return member.getter;
  if (method.accessor === 'set') return member.setter;
  return member.callable;
}

export const lspRefusedBequestRule = Object.freeze({
  id: 'SOLID-L01',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const cls of file.classes) {
        if (!Array.isArray(cls.contractEvidence?.targets)) continue;
        const membersByName = resolveContractMembers(cls.contractEvidence);

        for (const method of cls.methods) {
          if (method.isAbstract || method.isStatic) continue;
          if (!method.throwsNotImplemented) continue;

          if (method.isPrivate) continue;
          const contractMembers = (membersByName.get(method.name) ?? []).filter(member => requiresOperation(member, method));
          if (contractMembers.length === 0) continue;

          const contract = cls.contractEvidence.targets
            .filter((target) => target.resolved && target.members.some((member) =>
              requiresOperation(member, method)))
            .map((target) => target.name).join(', ');
          findings.push(
            createFinding({
              ruleId: 'SOLID-L01',
              tierOverride: 'law',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              message: `"${cls.name}.${method.name}" unconditionally refuses a required operation from ${contract}.`,
              whyItHurts:
                'A call to this implementation can throw where the declared contract includes this operation.',
              minimalRefactor:
                'Review the refusal against the required operation and its callers.',
              metrics: { contractFile: contractMembers[0].file, contractLine: contractMembers[0].line, contractOptional: false },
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
        if (!Array.isArray(cls.contractEvidence?.targets)) continue;
        const membersByName = resolveContractMembers(cls.contractEvidence);

        for (const method of cls.methods) {
          if (method.isAbstract || method.isStatic) continue;

          if (method.isPrivate) continue;
          const incompatibleContract = (membersByName.get(method.name) ?? [])
            .find((member) => member.incompatibilities?.some((item) => item.implementationStart === method.start));
          if (!incompatibleContract) continue;
          const diagnostic = incompatibleContract.incompatibilities.find((item) => item.implementationStart === method.start);

          findings.push(
            createFinding({
              ruleId: 'SOLID-L02',
              tierOverride: 'law',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              message: `"${cls.name}.${method.name}" suppresses ${diagnosticLabel(diagnostic.code)} for an incompatible contract signature.`,
              whyItHurts:
                'Suppressing these diagnostics hides a reported mismatch between the implementation and its declared contract.',
              minimalRefactor:
                'Align the override signature and return type with the base contract, or adjust the abstraction cleanly.',
              metrics: { diagnosticCode: diagnostic.code, diagnosticStart: diagnostic.start, diagnosticLength: diagnostic.length, contractSignature: incompatibleContract.typeText, contractFile: incompatibleContract.file, contractLine: incompatibleContract.line },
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
]);
