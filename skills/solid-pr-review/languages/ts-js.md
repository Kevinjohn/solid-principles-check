# JavaScript and TypeScript review guide

Use this guide in both passes for `ts-js` files. The [checklist](../checklist.json) defines the rules and the [cookbook](../cookbook.md) explains the design questions. These examples illustrate evidence and exceptions. They do not add checks or establish harm by themselves.

## Snapshot inputs

For `--branch` and `--diff BASE...HEAD` with either literal `HEAD` or its full lowercase commit ID as the right endpoint, the local launcher can supply installed JSON compiler presets when there are no Git-visible changes to project `package.json` files or recognised lockfiles between the merge base, HEAD and the working tree. The launcher reports `compilerInputSource: checkout` when it uses this shortcut. Unchanged dependency files cannot prove installed versions. Supply trusted commit-specific `--compiler-inputs` for reproducible automation or historical comparisons.

A missing `tsconfig` preset or generated `dist/` export may cause `skip-incomplete`. Keep the gap visible and assess the available evidence as described in the [scope instructions](../SKILL.md#2-establish-scope-before-judging).

## Evidence and exceptions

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

Trace `process.env.RATE` to its binding and final use. Can two callers independently set their rates? Check for a local `process` shadow and for configuration read once at the boundary and passed explicitly.

### SOLID-L03

For an optional `trx?`, `client?` or `signal?`, cite the promised effect. Follow a real or contract-permitted call through every wrapper. Show what happens when the final operation loses the value. An explicitly advisory hint may be ignored.

### SOLID-S01

A getter or an exported selector may schedule work through a promise. Trace what happens when a caller only reads the value. Maintaining a local cache can belong to the read. Sending an independently configured notification needs a closer look.

### SOLID-O02

A `switch` over a discriminated union can deliberately cover a closed protocol. Look for the same behaviour duplicated across consumers and evidence that adding a variant forces coordinated edits.

### SOLID-I02

Try passing a `Pick<Context, "locale">` to the formatter and identify the unrelated field required by its signature. Follow forwarded values. A permission check that only reads `permissions` may pass the whole token to a callee that reads `app`. Check framework signatures and whole-value invariants too.

### SOLID-D03

Trace a concrete import from policy code to an external effect. A test that must replace an ESM module to avoid a real connection is useful evidence. An import of a pure helper or a test's choice to mock a dependency is insufficient.

### SOLID-D06

Trace two invocations across an `await`. Show the shared write, suspension and later read of another call’s value. Local bindings can point to the same mutable object. Check identity, lifetime and cleanup on failure. A dropped argument requires a demonstrated contract violation for L03 and shared-state consequences for D06.
