# solid-principles-check

**Keep your codebase clean PR by PR — catching real architectural decay without SOLID dogma or noisy false positives.**

Drop it into GitHub Actions in 5 lines. It spots circular dependencies, broken substitution contracts, bloated interfaces, and tangled responsibilities, ignores pre-existing debt, and stays completely quiet on clean PRs.

- **High signal, zero noise** — separates objective structural breaks from advisory design prompts, and skips the dogmatic stuff real engineers hate.
- **Only blames your diff** — compares `base` vs `head` git snapshots, tracks renames, and celebrates when a PR *removes* old debt.
- **Actionable advice, not vague warnings** — computes real caller-role splits for fat interfaces and links every finding to concrete before/after refactor examples.
- **Works with or without AI** — deterministic analysis out of the box (zero API keys needed), plus an opt-in 2-pass LLM review where a fresh hostile verifier tries to disprove every finding before you see it.
- **Framework-agnostic, 11 languages** — deep AST analysis for TypeScript & JavaScript, plus structural & import-graph checks for Python, Go, Rust, Swift, Java, C#, Kotlin, PHP, and Ruby.

---

## What It Looks Like

```text
$ npx --allow-git=all github:Kevinjohn/solid-principles-check check --diff origin/main...HEAD

solid-principles-check — diff origin/main...HEAD (14 changed file(s) in 312ms)
Summary: 1 law(s), 0 rule(s), 2 signal(s), 0 departure(s), 1 resolved | fail-on: none

[LAW] SOLID-D01 (D) src/api/fetchApi.ts:3
  PR introduces circular runtime import "src/api/fetchApi.ts" -> "src/lib/auditWarning.ts"
  Suggestion: Extract shared contracts into a lower-level module or pass a callback.

[SIGNAL] SOLID-I03 (I) src/account/ports.ts:86-196
  Exported contract "AccountAdminPort" declares 22 methods (threshold 10).
  Suggestion: Observed 2 disjoint caller roles across 5 call sites —
  split along: Role 1 (3 callers): [countUsers, findById, listUsers]
            vs Role 2 (2 callers): [deleteUser, rotateApiKey, suspendUser].

Resolved in this PR (1):
  ✓ SOLID-D01 (D) src/billing/tax.ts:2 — Eliminated circular runtime import cycle.
```

---

## Add to Your Repo in 30 Seconds

### GitHub Action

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
          fetch-depth: 0 # needed for accurate base..head diff comparison
      - uses: Kevinjohn/solid-principles-check@v0
```

What happens on every PR:
- **Clean PR:** stays completely quiet and exits `0`.
- **Issues or resolved debt found:** posts (or updates) one sticky PR comment with clickable links to rule docs + writes a SARIF 2.1.0 file for GitHub Code Scanning.
- **Public fork PRs:** handles read-only tokens gracefully (no spurious 403 failures).
- **Want to gate CI?** Pass `fail-on: error` (blocks only hard laws like new import cycles or `NotImplemented` overrides) or `fail-on: warning`.

### Run Locally (CLI)

Requires Node.js >= 20. *(Using npm < 12? You can drop `--allow-git=all`.)*

```sh
# Check your uncommitted changes
npx --allow-git=all github:Kevinjohn/solid-principles-check check

# Check your branch against main
npx --allow-git=all github:Kevinjohn/solid-principles-check check --diff auto

# Audit a whole repo, filtered to the worst stuff first
npx --allow-git=all github:Kevinjohn/solid-principles-check check --all --tier law,rule --top 20

