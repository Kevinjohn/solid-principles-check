# Vision & Architecture Specification: `solid-principles-check`

## 1. Vision Statement

**Catch real architectural decay in pull requests — tangled responsibilities, broken substitution contracts, fat interfaces, shotgun-surgery switches, and leaky dependencies — without SOLID dogma, framework lock-in, or noisy false positives.**

Any engineering team or solo maintainer, in any framework and any workflow, should be able to adopt it in under a minute (a 5-line GitHub Action, a single `npx` command, or a portable agent skill) and immediately get:

1. **Fast, deterministic, zero-LLM mechanical analysis** scoped strictly to what the PR changed.
2. **Pragmatic, hostile-verified semantic review** via a portable agent skill when structural signals point to a design seam that requires human or LLM judgment.
3. **High signal over volume** — never punishing PRs for legacy debt, never demanding speculative abstractions, and respecting modern multi-paradigm code (modules, functions, structural types, and classes alike).

### Non-Goals

- **Not a formatter or style linter** — ESLint, Biome, Ruff, and Prettier already own syntax and formatting.
- **Not a 2005 Java OOP enforcer** — never demand `IFooService` for a single concrete implementation, never force classes where pure functions/modules are cleaner, and never split cohesive code purely over line counts.
- **Not framework-specific** — zero assumptions about AdonisJS, React, NestJS, Express, Django, Rails, monorepo layouts, or package managers.
- **Not locked to one AI vendor or CI platform** — Layer 1 runs with zero API keys; Layer 2 is a portable `SKILL.md` usable by any coding agent or CI runner.

---

## 2. Architecture Overview

The system separates **how code is parsed** (pluggable language adapters), **what is mechanically measurable vs. semantically judged** (hard rules vs. review signals), and **how teams consume results** (CLI, GitHub Action, SARIF, Agent Skill).

1. **Diff & Delta Scope Engine (`src/core/diff.mjs`):** Parses `git diff` between `base` and `head`, maps changed lines/files, and loads `base` snapshots so findings only surface when newly introduced or materially worsened.
2. **Pluggable Language Adapters (`src/adapters/`):**
   - `ts-js` (v1): Deep TypeScript/JavaScript AST & graph analysis via the TypeScript Compiler API.
   - `generic` (v1): Universal fallback adapter so any language runs cleanly and feeds Layer 2 signals.
   - Tree-sitter polyglot adapters (v1.5): Python, Go, PHP, Java, C#, Rust, Ruby emitting the exact same `StructuralIR`.
3. **SOLID Rule & Delta Evaluator (`src/rules/` + `src/core/runner.mjs`):** Evaluates `law`, `rule`, and `signal` checks against `StructuralIR`, filters pre-existing debt via delta comparison, and applies inline & config departures.
4. **Reporters (`src/reporters/`):** Terminal, JSON, Sticky PR Markdown comment, and SARIF 2.1.0 for native GitHub PR annotations.
5. **Portable Agent Skill (`skills/solid-pr-review/SKILL.md`):** Consumes `signals.json` + diff context, applies pragmatic anti-dogma rubrics, runs a mandatory hostile verification pass on `high`/`medium` candidates, and outputs unified `findings.json` + `report.md`.

---

## 3. Rules & Signals Summary

- **S — Single Responsibility:** `SOLID-S01` (disjoint cohesion clusters, `signal`), `SOLID-S02` (mixed architectural concerns, `signal`), `SOLID-S03` (seam-size growth prompt, `signal`).
- **O — Open/Closed:** `SOLID-O01` (shotgun-surgery / growing switch dispatch, `signal`), `SOLID-O02` (polymorphic `instanceof` / `constructor.name` dispatch in consumers, `rule`).
- **L — Liskov Substitution:** `SOLID-L01` (refused bequest / `NotImplemented` override, `law`), `SOLID-L02` (contract bypass `@ts-expect-error` / `@ts-ignore` / `as any` on override, `law`), `SOLID-L03` (behavioral narrowing hint on override, `signal`).
- **I — Interface Segregation:** `SOLID-I01` (no-op interface method implementation, `rule`), `SOLID-I02` (fat parameter coupling, `signal`), `SOLID-I03` (bloated interface growth, `signal`).
- **D — Dependency Inversion:** `SOLID-D01` (newly introduced circular dependency, `law`), `SOLID-D02` (configured layer boundary violation, `law`), `SOLID-D03` (concrete volatility instantiation in business logic, `signal`), `SOLID-D04` (stable-dependencies drift, `signal`).

---

## 4. Adoption Modes

- **Advisory by default** (`--fail-on none`): Always exits `0`, posts PR summary / SARIF annotations without blocking merges while calibrating.
- **Opt-in gating:** `--fail-on error` blocks only on deterministic `law` violations; `--fail-on warning` blocks on `law` + `rule` violations. `signal` items never fail CI.
