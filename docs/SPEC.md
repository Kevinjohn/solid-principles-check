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
- **Not framework-specific:** zero assumptions about AdonisJS, React, NestJS, Express, Django, Rails, monorepo layouts, or package managers.
- **Not locked to one AI vendor or CI platform:** Layer 1 runs with zero API keys; Layer 2 supports Anthropic, OpenAI, Gemini, OpenAI-compatible endpoints, and a portable `SKILL.md`.

---

## 2. Architecture Overview

The codebase separates **how code is parsed** (pluggable language adapters), **what is mechanically measurable vs. semantically judged** (hard laws/rules vs. advisory signals), and **how results are reported** (CLI, GitHub Action, SARIF, Markdown, Agent Skill).

1. **Diff & Delta Scope Engine (`src/core/diff.mjs`):** Parses `git diff` between `base` and `head`, maps changed lines/files and renames, and loads `base` snapshots via batched git object reads so findings only surface when newly introduced or materially worsened.
2. **Pluggable Language Adapters (`src/adapters/`):**
   - `ts-js`: Full TypeScript/JavaScript AST & graph analysis via the TypeScript Compiler API.
   - `generic`: Zero-dependency structural and import-graph adapter for Python, Go (`go.mod`), Rust, Swift, Java, C#, Kotlin, PHP (`composer.json` PSR-4), and Ruby.
3. **SOLID Rule & Delta Evaluator (`src/rules/` + `src/core/runner.mjs`):** Evaluates all 25 `law`, `rule`, and `signal` checks against `StructuralIR`, filters pre-existing debt, tracks resolved debt, and applies inline & config departures.
4. **Reporters (`src/reporters/`):** Terminal, JSON, sticky PR Markdown comment, and SARIF 2.1.0 for native GitHub PR annotations.
5. **Layer 2 Semantic Review (`src/review/` + `skills/solid-pr-review/SKILL.md`):** Consumes `signals.json` + diff context, runs a 2-pass Reviewer -> Fresh Hostile Verifier pipeline (with automatic subsystem sharding on large PRs), and merges verified findings into the unified result.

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
- **Opt-in gating:** `--fail-on error` blocks only on deterministic `law` violations; `--fail-on warning` blocks on `law` + `rule` violations. `signal` items never fail CI.