# Look up any rule offline with before/after examples
npx --allow-git=all github:Kevinjohn/solid-principles-check explain SOLID-D01
```

Exit codes: `0` pass, `1` threshold exceeded (`--fail-on`), `2` bad CLI/config/git state.

---

## Why Not Just Use a Linter or an AI Reviewer?

- **Traditional linters** treat line counts as "Single Responsibility" and flood PRs with noise until everyone turns them off.
- **AI PR reviewers** burn tokens on every commit and lecture you to wrap single-implementation classes in `IUserService` interfaces.

This tool splits checks into three honest tiers:

| Tier | What it catches | Can fail CI? |
| :--- | :--- | :---: |
| **Law** | Objective structural breaks (new runtime import cycles, forbidden layer imports, `throw NotImplementedError` overrides, `@ts-expect-error` contract bypasses) | Opt-in (`--fail-on error`) |
| **Rule** | High-confidence smells (domain `instanceof` ladders, caller `"method" in dep` sniffing, empty no-op interface stubs) | Opt-in (`--fail-on warning`) |
| **Signal** | Review prompts (disjoint class clusters, 80+ line complex functions, bloated interfaces with caller-role splits, mixed DB/HTTP/FS concerns) | **Never** |

### What It Explicitly Won't Nag You About

- No 1-to-1 interface mandates or speculative abstractions.
- Exhaustive `switch` statements over closed unions (`assertNever`) are ignored.
- `catch` blocks, `Error` `instanceof` checks, type guards (`x is Foo`), and `Noop*`/`Null*` adapters are ignored.
- Type-only imports (`import type`) never trigger circular dependency errors.
- Pure value objects (`Date`, `Map`, `URL`), DTOs, `*Options` bags, barrels, and composition roots are ignored.

---

## Optional: Layer 2 AI Review (Zero Cost on Clean PRs)

If you want deeper semantic review on top of the static signals, you have two options:

1. **Built-in `review` command / Action input:** Runs a 2-pass review (**Architect Reviewer → Fresh Hostile Verifier** that actively tries to disprove false positives) using Anthropic, OpenAI, Gemini, or any OpenAI-compatible endpoint (Ollama, OpenRouter, vLLM). Clean PRs skip the LLM automatically at **$0**.
   ```yaml
   - uses: Kevinjohn/solid-principles-check@v0
     with:
       llm-review: 'true'
       llm-provider: anthropic # or openai, gemini, openai-compatible
       llm-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
   ```
   Or locally:
   ```sh
   npx --allow-git=all github:Kevinjohn/solid-principles-check review --diff auto
   ```
2. **Use your own coding agent (Claude Code, Codex, Cursor, T3 Code, Antigravity):** Point it at [`skills/solid-pr-review/SKILL.md`](skills/solid-pr-review/SKILL.md) with the output of `prepare`:
   ```sh
   npx --allow-git=all github:Kevinjohn/solid-principles-check prepare --diff auto --out /tmp/solid-signals.json
   ```

See [`docs/CI-LLM-REVIEW.md`](docs/CI-LLM-REVIEW.md) for custom CI setups.

---

## Language Support

| Languages | Depth |
| :--- | :--- |
| **TypeScript & JavaScript** (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`) | Full 25-rule AST + graph analysis (`tsconfig.json` paths, `#imports`, CJS/ESM, LCOM4 cohesion, constructor-field ISP caller-role splits) |
| **Python, Go, Rust, Swift, Java, C#, Kotlin, PHP, Ruby** | Zero-dep structural + import-graph analysis (`go.mod`, `composer.json` PSR-4, cycles, layer rules, mixed concerns, oversized/complex functions, bloated interfaces/protocols/traits, provider switches, ambient env reads, stub throws) |
| **Anything else** | Supported via Layer 2 diff review (`review` command or agent skill) |

---

## Rules & Configuration

<details>
<summary><strong>All 25 built-in rules & signals</strong> (or see <a href="docs/RULES.md">docs/RULES.md</a> for before/after examples)</summary>

