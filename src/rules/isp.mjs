import { createFinding } from '../core/ir.mjs';
import { isNoopClassName, LIFECYCLE_HOOK_NAMES } from '../core/taxonomy.mjs';

function resolveImplementedMembers(file, implementsNames, headIR) {
  const candidateFiles = [file];
  for (const imp of file.imports) {
    if (imp.resolvedPath) {
      const targetFile = headIR.byPath.get(imp.resolvedPath);
      if (targetFile) candidateFiles.push(targetFile);
    }
  }

  const knownMembers = new Set();
  let resolvedCount = 0;

  for (const name of implementsNames) {
    let found = false;
    for (const f of candidateFiles) {
      const iface = f.interfaces.find((i) => i.name === name);
      if (iface) {
        found = true;
        for (const m of iface.methods) knownMembers.add(m);
        break;
      }
    }
    if (found) resolvedCount += 1;
  }

  return { knownMembers, resolvedCount, totalTargets: implementsNames.length };
}

function resolveTypeInFileScope(file, typeName, headIR) {
  // 1. Same file
  const local = file.interfaces.find((i) => i.name === typeName);
  if (local) return local;

  // 2. Explicitly imported from a resolved local file
  for (const imp of file.imports) {
    if (!imp.resolvedPath) continue;
    if (imp.bindings.length > 0 && !imp.bindings.includes(typeName)) continue;
    const targetFile = headIR.byPath.get(imp.resolvedPath);
    if (!targetFile || targetFile.isTest) continue;
    const hit = targetFile.interfaces.find((i) => i.name === typeName);
    if (hit) return hit;
  }

  return null;
}

export const ispNoopImplementationRule = Object.freeze({
  id: 'SOLID-I01',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const cls of file.classes) {
        if (cls.isAbstract) continue;
        if (cls.implementsNames.length === 0) continue;
        if (isNoopClassName(cls.name)) continue;

        const contractInfo = resolveImplementedMembers(file, cls.implementsNames, headIR);

        for (const method of cls.methods) {
          if (method.isStatic || method.isAbstract || method.isPrivate) continue;
          if (!method.isEmptyNoop) continue;
          if (LIFECYCLE_HOOK_NAMES.has(method.name)) continue;

          // If all implemented interfaces were resolved and this method isn't on any of them, skip!
          const isConfirmed = contractInfo.knownMembers.has(method.name);
          if (contractInfo.resolvedCount === contractInfo.totalTargets && !isConfirmed) {
            continue;
          }

          findings.push(
            createFinding({
              ruleId: 'SOLID-I01',
              tierOverride: isConfirmed ? 'rule' : 'signal',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              message: `"${cls.name}.${method.name}" has an empty no-op body while implementing ${cls.implementsNames.join(', ')}.`,
              whyItHurts:
                'Forced empty methods indicate the interface bundles capabilities that not all implementors support.',
              minimalRefactor:
                'Segregate the optional capability into a smaller role interface, or rename/document if this is an intentional Null Object.',
            }),
          );
        }
      }
    }

    return findings;
  },
});

export const ispFatParameterRule = Object.freeze({
  id: 'SOLID-I02',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];
    const minMembers = config.thresholds.fatParamMembers;
    const maxUsed = config.thresholds.fatParamMaxUsed;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated || file.isCompositionRoot) continue;

      for (const fn of file.functions) {
        for (const param of fn.params) {
          if (!param.typeName || param.isForwarded) continue;
          const iface = resolveTypeInFileScope(file, param.typeName, headIR);
          if (!iface) continue;
          // Exclude options bags and pure data DTOs per anti-dogma policy.
          if (iface.isOptionsLike || iface.isDataOnly) continue;
          if (iface.memberCount < minMembers) continue;
          if (param.memberReads.length === 0 || param.memberReads.length > maxUsed) continue;

          findings.push(
            createFinding({
              ruleId: 'SOLID-I02',
              file: file.path,
              line: fn.line,
              endLine: fn.endLine,
              symbol: `${fn.name}(${param.name})`,
              detailKey: `${param.name}:${param.typeName}`,
              worseningMetric: iface.memberCount - param.memberReads.length,
              message: `"${fn.name}" takes "${param.name}: ${param.typeName}" (${iface.memberCount} members) but only accesses ${param.memberReads.length} (${param.memberReads.join(', ')}).`,
              whyItHurts:
                'Depending on a wide context or service interface forces callers and tests to construct far more surface than the function actually needs.',
              minimalRefactor:
                `Narrow the parameter type to Pick<${param.typeName}, ${param.memberReads.map((m) => `'${m}'`).join(' | ')}> or accept only the needed value(s).`,
              metrics: {
                interfaceMembers: iface.memberCount,
                membersUsed: param.memberReads.length,
                used: param.memberReads,
              },
            }),
          );
        }
      }
    }

    return findings;
  },
});

export const ispBloatedInterfaceRule = Object.freeze({
  id: 'SOLID-I03',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];
    const maxMethods = config.thresholds.bloatedInterfaceMethods;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const iface of file.interfaces) {
        if (!iface.exported || iface.isDataOnly || iface.isOptionsLike) continue;
        if (iface.methods.length < maxMethods) continue;

        findings.push(
          createFinding({
            ruleId: 'SOLID-I03',
            file: file.path,
            line: iface.line,
            endLine: iface.endLine,
            symbol: iface.name,
            worseningMetric: iface.methods.length,
            message: `Exported contract "${iface.name}" declares ${iface.methods.length} methods (threshold ${maxMethods}).`,
            whyItHurts:
              'Wide behavioral interfaces couple every implementor and test double to unrelated operations.',
            minimalRefactor:
              'Split into smaller role-focused interfaces (e.g. Reader / Writer) that callers can compose as needed.',
            metrics: { methodCount: iface.methods.length },
          }),
        );
      }
    }

    return findings;
  },
});

export const ispRules = Object.freeze([ispNoopImplementationRule, ispFatParameterRule, ispBloatedInterfaceRule]);
