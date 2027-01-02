# Review and CLI guide

## Review a Repository or PR with the Agent Skill

From a clone of this repository, install dependencies once, and symlink the skill into your agent's skills directory (`git pull` keeps the skill, rubrics, and checker in sync):

```sh
pnpm install --frozen-lockfile
mkdir -p ~/.agents/skills && ln -s "$(pwd)/skills/solid-pr-review" ~/.agents/skills/solid-pr-review
```

Then ask your coding agent inside any TypeScript or JavaScript repository:

> Review this repository for SOLID. Verify the findings independently and give me the report.

> Review this branch for SOLID. Verify the findings independently and give me the report.

> Recheck this branch for SOLID and compare with `/path/to/last/result/findings.json`.

What the skill does:
- **Read-only on your target repo:** stores runs in a durable private directory outside the repository (`~/.local/state/solid-principles-check/reviews/` or `--out DIR` / `SOLID_REVIEW_DIR`), so reports persist across reboots for `--previous` rechecks.
- **Complete snapshot-consistent evidence:** local runs supply full source for every in-scope file plus direct imports, declarations, callers, related tests (capped at 200 supporting files / 2 MB, prioritized imports → resolved contracts → callers → tests), and base deleted files (up to 50 files / 500 KB) from the exact snapshot (committed Git blobs for `--branch` / `--diff`, captured worktree for local edits / `--all`). Oversized folders are split into balanced groups of at most 15 files.
- **Two-pass independent verification:** Pass 1 assesses all 12 contextual items ([rubrics](../skills/solid-pr-review/rubrics.md), [cookbook](../skills/solid-pr-review/cookbook.md), [JS/TS guide](../skills/solid-pr-review/languages/ts-js.md)) with exact code citations. Before resuming, [challenge one high-risk pass when applicable](../skills/solid-pr-review/SKILL.md#challenge-a-high-risk-pass). In pass 2, one independent verifier reviews the entire queue without seeing the reviewer’s identity or proposed corrections. For each candidate, record a factual observation before deciding `verified`, `disproved` or `pending`.
- **Recheck continuity:** pass `--previous findings.json` after making fixes. Verified findings close only with a passing assessment and a cited new correction line; unassessed or ambiguous findings remain open.

### Read the review index

Full local reviews include an experimental index in `context.md`. Follow each file offset to the numbered source. Check direct calls and possible calls through a contract separately. A static link cannot identify which implementation runs. The index flags unresolved contracts and missing caller source. Supporting files appear inline up to 300 lines total, then in `supporting.md`. Use `bundle.json` for all supplied locations and exact citation text.

For example, a formatter may read only `locale` from three required members. Follow the indexed calls and check whether a smaller input would be rejected. A fixed framework signature might settle the question. Environment access and mutable module bindings are similar prompts to trace precedence or lifetime. None of these leads counts as a finding.

### Run the review launcher directly

```sh
skill=/path/to/solid-principles-check/skills/solid-pr-review
node "$skill/scripts/workflow.mjs" --branch      # committed branch diff vs default base
node "$skill/scripts/workflow.mjs" --all         # full repository inventory (use --target src to skip docs/examples)
node "$skill/scripts/workflow.mjs"               # uncommitted local edits
node "$skill/scripts/workflow.mjs" --resume "$directory"
```

Pass `--diff BASE...HEAD` for an explicit base, `--previous FILE` to compare against an earlier `findings.json`, `--out DIR` to choose the run directory, `--bounded` for 120-line excerpts locally, or `--bundle FILE` to review a private [Action preparation](ACTION.md#private-preparation) bundle. With an installed npm/pnpm package (outside a Git checkout), set `SOLID_CHECKER_SHA` or `--checker FULL_SHA` to the installed commit.

See [real project reviews](REVIEW-EVIDENCE.md) for what the workflow caught, what it missed, and how to reproduce those comparisons.

### Check readiness before requesting review

After completing a whole-repository branch review, run this from the same checkout immediately before marking the PR ready.

```sh
node /path/to/solid-principles-check/bin/solid-principles-check.mjs gate --review "$directory/result/findings.json"
```

Automation can pass `--expected-base BASE_SHA --expected-head HEAD_SHA` from trusted PR metadata to check the intended comparison. For rechecks in fresh checkouts, configure [portable PR history](SPEC.md#portable-pr-history) from the first run. Store eligible results even when they contain blockers.

Use the JSON `ready` field or exit code. Only exit 0 clears the reviewed commit. Exit 1 means blocked and exit 2 means the review or Git comparison could not be validated. Keep the private run directory intact. A new commit needs a fresh review. The [readiness policy](SPEC.md#branch-readiness) leaves the existing `check` command and GitHub Action unchanged.

---

## Deterministic Mechanical CLI

Requires Node.js >= 20, Git, and pnpm 10.21.0.

```sh
# Check uncommitted working-tree edits and untracked files
node bin/solid-principles-check.mjs check --target /path/to/project

# Check a branch diff against main
node bin/solid-principles-check.mjs check --target /path/to/project --diff origin/main...HEAD --fail-on none

# Full repository scan
node bin/solid-principles-check.mjs check --target /path/to/project --all --tier law --top 10

# Inspect built-in mechanical checks offline
node bin/solid-principles-check.mjs rules
node bin/solid-principles-check.mjs explain SOLID-D02
```

- **Start in advisory mode (`--fail-on none`).** Calibrate against historical PRs before gating CI.
- The [five mechanical checks](RULES.md) cover `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, and `.cjs`: `SOLID-S04` (oversized complex function signal), `SOLID-L01` (refused required contract operation law), `SOLID-L02` (suppressed `TS2416` contract mismatch law), `SOLID-D01` (new runtime import cycle law), and `SOLID-D02` (configured layer violation law).
- `A...B` compares the merge base to `B`; `A..B` compares two endpoints. No range compares working-tree edits and visible untracked files against `HEAD`.
- `--tier`, `--principle`, and `--top` filter human views only; JSON, SARIF, and exit codes always evaluate all active findings.
- For isolated consumer installation, pack with `pnpm pack`, install the exact tarball (`pnpm add --save-dev --save-exact`), and commit the lockfile. See [docs/SPEC.md](SPEC.md) for compiler preset inputs, coverage semantics, and migration rules.

### Configure an import boundary (`solid.config.json`)

From the target checkout, run `node /path/to/solid-principles-check/bin/solid-principles-check.mjs init` to generate `solid.config.json`.

```json
{
  "failOn": "none",
  "layers": [
    { "name": "domain", "include": ["src/domain/**"], "disallow": ["infra"] },
    { "name": "infra", "include": ["src/infra/**"] }
  ]
}
```

Add `"disallowTypes": ["infra"]` to forbid type-only edges too. Use `"rules": { "SOLID-S04": "off" }` to disable a check, `// solid-ignore(SOLID-D02): <reason>` directly above a line (or `solid-ignore-file`), or configured `departures` with optional owner and UTC expiry.

### Exit codes

| Outcome | `none` | `error` | `warning` |
|---|---:|---:|---:|
| Complete, no active law or rule | 0 | 0 | 0 |
| Active law | 0 | 1 | 1 |
| Only unsupported code in scope | 0 | 2 | 2 |
| Incomplete required analysis or invalid request | 2 | 2 | 2 |

`SOLID-S04` is a `signal` and never sets a threshold failure. Incomplete analysis takes precedence over a threshold breach. Review `analysisStatus`, `coverage`, `shouldFail`, and `exitCode` together.
