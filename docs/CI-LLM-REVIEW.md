# Signal-Gated Layer 2 LLM SOLID Review in CI

Layer 1 (`solid-principles-check`) catches **25 deterministic mechanical SOLID laws, rules, and structural signals** in sub-second CI runs with zero API keys.

For deeper semantic SOLID judgment (domain actor splits, leaky return abstractions, subtle precondition/postcondition violations), chain Layer 2 **only when Layer 1 recommends a review** (`steps.solid.outputs.recommended-review-mode != 'skip-clean'`). That keeps CI cost at **$0** on clean or trivial PRs.

## Example: Signal-Gated GitHub Workflow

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

      # Layer 2 only runs when architectural signals or substantial code changes exist
      - name: Semantic SOLID Review (Layer 2)
        if: steps.solid.outputs.recommended-review-mode != 'skip-clean'
        uses: anthropics/claude-code-action@v1 # or any Codex / Gemini / OpenAI review action
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          prompt: |
            Follow skills/solid-pr-review/SKILL.md and rubrics.md strictly (read-only).
            Pre-indexed signals and diff excerpts are already at:
            ${{ steps.solid.outputs.signals-file }}
            Review mode: ${{ steps.solid.outputs.recommended-review-mode }}
            Run hostile verification on every high/medium finding and reply with verified findings only.
```

Because `solid-principles-check` writes the complete pre-indexed `signals.json` (including `subsystems` for sharding, mechanical findings, AST summaries, and diff excerpts), any AI provider or local coding agent can execute Layer 2 without vendor lock-in.
