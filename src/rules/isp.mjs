import { resolveContractMembers, resolveSymbolInScope } from '../core/contracts.mjs';
import { createFinding } from '../core/ir.mjs';
import {
  isCallbackOrHookTypeName,
  isNoopClassName,
  LIFECYCLE_HOOK_NAMES,
} from '../core/taxonomy.mjs';

function collectInterfaceCallers(ownerFilePath, iface, headIR) {
  const ifaceMethodSet = new Set(iface.methods);
  const callerUsages = [];

  for (const file of headIR.files) {
    if (file.isTest || file.isGenerated) continue;
    for (const fn of file.functions) {
      for (const param of fn.params) {
        if (!param.typeName || param.isForwarded) continue;
        const resolved = resolveSymbolInScope(file, param.typeName, headIR);
        if (!resolved || resolved.kind !== 'interface') continue;
        if (resolved.file.path !== ownerFilePath || resolved.decl.name !== iface.name) continue;

        const methodsUsed = param.memberReads.filter((m) => ifaceMethodSet.has(m));
        if (methodsUsed.length === 0) continue;
        callerUsages.push({
          caller: `${file.path}:${fn.name}`,
          methods: [...new Set(methodsUsed)],
        });
      }
    }
    for (const cls of file.classes) {
      for (const usage of cls.typedFieldUsages ?? []) {
        const resolved = resolveSymbolInScope(file, usage.typeName, headIR);
        if (!resolved || resolved.kind !== 'interface') continue;
        if (resolved.file.path !== ownerFilePath || resolved.decl.name !== iface.name) continue;

        const methodsUsed = usage.memberReads.filter((m) => ifaceMethodSet.has(m));
        if (methodsUsed.length === 0) continue;
        callerUsages.push({
          caller: `${file.path}:${cls.name}.${usage.field}`,
          methods: [...new Set(methodsUsed)],
        });
      }
    }
  }

  return callerUsages;
}

/**
 * Data-driven ISP role clustering: scans every non-test function parameter and
 * typed class field caller of an exported behavioral interface across the repository
 * and groups co-used methods into disjoint caller roles to suggest concrete interface splits.
 */
export function computeCallerRoleClusters(ownerFilePath, iface, headIR) {
  const callerUsages = collectInterfaceCallers(ownerFilePath, iface, headIR);
  if (callerUsages.length < 2) return null;

  // Build undirected co-usage graph over accessed methods.
  const adj = new Map();
  for (const usage of callerUsages) {
    for (const m of usage.methods) {
      if (!adj.has(m)) adj.set(m, new Set());
    }
    for (let i = 0; i < usage.methods.length; i += 1) {
      for (let j = i + 1; j < usage.methods.length; j += 1) {
        adj.get(usage.methods[i]).add(usage.methods[j]);
        adj.get(usage.methods[j]).add(usage.methods[i]);
      }
    }
  }

  // Require sufficient signal (at least 3 call sites OR at least 3 distinct methods accessed)
  // to avoid noisy splits from two trivial 1-method call sites.
  if (callerUsages.length < 3 && adj.size < 3) return null;

  const visited = new Set();
  const roles = [];
  for (const method of adj.keys()) {
    if (visited.has(method)) continue;
    const queue = [method];
    visited.add(method);
    const group = [];
    while (queue.length > 0) {
      const curr = queue.shift();
      group.push(curr);
      for (const next of adj.get(curr)) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    group.sort();
    const groupSet = new Set(group);
    const callerCount = callerUsages.filter((u) => u.methods.some((m) => groupSet.has(m))).length;
    roles.push({ methods: group, callerCount });
  }

  if (roles.length < 2) return null;
  roles.sort((a, b) => b.callerCount - a.callerCount || b.methods.length - a.methods.length);
  return { totalCallSites: callerUsages.length, roles };
}

function formatRoleSplitSuggestion(roleData) {
  const parts = roleData.roles.map(
    (r, idx) => `Role ${idx + 1} (${r.callerCount} caller${r.callerCount === 1 ? '' : 's'}): [${r.methods.join(', ')}]`,
  );
  return `Observed ${roleData.roles.length} disjoint caller roles across ${roleData.totalCallSites} call sites — split along: ${parts.join(' vs ')}.`;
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

        const contractInfo = resolveContractMembers(file, cls.implementsNames, headIR);

        for (const method of cls.methods) {
          if (method.isStatic || method.isAbstract || method.isPrivate) continue;
          if (!method.isEmptyNoop) continue;
          if (LIFECYCLE_HOOK_NAMES.has(method.name)) continue;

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
          const resolved = resolveSymbolInScope(file, param.typeName, headIR);
          if (!resolved || resolved.kind !== 'interface') continue;
          const iface = resolved.decl;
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

        const roleData = computeCallerRoleClusters(file.path, iface, headIR);
        const minimalRefactor = roleData
          ? formatRoleSplitSuggestion(roleData)
          : 'Split into smaller role-focused interfaces (e.g. Reader / Writer) that callers can compose as needed.';
        const evidence = roleData
          ? roleData.roles.map((r, i) => `Role ${i + 1} (${r.callerCount} callers): [${r.methods.join(', ')}]`)
          : [];

        findings.push(
          createFinding({
            ruleId: 'SOLID-I03',
            file: file.path,
            line: iface.line,
            endLine: iface.endLine,
            symbol: iface.name,
            worseningMetric: iface.methods.length,
            message: `Exported contract "${iface.name}" declares ${iface.methods.length} methods (threshold ${maxMethods}).`,
            evidence,
            whyItHurts:
              'Wide behavioral interfaces couple every implementor and test double to unrelated operations.',
            minimalRefactor,
            metrics: {
              methodCount: iface.methods.length,
              ...(roleData ? { callerRoles: roleData.roles, totalCallSites: roleData.totalCallSites } : {}),
            },
          }),
        );
      }
    }

    return findings;
  },
});

