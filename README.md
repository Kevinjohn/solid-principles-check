# solid-principles-check

**Catch real architectural decay in pull requests — circular dependencies, broken substitution contracts, shotgun-surgery switches, fat interfaces, and tangled responsibilities — without SOLID dogma, framework lock-in, or noisy false positives.**

Deep AST & dependency-graph analysis for **TypeScript & JavaScript** (framework-agnostic: React, Next.js, AdonisJS, NestJS, Express, Fastify, Node, Deno, Bun), plus **zero-dependency structural & import-graph analysis across 9 additional languages** (Python, Go, Rust, Swift, Java, C#, Kotlin, PHP, Ruby) and a universal Layer 2 review engine.

No LLM API key required for CI. Single runtime dependency (`typescript`). Sub-second on 1,500-file codebases.

```text
$ npx github:Kevinjohn/solid-principles-check check --diff origin/main...HEAD

solid-principles-check — diff origin/main...HEAD (14 changed file(s) in 312ms)
Summary: 1 law(s), 0 rule(s), 2 signal(s), 0 departure(s) | fail-on: none

[LAW] SOLID-D01 (D) src/api/fetchApi.ts:3
  PR introduces circular runtime import "src/api/fetchApi.ts" -> "src/lib/auditWarning.ts"
  (cycle: src/api/fetchApi.ts -> src/lib/auditWarning.ts -> src/store/useStore.ts -> src/api/fetchApi.ts).
  Suggestion: Invert this edge by extracting shared contracts into a lower-level module or passing a callback/interface.

[SIGNAL] SOLID-S01 (S) src/services/company_import_service.ts:59-288
  Class "CompanyImportService" has 2 disjoint method/state clusters:
  [applyCompanyImport, previewCompanyImport, applyConfirmedImport, digestDocument] vs [readRequestDocument, parseRequestDocument].
  Suggestion: Check whether each cluster has a distinct reason to change; if so, extract one cluster at its natural seam.

[SIGNAL] SOLID-I03 (I) src/account/ports.ts:86-196
  Exported contract "AccountAdminPort" declares 22 methods (threshold 10).
  Suggestion: Observed 2 disjoint caller roles across 5 call sites — split along: Role 1 (3 callers): [countUsers, findById, listUsers] vs Role 2 (2 callers): [deleteUser, rotateApiKey, suspendUser].

Resolved in this PR (1):
  ✓ SOLID-D01 (D) src/billing/tax.ts:2 — Eliminated circular runtime import cycle.
```

---

## Why This Exists (And Honest Tradeoffs)

Most "SOLID linters" fail for one of two reasons:
- **Pure static linters** pretend line counts = Single Responsibility and spam PRs with false positives.
- **Pure LLM PR reviewers** are slow, cost money on every push, and preach dogmatic Java-2005 OOP ("extract an `IUserService` interface for this single class!").

`solid-principles-check` splits the problem honestly into **two layers**:

1. **Layer 1 — Deterministic Mechanical Engine (zero LLM, fast, free, CI-native):**
   - **Hard Laws (`law`) & Rules (`rule`):** Things an AST + dependency graph *can* prove deterministically (new runtime import cycles, configured layer violations, concrete subtypes throwing `NotImplemented`, `@ts-expect-error`/`as any` overrides, empty no-op interface stubs, domain `instanceof` dispatch ladders).
   - **Advisory Signals (`signal`):** Structural smells that need human or agent judgment (LCOM4 disjoint method clusters, mixed architectural concerns, shotgun-surgery switch growth, bloated contracts, fat parameters, uninjected volatile I/O clients). **Signals never fail CI.**
   - **Truthful Git Snapshot Deltas + Debt Celebration:** Reads exact `base` and `head` commits via batched `git cat-file --batch`, tracks renames (`-M`), compares newly introduced dependency edges (shrinking an existing cycle never fails CI), detects worsened metrics, and **celebrates eliminated pre-existing SOLID debt** (`Resolved in this PR`) when a PR cleans up cycles or broken contracts.
   - **Data-Driven ISP Role Splits:** When an interface trips `SOLID-I03` / `SOLID-I04`, analyzes actual repository callers to recommend concrete method-subset role splits rather than generic "split this interface" boilerplate.
2. **Layer 2 — Turnkey Provider-Agnostic AI Review + Portable Agent Skill:**
   - **Built-in `review` command (zero extra deps):** Runs a 2-pass **Reviewer -> Fresh Hostile Verifier** pipeline against Anthropic, OpenAI, Google Gemini, or any OpenAI-compatible endpoint (Ollama, OpenRouter, vLLM), automatically skipping at **$0** on clean PRs (`skip-clean`).
   - **Portable Agent Skill ([`skills/solid-pr-review/SKILL.md`](skills/solid-pr-review/SKILL.md)):** Consumes `solid-principles-check prepare`'s `signals.json` + diff excerpts inside Claude Code, Codex, Cursor, T3 Code, or Antigravity using the same anti-dogma rubrics ([`rubrics.md`](skills/solid-pr-review/rubrics.md)).

---

## Quick Start

### 1. GitHub Action (5 lines, zero config)

Requires Node.js >= 20 (pre-installed on `ubuntu-latest`) and `fetch-depth: 0` so git merge-base and snapshot deltas are computed truthfully.

```yaml
name: SOLID Check
on: [pull_request]

permissions:
  contents: read
  pull-requests: write

jobs:
  solid:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: Kevinjohn/solid-principles-check@v0 # or pin a full commit SHA
```

- **Advisory by default:** Posts/updates one sticky PR comment when findings, signals, or resolved SOLID debt appear, stays completely silent on clean PRs, writes a job summary + SARIF 2.1.0 file, and exits `0`.
- **Safe on public fork PRs:** On external fork PRs where `GITHUB_TOKEN` is read-only (HTTP 403), the comment step logs a warning and exits `0` while keeping the job summary and SARIF artifact intact.
- **Opt-in CI gating:** Set `"failOn": "error"` in `solid.config.json`, or pass `fail-on: error` (`none | error | warning`) in the Action input.
- **Opt-in 2-pass Layer 2 AI review:** Pass `llm-review: 'true'`, `llm-provider: anthropic` (or `openai` / `gemini` / `openai-compatible`), and `llm-api-key: ${{ secrets.ANTHROPIC_API_KEY }}`. Clean PRs automatically skip LLM calls at **$0**.

### 2. CLI (local, pre-push, or any CI — runs directly from GitHub via `npx`)

> **npm 12+ note:** npm 12 disables git URLs by default; pass `--allow-git=all` (e.g. `npx --allow-git=all github:Kevinjohn/solid-principles-check check`), or clone once and run `node bin/solid-principles-check.mjs`.

```sh
# Check working tree changes against HEAD
npx github:Kevinjohn/solid-principles-check check

# Auto-detect base branch (origin/main, origin/master, main, master, HEAD~1)
npx github:Kevinjohn/solid-principles-check check --diff auto

# Check any explicit git range (reads exact commit objects, not working tree)
npx github:Kevinjohn/solid-principles-check check --diff origin/main...HEAD

# Full repository scan (respects .gitignore automatically), optionally filtered
npx github:Kevinjohn/solid-principles-check check --all
npx github:Kevinjohn/solid-principles-check check --all --tier law,rule --principle L,D --top 20

# Output SARIF 2.1.0 (GitHub Code Scanning annotations) or Markdown
npx github:Kevinjohn/solid-principles-check check --diff origin/main...HEAD --format sarif --out solid.sarif
npx github:Kevinjohn/solid-principles-check check --diff origin/main...HEAD --format markdown

# Run turnkey 2-pass Layer 2 semantic review (auto-detects ANTHROPIC/OPENAI/GEMINI_API_KEY or SOLID_LLM_BASE_URL)
npx github:Kevinjohn/solid-principles-check review --diff origin/main...HEAD

# Explain any rule offline with before/after examples and anti-dogma exceptions
npx github:Kevinjohn/solid-principles-check explain SOLID-D01

# List all 25 built-in rules & signals
npx github:Kevinjohn/solid-principles-check rules
```

Exit codes: `0` (pass / advisory), `1` (`fail-on` threshold exceeded), `2` (CLI, config, or incomplete git/IO failure — never fails open silently).

### 3. Portable Agent Review Skill (Claude Code, Codex, Cursor, T3 Code, Antigravity)

```sh
npx github:Kevinjohn/solid-principles-check prepare --diff auto --out "${TMPDIR:-/tmp}/solid-review-signals.json"
```

Then point your coding agent at [`skills/solid-pr-review/SKILL.md`](skills/solid-pr-review/SKILL.md).

---

## Language Support

| Tier | Languages | Capabilities |
| :--- | :--- | :--- |
| **Deep AST + Graph** | TypeScript & JavaScript (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) | Full 25-rule AST & contract analysis, ESM + CommonJS + dynamic `import()`, `tsconfig.json` `paths`/`baseUrl`, `package.json` `#imports`, LCOM4 call+field graph, constructor-field ISP caller-role splits, cycle/layer graph. |
| **Multi-Language Structural + Graph** | Python, Go, Rust, Swift, Java, C#, Kotlin, PHP, Ruby | Local & external import resolution (`go.mod`, `composer.json` PSR-4, Python relative/module imports, Rust `crate::`/`super::`/`mod`, Ruby `require_relative`), circular dependencies (`SOLID-D01`), configured layer boundaries (`SOLID-D02`), mixed concerns (`SOLID-S02`), oversized/complex functions (`SOLID-S04`), high fan-out (`SOLID-S05`), switch & provider branching (`SOLID-O01`/`O03`), bloated interfaces/protocols/traits (`SOLID-I03`), boolean/wide params (`SOLID-I05`), ambient env reads (`SOLID-D05`), and advisory stub detection (`SOLID-L01`). |
| **Universal Layer 2** | Any language | Built-in `review` command and portable `solid-pr-review` skill inspect diff excerpts directly without false `skip-clean` shortcuts. |

---

## Anti-Dogma Guardrails (What We Explicitly Do NOT Flag)

Every false positive caught during real-world calibration becomes a permanent negative regression test:

- No 1-to-1 interface mandates or speculative abstractions.
- Exhaustive closed-union switches guarded by `never` / `assertNever` are **not** flagged (`SOLID-O01`).
- Error-boundary `instanceof` handlers (`E_*`, `*Error`, `*Exception`, `catch` blocks), DOM/built-in checks (`Date`, `RegExp`, `Node`, `HTMLElement`), TypeScript type guards (`x is Foo`), and passive `console.log(x.constructor.name)` are **not** flagged (`SOLID-O02`).
- Private helper methods unrelated to an implemented/inherited contract are **not** flagged (`SOLID-L01`/`L02`/`L03`/`I01`).
- `Noop*`/`Null*` adapters, lifecycle hooks (`dispose`, `close`), pure data DTOs, and `*Options`/`*Config`/`*Props` bags are **not** flagged (`SOLID-I01`/`I02`/`I03`).
- Pure value objects (`Date`, `Map`, `URL`, `Error`, `*Paginator`, `*Request`), composition roots (`bin/`, `scripts/`, root `index.*`), factories, and `*Repository`/`*Adapter` classes are **not** flagged (`SOLID-D03`).
- Pure re-export barrels (`export * from ...`) are **not** flagged (`SOLID-D04`), and pure `import type` / `export { type X }` edges are excluded from runtime cycles (`SOLID-D01`).
- `.gitignore`'d build artifacts and minified bundles are automatically skipped.

---

## Built-In Rules & Signals (25 Total)

| ID | Principle | Tier | Summary |
| :--- | :---: | :---: | :--- |
| `SOLID-S01` | **S** | `signal` | Disjoint cohesion clusters (LCOM4 with `this.helper()`, `this[sym]()`, and `Class.helper(this)` edges) |
| `SOLID-S02` | **S** | `signal` | Non-composition-root file mixes ≥3 architectural concern buckets (DB, HTTP, FS, UI, queue…) |
| `SOLID-S03` | **S** | `signal` | File above seam-size prompt with ≥20% PR growth |
| `SOLID-S04` | **S** | `signal` | Oversized + complex function/method (≥80 code lines AND cyclomatic complexity ≥12) |
| `SOLID-S05` | **S** | `signal` | God constructor (≥7 injected deps) or high module fan-out (≥15 local runtime imports) |
| `SOLID-S06` | **S** | `signal` | Disjoint functional module cohesion (≥6 exported functions forming disjoint dependency clusters) |
| `SOLID-O01` | **O** | `signal` | Correlated shotgun-surgery `switch` / `if-else` expansion across files or non-exhaustive chain ≥5 branches |
| `SOLID-O02` | **O** | `rule` | Consumer dispatches via ≥2 domain `instanceof` checks or control-flow `.constructor.name` |
| `SOLID-O03` | **O** | `signal` | Business logic branches on hardcoded infrastructure providers (`sqlite`, `pg`, `mysql`, `s3`, `stripe`…) |
| `SOLID-L01` | **L** | `law` | Concrete subtype/implementation throws `NotImplemented` / `Unsupported` on a contract method |
| `SOLID-L02` | **L** | `law` | Contract override suppresses compatibility (`@ts-expect-error`, `@ts-ignore`, unsafe `any` return cast) |
| `SOLID-L03` | **L** | `signal` | Confirmed contract method ignores declared parameter(s) |
| `SOLID-L04` | **L** | `rule` | Caller probes capabilities (`'method' in dep` / `typeof dep.method === 'function'`) on a behavioral contract |
| `SOLID-L05` | **L** | `signal` | Subclass overrides a base class method with an empty no-op body |
| `SOLID-I01` | **I** | `rule` | Class implements an interface with empty no-op contract methods |
| `SOLID-I02` | **I** | `signal` | Function depends on wide behavioral interface (≥8 members, barrel & alias resolved) while reading ≤2 |
| `SOLID-I03` | **I** | `signal` | Exported behavioral interface declares ≥10 methods |
| `SOLID-I04` | **I** | `signal` | Behavioral interface marks ≥3 methods optional (≥30% optional ratio) |
| `SOLID-I05` | **I** | `signal` | Public function accepts ≥2 boolean control-flag parameters or ≥6 positional parameters |
| `SOLID-D01` | **D** | `law` | PR introduces a new runtime dependency edge participating in a circular dependency |
| `SOLID-D02` | **D** | `law` | Import violates optional layer boundary rules in `solid.config.json` |
| `SOLID-D03` | **D** | `signal` | Business-logic unit directly instantiates a volatile I/O client instead of injecting it |
| `SOLID-D04` | **D** | `signal` | High-fan-in stable module newly depends on an unstable leaf module |
| `SOLID-D05` | **D** | `signal` | Domain/service module directly reads `process.env`, calls `fetch`, or imports ambient singletons |
| `SOLID-D06` | **D** | `signal` | Module mutates top-level singleton state (`let` or `Map`/`Set`) inside functions |

For detailed before/after examples and anti-dogma exceptions for every rule, see [`docs/RULES.md`](docs/RULES.md) (generated directly from [`src/core/explain.mjs`](src/core/explain.mjs)) or run `npx github:Kevinjohn/solid-principles-check explain <RULE-ID>`. For custom CI workflows around Layer 2 LLM review, see [`docs/CI-LLM-REVIEW.md`](docs/CI-LLM-REVIEW.md).

---

## Optional Configuration & Departures

Zero config is required. To define layer boundaries, toggle individual rules, tune thresholds, or record documented departures, run `npx solid-principles-check init` or create `solid.config.json`:

```json
{
  "ignore": ["generated/**"],
  "failOn": "none",
  "rules": {
    "SOLID-S03": "off"
  },
  "layers": [
    { "name": "domain", "include": ["src/domain/**"], "disallow": ["infra"] },
    { "name": "infra", "include": ["src/infra/**"] }
  ],
  "departures": [
    {
      "id": "DEP-01",
      "rule": "SOLID-D03",
      "path": "src/bootstrap/container.ts",
      "reason": "Composition root intentionally instantiates concrete adapters."
    }
  ]
}
```

Inline departures require an explicit reason and are parsed exclusively from real language comments:

```ts
// solid-ignore(SOLID-L02): Third-party SDK requires covariant return narrowing here
```

---

## Performance & Dogfooding

Measured on real TypeScript repositories (Apple Silicon, Node 24):
- **1,536 files (full scan):** ~700 ms
- **1,028 files (full scan):** ~424 ms
- **357-file PR diff (both `base` and `head` snapshots via batched git objects):** ~1.2 s

This repository practices what it preaches: [`solid.config.json`](solid.config.json) enforces strict Dependency Inversion layers (`core`, `adapters`, `rules`, `reporters`, and `review` isolated from each other), `npm run check:self` runs in CI on every commit with **0 laws, 0 rules, 0 signals** across all 25 rules, and every source module in `src/` is kept small and single-responsibility.

See [`docs/SPEC.md`](docs/SPEC.md) for architecture details and how to plug in additional language adapters.

## License

MIT
