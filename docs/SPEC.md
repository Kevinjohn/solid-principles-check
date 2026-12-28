# Architecture Specification: `solid-principles-check`

## 1. Goal

Catch real architectural decay in pull requests (tangled responsibilities, broken substitution contracts, wide interfaces, shotgun-surgery switches, and leaky dependencies) without speculative abstraction rules, framework lock-in, or noisy false positives.

Teams or solo maintainers can drop it in as a 5-line GitHub Action, CLI command, or portable agent skill and get:

1. **Deterministic mechanical analysis** scoped strictly to what the PR changed.
2. **Optional hostile-verified semantic review** via the built-in `review` command or portable agent skill when structural signals point to a design seam needing human or LLM judgment.
3. **High precision over volume:** never blaming PRs for legacy debt, never demanding speculative interfaces, and supporting modules, functions, structural types, and classes alike.

### Non-Goals

- **Not a formatter or style linter:** ESLint, Biome, Ruff, and Prettier already own syntax and formatting.
- **Not a textbook Java OOP enforcer:** never demand `IFooService` for a single concrete implementation, never force classes where pure functions/modules are cleaner, and never split cohesive code purely over line counts.
- **Not framework-specific:** zero assumptions about AdonisJS, React, NestJS, Express, monorepo layouts, or package managers.
- **Not locked to one AI vendor or CI platform:** Layer 1 runs with zero API keys; Layer 2 supports Anthropic, OpenAI, Gemini, OpenAI-compatible endpoints, and a portable `SKILL.md`.

---

## 2. Architecture Overview

The codebase separates **how code is parsed** (pluggable language adapters), **what is mechanically measurable vs. semantically judged** (hard laws/rules vs. advisory signals), and **how results are reported** (CLI, GitHub Action, SARIF, Markdown, Agent Skill).

1. **Diff & Delta Scope Engine (`src/core/diff.mjs`):** Parses `git diff` between `base` and `head`, maps changed lines/files and renames, and loads `base` snapshots via batched git object reads so findings only surface when newly introduced or materially worsened.
2. **Pluggable Language Adapters (`src/adapters/`):**
   - `ts-js`: First-class TypeScript and JavaScript AST and import-graph analysis across all 25 rules via the official TypeScript Compiler API (zero regex parsers). Resolves `tsconfig.json` `extends` + `paths`, package `#imports`, CJS/ESM, and monorepo workspace packages, and analyzes heritage chains, closures/callbacks, and constructor-field ISP caller-role splits.
   - `AdapterRegistry` + `StructuralIR` (`src/adapters/registry.mjs`, `src/core/ir.mjs`): Pluggable contract for adding future real-AST language adapters without modifying rules or reporters. Code files in other languages are surfaced in `unsupportedCodeFiles` for Layer 2 diff review (`review` / `prepare` + `SKILL.md`).
3. **SOLID Rule & Delta Evaluator (`src/rules/` + `src/core/runner.mjs`):** Evaluates all 25 `law`, `rule`, and `signal` checks against `StructuralIR`, filters pre-existing debt, tracks resolved debt, and applies inline `solid-ignore` comments and `solid.config.json` departures.
4. **Reporters (`src/reporters/`):** Terminal, JSON, sticky PR Markdown comment, and SARIF 2.1.0 for native GitHub PR annotations.
5. **Layer 2 Semantic Review (`src/review/` + `skills/solid-pr-review/SKILL.md`):** Consumes `signals.json` + diff context (including `unsupportedCodeFiles`), runs a 2-pass Reviewer -> Fresh Hostile Verifier pipeline where all candidates undergo hostile verification (with automatic subsystem sharding on large PRs), enforces inline `solid-ignore` and `solid.config.json` departures, skips clean PRs at $0 without requiring an API key, and skips gracefully on public fork PRs with missing secrets. All LLM findings remain advisory (`signal`) and never gate deterministic CI exit codes.

---

## 3. Rules & Signals Summary

All 25 rules are documented with before/after examples in [`docs/RULES.md`](RULES.md) (generated from `src/core/explain.mjs`):

- **S (Single Responsibility):** `SOLID-S01..S06`
- **O (Open/Closed):** `SOLID-O01..O03`
- **L (Liskov Substitution):** `SOLID-L01..L05`
- **I (Interface Segregation):** `SOLID-I01..I05`
- **D (Dependency Inversion):** `SOLID-D01..D06`

---

## 4. Adoption Modes

- **Advisory by default (`--fail-on none`):** Always exits `0`, posting PR summary and SARIF annotations without blocking merges while calibrating.
- **Opt-in gating:** `--fail-on error` blocks only on deterministic `law` violations; `--fail-on warning` blocks on deterministic `law` + `rule` violations. `signal` items (including all Layer 2 LLM findings) never fail CI.