export const ispOptionalMethodsRule = Object.freeze({
  id: 'SOLID-I04',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];
    const minOptional = config.thresholds.optionalMethodsMin;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const iface of file.interfaces) {
        if (!iface.exported || iface.isDataOnly || iface.isOptionsLike) continue;
        if (isCallbackOrHookTypeName(iface.name)) continue;

        const optionalCount = iface.optionalMethods?.length ?? 0;
        const totalMethods = iface.methods.length;
        if (optionalCount < minOptional || totalMethods === 0) continue;
        if (optionalCount / totalMethods < 0.3) continue;

        const roleData = computeCallerRoleClusters(file.path, iface, headIR);
        const minimalRefactor = roleData
          ? formatRoleSplitSuggestion(roleData)
          : 'Split opt-in capabilities into separate role interfaces that implementors compose only when supported.';

        findings.push(
          createFinding({
            ruleId: 'SOLID-I04',
            file: file.path,
            line: iface.line,
            endLine: iface.endLine,
            symbol: iface.name,
            worseningMetric: optionalCount,
            message: `Behavioral interface "${iface.name}" marks ${optionalCount} of ${totalMethods} methods optional (${iface.optionalMethods.join(', ')}).`,
            evidence: roleData
              ? roleData.roles.map((r, i) => `Role ${i + 1} (${r.callerCount} callers): [${r.methods.join(', ')}]`)
              : [],
            whyItHurts:
              'Many optional methods on a behavioral contract force callers to guard against missing methods and signal unsegregated capabilities.',
            minimalRefactor,
            metrics: {
              optionalMethods: optionalCount,
              totalMethods,
              ...(roleData ? { callerRoles: roleData.roles } : {}),
            },
          }),
        );
      }
    }

    return findings;
  },
});

export const ispWideSignatureRule = Object.freeze({
  id: 'SOLID-I05',
  handlesOwnDelta: false,
  evaluate({ headIR, config }) {
    const findings = [];
    const maxPositional = config.thresholds.maxPositionalParams;
    const maxBooleans = config.thresholds.maxBooleanParams;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const fn of file.functions) {
        if (fn.isPrivate || fn.isConstructor || !fn.isExported) continue;

        const boolCount = fn.booleanParamCount ?? 0;
        const posCount = fn.positionalParamCount ?? 0;
        if (boolCount < maxBooleans && posCount < maxPositional) continue;

        const reason =
          boolCount >= maxBooleans
            ? `Public function "${fn.name}" accepts ${boolCount} boolean control-flag parameters.`
            : `Public function "${fn.name}" accepts ${posCount} positional parameters (threshold ${maxPositional}).`;

        findings.push(
          createFinding({
            ruleId: 'SOLID-I05',
            file: file.path,
            line: fn.line,
            symbol: fn.name,
            worseningMetric: Math.max(boolCount * 3, posCount),
            message: reason,
            whyItHurts:
              'Boolean flag parameters and wide positional argument lists couple callers to internal mode branches and make call sites unreadable.',
            minimalRefactor:
              boolCount >= maxBooleans
                ? 'Split distinct modes into separate explicitly-named functions or accept a narrow typed options object.'
                : 'Group related inputs into a small cohesive parameter object or split the function responsibility.',
            metrics: { booleanParamCount: boolCount, positionalParamCount: posCount },
          }),
        );
      }
    }

    return findings;
  },
});

export const ispRules = Object.freeze([
  ispNoopImplementationRule,
  ispFatParameterRule,
  ispBloatedInterfaceRule,
  ispOptionalMethodsRule,
  ispWideSignatureRule,
]);
