# solid-principles-check

Review TypeScript and JavaScript changes for architectural problems such as a new import cycle, an import across a forbidden layer, or a method that refuses a required operation. The checker compares Git snapshots and produces terminal, Markdown, JSON and SARIF reports. The five commands run locally. Only the optional GitHub integration posts results.

**Start in advisory mode.** This branch changes what can be reported or blocked. Calibrate it against changes your team has already reviewed before making it a required check. A zero exit alone does not establish that the project was fully analyzed.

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

## Use the portable review skill

Run `prepare` with the same scope as your check. Successful preparation exits 0 even if the bundle records a threshold breach with `exitCode: 1`. Incomplete required analysis exits 2. To enforce a threshold and capture both reports from one comparison, use `check --prepare-out`.

```sh
reports=$(mktemp -d)
pnpm exec solid-principles-check check --diff origin/main...HEAD --fail-on error \
  --format json --out "$reports/check.json" --prepare-out "$reports/change.json"
```

Keep `change.json` private. It contains source and policy. The [Action](docs/ACTION.md#private-preparation) can produce the same bundle with `prepare: 'true'`. The checker never starts a reviewer or transmits that bundle.

Use the [review workflow](skills/solid-pr-review/SKILL.md) with the full trusted checker SHA and matching installed skill directory. The [checklist](skills/solid-pr-review/checklist.json) covers the five mechanical checks and twelve advisory assessments. The [rubrics](skills/solid-pr-review/rubrics.md) define when each assessment applies. The [cookbook](skills/solid-pr-review/cookbook.md) gives examples, counterexamples and ways to verify a correction.

1. Initialize a private review with the skill's `scripts/report.mjs init`. A reviewer accounts for all twelve assessments in every group, including changes with zero mechanical findings.
2. If a caller or contract is missing, the operator can approve a bounded [context request](skills/solid-pr-review/SKILL.md#3-request-evidence-only-when-needed) and prepare a fresh bundle.
3. Run `queue` to validate coverage and exact citations. An independent verifier challenges each candidate. Run `build` for the Markdown report, machine-readable findings and questions.

The review is advisory. For example, two overlapping requests might read each other's shared total after an await. A reviewer can demonstrate that error even if none of the five checks fires. Keeping the total local can clear the concern. Neither verdict changes `check.json` or the Action exit.

## Development

Run `pnpm test`, `pnpm run check:self` and `pnpm run docs:rules`. Check the generated diff before committing. The example tests exercise mechanical findings and controls. Some corrections deliberately change behavior, such as fixing an incompatible return type. The portable skill uses separate review guidance for architectural judgments. The self-check covers this repository’s selected source under [its own policy](solid.config.json). It does not measure accuracy in a consumer codebase.

[MIT license](LICENSE)
