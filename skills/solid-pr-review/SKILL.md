---
name: solid-pr-review
description: Read-only, framework-agnostic SOLID principles PR review skill. Pre-indexes changed files and structural signals via solid-principles-check prepare, applies pragmatic anti-dogma SOLID rubrics, runs a mandatory hostile verification pass on all candidate findings, and emits unified findings.json + report.md. Use when reviewing a PR, branch diff, or module for SOLID design issues.
---

# SOLID PR Review

Review a pull request, branch diff, or repository target for **real SOLID architectural issues** (tangled responsibilities, shotgun-surgery extension points, broken substitution contracts, wide interfaces, and volatile dependency leaks) without speculative abstraction.

This skill is strictly **read-only** on target source code.

## Inputs

| Input | Values | Default |
| :--- | :--- | :--- |
| `target` | Repository root or directory path. | Current directory. |
| `diff` | Git diff range (e.g. `origin/main...HEAD`, `A..B`, or `auto`). | `auto` (resolves `origin/main`, `origin/master`, `main`, `master`, or `HEAD~1`). |
| `config` | Optional path to `solid.config.json`. | Auto-detected if present. |
| `report` | `file` (write `report.md` + `findings.json` to `${TMPDIR:-/tmp}/solid-review-<run-id>/`) or `inline` (reply only, no report files written). | `inline` for a PR/diff; `file` for whole repo. |

Take inputs from the request; do not ask for ones that have defaults.

## Non-negotiable Rules

1. **Read-only on target source code.** Never edit target source files, never write temporary artifacts inside the target repo (use `${TMPDIR:-/tmp}`), and never post PR comments unless explicitly asked.
2. **Mechanical pre-index first.** Always run `solid-principles-check prepare` before judging the diff so your review is grounded in concrete AST/graph metrics and mechanical findings. If `prepare` exits with code `2` (incomplete analysis / shallow clone / git error), stop and report the error; never fabricate a clean review.
3. **Pragmatism & anti-dogma filter (reject textbook noise):**
   - **Concrete harm test:** Every finding MUST name a concrete bug, maintenance failure, or testability blocker caused by this change. "Violates textbook SOLID" alone is not a finding.
   - **YAGNI test:** NEVER recommend extracting an interface for a single concrete implementation unless it crosses an I/O, network, database, clock, or plugin/testing seam.
   - **Closed-union test:** NEVER flag an exhaustive `switch` over a small closed discriminated union localized in one mapper/parser.
   - **Scope test:** NEVER flag pre-existing debt in untouched code outside the PR's blast radius.
4. **Evidence first.** Cite exact `path:line` locations and real symbol names for every finding.
5. **Hostile verification is mandatory** for **all** candidate findings (including verifying mechanical findings for contextual exceptions or departures). Verified LLM findings remain advisory (`signal`), respect inline `solid-ignore` and `solid.config.json` departures, and never gate deterministic CI exit codes.

## Impact & Severity Mapping

Unified findings carry `impact` (`high | medium | low`), `tier` (`law | rule | signal`), and `severity` (`error | warning | note`):

- `impact: "high"` (`severity: "error"`): Broken substitutability (`L`) that can crash callers at runtime, circular/layer dependency (`D`) violating core architecture, or multi-file shotgun surgery (`O`) already manifesting in the PR.
- `impact: "medium"` (`severity: "warning"`): Genuine multi-actor class/module tangle (`S`), wide context coupling harming testability (`I`), or hard-coded volatile I/O client inside domain logic (`D`).
- `impact: "low"` (`severity: "note"`): Local seam prompt or mild contract smell worth noting once without blocking merge.

## Steps

### 1. Pre-index mechanical findings and review signals

Run `solid-principles-check prepare` writing output outside the target repo:

```sh
solid-principles-check prepare --target <target> --diff <diff> [--config <config>] --out "${TMPDIR:-/tmp}/solid-review-signals.json"
```

Inspect `${TMPDIR:-/tmp}/solid-review-signals.json` and branch on `prepareContext.recommendedReviewMode`:

