# A repeatable SOLID review before a PR leaves draft

**Every change should face the same SOLID questions, even when the coding agent has lost the original instructions.**

On a long task, conventions in `AGENTS.md` can get buried or lost when the conversation is compacted. A review should be a procedure that any agent can pick up from the branch itself. We want to catch recurring design problems while they are still cheap to fix, before CI or human review.

Two reviewers may disagree about a design. They should be able to show which code they read, which contract they relied on and why they reached different conclusions. A pass applies to the reviewed change and the checks we ran. It cannot certify that a codebase follows SOLID.

## What should stay the same on every run

- **The input.** Identify the base, head, policy and scope. Give reviewers evidence from that snapshot. Make missing coverage visible.
- **The questions.** Work through the same checklist, even when the agent that wrote the code remembers different instructions. Check when each rule applies and what would rule a finding out.
- **The burden of proof.** Cite the code, name the affected caller or contract and explain the consequence. Have a separate reviewer try to disprove it. Leave a question open when the evidence runs out.
- **The readiness criteria.** Check readiness against the current branch. When the code changes, review it again. Close an earlier finding only when the correction is demonstrated.

For example, a formatter that reads only a locale may accept an entire application context. The useful question is whether a caller has to construct unrelated services just to format a value. A framework may require that exact signature. Check the caller and the contract before recommending a change.

## Where the boundaries are

Scripts should do the work we can specify precisely, from selecting files to validating citations and rejecting stale reports. Use judgement where the answer depends on intent, ownership or the consequences of a change. Keep mechanical results, verified findings and unanswered questions distinct.

This is the SOLID step in a wider review process. Documentation, framework conventions and personal coding preferences belong in their own checks. Keep one set of SOLID criteria. Put language syntax, compiler evidence and language-specific exceptions alongside the relevant adapter or language guide. JavaScript and TypeScript are the only supported languages today.

## When changing this project

Start with a failure you want to prevent recurring. Can a script remove a source of variation? If judgement is necessary, what evidence would let another reviewer challenge the conclusion? Keep a regression case for the problem and a nearby valid case when possible. More findings alone tell us little about whether a review improved.

The [review procedure](skills/solid-pr-review/SKILL.md) tells agents how to run a review. The [readiness policy](docs/SPEC.md#branch-readiness) defines what clears the gate.
