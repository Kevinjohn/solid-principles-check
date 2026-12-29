/** Index only members from contracts resolved by the snapshot compiler. */
export function resolveContractMembers(contractEvidence) {
  const membersByName = new Map();
  for (const target of contractEvidence?.targets ?? []) {
    if (!target.resolved) continue;
    for (const member of target.members ?? []) {
      if (!membersByName.has(member.name)) membersByName.set(member.name, []);
      membersByName.get(member.name).push(member);
    }
  }
  return membersByName;
}
