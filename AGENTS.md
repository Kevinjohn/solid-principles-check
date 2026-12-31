# Reviewing changes to this repository

Before merging any pull request, get two independent reviews of the same proposed diff from separate fresh sub-agents. Start both without the parent conversation (`fork_turns: "none"` or equivalent). Give each the base and head revisions, the intended behaviour and access to the repository. Keep their reviews independent of each other and of the author.

- **Standard review** — Check correctness, regressions, maintainability, tests and documentation against the request and [vision](vision.md).
- **Adversarial review** — Challenge assumptions. Look for counterexamples, ways a real user could get a misleading result and complexity the change could avoid.

Evaluate findings against the code. Fix confirmed problems and explain any disagreement. If the diff changes, have both roles review the updated diff before merging. Report both outcomes, the revisions reviewed and any remaining risks. Leave the PR unmerged if either review is missing.

This process applies to maintaining this repository. It does not add a step to the SOLID review in consuming projects.
