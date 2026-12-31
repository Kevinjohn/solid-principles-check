# JavaScript and TypeScript review guide

Use this guide in both passes for `ts-js` files. The [checklist](../checklist.json) defines the rules and the [cookbook](../cookbook.md) explains the design questions. These examples illustrate evidence and exceptions. They do not add checks or establish harm by themselves.

## Snapshot inputs

When manifests and lockfiles are unchanged between the merge base, `HEAD` and the working tree, `--branch` also supplies matching installed `node_modules/` JSON compiler presets to `prepare` automatically.

A missing `tsconfig` preset or generated `dist/` export may cause `skip-incomplete`. Keep the gap visible and assess the available evidence as described in the [scope instructions](../SKILL.md#2-establish-scope-before-judging).

## Evidence and exceptions

### SOLID-S04

A function with 95 code lines and complexity 15 exceeds the default thresholds. A long table of values with little branching does not meet both thresholds.

### SOLID-L01

`interface Writer { write(s: string): void }` implemented by `write() { throw new Error('Unsupported operation'); }` refuses a required operation. A conditional rejection of invalid input is a different case.

### SOLID-L02

An override marked `// @ts-expect-error` returns a number where the base returns a string. A suppression for an unrelated diagnostic does not establish a mismatch.

### SOLID-D01

`a.ts` eagerly imports `b`, while `b.ts` eagerly imports `a`. A type-only import erased at runtime does not close an eager cycle.

### SOLID-D02

A configured layer forbids domain imports from storage, and `order.ts` imports the resolved storage module. A similar directory name without a configured restriction establishes no violation.

### SOLID-L04

A caller checks `store instanceof ReadOnlyStore` before invoking a required `write` operation. Checking a capability explicitly negotiated by the contract can be appropriate.

### SOLID-D05

A pricing function reads `process.env.RATE` without receiving configuration, so callers cannot independently test two rates. A locally bound variable named `process` may have no ambient effect.

### SOLID-L03

For an optional control parameter such as `trx?`, `client?`, `signal?` or a scope, check the declared semantics and follow the supplied value into the implementation. Optionality permits omission by the caller. It says nothing on its own about what happens when a caller supplies a value.

## Workflow examples

Use the actual paths, identifiers and verbatim source lines from the supplied snapshot.

### Approved departure

Pass the following array with `--departures`.

`[{"id":7,"ruleId":"SOLID-D06","file":"src/cache.ts","line":9,"reason":"Accepted for this migration"}]`.

### Context request

```json
{
  "snapshotId": "<digest from prepareContext>",
  "ranges": [
    {"file":"src/caller.ts","start":4,"end":9,"reason":"Do two calls share the same state across an await?"}
  ]
}
```

Only the operator can approve additional disclosure. For a complete analysis, start a new run with the original scope and options plus `--context /private/request.json`. With a supplied bundle, the operator who prepared it must regenerate it from that same snapshot. Never expand disclosure without approval. Changed inputs invalidate the request. The script rejects old records against the new generation.

### Candidate

```json
{
  "citations": [
    {"file":"src/total.ts","line":3,"text":"  total = n;"},
    {"file":"src/total.ts","line":1,"text":"let total = 0;"},
    {"file":"src/total.ts","line":4,"text":"  await wait;"},
    {"file":"src/total.ts","line":5,"text":"  return total;"}
  ],
  "harm":"A second request can replace the first request's total while it waits.",
  "correction":"Keep the value local to each invocation and test overlapping calls."
}
```

### Resolution

```json
{
  "key": "SOLID-D06-0123456789abcdef01234567",
  "reviewer": "reviewer-one",
  "reason": "Each request now retains its own argument across the wait.",
  "citations": [{"file":"src/total.ts","line":4,"text":"  return n;"}]
}
```
