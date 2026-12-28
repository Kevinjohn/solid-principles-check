# Optional semantic review

Layer 2 is an optional semantic pass over mechanical findings and a bounded preparation bundle. `prepare` is local and makes no provider request. `review` can send selected source excerpts and metadata to a configured provider. Treat the preparation bundle as source-bearing data.

## Automatic review modes

The preparation report uses `schemaVersion: "1.0"`, `reportType: "preparation"`, and `prepareContext.recommendedReviewMode`.

- `skip-clean` means there is no active mechanical finding requiring semantic review. No provider request is made.
- `skip-unsupported` means changed code is outside the built-in TypeScript and JavaScript adapters. No provider request is made, and semantic review does not add mechanical language coverage.
- `skip-incomplete` means required analysis evidence is missing. No provider request is made. Fix the incomplete analysis before relying on review.
- `single-pass` and `sharded-by-subsystem` are eligible for review. The latter groups source context by subsystem.

Do not use `--force-llm` in routine CI. It overrides automatic skip decisions where reviewable context exists. Verified semantic findings remain advisory and do not change the mechanical `shouldFail` or `exitCode`. Review errors and partial verification are recorded in `llmReview.incomplete`, pending candidates, failed shards, and omission details. The mechanical threshold remains intact.

The `check --json-out` and `review --json-out` side file is the source-free mechanical report. `prepare --out` and `--prepare-out` write the distinct source-bearing preparation report. A `review` command's primary JSON output includes `llmReview`. Do not assume its side-file JSON contains the semantic result.

## Provider settings

CLI options override environment values for their corresponding settings. `--api-key` takes precedence over `SOLID_LLM_API_KEY`, which takes precedence over the selected provider's key environment variable. `--base-url` overrides `SOLID_LLM_BASE_URL`. `--model` overrides `SOLID_LLM_MODEL`, then the provider default.

With `--provider auto`, selection checks a configured base URL first, then `SOLID_LLM_PROVIDER`, then an explicitly supplied key's recognizable prefix, then `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `GEMINI_API_KEY` or `GOOGLE_API_KEY`. A native provider selection conflicts with a custom base URL. A recognizable native key used with a custom URL requires explicit selection of `openai-compatible`. The CLI writes the provider, destination origin, scope and number of eligible files to standard error before a request. API callers can use `onReviewDestination`.

An OpenAI-compatible endpoint can use `SOLID_LLM_BASE_URL` without a key. Review context is sent to that endpoint, so configure it deliberately.

Prefer provider key environment variables or `SOLID_LLM_API_KEY`. Do not put keys in command history, reports, artifacts, or prompts. In Actions, pass secrets only to the provider step. On fork workflows, do not expose secrets to the fork.

Transient HTTP 429 and 5xx failures receive one retry. An invalid JSON response receives one format-correction retry if the new prompt still fits. Both review stages share a 90-second deadline. A timeout, failed shard, or incomplete hostile verification is reported as incomplete rather than certified as clean.

## Context and omissions

Preparation excerpts prioritize cited lines and include at most 120 source lines and 3,500 characters per file. The built-in review limits the combined system and user prompts to 36,000 characters per request, with up to four initial subsystem groups. Verification can use additional requests. Oversized files or omitted lines are listed in the preparation context or review omissions. Review only the evidence actually supplied. Never claim that an omitted file, line, or unsupported language was reviewed.

The preparation JSON contains repository paths, findings, policy needed to honor suppressions, structural metadata, and selected source excerpts. Store and transmit it under the same access controls as source code. Ordinary mechanical JSON and SARIF do not include preparation context.
## Manual review in a consumer repository

Set `SOLID_CHECKER_SHA` to a reviewed 40-character commit of this checker. Use two commits available in the consumer repository. Run this workflow only from a trusted branch. Configure `ANTHROPIC_API_KEY` for approved source disclosure. Without it the review step skips. The project is checked out as data. Only the pinned checker is installed.

The example uses the mechanical Action with its built-in review off. An independent step consumes the preparation file, review method and rubric from that same revision. It uses the native client and produces a `review` result. A human or independent reviewer following the full skill uses its separate `external-review` contract. Keep both out of ordinary artifacts.

```yaml
name: Manual semantic review
on:
  workflow_dispatch:
    inputs:
      base:
        description: Base commit SHA
        required: true
      head:
        description: Head commit SHA
        required: true
permissions:
  contents: read
jobs:
  inspect:
    if: github.event.repository.fork == false
    runs-on: ubuntu-latest
    env:
      CHECKER: ${{ vars.SOLID_CHECKER_SHA }}
      BASE: ${{ inputs.base }}
      HEAD: ${{ inputs.head }}
    steps:
      - name: Require immutable inputs
        run: |
          for sha in "$CHECKER" "$BASE" "$HEAD"; do
            [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
          done
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          ref: ${{ inputs.head }}
          path: project
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          repository: Kevinjohn/solid-principles-check
          ref: ${{ vars.SOLID_CHECKER_SHA }}
          path: checker
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: 24
      - uses: ./checker
        id: solid
        with:
          target: project
          diff: ${{ inputs.base }}...${{ inputs.head }}
          fail-on: error
          comment: 'false'
          llm-review: 'false'
      - name: Review eligible evidence after the mechanical decision
        if: >-
          !cancelled() &&
          (steps.solid.outputs.recommended-review-mode == 'single-pass' ||
           steps.solid.outputs.recommended-review-mode == 'sharded-by-subsystem')
        env:
          BUNDLE: ${{ steps.solid.outputs.signals-file }}
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        run: |
          if [ -z "$ANTHROPIC_API_KEY" ]; then
            echo 'Optional review skipped because no key is configured.' >> "$GITHUB_STEP_SUMMARY"
            exit 0
          fi
          node --input-type=module <<'NODE'
          import fs from 'node:fs/promises'
          import { createLlmClient, resolveProviderConfig, runTwoPassReview } from './checker/src/index.mjs'
          const prep = JSON.parse(await fs.readFile(process.env.BUNDLE, 'utf8'))
          if (prep.schemaVersion !== '1.0' || prep.reportType !== 'preparation' ||
              prep.diff?.headCommit !== process.env.HEAD) throw new Error('Unexpected preparation report')
          const read = file => fs.readFile('./checker/skills/solid-pr-review/' + file, 'utf8')
          const method = (await read('SKILL.md')).split('## Review method')[1].split('## Output contract')[0]
          const client = createLlmClient(resolveProviderConfig({ provider: 'anthropic' }))
          console.error('Review destination', client.origin, 'for selected source lines, paths, findings and metadata')
          const result = await runTwoPassReview({
            baseResult: prep, llmClient: client, rubricsText: method + '\n' + await read('rubrics.md')
          })
          const review = result.llmReview
          const status = review.skipped ? review.reason : review.incomplete ? 'incomplete' : 'complete'
          await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
            'Optional review ' + status + '. Verified ' + review.verifiedCount +
            ', pending ' + (review.pendingCount ?? 0) + '.\n')
          NODE
```

The mechanical step has no `continue-on-error`. Its threshold failure survives the later review step. The example prints only review counts in the job summary. The full in-memory API result includes source context. Do not log it.
