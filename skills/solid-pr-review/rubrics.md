# Pragmatic SOLID Review Rubrics

Use these advisory rubrics on supplied changed production code and its cited context. Rule labels identify review topics. They do not create mechanical findings or change enforcement. Establish a concrete consequence and check the smallest useful correction. Names, paths, vendor identity and framework conventions do not establish intent.

## S: Single Responsibility

### S01: Multiple responsibilities and disjoint cohesion

- Look for independent behavior in a class or functional module that changes for different reasons. Trace the state, dependencies and callers of each cluster.
- Flag when a change couples unrelated work, spreads edits across independent concerns, or prevents focused testing. Cite the operations and the coupling.
- Reject a split based only on length, different syntax, or a filename. Cohesive parsers and state machines may have many branches.

## O: Open/Closed

### O01: Shotgun surgery

- Look for the same extension requiring coordinated edits across separate consumers. Identify the variation and the repeated decisions in the supplied code.
- Flag when evidence shows recurring independent extension pressure and a shared extension point would reduce the edits. A hypothetical future variant is insufficient.

### O02: Polymorphic type tags

- Look for consumers selecting behavior by concrete type or tag when implementations already share a behavioral contract.
- Distinguish protocol dispatch from classification of finite data. Check callers, exhaustiveness and independent variation. A localized exhaustive switch or an `instanceof` check alone does not establish harm.

## L: Liskov Substitution

### L03: Ignored contract parameters

- Compare the shared contract and implementation. Flag when a meaningful input is ignored and a caller can receive a result outside the promised scope.
- Check whether the argument is optional or intentionally forwarded. Cite the contract and the affected path.

### L04: Caller capability sniffing

- Look for callers that inspect an implementation's capabilities to decide whether a promised operation works.
- Flag when callers must special-case implementations to avoid violating a shared contract. Capability negotiation explicitly allowed by the contract may be appropriate.

### L05: Silent no-op overrides

- Compare the required behavior with an override that returns successfully without performing it.
- Flag a caller-visible broken guarantee. Exclude intentional extension hooks, optional operations and test doubles when their contract permits the behavior.

## I: Interface Segregation

### I01: Forced no-op implementation

- Look for implementations providing empty operations solely to satisfy a required interface.
- Flag when callers can invoke unsupported behavior or implementers must maintain meaningless methods. Check whether a no-op is a valid implementation of the contract.

### I02: Excessive parameter or context coupling

- Trace the fields a function actually reads or forwards. Flag when callers must construct unrelated capabilities to use narrow behavior and a smaller contract would remove that burden.
- A data value consumed as a whole, a fixed boundary signature, or a parameter forwarded to a collaborator may be appropriate.

### I03: Client role divergence

- Compare actual clients of a behavioral interface. Flag when distinct client groups depend on unrelated subsets and changes to one role force changes on the others.
- Optional capabilities alone do not prove role divergence. Check whether splitting would reduce real coupling.

## D: Dependency Inversion

### D03: Concrete dependency instantiation

- Trace construction, effects and callers. Flag when policy directly constructs a detail whose lifecycle, operation or change makes policy hard to test or evolve.
- An external import alone does not establish volatility. Pure values and construction at a demonstrated wiring boundary may be appropriate.

### D05: Hidden ambient infrastructure dependencies

- Trace access to process configuration, network or other ambient infrastructure. Flag when policy silently depends on external state and callers cannot control or test it through the contract.
- Check bindings, control flow, declared configuration and effects. A local value or shadowed binding does not establish ambient access.

### D06: Shared mutable state and lifecycle coupling

- Trace writes, reads, lifetime and the operations sharing the state. Flag when unrelated callers or concurrent operations can interfere, or when lifecycle ordering becomes an implicit requirement.
- Distinguish synchronization that preserves an invariant from local memoization. Check scope, invalidation, failure and ordering before recommending isolation.

## Cross-cutting checks

- **Performance**. Identify repeated work, allocation, I/O, contention or latency and its frequency. Do not infer a performance defect from abstraction shape.
- **Compatibility**. Check visible inputs, outputs, errors, timing, ordering and public contracts. State the affected consumers or supported behavior.
- **Scope and proof**. Cite only supplied lines. If needed caller or contract evidence is missing, mark the candidate pending. Recommend the smallest change that addresses demonstrated harm.
