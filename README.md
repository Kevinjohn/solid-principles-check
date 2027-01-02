# solid-principles-check

Review JavaScript and TypeScript with a [SOLID checklist](skills/solid-pr-review/rubrics.md), [examples](skills/solid-pr-review/cookbook.md), five mechanical checks and compiler evidence.

**[Vision and boundaries for people and agents](vision.md)** · [Agent procedure](skills/solid-pr-review/SKILL.md) · [Full usage guide](docs/USAGE.md) · [GitHub Action](docs/ACTION.md)

## Review a branch

From a clone of this repository, with Node.js 20+, Git and pnpm 10.21.0, install the checker and link the skill into your agent’s skills directory.

```sh
pnpm install --frozen-lockfile
mkdir -p ~/.agents/skills
ln -s "$(pwd)/skills/solid-pr-review" ~/.agents/skills/solid-pr-review
```

In the project you’re changing, ask your coding agent to run the review.

> Review this branch for SOLID against the PR base. Verify findings independently and report any gaps in coverage.

The experimental review index points to callers, contracts and code worth a closer look. For example, it can show where an operation reads just one field of a larger required input. Reviewers check the caller's actual burden before raising a finding.

The skill runs inside your coding agent and reads the target without changing it. The checker needs no separate LLM API key.

**Experimental audit trail.** The skill saves review evidence and decisions privately outside the repository. You can use these records to recheck findings after fixes.

See [portable history and branch readiness](skills/solid-pr-review/audit-trail.md) for advanced use.

## Mechanical checks only

```sh
node bin/solid-principles-check.mjs check --target /path/to/project --diff origin/main...HEAD --fail-on none
```

The CLI and [GitHub Action](docs/ACTION.md) run the [five mechanical checks](docs/RULES.md). See the [usage guide](docs/USAGE.md) for local changes, rechecks, configuration and exit codes, or [real project reviews](docs/REVIEW-EVIDENCE.md) for examples of what the process caught and missed.

For automatic updates, use `Kevinjohn/solid-principles-check@v0`. The [Update v0 workflow](.github/workflows/update-v0.yml) tracks the highest stable `v0.x.y` release published on GitHub. Maintainers can also run it manually from the Actions tab.

---

## Development

```sh
pnpm test
pnpm run check:self
pnpm run docs:rules
```

The self-check scans this repository under `solid.config.json`.

[MIT license](LICENSE)
