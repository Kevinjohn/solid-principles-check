# solid-principles-check

Review TypeScript and JavaScript changes for architectural problems such as a new import cycle, an import across a forbidden layer, or a method that refuses a required operation. The checker compares Git snapshots and produces terminal, Markdown, JSON and SARIF reports. The five commands run locally. Only the optional GitHub integration posts results.

**Start in advisory mode.** An upgrade can change what gets reported or blocked. Calibrate it against changes your team has already reviewed before making it a required check. A zero exit alone does not establish that the project was fully analyzed.

## Try it on a branch

Use Node.js 20 or newer, Git, and pnpm 10.21.0. In a checkout of the reviewed checker commit run the following commands. Use an absolute path for the project you want to inspect. Fetch its base and head commits first.

```sh
pnpm install --frozen-lockfile
node bin/solid-principles-check.mjs check --target /path/to/project --diff origin/main...HEAD --fail-on none
node bin/solid-principles-check.mjs explain SOLID-D02
```

For an isolated consumer, pack the same checkout with `pnpm pack --pack-destination /path/to/packages`. In the consumer, install that exact tarball with `pnpm add --save-dev --save-exact /path/to/packages/solid-principles-check-0.5.0.tgz` and commit its pnpm lockfile. Record the full checker commit and tarball digest alongside it. The version in the filename alone cannot identify this branch. Installation may require registry access to resolve TypeScript. With the package installed, try these commands in the consumer.

```sh
pnpm exec solid-principles-check check
pnpm exec solid-principles-check check --diff origin/main...HEAD --format markdown
pnpm exec solid-principles-check check --all --tier law --top 10
pnpm exec solid-principles-check rules
pnpm exec solid-principles-check explain SOLID-L01
```

