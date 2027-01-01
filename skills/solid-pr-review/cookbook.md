# Review cookbook

These examples illustrate evidence to seek. Mechanical findings come from the checker. For assessments, verify the supplied contract, caller and change context before reporting harm. See the [JavaScript and TypeScript guide](languages/ts-js.md) for concrete syntax and exceptions.

### SOLID-S04

A function with 95 code lines and complexity 15 exceeds the default thresholds. A long table of values with little branching does not meet both thresholds.

Trace branches such as validation and persistence in `submit(order)`. Extract a coherent operation if that makes behavior independently testable. Verify both threshold measurements and exercise each branch after any extraction.

### SOLID-L01

A writer promises to store a value. Its implementation rejects every valid write as unsupported. Rejecting an invalid input alone does not show refusal of a required operation.

Implement the required write or expose a read-only contract. Verify the resolved interface and invoke the operation with valid input through the declared contract.

### SOLID-L02

An override returns a different type from the one its contract requires. Check that removing a suppression exposes that exact incompatibility. An unrelated diagnostic is insufficient.

Align the return type and implementation with the base contract. Remove the suppression and compile the override, checking the diagnostic before the correction and the result afterward.

### SOLID-D01

Two modules each load the other during initialisation. Trace the dependency in both directions. A reference that disappears before runtime cannot close the cycle.

Trace the resolved runtime edges. Move a shared contract or invert one edge if initialization or ownership warrants it. Verify the graph and exercise module initialization.

### SOLID-D02

A domain module depends directly on storage despite an explicit policy forbidding that dependency. Similar directory names alone cannot establish a restriction.

Inject the required storage contract or revise the policy if the boundary is wrong. Verify the configured match and rerun the check on the import.

### SOLID-S01

A module exports `calculateTax` and `sendReceipt`, and both change together because formatting and transport are tangled with calculation. Several branches in a cohesive parser can be appropriate.

Separate calculation from delivery if the coupling causes independent changes or tests to interfere. Test calculation without transport and verify receipt behavior separately.

### SOLID-O01

Adding a payment option requires repeating the same option mapping in checkout, refunds and reconciliation. One localized exhaustive mapping can be simpler.

If supplied changes show recurring coordinated edits, centralize the variation behind a shared contract. Add a variant in tests and verify which consumers require changes.

### SOLID-O02

Several consumers switch on `shape.kind` to implement the same behavior already represented by a shared shape contract. For example, callers calculate area by switching despite a shared `area()` operation. Without a shared operation, check O01 only if an actual extension required coordinated edits. An exhaustive finite data decoder alone demonstrates neither problem.

Move the varying operation to the shared contract when independent implementations own the behavior. Exercise existing variants and check that adding one no longer requires repeated consumer edits.

### SOLID-L03

A repository promises `list(tenantId)`, but an implementation returns all records without reading the argument. An optional limit explicitly documented as a hint may be ignored.

Apply the tenant restriction or narrow the contract. Test through the repository contract with records belonging to two tenants.

For an optional `transaction`, `client`, `signal` or scope, use an existing caller or construct a minimal call that supplies it under the contract. Follow the value to the database operation, request, or nested scope. A type-compatible method that drops the value can violate the promised behavior. An omitted optional value, or an explicitly documented hint, does not establish a violation.

### SOLID-L04

A caller checks for a particular read-only implementation before invoking a required write. Checking a capability explicitly negotiated by the contract can be appropriate.

Give the caller a writer contract or make capability negotiation explicit. Exercise the caller with each supported implementation.

### SOLID-L05

A base contract requires `flush()` to persist buffered data, but a subclass returns without writing. An optional notification hook may intentionally do nothing.

Implement the required effect or separate the optional capability. Test observable persistence through the base contract.

### SOLID-I01

A read-only implementation must provide `delete()` and `update()` as empty methods to satisfy a broad interface. An empty collection operation may validly do nothing.

Split reader and writer roles where clients use them separately. Verify read-only clients compile without supplying mutation methods.

### SOLID-I02

A formatter accepts a whole application context although it only reads `locale`, forcing callers to construct unrelated services. A boundary callback may need a fixed signature.

Pass the locale or a narrow formatting contract if the caller burden is demonstrated. Test formatting with a minimal value and check existing callers.

Compare each required member with what the operation reads or forwards. If a minimal valid call is rejected, identify the unused member the caller must invent. If the value is forwarded to an operation that consumes that member, or a whole-value invariant requires it, the larger input can be valid.

### SOLID-I03

Reporting clients only call `read` while administration clients call `delete`, and changes to administration operations force reporting clients to change. Different optional methods alone establish no coupling.

Separate the demonstrated client roles. Check both client groups against their narrower contracts.

### SOLID-D03

A pricing policy constructs a storage client that opens a connection, making price tests require infrastructure. Constructing an immutable value in policy is usually appropriate.

Supply the needed storage operation through a contract and construct the client at the wiring boundary. Test pricing with a controlled implementation and verify production wiring.

### SOLID-D05

A pricing function reads a rate from the process environment, so two callers cannot independently test different rates. Check whether the value really comes from shared state.

Pass the rate or an explicit configuration value. Test two rates in the same process and verify configuration loading at the boundary.

Trace precedence through every merge. In one options flow, an explicit command-line log level is saved, then inherited configuration is applied later and overwrites it. A regression test should assert which value wins when both are set. An environment read performed once at the configuration boundary and passed explicitly is a nearby valid case.

### SOLID-D06

Two requests mutate a shared current tenant, and an awaited operation can resume using the other request's tenant. A private immutable cached value does not create that interference.

Pass tenant state per request or isolate its lifetime. Use a controlled interleaving to verify each request retains its own tenant.

Trace setup through every exit. A factory can subscribe an effect and then throw before returning its disposer, leaving work active after the caller believes creation failed. Check that cleanup runs on failure and that no later callback occurs. Also compare cached and uncached paths: a fast path that preserves an argument does not rule out a cold path that drops it. A disposal path that unsubscribes before releasing shared state can be a valid control.
