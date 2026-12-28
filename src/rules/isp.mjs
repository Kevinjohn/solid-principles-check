import { resolveContractMembers, resolveSymbolInScope } from '../core/contracts.mjs';
import { createFinding } from '../core/ir.mjs';
import {
  isNoopClassName,
  LIFECYCLE_HOOK_NAMES,
} from '../core/taxonomy.mjs';

function indexInterfaceCallers(headIR) {
  const index = new Map();

  function recordSite(file, typeName, site) {
    if (!typeName) return;
    const target = resolveSymbolInScope(file, typeName, headIR);
    if (target?.kind !== 'interface') return;
    const key = interfaceKey(target.file.path, target.decl.name);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(site);
  }

  for (const file of headIR.files) {
    if (file.isTest || file.isGenerated) continue;
    for (const fn of file.functions) {
      for (const param of fn.params) {
        recordSite(file, param.typeName, {
          caller: `${file.path}:${fn.line} ${fn.name}(${param.name})`,
          memberReads: param.memberReads,
          accesses: param.memberAccesses ?? [],
          unknownUse: Boolean(param.isForwarded),
        });
      }
    }
    for (const cls of file.classes) {
      for (const usage of cls.typedFieldUsages ?? []) {
        recordSite(file, usage.typeName, {
          field: `${cls.name}.${usage.field}`,
          file: file.path,
          line: cls.line,
          memberReads: usage.memberReads,
          consumers: usage.consumers ?? [],
        });
      }
    }
  }

  return index;
}

function interfaceKey(file, name) {
  return `${file}\0${name}`;
}

function interfaceObservations(index, file, iface) {
  const declaredMethods = new Set(iface.methods);
  const callerUsages = [];
  let typedFields = 0;
  let consumingMethods = 0;
  for (const site of index.get(interfaceKey(file, iface.name)) ?? []) {
    const methods = site.memberReads.filter((method) => declaredMethods.has(method));
    if (methods.length === 0 && !site.unknownUse) continue;
    if (site.field === undefined) {
      callerUsages.push({ caller: site.caller, methods, accesses: site.accesses, unknownUse: site.unknownUse });
    } else {
      typedFields += 1;
      const consumers = site.consumers.filter(({ accesses }) =>
        accesses.some(({ member }) => declaredMethods.has(member)));
      consumingMethods += consumers.length;
      const accesses = consumers.flatMap((consumer) => consumer.accesses);
      callerUsages.push({
        caller: `${site.file}:${accesses[0]?.line ?? site.line} ${site.field}`,
        methods,
        accesses,
        unknownUse: false,
      });
    }
  }
  return { callerUsages, typedFields, consumingMethods };
}

/**
 * Data-driven ISP role clustering: scans every non-test function parameter and
 * typed class field caller of an exported behavioral interface across the repository
 * and groups co-used methods into disjoint caller roles to suggest concrete interface splits.
 */
export function computeCallerRoleClusters(ownerFilePath, iface, headIR) {
  const observations = interfaceObservations(indexInterfaceCallers(headIR), ownerFilePath, iface);
  return clusterCallerUsages(observations.callerUsages);
}

function clusterCallerUsages(callerUsages) {
  const withMethods = callerUsages.filter(({ methods }) => methods.length > 0);
  if (withMethods.length < 2) return null;

  // Build undirected co-usage graph over accessed methods.
  const adj = new Map();
  for (const usage of withMethods) {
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
  if (withMethods.length < 3 && adj.size < 3) return null;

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
    const callerCount = withMethods.filter((u) => u.methods.some((m) => groupSet.has(m))).length;
    roles.push({ methods: group, callerCount });
  }

  if (roles.length < 2) return null;
  roles.sort((a, b) => b.callerCount - a.callerCount || b.methods.length - a.methods.length);
  return { totalCallSites: withMethods.length, roles };
}

function formatRoleSplitSuggestion(roleData) {
  const parts = roleData.roles.map(
    (r, idx) => `Role ${idx + 1} (${r.callerCount} caller${r.callerCount === 1 ? '' : 's'}): [${r.methods.join(', ')}]`,
  );
  return `Observed ${roleData.roles.length} disjoint caller roles across ${roleData.totalCallSites} typed parameter or field sites — split along: ${parts.join(' vs ')}.`;
}