- A check without a range in a Git repository compares tracked edits and visible untracked files against HEAD. Before the first commit it scans available files. Outside Git, supply `--all` for an explicit full scan.
- `A...B` compares the merge base to B. `A..B` compares two endpoints. Use `--diff auto` only if the branch’s upstream or detected default branch is the intended baseline. Check the resolved commit in the report.
- If `extends` uses an external TypeScript preset, use [commit-specific compiler inputs](docs/SPEC.md#supply-compiler-presets) with `check` or `prepare`. Missing required settings leave analysis incomplete.
- `--target` limits reported locations. A changed configuration, declaration or dependency outside the target can change what happens inside it. A resolved finding points to its original base location.
- `--tier`, `--principle` and `--top` change the human view. JSON, SARIF and the threshold decision use all active findings.

## Configure an import boundary

Run `pnpm exec solid-principles-check init` at the repository root to create `solid.config.json`. The command refuses to replace an existing file without `--force`. For a domain that cannot import infrastructure, edit the starter file as follows.

```json
{
  "failOn": "none",
  "layers": [
    { "name": "domain", "include": ["src/domain/**"], "disallow": ["infra"] },
    { "name": "infra", "include": ["src/infra/**"] }
  ]
}
```

With this policy, adding `import "../infra/db"` to `src/domain/orders.ts` produces a D02 law if it resolves to `src/infra/db.ts` at runtime. Moving an unchanged importer into the domain layer can introduce the same violation. Add `"disallowTypes": ["infra"]` to the domain entry to forbid type-only edges too. Inspect `policyImpacts` to see existing debt exposed by a policy change. A full scan shows the current inventory.

Use `"rules": { "SOLID-S04": "off" }` to disable a check. For a narrow exception, place `// solid-ignore(SOLID-D02): migration tracked by the data team` immediately above the reported line. `solid-ignore-file` applies to the whole file. Configured `departures` accept a rule, path glob, reason and optional id, symbol, owner and UTC expiry. An expired or removed exception can reactivate an unchanged finding.

Older configurations may reference retired or skill-only rule IDs and thresholds. Remove those entries before upgrading. The checker rejects them with exit 2. See the [migration table](docs/SPEC.md#rule-and-configuration-migration) for the supported IDs and threshold keys.

## Read the result

| Outcome | `none` | `error` | `warning` |
|---|---:|---:|---:|
| Complete, no active law or rule | 0 | 0 | 0 |
| Law | 0 | 1 | 1 |
| Only unsupported code in scope | 0 | 2 | 2 |
| Incomplete required analysis or invalid request | 2 | 2 | 2 |

A **law** needs mechanical evidence such as a directed eager-load cycle or a configured layer violation. The S04 **signal** is a question for the reviewer and never sets the threshold. Incomplete analysis takes precedence over a threshold breach. Review `analysisStatus`, `coverage`, `shouldFail` and `exitCode` together.

The [five mechanical checks](docs/RULES.md) use the TypeScript compiler and structural evidence. The supported extensions are `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs`. Contract and diagnostic checks need evidence that untyped JavaScript often lacks. Other languages appear in coverage and receive no mechanical verdict. See the [applicability and migration notes](docs/SPEC.md) for limitations.

## Integrate with GitHub

Use the [pinned workflow template](docs/ACTION.md). Supply the full reviewed checker SHA and fetch full history. Begin with `fail-on: 'none'` and `comment: 'false'`. Decide who may read retained reports. Enable comment permissions and SARIF upload separately if required.

## Review a branch for SOLID

Make the [solid-pr-review skill](skills/solid-pr-review/SKILL.md) available to your review host from a clean, trusted checker checkout with the dependencies installed. Point the host at the skill directory or link it into the host's skills folder. Keep the checkout in place. Then ask in the project you want reviewed.

> Review this branch for SOLID. Verify the findings independently and give me the report.

To check a correction, add “Compare with `/private/last/findings.json`.” The skill runs preparation, checks every applicable assessment, queues candidates for independent verification and builds the report. An unavailable verifier leaves an open queue. No service credentials are needed. The checker itself never starts reviewers or sends source.

The five mechanical checks can all pass while two overlapping requests still overwrite each other's totals. That change reaches all twelve [assessments](skills/solid-pr-review/rubrics.md). The [cookbook](skills/solid-pr-review/cookbook.md) shows when to flag a problem and when to leave the design alone.

### Run the stages yourself

From the target directory, start with one command. With a trusted installed package, set `SOLID_CHECKER_SHA` once to the full commit you installed. A clean checker checkout finds its own commit.

```sh
skill=node_modules/solid-principles-check/skills/solid-pr-review
node "$skill/scripts/workflow.mjs" --branch
```

Use `--diff BASE...HEAD` for a specific base, `--all` for an inventory or no scope flag for local edits. `--branch` defaults to origin's default branch, then remote or local main or master. Check the returned commits. Use `--bundle FILE` to reuse a private [Action preparation](docs/ACTION.md#private-preparation) or `check --prepare-out` bundle.

Follow the returned `stage`. The [skill instructions](skills/solid-pr-review/SKILL.md) describe what the reviewer and verifier fill in. After each stage run `node "$skill/scripts/workflow.mjs" --resume "$directory"` with the returned directory. Empty queues finish automatically. A run with coverage gaps can produce a report and still exit 2.

Open `result/report.md` and `result/unclear.md`. Save `result/findings.json` privately before temporary files expire. Pass it with `--previous FILE` next time. An issue missing from a partial review stays open. Marking it resolved requires current, cited evidence of the correction. These advisory decisions never change mechanical thresholds or the Action exit.

See [real project reviews](docs/REVIEW-EVIDENCE.md) for what the workflow caught, what it missed and how to repeat the comparisons.

## Development

Run `pnpm test`, `pnpm run check:self` and `pnpm run docs:rules`. Check the generated diff before committing. The example tests exercise mechanical findings and controls. Some corrections deliberately change behavior, such as fixing an incompatible return type. The portable skill uses separate review guidance for architectural judgments. The self-check covers this repository’s selected source under [its own policy](solid.config.json). It does not measure accuracy in a consumer codebase.

[MIT license](LICENSE)
