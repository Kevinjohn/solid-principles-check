<!-- Generated from checklist.json via `pnpm run docs:rules`. Do not edit by hand. -->
# SOLID review rubrics

Use these advisory rubrics on supplied production code (branch diffs, working changes, or full repository inventories) and its cited context. The mechanical checks remain independent. Establish a concrete consequence and check the smallest useful correction. Names, paths and vendor identity do not establish intent.

In a **full-repository inventory** (`--all`), there is no diff history: evaluate present architectural structure (multiple actors in one module, duplicated consumer dispatch, ignored contract inputs, wide client contracts, direct volatile construction, ambient dependencies, and shared mutable state). Mark items `n/a` only when their applicability condition is absent (for example, no subtype/contract or no repeated variation across consumers).

## Single Responsibility

### S01: Multiple responsibilities and disjoint cohesion

- **Criterion**. Independent behavior in a class or functional module changes for different reasons.
- **Applies when**. Changed operations and their dependencies or callers are supplied.
- **Evidence**. Identify separate change reasons and the coupling that spreads edits or obstructs focused tests.
- **Limits**. Length, syntax variety and filenames alone do not establish harm.

## Open/Closed

### O01: Shotgun surgery and extension pressure

- **Criterion**. A demonstrated extension requires coordinated changes across separate consumers.
- **Applies when**. Supplied change or caller evidence shows repeated variation.
- **Evidence**. Identify the variation, repeated decisions and actual coordinated edits.
- **Limits**. A hypothetical future variant is insufficient.

### O02: Polymorphic type-tag dispatch

- **Criterion**. Consumers select behavior by concrete type or tag despite a shared behavioral contract.
- **Applies when**. The contract and relevant dispatch callers are supplied.
- **Evidence**. Trace independent variations and the consequence of editing consumers.
- **Limits**. An exhaustive finite-data switch or a localized type check can be appropriate.

## Liskov Substitution

### L03: Ignored contract parameters

- **Criterion**. An implementation ignores a meaningful contract input and can return a result outside the promised scope.
- **Applies when**. A shared contract and implementation are visible.
- **Evidence**. Cite the contract and implementation. Trace an actual caller or construct a minimal call permitted by the contract. Show how losing or ignoring the input violates a promised effect and causes observable harm.
- **Limits**. An optional input can still carry a promise when supplied. Exclude explicitly ignorable hints and forwarding that honors the promise. A dropped argument alone proves no contract violation.

### L04: Caller-side capability sniffing

- **Criterion**. Callers inspect implementation capabilities to avoid violating a shared contract.
- **Applies when**. A caller and the promised operation are visible.
- **Evidence**. Trace the special case and the contract guarantee it undermines.
- **Limits**. Capability negotiation explicitly allowed by the contract may be appropriate.

### L05: Silent no-op subclass overrides

- **Criterion**. An override returns successfully without performing required behavior.
- **Applies when**. The base contract and override behavior are supplied.
- **Evidence**. Identify the missing effect and caller-visible consequence.
- **Limits**. Optional hooks and valid no-ops do not establish harm.

## Interface Segregation

### I01: Forced no-op interface implementations

- **Criterion**. An implementation supplies meaningless operations solely to satisfy a required interface.
- **Applies when**. The interface, implementation and relevant use are visible.
- **Evidence**. Identify the unsupported role and how the contract burdens callers or implementers.
- **Limits**. A no-op permitted by the contract can be valid.

### I02: Excessive parameter or context coupling

- **Criterion**. A narrow operation requires callers to construct unrelated capabilities.
- **Applies when**. The parameter contract and actual reads or forwarding are supplied.
- **Evidence**. Cite the parameter contract and trace reads and forwarding. Name an unrelated required member. Show the burden on a caller or demonstrate that the type rejects an otherwise valid minimal input, even if existing callers already have the full object.
- **Limits**. Exclude fixed boundary signatures, intentional forwarding and requirements justified by whole-value invariants.

### I03: Client role divergence

- **Criterion**. Distinct clients depend on unrelated subsets of a shared behavioral interface.
- **Applies when**. Multiple client roles and their actual operations are supplied.
- **Evidence**. Trace the client subsets and a demonstrated coupling consequence.
- **Limits**. Optional capabilities alone do not establish role divergence.

## Dependency Inversion

### D03: Concrete dependency instantiation

- **Criterion**. Policy directly constructs a detail whose effects or lifecycle constrain testing or change.
- **Applies when**. Construction, effects and callers are supplied.
- **Evidence**. Trace the dependency and show the concrete constraint on policy.
- **Limits**. An external import or pure value alone proves no volatility. Wiring may construct details.

### D05: Hidden ambient infrastructure dependencies

- **Criterion**. Policy silently relies on ambient infrastructure that callers cannot control through the contract.
- **Applies when**. Resolved bindings and relevant control flow are supplied.
- **Evidence**. Resolve the ambient dependency. Trace defaults and overrides to the final operation. Show how the dependency escapes caller control and affects behavior, isolation or testing.
- **Limits**. Check for local bindings and explicit configuration. A precedence error between explicit inputs alone is an ordinary bug.

### D06: Shared mutable state and lifecycle coupling

- **Criterion**. Shared state allows callers to interfere or imposes implicit lifecycle ordering.
- **Applies when**. Reads, writes and state lifetime are supplied.
- **Evidence**. Identify the shared state and its lifetime. Trace interfering calls or follow setup through failure, cleanup and re-entry. Show the resulting interference.
- **Limits**. Local memoization and synchronization preserving an invariant can be appropriate. A dropped argument alone does not establish shared state.

## Cross-cutting checks

- **Performance**. Identify repeated work, allocation, I/O, contention or latency and its frequency. Do not infer a defect from abstraction shape.
- **Compatibility**. Check visible inputs, outputs, errors, timing, ordering and public contracts. State the affected consumers or supported behavior.
- **Scope and proof**. Cite only supplied lines. If missing evidence prevents a decision, reviewers use `unclear` and ask a specific question. Only independent verifiers use `pending` for an inconclusive candidate.
