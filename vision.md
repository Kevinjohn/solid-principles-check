# A repeatable SOLID review before a PR leaves draft

**Every change should face the same SOLID questions, even when the coding agent has lost the original instructions.**

On a long task, conventions in `AGENTS.md` can get buried or lost when the conversation is compacted. Any agent with the checker and the branch should be able to start the same review without the original conversation. We want to catch recurring design problems while they are still cheap to fix, before CI or human review.

Two reviewers may disagree about a design. They should be able to show which code they read, which contract they relied on and why they reached different conclusions. A pass applies to the reviewed change and the checks we ran. It cannot certify that a codebase follows SOLID.

## What should stay the same on every run

- **The input.** Identify the base, head, policy and scope. Give reviewers evidence from that snapshot. Make missing coverage visible.
- **The questions.** Work through the same checklist, even when the agent that wrote the code remembers different instructions. Check when each rule applies and what would rule a finding out.
- **The burden of proof.** Cite the code, name the affected caller or contract and explain the consequence. Have a separate reviewer try to disprove it. Leave a question open when the evidence runs out.
- **The readiness criteria.** Check readiness against the current branch. When the code changes, review it again. Close an earlier finding only when the correction is demonstrated.

For example, a formatter that reads only a locale may accept an entire application context. The useful question is whether a caller has to construct unrelated services just to format a value. A framework may require that exact signature. Check the caller and the contract before recommending a change.

## What a pass can miss

Independent verification challenges proposed findings. A reviewer who overlooks a problem and records `pass` or `n/a` sends nothing to the verifier. Scripts can check that files are listed and citations match. They cannot prove that every line was read or that two reviewer labels represent independent people or agents.

The author or their automation must run the gate before requesting review. It checks a committed snapshot against a private review record. It cannot see a fix that has yet to be committed or stop someone marking a PR ready on GitHub.

## Where the boundaries are

The adapter supplies evidence about callers, contracts and dependencies. Both the reviewer and the mechanical checks use that evidence. A clean mechanical result still leaves the design questions to answer.

Scripts should do the work we can specify precisely, from selecting files to validating citations and rejecting stale reports. Use judgement where the answer depends on intent, ownership or the consequences of a change. Keep mechanical results, verified findings and unanswered questions distinct.

This is the SOLID step in a wider review process. Documentation, framework conventions and personal coding preferences belong in their own checks. Keep one set of SOLID criteria. Put language syntax, compiler evidence and language-specific exceptions alongside the relevant adapter or language guide. JavaScript and TypeScript are the only supported languages today.

## When changing this project

Start with a failure you want to prevent recurring. Can a script remove a source of variation? If judgement is necessary, what evidence would let another reviewer challenge the conclusion? Keep a regression case for the problem and a nearby valid case when possible. More findings alone tell us little about whether a review improved.

The [review procedure](skills/solid-pr-review/SKILL.md) tells agents how to run a review. The [readiness policy](docs/SPEC.md#branch-readiness) defines what clears the gate.