| ID | Principle | Tier | What it checks |
| :--- | :---: | :---: | :--- |
| [`SOLID-S01`](docs/RULES.md#solid-s01) | S | `signal` | Disjoint method/field clusters inside a class (LCOM4) |
| [`SOLID-S02`](docs/RULES.md#solid-s02) | S | `signal` | File mixes ≥3 architectural concerns (DB, HTTP, FS, UI, queue…) |
| [`SOLID-S03`](docs/RULES.md#solid-s03) | S | `signal` | Large file growing significantly in a PR |
| [`SOLID-S04`](docs/RULES.md#solid-s04) | S | `signal` | Function is both long (≥80 code lines) and complex (≥12) |
| [`SOLID-S05`](docs/RULES.md#solid-s05) | S | `signal` | God constructor (≥7 deps) or high local import fan-out (≥15) |
| [`SOLID-S06`](docs/RULES.md#solid-s06) | S | `signal` | Module exports unrelated clusters of functions |
| [`SOLID-O01`](docs/RULES.md#solid-o01) | O | `signal` | Growing switch/if-else chains or shotgun-surgery edits across files |
| [`SOLID-O02`](docs/RULES.md#solid-o02) | O | `rule` | Consumer dispatches on domain `instanceof` or `.constructor.name` |
| [`SOLID-O03`](docs/RULES.md#solid-o03) | O | `signal` | Domain logic branches on hardcoded vendor names (`pg`, `s3`, `stripe`…) |
| [`SOLID-L01`](docs/RULES.md#solid-l01) | L | `law` | Override throws `NotImplemented` / `Unsupported` |
| [`SOLID-L02`](docs/RULES.md#solid-l02) | L | `law` | Override uses `@ts-expect-error`, `@ts-ignore`, or unsafe `any` cast |
| [`SOLID-L03`](docs/RULES.md#solid-l03) | L | `signal` | Contract override ignores declared parameter(s) |
| [`SOLID-L04`](docs/RULES.md#solid-l04) | L | `rule` | Caller sniffs `"method" in dep` / `typeof dep.method === "function"` |
| [`SOLID-L05`](docs/RULES.md#solid-l05) | L | `signal` | Subclass overrides a base method with an empty no-op |
| [`SOLID-I01`](docs/RULES.md#solid-i01) | I | `rule` | Class implements an interface with empty no-op methods |
| [`SOLID-I02`](docs/RULES.md#solid-i02) | I | `signal` | Function takes a wide interface (≥8 members) and uses ≤2 |
| [`SOLID-I03`](docs/RULES.md#solid-i03) | I | `signal` | Exported interface/protocol/trait has ≥10 methods (+ caller role splits) |
| [`SOLID-I04`](docs/RULES.md#solid-i04) | I | `signal` | Behavioral interface marks many methods optional |
| [`SOLID-I05`](docs/RULES.md#solid-i05) | I | `signal` | Exported function takes ≥2 boolean flags or ≥6 positional args |
| [`SOLID-D01`](docs/RULES.md#solid-d01) | D | `law` | New runtime circular dependency |
| [`SOLID-D02`](docs/RULES.md#solid-d02) | D | `law` | Import violates configured layer boundaries in `solid.config.json` |
| [`SOLID-D03`](docs/RULES.md#solid-d03) | D | `signal` | Business logic directly instantiates volatile I/O clients (`new S3Client()`) |
| [`SOLID-D04`](docs/RULES.md#solid-d04) | D | `signal` | Heavily-imported stable module newly depends on a volatile leaf |
| [`SOLID-D05`](docs/RULES.md#solid-d05) | D | `signal` | Domain/service module reads `process.env` / `os.Getenv` or ambient singletons |
| [`SOLID-D06`](docs/RULES.md#solid-d06) | D | `signal` | Module mutates top-level singleton state inside exported functions |

</details>

No config file is required. Add `solid.config.json` (or run `init`) only when you want custom layer boundaries, rule toggles, or documented exceptions:

```json
{
  "failOn": "none",
  "rules": { "SOLID-S03": "off" },
  "layers": [
    { "name": "domain", "include": ["src/domain/**"], "disallow": ["infra"] },
    { "name": "infra", "include": ["src/infra/**"] }
  ],
  "departures": [
    { "id": "DEP-01", "rule": "SOLID-D03", "path": "src/bootstrap.ts", "reason": "Composition root" }
  ]
}
```

Or suppress a single line inline with a required reason:

```ts
// solid-ignore(SOLID-L02): Third-party SDK requires covariant return narrowing here
```

---

## Quality & Dogfooding

Every false positive found while testing against real repositories becomes a permanent negative regression test in `tests/`.

This repo also runs `solid-principles-check` on itself in CI on every commit — enforcing 5 isolated architectural layers (`core`, `adapters`, `rules`, `reporters`, `review`) with **0 laws, 0 rules, and 0 signals** across all 25 rules, with a single runtime dependency (`typescript`).

Architecture notes & adapter guide: [`docs/SPEC.md`](docs/SPEC.md).

## License

MIT