- **`skip-clean`:** Zero mechanical findings and `<= 5` production code files changed (and `0` `unsupportedCodeFiles`). Quickly confirm `changedContext` / `nonCodeChangedFiles` contains no architectural shift and report clean; do **not** invent findings.
- **`single-pass`:** Review all mechanical findings/signals and changed production code files in one pass.
- **`sharded-by-subsystem`:** More than 15 production code files changed. Group your review by `prepareContext.subsystems` (either sequentially per subsystem or with parallel read-only subagents, one per subsystem) and merge verified findings at the top level.

If `prepareContext.unsupportedCodeFiles` is non-empty (non-TS/JS code files such as `.py`, `.go`, `.rs`, `.java`, `.rb`, `.php`, `.swift`, `.kt`, `.cs`), inspect those diffs directly against `rubrics.md`. Ignore `prepareContext.nonCodeChangedFiles` (`.md`, `.yml`, `.json`, `.svg`) unless config affects architectural boundaries.

### 2. Evaluate signals and touched seams against `rubrics.md`

Read [rubrics.md](./rubrics.md) in this skill's directory.

For each mechanical finding/signal and each non-trivial symbol modified in `prepareContext.changedContext`:
1. Read the changed code AND its immediate callers, callees, base classes, or implemented interfaces.
2. Evaluate against the five SOLID rubrics (`S`, `O`, `L`, `I`, `D`) and the Pragmatism Filter.
3. Discard any signal that turns out to be clean idiomatic code (record a 1-line dismissal reason for transparency).
4. Draft candidate findings using the unified schema in Step 4.

### 3. Hostile Verification Pass (all candidate findings)

Hand every candidate finding to a **fresh read-only verifier** (or run an explicit adversarial check when single-agent) whose explicit job is to **disprove** the finding by checking:
- Is there an existing departure (`solid.config.json` or inline `solid-ignore`)?
- Is this actually one cohesive actor or an intentional composition root / factory / infra adapter / null object?
- Would the suggested refactor add indirection without a real seam or second implementation?
- Is this an exhaustive closed union where `switch` is clearer and safer than polymorphism?

Only findings that survive hostile verification keep `verdict: "verified"`. Drop disproved findings and record a 1-line dismissal reason.

### 4. Emit the unified report

- When `report === "inline"`: output the Markdown summary directly in your reply (do not write `report.md` or `findings.json`).
- When `report === "file"`: write `report.md` and `findings.json` to `${TMPDIR:-/tmp}/solid-review-<run-id>/`.

#### Unified `findings.json` schema

```json
{
  "schemaVersion": "1.0",
  "tool": "solid-principles-check",
  "mode": "diff",
  "summary": { "high": 0, "medium": 1, "low": 0, "dismissedSignals": 1 },
  "findings": [
    {
      "id": "SOLID-S01::src/orders.ts::OrderService::",
      "ruleId": "SOLID-S01",
      "principle": "S",
      "tier": "signal",
      "severity": "warning",
      "impact": "medium",
      "source": "skill",
      "verdict": "verified",
      "file": "src/orders.ts",
      "line": 42,
      "endLine": 180,
      "symbol": "OrderService",
      "delta": "new",
      "message": "OrderService couples billing math and SMTP delivery retries.",
      "evidence": ["src/orders.ts:42-95 (pricing)", "src/orders.ts:97-180 (mail retry)"],
      "whyItHurts": "Changes to mail transport retries require modifying and re-testing core billing logic.",
      "minimalRefactor": "Extract SMTP delivery into an OrderReceiptNotifier injected into OrderService."
    }
  ],
  "dismissedSignals": [
    {
      "ruleId": "SOLID-O01",
      "file": "src/state.ts",
      "line": 104,
      "reason": "Exhaustive switch over closed 6-state union in a single state machine."
    }
  ]
}
```

#### `report.md` / inline sections

1. **Executive summary** (counts by principle and impact, plus scope reviewed).
2. **Verified findings** grouped by impact (`high`, `medium`, `low`), each with `path:line`, principle, concrete failure mode, and minimal refactor.
3. **Dismissed signals** (brief bulleted list showing mechanical signals checked and cleared).
