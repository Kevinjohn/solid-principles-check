# Signal-Gated Layer 2 LLM SOLID Review in CI

Layer 1 (`solid-principles-check`) catches **25 deterministic mechanical SOLID laws, rules, and structural signals** for TypeScript and JavaScript with zero API keys.

For deeper semantic SOLID judgment (domain actor splits, leaky return abstractions, subtle precondition/postcondition violations) or diffs in other languages (surfaced in `unsupportedCodeFiles`), run Layer 2 **only when Layer 1 recommends a review** (`steps.solid.outputs.recommended-review-mode != 'skip-clean'`).

## How Built-in Layer 2 (`review` / `llm-review: 'true'`) Behaves

- **All candidates are hostile-verified:** Pass 1 drafts candidates from `signals.json` and diff context; Pass 2 hands every candidate to a Fresh Hostile Verifier to disprove false positives.
- **Advisory only:** verified LLM findings are recorded as `signal` items and never gate deterministic CI exit codes (`--fail-on error` and `--fail-on warning` evaluate mechanical laws and rules only).
- **Respects departures:** inline `solid-ignore` comments and `solid.config.json` departures suppress matching LLM findings just like mechanical findings.
- **Zero-cost clean skips:** clean PRs skip at $0 with no API key required.
- **Fork-safe:** public fork PRs with missing API-key secrets skip Layer 2 cleanly without failing CI.

## Example: Custom Signal-Gated GitHub Workflow

If you prefer to drive Layer 2 with an external coding-agent action instead of the built-in `llm-review: 'true'` input:

```yaml
name: SOLID Review (Mechanical + Signal-Gated AI)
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

      - id: solid
        uses: Kevinjohn/solid-principles-check@v0
        with:
          fail-on: error   # optional: gate on deterministic mechanical laws

      # Layer 2 only runs when architectural signals, unsupported-language diffs,
      # or substantial code changes exist (and secrets are available)
      - name: Semantic SOLID Review (Layer 2)
        if: steps.solid.outputs.recommended-review-mode != 'skip-clean' && secrets.ANTHROPIC_API_KEY != ''
        uses: anthropics/claude-code-action@v1 # or any Codex / Gemini / OpenAI review action
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          prompt: |
            Follow skills/solid-pr-review/SKILL.md and rubrics.md strictly (read-only).
            Pre-indexed signals and diff excerpts are already at:
            ${{ steps.solid.outputs.signals-file }}
            Review mode: ${{ steps.solid.outputs.recommended-review-mode }}
            Run hostile verification on every candidate finding and reply with verified findings only.
```

Because `solid-principles-check` writes the complete pre-indexed `signals.json` (including `subsystems` for sharding, mechanical findings, AST summaries, `unsupportedCodeFiles`, and diff excerpts), any AI provider or local coding agent can execute Layer 2 without vendor lock-in.
