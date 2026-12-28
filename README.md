# solid-principles-check

**Check pull requests for SOLID architectural issues without speculative abstraction rules or noisy false positives.**

Drop it into GitHub Actions in 5 lines. It catches circular dependencies, broken substitution contracts, bloated interfaces, and tangled responsibilities, ignores pre-existing debt, and stays quiet on clean PRs.

- **Low noise:** separates structural breaks from advisory design prompts, and skips textbook OOP rules that add pointless indirection.
- **Scoped to your diff:** compares `base` vs `head` git snapshots, follows renames, and highlights when a PR removes pre-existing debt.
- **Concrete suggestions:** computes constructor-field ISP caller-role splits for wide interfaces and links each finding to before/after refactor examples.
- **TypeScript & JavaScript first-class:** full AST and import-graph analysis across all 25 rules via the official TypeScript compiler API (zero regex parsers), with a pluggable `AdapterRegistry` + `StructuralIR` for future real-AST adapters and Layer 2 diff review for other languages.
- **Works with or without an LLM:** runs deterministically out of the box with no API keys. An optional 2-pass Layer 2 review runs every candidate through a Fresh Hostile Verifier, keeps LLM findings advisory, and skips clean PRs automatically.

---

## Add to Your Repo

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
          fetch-depth: 0 # required for base..head diff comparison
      - uses: Kevinjohn/solid-principles-check@v0
```

What it does on every PR:
- **Clean PR:** stays silent and exits `0`.
- **Findings or resolved debt:** posts (or updates) one sticky PR comment with links to rule docs and writes a SARIF 2.1.0 report for GitHub Code Scanning.
- **Public fork PRs:** handles read-only tokens cleanly without failing CI on HTTP 403, and skips Layer 2 cleanly when secrets are unavailable.
- **Optional CI gating:** pass `fail-on: error` (blocks only deterministic hard laws like new import cycles or `NotImplemented` overrides) or `fail-on: warning`.

### CLI

Requires Node.js >= 20. *(On npm < 12, you can omit `--allow-git=all`.)*

```sh
# Check uncommitted changes
npx --allow-git=all github:Kevinjohn/solid-principles-check check

# Check your branch against main
npx --allow-git=all github:Kevinjohn/solid-principles-check check --diff auto

# Scan a whole repo, filtered to the highest-priority findings
npx --allow-git=all github:Kevinjohn/solid-principles-check check --all --tier law,rule --top 20

# View any rule offline with before/after examples
npx --allow-git=all github:Kevinjohn/solid-principles-check explain SOLID-D01
```

Exit codes: `0` pass, `1` `--fail-on` threshold exceeded, `2` CLI, config, or git error.

---

## Severity Tiers

Checks are split into three tiers based on how reliably static analysis can prove the problem:

| Tier | What it catches | Can fail CI? |
| :--- | :--- | :---: |
| **Law** | Objective structural breaks (new runtime import cycles, forbidden layer imports, `throw NotImplementedError` overrides, `@ts-expect-error` contract bypasses) | Opt-in (`--fail-on error`) |
| **Rule** | High-confidence smells (domain `instanceof` ladders, caller `"method" in dep` sniffing, empty no-op interface stubs) | Opt-in (`--fail-on warning`) |
| **Signal** | Review prompts (disjoint class clusters, 80+ line complex functions, wide interfaces with caller-role splits, mixed DB/HTTP/FS concerns) and all Layer 2 LLM findings | **Never** |

### Ignored by Default

- Single-implementation classes (never asks for 1-to-1 `IFoo` interfaces).
- Exhaustive `switch` statements over closed unions (`assertNever`).
- `catch` blocks, `Error` `instanceof` checks, type guards (`x is Foo`), and `Noop*`/`Null*` adapters.
- Type-only imports (`import type`), which are excluded from runtime cycle checks.
- Value objects (`Date`, `Map`, `URL`), DTOs, `*Options` bags, barrels, standard runtime env vars (`NODE_ENV`, `NO_COLOR`, `TERM`, `CI`), pure caches, and composition roots.

---

## Optional: Layer 2 AI Review

When you want semantic review on top of the static signals, you have two options:

1. **Built-in `review` command / Action input:** runs a 2-pass review (Reviewer -> Fresh Hostile Verifier) using Anthropic, OpenAI, Gemini, or any OpenAI-compatible endpoint (Ollama, OpenRouter, vLLM).
   - **Every candidate is hostile-verified:** all Pass 1 candidates go through the Fresh Hostile Verifier to drop false positives.
   - **Advisory only:** LLM findings stay in the `signal` tier and never gate deterministic CI exit codes.
   - **Respects suppressions:** LLM findings honor inline `solid-ignore` comments and `solid.config.json` departures.
   - **Zero-cost skips:** clean PRs skip at $0 with no API key required, and public fork PRs with missing secrets skip Layer 2 cleanly without failing CI.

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

2. **Use your own coding agent (Claude Code, Codex, Cursor, T3 Code, Antigravity):** point it at [`skills/solid-pr-review/SKILL.md`](skills/solid-pr-review/SKILL.md) with the output of `prepare`:

   ```sh
   npx --allow-git=all github:Kevinjohn/solid-principles-check prepare --diff auto --out /tmp/solid-signals.json
   ```

See [`docs/CI-LLM-REVIEW.md`](docs/CI-LLM-REVIEW.md) for custom CI workflows.

---

## Language Support

| Languages | Depth |
| :--- | :--- |
| **TypeScript & JavaScript** (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`) | First-class AST + import-graph analysis across all 25 rules using the official TypeScript compiler API (zero regex parsers). Supports `tsconfig.json` `extends` + `paths`, `#imports`, CJS/ESM, monorepo workspace packages, heritage chains, closures/callbacks, and constructor-field ISP caller-role splits. |
| **Other languages** | Supported via the pluggable `AdapterRegistry` + `StructuralIR` (for future real-AST adapters) and via Layer 2 diff review (`review` / `prepare` + `SKILL.md` inspect `unsupportedCodeFiles` directly). |

