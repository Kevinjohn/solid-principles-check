# Experimental audit trail

## Portable history

History defaults to the current checkout. To recheck across checkouts, supply both trusted IDs starting with the first full-repository branch review. You cannot switch modes during a recheck.

```sh
skill="$(cd -P "${skill:?Set the trusted skill directory}" && pwd -P)" || exit 2
node "$skill/scripts/workflow.mjs" --branch --repository-id "$repository" --review-id "$pr"
```

For portable PR history, use the trusted caller’s `--repository-id` and `--review-id` at launch. Supply the same IDs, both expected PR commits and the caller’s `--expected-previous-hash` to the gate. Use `none` only for a confirmed first review. When a rebase changes the base without a direct successor comparison, require full-local evidence in both reviews and cite a newly changed line. A deletion boundary alone is insufficient. Follow [portable PR history](../../docs/SPEC.md#portable-pr-history) for rebase evidence and storage.

## Approved departures

The operator may supply an additional, private, approved departures file with `--departures FILE` at start. Supply an array of `id`, `ruleId`, `file`, `line` and `reason` records. Each number is unique and positive. Use one approval per assessment and eligible primary location. If an approval goes unused the queue and build reject it. Report its ID and start a fresh run with applicable approvals only. Never invent a candidate to consume an approval. Reviewers cannot grant an exception. Mechanical policy, inline ignores and expiries stay in the checker. A departure still receives independent review.

Use actual paths and values from the supplied review in place of the examples below.

```json
[{"id":7,"ruleId":"SOLID-D03","file":"src/adapter.ts","line":3,"reason":"Accepted for this migration"}]
```

## Recheck previous findings

Review the new evidence first. Compare against `previous.json` using each finding's stable `key`. A unique matching primary line survives line moves and proven renames. On the identical snapshot, use exact locations to distinguish repeated lines. Across edits leave ambiguous matches open. Never copy a prior verdict. A missing candidate, reviewer disagreement or an absent file cannot demonstrate a fix.

For each **verified** prior issue actually fixed, add one entry to the prefilled `resolutions` array in `resolutions.json` before resuming. Keep the generation and previous report hash. Resolution records are validated before verification is queued and bound to the queue afterward. Use the assigned reviewer and cite the exact correction in that file. Pass the assessment for that file. If the group fails or has departures solely in other files, retain their candidates and explain the file-specific pass in this resolution. An affected location alone cannot establish a fix. Require a changed snapshot and source excerpt. For a cumulative diff or inventory, cite a line or deletion boundary that is new since the prior review. A line already in the branch diff is insufficient. If the earlier report lacks the comparison evidence, leave the issue open and establish a new baseline. Do not reuse the original offending line. After that primary citation, include exact supporting lines from the bundle, including approved additional context. Explain how the new behavior rules out the original harm.

```json
{
  "key":"SOLID-D06-0123456789abcdef01234567",
  "reviewer":"reviewer-one",
  "reason":"Each request now returns its own unchanged argument after the wait.",
  "citations":[{"file":"src/total.ts","line":4,"text":"  return amount"}]
}
```

If the project, scope, revision, coverage or correction is uncertain, leave the entry out. A pending finding needs a fresh verdict before it can earn resolution credit. A verifier can disprove a resubmitted pending claim. Its dismissal is separate from fix credit. Report new, persisting, resolved, dismissed and unassessed records separately. Include carried pending questions from earlier runs. Unassessed items remain open across reviews. Retain the report privately for the next comparison.

## Check branch readiness

Before a PR leaves draft, run the gate from the reviewed checkout using the same checker. Resolve the physical skill directory again if your shell has changed. With an installed CLI use `solid-principles-check` in place of `node "$cli"`.

```sh
skill="$(cd -P "${skill:?Set the trusted skill directory}" && pwd -P)" || exit 2
cli="$skill/../../bin/solid-principles-check.mjs"
# Checkout history. Append --expected-base "$base" --expected-head "$head" when supplied.
node "$cli" gate --review "$directory/result/findings.json"
# OR portable history. Use trusted caller values, never values inferred from the report.
node "$cli" gate --review "$directory/result/findings.json" \
  --repository-id "$repository" --review-id "$pr" \
  --expected-base "$base" --expected-head "$head" --expected-previous-hash "$previousHash"
```

Use the PR base and head commit IDs from the caller in either mode. Only gate exit 0 clears the reviewed commit. Report blockers (1) or validation errors (2). If the head or effective base has changed, review again and rerun the gate. In portable mode advance the trusted store only when `historyEligible` is true, even if blocked. Use that stored report for `--previous` and its `reportHash` for `previousHash`. A stale run cannot replace it.
