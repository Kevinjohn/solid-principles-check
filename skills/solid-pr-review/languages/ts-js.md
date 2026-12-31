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

A pricing function reads `process.env.RATE` without receiving configuration, so callers cannot independently test two rates. A locally bound variable named `process` may have no ambient effect.

### SOLID-L03

For an optional control parameter such as `trx?`, `client?`, `signal?` or a scope, check the declared semantics and follow the supplied value into the implementation. Optionality permits omission by the caller. It says nothing on its own about what happens when a caller supplies a value.

### SOLID-S01

A getter or an exported selector may schedule work through a promise. Trace what happens when a caller only reads the value. Maintaining a local cache can belong to the read. Sending an independently configured notification needs a closer look.

### SOLID-O02

A `switch` over a discriminated union can deliberately cover a closed protocol. Look for the same behaviour duplicated across consumers and evidence that adding a variant forces coordinated edits.

### SOLID-I02

TypeScript checks the required fields structurally. If a formatter reads only `locale`, ask whether a value with just that property satisfies the signature. A `Pick` type can help test that question. Check for a framework callback signature, forwarding or an invariant that needs the whole value.

### SOLID-D03

Trace a concrete import from policy code to an external effect. A test that must replace an ESM module to avoid a real connection is useful evidence. An import of a pure helper or a test's choice to mock a dependency is insufficient.

### SOLID-D06

Trace two invocations across an `await`. Identify the write, the suspension and the later read. Module variables may be shared across requests. Per-invocation bindings can still point to the same mutable object, so check identity and lifetime.