---

## Rules & Configuration

<details>
<summary><strong>All 25 built-in rules & signals</strong> (see <a href="docs/RULES.md">docs/RULES.md</a> for before/after examples)</summary>

| ID | Principle | Tier | What it checks |
| :--- | :---: | :---: | :--- |
| [`SOLID-S01`](docs/RULES.md#solid-s01) | S | `signal` | Disjoint method/field clusters inside a class (LCOM4) |
| [`SOLID-S02`](docs/RULES.md#solid-s02) | S | `signal` | File mixes >= 3 architectural concerns (DB, HTTP, FS, UI, queue...) |
| [`SOLID-S03`](docs/RULES.md#solid-s03) | S | `signal` | Large file (>= 500 code lines) growing significantly in a PR |
| [`SOLID-S04`](docs/RULES.md#solid-s04) | S | `signal` | Function is both long (>= 80 code lines) and complex (>= 12) |
| [`SOLID-S05`](docs/RULES.md#solid-s05) | S | `signal` | Constructor with >= 7 deps or file with >= 15 local imports |
| [`SOLID-S06`](docs/RULES.md#solid-s06) | S | `signal` | Module exports unrelated clusters of functions |
| [`SOLID-O01`](docs/RULES.md#solid-o01) | O | `signal` | Growing switch/if-else chains or shotgun-surgery edits across files |
| [`SOLID-O02`](docs/RULES.md#solid-o02) | O | `rule` | Consumer dispatches on domain `instanceof` or `.constructor.name` |
| [`SOLID-O03`](docs/RULES.md#solid-o03) | O | `signal` | Domain logic branches on hardcoded vendor names (`pg`, `s3`, `stripe`...) |
| [`SOLID-L01`](docs/RULES.md#solid-l01) | L | `law` | Override throws `NotImplemented` / `Unsupported` |
| [`SOLID-L02`](docs/RULES.md#solid-l02) | L | `law` | Override uses `@ts-expect-error`, `@ts-ignore`, or unsafe `any` cast |
| [`SOLID-L03`](docs/RULES.md#solid-l03) | L | `signal` | Contract override ignores declared parameter(s) |
| [`SOLID-L04`](docs/RULES.md#solid-l04) | L | `rule` | Caller sniffs `"method" in dep` / `typeof dep.method === "function"` |
| [`SOLID-L05`](docs/RULES.md#solid-l05) | L | `signal` | Subclass overrides a base method with an empty no-op |
| [`SOLID-I01`](docs/RULES.md#solid-i01) | I | `rule` | Class implements an interface with empty no-op methods |
| [`SOLID-I02`](docs/RULES.md#solid-i02) | I | `signal` | Function takes a wide interface (>= 8 members) and uses <= 2 |
| [`SOLID-I03`](docs/RULES.md#solid-i03) | I | `signal` | Exported interface or abstract class has >= 10 methods (+ caller role splits) |
| [`SOLID-I04`](docs/RULES.md#solid-i04) | I | `signal` | Behavioral interface marks many methods optional |
| [`SOLID-I05`](docs/RULES.md#solid-i05) | I | `signal` | Exported function takes >= 2 boolean flags or >= 6 positional args |
| [`SOLID-D01`](docs/RULES.md#solid-d01) | D | `law` | New runtime circular dependency |
| [`SOLID-D02`](docs/RULES.md#solid-d02) | D | `law` | Import violates configured layer boundaries in `solid.config.json` |
| [`SOLID-D03`](docs/RULES.md#solid-d03) | D | `signal` | Business logic directly instantiates volatile I/O clients (`new S3Client()`) |
| [`SOLID-D04`](docs/RULES.md#solid-d04) | D | `signal` | Heavily-imported stable module newly depends on a volatile leaf |
| [`SOLID-D05`](docs/RULES.md#solid-d05) | D | `signal` | Business-logic module reads `process.env` or ambient singletons (ignores standard runtime env vars) |
| [`SOLID-D06`](docs/RULES.md#solid-d06) | D | `signal` | Module mutates top-level variables or `Map`/`Set` collections inside functions |

</details>

No config file is required. Add `solid.config.json` (or run `init`) when you want custom layer boundaries, rule toggles, or documented exceptions:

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

## Testing & Self-Check

False positives found on real repositories are added to the negative regression suite in `tests/`.

This repository runs `solid-principles-check` on itself in CI on every commit, enforcing 5 isolated layers (`core`, `adapters`, `rules`, `reporters`, `review`) with **0 laws, 0 rules, and 0 signals** across all 25 rules, with a single runtime dependency (`typescript`).

Architecture notes and adapter guide: [`docs/SPEC.md`](docs/SPEC.md).

## License

MIT
