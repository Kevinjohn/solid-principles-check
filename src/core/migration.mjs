const assessments = new Set(['S01', 'O01', 'O02', 'L03', 'L04', 'L05', 'I01', 'I02', 'I03', 'D03', 'D05', 'D06']);
const retired = new Set(['S02', 'S03', 'S05', 'S06', 'O03', 'I04', 'I05', 'D04']);

export function migrationAdvice(ruleId) {
  const id = ruleId.toUpperCase().replace(/^SOLID-/, '');
  const reason = assessments.has(id) ? 'moved to the advisory skill' : retired.has(id) ? 'was retired' : null;
  return reason ? `SOLID-${id} ${reason}. Review the policy and baseline using docs/SPEC.md before removing this reference.` : '';
}
