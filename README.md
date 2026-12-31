# solid-principles-check

Review a TypeScript or JavaScript repository, folder, or pull request against SOLID principles. It pairs a read-only two-pass **agent review skill** (12 architectural assessments with independent verification and recheck tracking) with **five deterministic mechanical checks** (`SOLID-S04`, `SOLID-L01`, `SOLID-L02`, `SOLID-D01`, `SOLID-D02`) backed by the TypeScript compiler API.

No LLM API keys or external services are required. The skill runs inside your coding agent (Antigravity, Claude Code, Codex), while the mechanical CLI and GitHub Action run deterministically in CI.

---

## Review a Repository or PR with the Agent Skill

Clone this repository, install dependencies once, and symlink the skill into your agent's skills directory (`git pull` keeps the skill, rubrics, and checker in sync):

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
- **Complete snapshot-consistent evidence:** local runs supply full source for every in-scope file plus direct imports, declarations, callers, related tests (capped at 200 supporting files / 2 MB, prioritized imports -> callers -> tests), and base deleted files (up to 50 files / 500 KB) from the exact snapshot (committed Git blobs for `--branch` / `--diff`, captured worktree for local edits / `--all`). Oversized folders are split into balanced groups of at most 15 files.
- **Two-pass independent verification:** Pass 1 assesses all 12 contextual items ([rubrics.md](skills/solid-pr-review/rubrics.md), [cookbook.md](skills/solid-pr-review/cookbook.md)) with exact code citations. Pass 2 withholds the reviewer's identity and proposed correction, requires an independent factual observation of what the code does before judging, and records `verified`, `disproved`, or `pending`.
- **Recheck continuity:** pass `--previous findings.json` after making fixes. Verified findings close only with a passing assessment and a cited new correction line; unassessed or ambiguous findings remain open.

### Run the review launcher directly

```sh
skill=/path/to/solid-principles-check/skills/solid-pr-review
node "$skill/scripts/workflow.mjs" --branch      # committed branch diff vs default base
node "$skill/scripts/workflow.mjs" --all         # full repository inventory (use --target src to skip docs/examples)
node "$skill/scripts/workflow.mjs"               # uncommitted local edits
node "$skill/scripts/workflow.mjs" --resume "$directory"
```

Pass `--diff BASE...HEAD` for an explicit base, `--previous FILE` to compare against an earlier `findings.json`, `--out DIR` to choose the run directory, `--bounded` for 120-line excerpts locally, or `--bundle FILE` to review a private [Action preparation](docs/ACTION.md#private-preparation) bundle. With an installed npm/pnpm package (outside a Git checkout), set `SOLID_CHECKER_SHA` or `--checker FULL_SHA` to the installed commit.

See [real project reviews](docs/REVIEW-EVIDENCE.md) for what the workflow caught, what it missed, and how to reproduce those comparisons.

### Check readiness before requesting review

After completing a whole-repository branch review, run this from the same checkout immediately before marking the PR ready.

```sh
solid-principles-check gate --review "$directory/result/findings.json"
```

Use the JSON `ready` field or exit code. Only exit 0 clears the reviewed commit. Exit 1 means blocked and exit 2 means the review or Git comparison could not be validated. Keep the private run directory intact. A new commit needs a fresh review. The [readiness policy](docs/SPEC.md#branch-readiness) leaves the existing `check` command and GitHub Action unchanged.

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
- The [five mechanical checks](docs/RULES.md) cover `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, and `.cjs`: `SOLID-S04` (oversized complex function signal), `SOLID-L01` (refused required contract operation law), `SOLID-L02` (suppressed `TS2416` contract mismatch law), `SOLID-D01` (new runtime import cycle law), and `SOLID-D02` (configured layer violation law).
- `A...B` compares the merge base to `B`; `A..B` compares two endpoints. No range compares working-tree edits and visible untracked files against `HEAD`.
- `--tier`, `--principle`, and `--top` filter human views only; JSON, SARIF, and exit codes always evaluate all active findings.
- For isolated consumer installation, pack with `pnpm pack`, install the exact tarball (`pnpm add --save-dev --save-exact`), and commit the lockfile. See [docs/SPEC.md](docs/SPEC.md) for compiler preset inputs, coverage semantics, and migration rules.

### Configure an import boundary (`solid.config.json`)

Run `solid-principles-check init` to generate `solid.config.json`:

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

---

## GitHub Action

Use the [pinned workflow template](docs/ACTION.md) pinned to the full reviewed checker SHA with `fetch-depth: 0`. Start with `fail-on: 'none'` and `comment: 'false'`, then enable comments or SARIF upload separately if needed.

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
