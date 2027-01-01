# SOLID Principles Check — Vision

**An experimental SOLID equivalent of [`oss-adonisjs-code-conventions`](https://github.com/Kevinjohn/oss-adonisjs-code-conventions) for JS/TS: a single-source-of-truth checklist and cookbook, backed by mechanical checks and compiler-extracted evidence wherever possible.**

## Why this exists

Design standards that live only in prose or `AGENTS.md` drift and get buried or compacted away on long coding sessions. A shared checklist and read-only review skill let any fresh reviewer inspect a repository, folder, or branch diff (committed or uncommitted) against the same SOLID questions while design mistakes are still cheap to fix.

This project is an experiment. The question it is trying to answer is simple: **does pairing a disciplined SOLID checklist with TypeScript-compiler evidence and mechanical checks catch real design problems better (or with less noise) than handing a fresh reviewer a plain checklist?**

## How it works

- **Mechanical where possible.** SOLID has fewer binary rules than framework style conventions, so use the TypeScript compiler both for high-signal mechanical checks and to pre-index structural evidence (changed symbols, resolved callers, contracts, dependency edges) that shouldn't depend on LLM guesswork.
- **Read-only two-pass review where judgement is needed.** A fresh reviewer works through the checklist against the diff/files and extracted evidence, citing the code and affected caller or contract. A separate verifier challenges proposed findings before reporting them. Ambiguous cases are recorded as open questions so the checklist and cookbook improve rather than guessing.
- **JS/TS as actually written.** Focus on recurring problems in modern JavaScript and TypeScript—oversized multi-responsibility functions, fat context objects passed where a narrow input would do (e.g. a formatter taking an entire app context just to read a locale), hidden `process.env`/I/O dependencies, leaky contracts, and brittle branching—not just textbook class hierarchies.

## Non-goals

- **No audit trail or compliance gate.** This is a read-only review aid, not a tamper-resistant merge gate.
- **No persisted review state machine.** Do not build multi-commit finding history, cryptographic report binding, or staleness reconciliation.
- **No premature multi-language framework.** Prove the value on JS/TS first before abstracting for other languages.
- **No style policing or codebase certification.** Keep it focused on SOLID design issues in the target scope, with low ceremony.

## How we judge changes

Start from a real design failure in a real codebase or PR. Only add a script, rule, or evidence block if it demonstrably improves review outcomes over a plain checklist without adding friction. If something creates ceremony, noise, or complexity without catching real problems, delete it.

> **Status & ownership:** This document states the target direction going forward and is human-owned—do not edit `vision.md` unless explicitly asked. Existing `gate`, portable-history, and multi-adapter features in the current codebase predate this refocus and remain until explicitly changed or removed in follow-up PRs.