export const ispNoopImplementationRule = Object.freeze({
  id: 'SOLID-I01',
  handlesOwnDelta: false,
  evaluate({ headIR }) {
    const findings = [];

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const cls of file.classes) {
        if (cls.implementsNames.length === 0) continue;
        const implementationTargets = cls.contractEvidence?.targets.filter((target) =>
          cls.implementsNames.includes(target.name));
        const contractInfo = resolveContractMembers(file, cls.implementsNames, headIR,
          implementationTargets ? { targets: implementationTargets, complete: implementationTargets.every(({ resolved }) => resolved) } : null);

        for (const method of cls.methods) {
          if (method.isStatic || method.isAbstract || method.isPrivate || !method.isEmptyNoop || method.isDocumentedNoop) continue;
          const declarations = contractInfo.membersByName?.get(method.name) ?? [];
          const required = declarations.filter((member) => !member.optional && member.line !== undefined);
          if (!required.length && declarations.length) continue;
          if (!required.length && contractInfo.resolvedCount === contractInfo.totalTargets) continue;
          const governing = required.find((member) => member.effect) ?? required[0];
          const explicitEffect = governing?.effect;
          if (!explicitEffect && (isNoopClassName(cls.name) || LIFECYCLE_HOOK_NAMES.has(method.name))) continue;

          findings.push(
            createFinding({
              ruleId: 'SOLID-I01',
              tierOverride: explicitEffect ? 'rule' : 'signal',
              file: file.path,
              line: method.line,
              endLine: method.endLine,
              symbol: `${cls.name}.${method.name}`,
              message: explicitEffect
                ? `"${cls.name}.${method.name}" has an empty body despite the contract requirement: ${explicitEffect}.`
                : `"${cls.name}.${method.name}" has an empty implementation while implementing ${cls.implementsNames.join(', ')}.`,
              evidence: governing ? [`${governing.file}:${governing.line} declares ${method.name}`] : [],
              whyItHurts: explicitEffect
                ? 'Callers relying on the documented effect can observe its absence.'
                : 'An empty body can indicate a bundled capability or an intentional no-op.',
              minimalRefactor: 'Verify the intended effect with callers. Segregate the capability if implementors cannot provide it.',
              metrics: governing ? { contractFile: governing.file, contractLine: governing.line } : null,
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
          if (!param.typeName) continue;
          const resolved = resolveSymbolInScope(file, param.typeName, headIR);
          if (!resolved) continue;
          if (resolved.kind === 'interface' && resolved.decl.isDataOnly) continue;
          const { knownMembers } = resolveContractMembers(file, [param.typeName], headIR);
          const memberCount = knownMembers.size;
          if (memberCount < minMembers) continue;
          if (param.memberReads.length === 0 || param.memberReads.length > maxUsed) continue;
          const allUsesKnown = !param.isForwarded && !fn.isMethod && resolved.kind === 'interface' &&
            param.memberReads.every((member) => knownMembers.has(member));

          findings.push(
            createFinding({
              ruleId: 'SOLID-I02',
              file: file.path,
              line: fn.line,
              endLine: fn.endLine,
              symbol: `${fn.name}(${param.name})`,
              detailKey: `${param.name}:${param.typeName}`,
              worseningMetric: memberCount - param.memberReads.length,
              message: `"${fn.name}" takes "${param.name}: ${param.typeName}" (${memberCount} members) and the checker observes ${param.memberReads.length} (${param.memberReads.join(', ')}).`,
              whyItHurts:
                'Depending on a wide context or service interface forces callers and tests to construct far more surface than the function actually needs.',
              minimalRefactor: allUsesKnown
                ? `Consider Pick<${param.typeName}, ${param.memberReads.map((m) => JSON.stringify(m)).join(' | ')}> if callers do not require the wider signature.`
                : 'Trace forwarded values, aliases, and required signatures before narrowing the parameter.',
              metrics: {
                interfaceMembers: memberCount,
                unknownUse: !allUsesKnown,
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
    let callerIndex;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const iface of file.interfaces) {
        if (!iface.exported || iface.isDataOnly || iface.isOptionsLike) continue;
        if (iface.methods.length < maxMethods) continue;

        callerIndex ??= indexInterfaceCallers(headIR);
        const { callerUsages, typedFields, consumingMethods } = interfaceObservations(callerIndex, file.path, iface);
        const roleData = clusterCallerUsages(callerUsages);
        const observed = new Set(callerUsages.flatMap(({ methods }) => methods));
        const unobservedMembers = iface.methods.filter((method) => !observed.has(method));
        const unknownTypedUses = callerUsages.filter(({ unknownUse }) => unknownUse).map(({ caller }) => caller);
        const sharedMethods = [...observed].filter((method) => callerUsages.filter(({ methods }) => methods.includes(method)).length > 1);
        const minimalRefactor = roleData
          ? formatRoleSplitSuggestion(roleData)
          : 'Split into smaller role-focused interfaces (e.g. Reader / Writer) that callers can compose as needed.';
        const evidence = [
          ...callerUsages.slice(0, 8).map(({ caller, methods, accesses, unknownUse }) => {
            const calls = [...new Set(accesses.filter(({ invoked }) => invoked).map(({ member }) => member))];
            const refs = [...new Set(accesses.filter(({ invoked }) => !invoked).map(({ member }) => member))];
            const other = methods.filter((method) => !calls.includes(method) && !refs.includes(method));
            return `${caller}: calls [${calls.join(', ')}], references [${refs.join(', ')}], other reads [${other.join(', ')}]${unknownUse ? ', forwarding or unresolved uses' : ''}`;
          }),
          `Counting unit: typed fields count once each (${typedFields}); consuming methods count once per method using a typed field (${consumingMethods}). Untyped and unresolved type uses are outside these counts.`,
          `Observed ${callerUsages.filter(({ unknownUse }) => unknownUse).length} forwarded or unresolved typed uses.`,
          `Unobserved declared methods: ${unobservedMembers.join(', ') || 'none'}.`,
          `Shared methods can connect otherwise separate roles: ${sharedMethods.join(', ') || 'none'}.`,
        ];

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
              typedFields,
              consumingMethods,
              unknownTypedUses,
              unobservedMembers,
              sharedMethods,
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
    let callerIndex;

    for (const file of headIR.files) {
      if (file.isTest || file.isGenerated) continue;

      for (const iface of file.interfaces) {
        if (!iface.exported || iface.isDataOnly) continue;

        const optionalCount = iface.optionalMethods?.length ?? 0;
        const totalMethods = iface.methods.length;
        if (optionalCount < minOptional || totalMethods === 0) continue;
        if (optionalCount / totalMethods < 0.3) continue;

        callerIndex ??= indexInterfaceCallers(headIR);
        const { callerUsages } = interfaceObservations(callerIndex, file.path, iface);
        const roleData = clusterCallerUsages(callerUsages);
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
            worseningMetric: optionalCount / totalMethods,
            message: `Behavioral interface "${iface.name}" marks ${optionalCount} of ${totalMethods} methods optional (${(optionalCount / totalMethods * 100).toFixed(1)}%; threshold ${minOptional} and 30%). This advisory signal can include intentional extension points.`,
            evidence: [
              `Optional methods: ${iface.optionalMethods.join(', ')}. Ratio ${optionalCount}/${totalMethods} = ${(optionalCount / totalMethods).toFixed(3)}.`,
              ...(roleData ? roleData.roles.map((r, i) => `Role ${i + 1} (${r.callerCount} callers): [${r.methods.join(', ')}]`) : []),
            ],
            whyItHurts:
              'Optional methods may be intentional extension points. Where callers repeatedly guard for the same capabilities, the contract may describe several roles.',
            minimalRefactor,
            metrics: {
              optionalMethods: optionalCount,
              totalMethods,
              optionalMethodRatio: optionalCount / totalMethods,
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

        const boolCount = fn.branchFlags?.length ?? 0;
        const posCount = fn.positionalParamCount ?? 0;
        const coordinateArguments = fn.params.length === posCount && fn.params.every((param) =>
          /^(?:[xyzw](?:\d+|Min|Max)?|min[XYZ]|max[XYZ]|width|height|depth|radius|angle)$/i.test(param.name));
        if (boolCount < maxBooleans && (posCount < maxPositional || coordinateArguments)) continue;

        const reason =
          boolCount >= maxBooleans
            ? `Public function "${fn.name}" branches on ${boolCount} boolean parameters (${fn.branchFlags.join(', ')}).`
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
            metrics: { booleanParamCount: fn.booleanParamCount ?? 0, branchFlags: fn.branchFlags ?? [], positionalParamCount: posCount },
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
