---
name: solid-pr-review
description: Read-only, framework-agnostic SOLID principles PR review skill. Pre-indexes changed files and structural signals via solid-principles-check prepare, applies pragmatic anti-dogma SOLID rubrics, runs a mandatory hostile verification pass on high/medium findings, and emits unified findings.json + report.md. Use when reviewing a PR, branch diff, or module for SOLID design issues.
---

# SOLID PR Review

Review a pull request, branch diff, or repository target for **real SOLID architectural issues** —
tangled responsibilities, shotgun-surgery extension points, broken substitution contracts, fat
interfaces, and volatile dependency leaks — **without SOLID dogma or speculative abstraction**.

This skill is strictly **read-only** on target source code.

## Inputs

| Input | Values | Default |
| :--- | :--- | :--- |
| `target` | Repository root or directory path. | Current directory. |
| `diff` | Git diff range (e.g. `origin/main...HEAD`, `A..B`, or `auto`). | `auto` (resolves `origin/main`, `origin/master`, `main`, `master`, or `HEAD~1`). |
| `config` | Optional path to `solid.config.json`. | Auto-detected if present. |
| `report` | `file` (write `report.md` + `findings.json`) or `inline` (reply only). | `inline` for a PR/diff; `file` for whole repo. |

Take inputs from the request; do not ask for ones that have defaults.

## Non-negotiable Rules

1. **Read-only on target source code.** Never edit target source files, never write temporary artifacts inside the target repo (use `${TMPDIR:-/tmp}`), and never post PR comments unless explicitly asked.
2. **Mechanical pre-index first.** Always run `solid-principles-check prepare` before judging the diff so your review is grounded in concrete AST/graph metrics and mechanical findings. If `prepare` exits with code `2` (incomplete analysis / shallow clone / git error), stop and report the error — never fabricate a clean review.
3. **Pragmatism & anti-dogma filter (reject textbook noise):**
   - **Concrete harm test:** Every finding MUST name a concrete bug, maintenance failure, or testability blocker caused by this change. "Violates textbook SOLID" alone is not a finding.
   - **YAGNI test:** NEVER recommend extracting an interface for a single concrete implementation unless it crosses an I/O, network, database, clock, or plugin/testing seam.
   - **Closed-union test:** NEVER flag an exhaustive `switch` over a small closed discriminated union localized in one mapper/parser.
   - **Scope test:** NEVER flag pre-existing debt in untouched code outside the PR's blast radius.
4. **Evidence first.** Cite exact `path:line` locations and real symbol names for every finding.
5. **Hostile verification is mandatory** for all `high` and `medium` findings (including verifying mechanical findings for contextual exceptions or departures).

## Impact & Severity Mapping

Unified `findings.json` items carry both `severity` (aligned with mechanical/SARIF levels) and `impact`:

- `impact: "high"` (`severity: "error"`): Broken substitutability (`L`) that can crash callers at runtime, circular/layer dependency (`D`) violating core architecture, or multi-file shotgun surgery (`O`) already manifesting in the PR.
- `impact: "medium"` (`severity: "warning"`): Genuine multi-actor class/module tangle (`S`), wide context coupling harming testability (`I`), or hard-coded volatile I/O client inside domain logic (`D`).
- `impact: "low"` (`severity: "note"`): Local seam prompt or mild contract smell worth noting once without blocking merge.

## Steps

### 1. Pre-index mechanical findings and review signals

Run `solid-principles-check prepare` writing output to a temp directory outside the target repo:

```sh
solid-principles-check prepare --target <target> --diff <diff> [--config <config>] --out "${TMPDIR:-/tmp}/solid-review-signals.json"
```

Inspect `signals.json`:
- Check `prepareContext.recommendedReviewMode`, `prepareContext.unsupportedChangedFiles`, and `prepareContext.deletedFiles`.
- If `recommendedReviewMode === "skip-clean"` AND the diff is trivial (docs/config/tests/tiny bugfix), confirm quickly and report clean — do **not** invent findings.
- If `unsupportedChangedFiles` contains nontrivial code in languages without a deep AST adapter, perform a direct semantic read of those diffs against `rubrics.md`.

### 2. Evaluate signals and touched seams against `rubrics.md`

Read [rubrics.md](./rubrics.md) in this skill's directory.

For each mechanical finding/signal and each non-trivial symbol modified in `changedFiles`:
1. Read the changed code AND its immediate callers, callees, base classes, or implemented interfaces.
2. Evaluate against the five SOLID rubrics (`S`, `O`, `L`, `I`, `D`) and the Pragmatism Filter.
3. Discard any signal that turns out to be clean idiomatic code (record a 1-line dismissal reason for transparency).
4. Draft candidate findings with: `ruleId`, `principle`, `impact`, `severity`, `file`, `line`, `symbol`, `evidence`, `whyItHurts`, and `minimalRefactor`.

### 3. Hostile Verification Pass (high & medium findings)

Hand every `high` and `medium` candidate to a **fresh read-only verifier** (or run an explicit adversarial check when single-agent) whose explicit job is to **disprove** the finding by checking:
- Is there an existing departure (`solid.config.json` or inline `solid-ignore`)?
- Is this actually one cohesive actor or an intentional composition root / factory / infra adapter / null object?
- Would the suggested refactor add indirection without a real seam or second implementation?
- Is this an exhaustive closed union where `switch` is clearer and safer than polymorphism?

Only findings that survive hostile verification keep `verdict: "verified"`. Drop disproved findings and record a 1-line dismissal reason.

### 4. Emit the unified report

Produce:
- **`findings.json`** (same unified schema as mechanical output, with `source: "skill"` and `verdict: "verified" | "unverified-low"` for semantic items alongside verified `"mechanical"` items).
- **`report.md`** (or inline reply) containing:
  1. **Executive summary** (counts by principle and impact, plus scope reviewed).
  2. **Verified findings** grouped by impact (`high`, `medium`, `low`), each with `path:line`, principle, concrete failure mode, and minimal refactor.
  3. **Dismissed signals** (brief bulleted list showing mechanical signals checked and cleared).
