# Analysis contract and migration

## Identify the code you are running

| Revision | Behavior |
|---|---|
| [Historical v0.5.0 snapshot](https://github.com/Kevinjohn/solid-principles-check/tree/f113040132dccefc8f62f41101af3d0b40b98831) | Included a generic text-based adapter for languages outside TypeScript and JavaScript. |
| [Previous main checkpoint](https://github.com/Kevinjohn/solid-principles-check/tree/ab55fb3b0a40b47679ce45bd156249119b26029e) | The generic adapter was already removed. The moving `v0` tag reached this commit while package metadata still read 0.5.0. |
| v0.6.0 | Compares effective findings across snapshots, reports coverage, adds versioned preparation bundles, changes exception matching and makes commenting opt-in. The CLI and Action run five mechanical checks. The portable skill handles twelve contextual assessments. |
| v0.7.0 | Adds an opt-in branch readiness gate. Each review group must record `filesRead`. Start a fresh review if an older record lacks this field. The floating `v0` tag follows the highest stable 0.x GitHub release. |
| v0.8.0 | Separates the shared review procedure from JS/TS evidence and examples. Keep the [language guide](../skills/solid-pr-review/languages/ts-js.md) with the skill. The five mechanical checks, twelve contextual assessments and branch readiness criteria are unchanged. |
| v0.9.0 | Adds optional checks for the intended PR commits and [portable PR history](#portable-pr-history). Finish existing unlabelled review chains in their original checkout. Start portable history with a new PR. Approvals remain tied to their original location. |
| v0.10.0 | Clarifies first launch and readiness, adds removed lines for comparison in full local reviews, and accepts the exact current commit ID for eligible preset reuse. History summaries have changed. Resume or gate existing runs with the original pinned checker. Start a fresh run when upgrading and supply the previous report for a recheck. |

For a trial, record the exact Git SHA, consumer lockfile and checksum of the installed archive. Pin the Action to the reviewed SHA. A tag, a version printed by the tool or an existing SARIF baseline cannot identify all three revisions.

## Migrate a workflow

1. Save your existing reports and record the old ref. Start with `fail-on: 'none'` and `comment: 'false'`. Fetch full history. Use `check --all` to inventory debt and `check --diff A...B` to review additions.
2. Check both `coverage.unsupportedCodeFiles` and `analysisStatus`. Python, Go, Ruby, Rust, Java, Swift, Kotlin, PHP, C# and other languages outside TS/JS have no built-in mechanical adapter. Keep their language-specific checks in place. External review cannot restore that coverage.
3. Review layer overlaps and paths. Inline `solid-ignore` now covers the next physical line only. Use `solid-ignore-file` only for an intentional file-wide exception. Validate IDs, owner, reason and UTC expiry. A removed or expired exception can make a surviving finding active.
4. Regenerate prepared bundles from the same commit as the checker. A machine report and a source-bearing preparation bundle have different contracts. Human display filters do not filter machine findings. Fingerprints are structured and include occurrence information. Compare old and new baselines before treating a changed fingerprint as new damage.
5. Exercise a clean commit, a known violation, a correction and a missing input before adopting an error threshold. To roll back, restore the saved revision and consumer lockfile, retain the reports, then repeat those checks. Restoring an older release can also restore its former language behavior.

Workflows migrating from the former built-in review command should use `check` for the mechanical gate. Remove obsolete service settings, secrets, workflow inputs and references to its output fields. Run `prepare` separately only when you intend to share selected source with the [portable skill](../skills/solid-pr-review/SKILL.md). The GitHub Action runs the mechanical check.

## Rule and configuration migration

The mechanical catalog contains five checks. Update existing configuration and source comments before running the new checker. IDs in the table use the `SOLID-` prefix in configuration and source comments.

| Previous IDs | Current disposition | Migration |
|---|---|---|
| S04, L01, L02, D01, D02 | Mechanical | Keep applicable settings and exceptions for these IDs. |
| S01, O01, O02, L03, L04, L05, I01, I02, I03, D03, D05, D06 | Skill review only | Remove mechanical settings and exceptions. Use the portable skill for contextual review. S01 includes functional modules. |
| S02, S03, S05, S06, O03, I04, I05, D04 | Retired | Remove mechanical settings and exceptions. S06 has no standalone replacement. |

Only `thresholds.functionMaxLines` and `thresholds.functionMaxComplexity` remain supported. Remove other threshold keys, including `mixedConcernBuckets` and `externalPackages`. References to old IDs in `rules`, departures or inline ignores are rejected with exit 2. Settings and exceptions do not transfer automatically. Review the remaining exceptions and calibrate the retained checks against your own history.

An explicit comparison reads configuration from both commits. If the base contains an incompatible configuration, supply a deliberately compatible `--config <file>` for both sides. Historical source comments with retired or skill-only IDs still require a baseline where those directives have been removed. A configuration override does not rewrite source in either snapshot.

## Shared review and language support

The [checklist](../skills/solid-pr-review/checklist.json) owns the criteria and IDs. The shared workflow selects the comparison, requires evidence, records independent verification and checks readiness. The [JS/TS guide](../skills/solid-pr-review/languages/ts-js.md) supplies examples and exceptions for both review passes.

The [JS/TS adapter](../src/adapters/ts-js/index.mjs) declares its extensions and mechanical rule IDs. It provides file classification, module identity, project inputs and compiler evidence. Shared rules consume that evidence. The [default profile](../src/profiles/default.mjs) selects the published configuration defaults and rule explanations without loading the compiler. Only JS/TS is supported. An unsupported file does not gain coverage from the shared checklist.

For custom registries, only adapters that analyse source in the comparison determine which mechanical checks run. When there are no analysable files, coverage lists the checks supported by every registered adapter. An empty registry claims none. The report describes one set of checks, so the checker rejects a comparison when active adapters support different sets. A restricted set can be used for mechanical checks alone. Review preparation requires the full catalogue so that every check is either evaluated or explicitly disabled by repository policy.

## Applicability

The [rule reference](RULES.md) describes the mechanical catalog. A source extension makes a file eligible for analysis, and each rule needs specific evidence.

| Check | Evidence |
|---|---|
| S04 | A function meets both the code-line and cyclomatic-complexity thresholds. The measurements do not establish an architectural defect. |
| L01 | An implementation unconditionally refuses a resolved required callable operation or a matching declared getter or setter. A required interface property or abstract class property requires a read. Only a writable property also permits checking a refusing setter. The detector recognizes explicit unsupported or unimplemented messages in a terminal throw or an unshadowed Promise.reject call. Unresolved or optional operations do not establish the law. |
| L02 | Removing a suppression exposes a compiler-confirmed override signature mismatch. The diagnostic must identify the instance method, callable initializer, accessor or its overload. Plain data fields are outside this check. A same-named static member or another accessor cannot supply the evidence. |
| D01 | A directed cycle of eager runtime module loads. Type-only imports and deferred loads do not form an eager cycle. |
| D02 | A resolved import violates a layer boundary explicitly configured by the consumer. Type-only edges are checked through `disallowTypes`. |

The supported extensions are `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs`. Untyped code and unavailable declarations can limit contract evidence. Dynamic module names and runtime registration can hide dependencies. The checker does not infer architectural roles from names, paths or frameworks.

The portable skill assesses contextual architectural questions for eligible production changes. Preparation includes these changes even when there are no active mechanical findings. Skill judgments remain advisory and do not create or alter mechanical findings, thresholds or coverage. The skill cannot restore missing mechanical evidence.

The checker builds a TypeScript program from the supplied snapshot, using the nearest conventional project config where available. When a nearest `tsconfig.json` is a solution-style config (`files: []` with `references`), files route to the first matching referenced project config (such as `tsconfig.app.json` or `tsconfig.node.json`). It follows local extended configuration files. Module resolution uses compiler evidence and local package mappings. A bundler plugin, an external declaration package, an arbitrary runtime loader or a generated project-reference output can behave differently. The checker does not run the consumer build. For package target arrays, an inactive or invalid alternative can lead to the next entry. A selected local target with no matching source leaves required coverage incomplete. Successful compiler path aliases take precedence.

### Recover an incomplete comparison

Start with the side, path, reason and any line number in `coverage.omissions`. Inspect each committed input with `git show <sha>:<path>`. For a working tree comparison, also inspect the files on disk. An incomplete base can prevent a comparison even after a fix on the head.

- For a missing TypeScript preset, inspect the selected `tsconfig.json` and its `extends` chain. For reproducible future checks, keep the matching configuration files in the repository and refer to them with relative paths such as `"extends": "./config/web.json"`. Preserve any paths relative to those files. Check the effective compiler options in the consumer before adopting a copied preset. An unrecorded version range cannot establish what an earlier build used.
- For `unresolved-local-import`, inspect the actual specifier. Check filename case, alias mappings and the package entry point. A generated entry point absent from the committed tree can leave the result incomplete even if an installed checkout works.
- If only production code is in scope, choose `--target src` before measuring results. Verify the changed files belong to that scope. A narrower check cannot certify the rest of the repository, and required dependencies can still cross that boundary.

### Supply compiler presets

The checker uses TypeScript 6.0.3. For local full scans (`--all`) and local working-tree diffs (when `package.json` and lockfiles have not changed since `HEAD`), the checker automatically reads `.json` compiler presets under the checkout's `node_modules/` that are transitively referenced by `extends` (including pnpm symlinks staying inside the repository root). These files are visible only during compiler configuration parsing and are recorded in `coverage.head.compilerInputs` (and `coverage.base.compilerInputs` when shared with `HEAD`).

For a comparison of two commits (`--diff A..B` or `A...B`), the checker never borrows live checkout `node_modules/` files; `check` and `prepare` accept `--compiler-inputs <file>` instead. The library option is `compilerInputsPath` and the Action input is `compiler-inputs`. Relative file names start at the process working directory. Worktree comparisons and full scans reject `--compiler-inputs`.

The local review launcher can supply installed presets to `prepare` for `--branch` and explicit `--diff BASE...HEAD` with either literal `HEAD` or its full lowercase commit ID as the right endpoint, a unique merge base and no Git-visible changes to project `package.json` files or recognised lockfiles. Its JSON labels `compilerInputSource` as `checkout` for this shortcut, `explicit` for supplied files, `none` for other commit comparisons, `local` for working-tree or inventory preparation, and `bundle` for an import. Other dependency settings such as pnpm catalogues are outside this check. Unchanged dependency files cannot prove installed versions. Supply verified `--compiler-inputs` for reproducible automation. Explicit files take precedence. Two-dot and named historical head comparisons never use the shortcut.

For each selected commit, verify the package version and integrity against that commit's lockfile. Obtain the preset's JSON files, including its package manifest and transitive bases. Preserve their original text and package-relative names. Use the merge base for `A...B`. Do not copy today's installation to both snapshots. The checker trusts these files and cannot verify that an earlier build used them. Keep unpinned reconstructions separate from release evidence.

For example, given two verified directories with `node_modules/@scope/options/package.json` and `node_modules/@scope/options/tsconfig.json`, create the input as follows. Include further files if the preset extends another base.

```sh
base=$(git merge-base origin/main HEAD)
head=$(git rev-parse HEAD)
node --input-type=module - "$base" "$head" /verified/base /verified/head <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const [base, head, baseDir, headDir] = process.argv.slice(2);
const files = ['node_modules/@scope/options/package.json', 'node_modules/@scope/options/tsconfig.json'];
const read = dir => Object.fromEntries(files.map(file => [file, readFileSync(dir + '/' + file, 'utf8')]));
const snapshots = { [base]: read(baseDir), [head]: read(headDir) };
writeFileSync('compiler-inputs.json', JSON.stringify({ schemaVersion: 1, snapshots }));
JS
pnpm exec solid-principles-check check --diff "$base..$head" --compiler-inputs compiler-inputs.json --format json
```

The input must be a regular JSON file up to 16 MiB. Keys under `snapshots` are full lowercase commit IDs. File names use forward slashes and must point to a `.json` file under a `node_modules/` segment (either root `node_modules/` or a workspace `node_modules/`). Only `.json` text is accepted. Presets are visible during compiler configuration parsing. They cannot provide application source, change the selected project files or execute a build. A missing required preset on either side keeps the comparison incomplete. Check `coverage.base.compilerInputs` and `coverage.head.compilerInputs` for supplied paths and the SHA-256 digest of `JSON.stringify` on the path-sorted `[path, text]` pairs. These fields describe supplied inputs, including unused files. Diagnostic messages can include rejected option names and values.

### Package boundaries

The resolver uses local workspace exports, package source declarations and supported mappings from generated entries back to checked-in sources. A relative CommonJS directory load may use a declared package entry with a unique TypeScript output mapping or an explicit tshy source mapping. The tool does not evaluate arbitrary build scripts or verify the generated bytes. A relative import of a missing file such as `./index.js` cannot be repaired by a package root export alone.

A relative path with a single `node_modules` segment and a package subpath such as `./node_modules/lib/dist/main.js` is an external dependency. The importer remains in the analysis and `installed-package-import` records the excluded dependency in coverage. This does not verify package installation or runtime loadability. A missing local workspace target or a path that leaves the dependency tree remains subject to local resolution checks.

## Policy and comparison

- The target uses repository-relative paths. Project facts are computed before selecting reported locations. A caller in the target can acquire a problem when a declaration, path alias or dependency outside the target changes. A full scan describes existing evidence. Diffs compare active and excepted occurrences and can report `new`, `worsened`, `reactivated` and `resolved`.
- For explicit ranges, load automatic config and project files from their selected commits. `--config` selects a single file on disk for both sides. A package `solid.config.json` can supply relative ignore patterns, layers and departures. Nested policies append only explicit ignore patterns. Layer scope roots are relative to the policy directory. Keep `failOn`, `rules` and `thresholds` at the repository root. Ambiguous assignments within the same layer scope are errors.
- Glob patterns support `*`, `**`, `?` and brace alternatives. Later `!` entries can re-include selected paths. Installed dependencies, build output, several bundles and declarations are excluded by default. Local declarations can still supply compiler evidence and requested contract excerpts. An explicit matching ignore, including a repeated declaration glob, excludes that source unless a later pattern re-includes it. Test, generated and minified source are excluded from production checks. Files ending in `.test-d.ts`, `.test-d.mts` or `.test-d.cts` count as tests. TypeScript declaration tests in the top-level `typings/` directory with names ending in `-tests.ts` or `-tests.tsx` count as tests. A production file such as `src/types/blood-tests.ts` remains in scope. Inspect the machine coverage and [default ignore patterns](../src/profiles/ts-js.mjs) to audit a selection.
- Check `coverage.omissions` for generated headers, minified source and excluded tests. Supported source under `public/` and `assets/` remains eligible unless another selection or exclusion applies. Entry points and wiring files receive the same applicable checks as other production source. There is no `compositionRoots` configuration field.
- For handwritten source misclassified as generated or minified, put `// solid-analyze-as-source` on its own first line, after any shebang. This also makes that source eligible for preparation when in scope. It cannot include tests, ignored paths, binary content or files over 2 MiB.
- Anonymous nested callbacks use the containing owner, identifiable callee and argument position for comparisons. The displayed symbol keeps its line number for locating code and matching departures. A second anonymous callback on that line can have a `#2` suffix. Finding IDs for these callbacks change from earlier versions. Recheck stored baselines and symbol-specific departures. Repeated calls in the same position, computed receivers and moves that also edit the body can be ambiguous.
- D01 compares eager loads under the same selection policy. When a new dependency closes a cycle, an exception on an old import cannot cover that new dependency. A component has one reported location. An uncovered new load or a reactivated edge takes precedence over an exempt addition.
- A resolution means a previously active mechanical finding disappeared. Review the changed code and coverage before treating that as a design improvement. A deleted finding file or incomplete comparison receives no resolution credit.
- D01 compares eager, directed module loads. It uses Git renames first. For a deletion and addition that Git does not pair, D01 also recognizes a unique JS, JSX, TS or TSX module at the same extensionless path, including a move between `name.js` and `name/index.js`. Competing files among those four extensions prevent this inference. Other rules still use physical paths. A different helper with a different name can create new cyclic edges even if the old helper was also cyclic. Review the reported route alongside any `replacedWitnesses`.
- The TypeScript snapshot program emits each file with possible runtime loads in memory, even in a `noEmit` project. This distinguishes erased interface re-exports and inlined const enums from retained imports. The graph describes TypeScript's JavaScript output. Separate bundler transforms and runtime evaluation are outside this check.
- The base is evaluated under its own policy and, if changed, under the head policy. `policyImpacts` separates pre-existing debt affected by policy from changed code. The comparison uses Git rename evidence. Concurrent renames and edits, ambiguous duplicates and entirely rewritten declarations can break identity matching. A deleted finding file or incomplete comparison receives no resolution credit.
- Dependency cycles use directed edges. A reported witness is one closed path through the component. Expanding a component can introduce new cyclic edges while the old loop remains. A changed edge can be the anchor of the diff finding even if the full scan selects another edge.
- Exceptions expire at the UTC instant stated by `expiresAt`. The head evaluation uses the current time. When the base contains expiries, its default evaluation time is the base commit time. Supply `evaluatedAt` and `baseEvaluatedAt` to `checkSolid` to replay a decision.

## Repeated checks

For identical inputs a comparison can reuse the base analysis within the same invocation. The report then contains `analysisReuse: "identical-base-inputs"`. The checker still validates snapshot selection, policy, source contents and coverage. Results are never cached across runs. Where Node supports its module compile cache, the CLI enables it for the checker and TypeScript. Set `NODE_DISABLE_COMPILE_CACHE=1` to disable it. The CLI does not load project source as Node modules.

## Outputs and failure handling

`schemaVersion: "1.0"` identifies the JSON report family. The mechanical CLI report carries `reportType: "mechanical"`. `findings`, `suppressed`, `resolved` and `policyImpacts` are distinct arrays. `coverage` includes omissions by side, stage and reason. On POSIX, literal backslashes in Git filenames are preserved as filename characters. A file over 2 MiB, a required unreadable file, parse failure or missing required local dependency can invalidate analysis. A mixed-language change can be complete for the supported languages while listing unsupported paths. `shouldFail` is the mechanical threshold flag. `exitCode` additionally accounts for missing coverage. Invalid options, configuration and unavailable Git comparisons can stop before a report is available.

`prepare` or `--prepare-out` writes `reportType: "preparation"`, with `prepareContext` and `reviewPolicy`. It includes source. `prepare` exits 0 on successful preparation even when `exitCode` in the bundle is 1. An incomplete required check exits 2. When `check` writes a preparation bundle alongside a mechanical report, its exit follows the mechanical decision. The [skill](../skills/solid-pr-review/SKILL.md) consumes that bundle outside the checker. Zero active mechanical findings do not skip eligible production changes. Review `prepareContext` for supplied source and omissions. The head-only excerpts reserve finding locations and deletion boundaries before allocating the remaining space. Untracked files are additions. When a hunk only removes lines, `deletionRanges` identifies the nearest nonblank surviving lines on either side without labelling unchanged text as added. A removed file with no other supplied source returns `skip-no-source` with omitted paths. A complete change without relevant source or omissions returns `skip-clean`. Neither mode establishes architectural correctness.

The supported package entry is `solid-principles-check`. For example, `await checkSolid({repoRoot, diffSpec: 'main...HEAD', failOn: 'error'})` returns a result without exiting the host process. Pass `includePrepareContext: true` only when the caller can handle source. The CLI excludes that context and policy from ordinary JSON. The `computeCallerRoleClusters` export has been removed. Remove imports of it and use the portable skill for contextual review. The exported adapter and rule helpers are implementation interfaces and can change with the structural data model.

## Evidence and advisory review

The [portable workflow](../skills/solid-pr-review/SKILL.md) reads the [checklist](../skills/solid-pr-review/checklist.json) and a private preparation. Keep the whole skill directory together. The external script accepts the current preparation shape, including `prepareContext.snapshotId` and `reviewPolicy.hasLayerPolicy`. Regenerate older bundles. Supply the full trusted checker commit separately (40 or 64 lowercase hexadecimal characters). Its digest binding also covers the checklist, complete preparation and optional operator-approved advisory departures. Changed input requires a new run.

Only `prepare` accepts `--context request.json` or `--full-source` (they cannot be combined). Programmatic callers can supply `fullSource: true` or a parsed `prepareContextRequest` with `includePrepareContext: true`. Passing either without `includePrepareContext: true` is an error.

- **Bounded portable bundles (default `prepare`, `--prepare-out`):** Each head excerpt is capped at 120 lines and 3,500 characters, and the [request format and limits](../skills/solid-pr-review/SKILL.md#3-evidence-mode-and-bounded-handoffs) govern `--context` disclosure.
- **Complete local preparation (`prepare --full-source`, default for local `workflow.mjs` runs):** Supplies complete snapshot-consistent `sourceLines` (`omittedLines: 0`) for every in-scope file, includes direct imports, local declarations, callers, pure re-export callers and related tests in `additionalContext` from the same snapshot (capped at 200 files / 2 MB, prioritized imports, resolved contracts, callers, then tests, with any excess reported in `omittedSupportingFiles`), and includes base source for deleted production files in `deletedContext` (capped at 50 files / 500 KB). Deletion-only changes with no surviving production files in `changedContext` still report `recommendedReviewMode: "skip-no-source"`. Oversized directories are partitioned into balanced subsystem groups of at most 15 files.

`--bundle` keeps the original evidence mode. Full local comparisons can include `baseHunks` on modified or renamed files. These show removed lines from the effective base alongside head coordinates. They are comparison context only and cannot support a citation or prove a fix. Complete hunks are limited to 50,000 bytes per file and 250,000 bytes total (encoded hunk payloads). The `omitted` count includes unavailable hunks and does not affect gate policy. The launcher indexes supporting material in `supporting.md` when it exceeds 300 lines.

Full local preparation follows resolved class contracts and inherited members. In importing files, `callSites` links calls, construction and JSX to declarations overlapping a change. Inventories consider whole declarations. Links can cross re-exports. A `viaContract` entry points to a possible implementation of the called member. Neither kind proves runtime dispatch. Indirect calls, unavailable types and project boundaries can hide callers. Production callers precede tests. Within each group resolved sites precede possible importers. Only sites with supplied source appear. `omittedCallSites` counts links without that source.

In diffs, an additional link can point to an unchanged instance method. `fieldReadLine` locates a direct read in its body and `constructorWriteLine` a changed assignment to the same declared field using `this.field = …`. An intervening write can change the value. Files needed only for these links use spare capacity after tests. In files with resolved imports, changed function calls can then add their compiler-resolved implementation file (`callee`), including through re-exports. After callees, named or qualified type references in changed declarations (excluding inline import types) can add the compiler-resolved declaration file (`type`), including through re-exports. Neither step recursively expands imports or proves runtime dispatch. Unavailable sites count toward `omittedCallSites` only.

Full local changed and inventory files can include `reviewLeads` for single-member use of structured inputs, Node process environment access and function references to top-level `let` or `var` bindings. These are partial. Check forwarded values, mutable objects held by constants, static fields and other environment APIs manually. The index previews up to three examples per category per file, prioritizing edited locations. The bundle retains the rest. Leads never authorize citations or create findings. Bounded bundles keep their existing disclosure limits. Resume and gate previous runs with the original checker because the checklist and rendered report are bound to that run.

The eligible path list is metadata. It includes changed files and files affected by mechanical findings or redirected runtime imports, resolved imports (including eligible local declarations), direct importers and potential callers reached through analyzed modules consisting only of re-exports. In `--full-source` mode it also includes resolved contracts, callers identified by resolved calls and related tests. A caller entry identifies a module path. It cannot prove which exported value the importer uses. Supporting excerpts cannot serve as primary citations. The first citation must be a nonblank supplied line in the assigned group. Its `anchorKind` records an addition (`changed`), a surviving deletion boundary including a whitespace-only replacement (`deletion`), a mechanical location or a redirected runtime import (`affected`) or an inventory location (`snapshot`). Excluded files and omitted ranges remain visible in coverage. Context selection leaves mechanical thresholds unchanged. Omitted supporting files can block readiness through incomplete coverage.

The reporting script records each check and each group's twelve assessments separately. It validates complete coverage, exact line evidence, mandatory `filesRead` paths (every assigned file and every cited supporting file, including resolution evidence), scoped exceptions, verifier identity labels, independent single-line factual `observed` summaries (while withholding Pass 1's proposed correction, reviewer identity and group label from `verify.json`) and candidate decisions. Advisory approvals must have unique numbers and unique assessment, file and primary line combinations. An unused approval blocks the queue and final report until the operator supplies applicable approvals in a fresh run. The generation binds records to supplied data. Object key order is immaterial. Array order and values are significant. Trust in reviewer independence and the origin of the installed checker and preparation comes from the operator. A verified advisory finding is a contextual judgment. It supplies no additional enforcement evidence for a mechanical check.

The optional group `correctness` array uses the same evidence and independent verification for incidental non-SOLID bugs, with `ruleId: null` in the queue and no departures. Only verified cases appear in the separate `correctness` field and report section. They do not enter SOLID counts, history or readiness decisions.

### Branch readiness

Run `solid-principles-check gate --review <run/result/findings.json> [--target <repo>]` after the launcher finishes. The command reads the private run and validates the original inputs, assessments, verification decisions, recheck evidence and generated results. It never advances an unfinished run or changes a PR. Use a trusted local run. These checks establish consistency of the supplied records and cannot authenticate a reviewer or prove the quality of a judgement.

The gate covers committed branch changes only. Use a full repository `--branch` or explicit `--diff BASE...HEAD` review in the same checkout. Update local refs before reviewing. The gate checks the recorded base locally, using the merge base for three-dot comparisons or the direct base for two-dot comparisons. A moved HEAD, changed effective base, different checkout, narrower target, inventory or working-tree review cannot clear the branch. Uncommitted work is outside the reviewed commit.

| Exit | JSON status | Decision |
|---|---|---|
| 0 | `ready` | Current comparison, complete coverage and no outstanding blockers. Exact approved advisory departures are allowed. |
| 1 | `blocked` | Stale or inapplicable scope, incomplete coverage (including unsupported code), mechanical threshold breach, verified SOLID findings without approval, pending SOLID decisions, unclear assessments or carried open findings. |
| 2 | `error` | Missing, invalid or inconsistent run, or unavailable Git comparison. |

For promotion, pass `--expected-base BASE_SHA --expected-head HEAD_SHA` together from fresh, trusted PR metadata. Use full lowercase commit IDs. The gate checks the reviewed and checked-out head, then computes the unique merge base of those expected tips independently. A different effective base or head blocks readiness. Shallow checkouts, missing history or multiple merge bases prevent validation. Equivalent comparisons are accepted, including two-dot comparisons from the correct merge base. This verifies the effective comparison, not which branch name produced it. Without these options the gate checks only the recorded comparison.

Read `reasons` for blockers. A successful preparation or `stage: complete` alone does not confer readiness. Run the gate again immediately before promotion and use the returned `reviewedHead` to identify the commit. For rechecks, pass the previous result to the launcher with `--previous` so open findings carry forward.

### Review continuity

The [skill launcher](../skills/solid-pr-review/SKILL.md) coordinates private review records. It follows the item and source matching approach of the [AdonisJS conventions review](https://github.com/Kevinjohn/oss-adonisjs-code-conventions). The reviewer supplies the previous report explicitly. The launcher snapshots the report and approved departures at start. The reviewed repository cannot select them.

- `findings[].id` identifies this run's candidate. `findings[].key` follows a unique assessment and primary source anchor in the same file across line moves and changed reviewer wording. A Git rename is used only when its base is the prior head. On an identical snapshot the same locations disambiguate repeated lines. Across edits ambiguous anchors stay open.
- An approved departure can inherit an earlier key only at the same rule, path and line throughout the recorded history of that key. A move sets a permanent flag, including when a finding returns to the original site. This applies to dismissal of pending findings through an approved departure too. Earlier records without that flag use their recorded location. A matching line elsewhere can represent a separate problem. Its approval leaves the earlier finding open, even for a genuine move that cannot be distinguished from a copy.
- `history.records` distinguishes `new`, `persisting`, `resolved`, `dismissed` and `unassessed`. A matching pending claim that has never been verified and is independently disproved on recheck is dismissed without correction credit; a previously verified finding cannot vanish through a pending downgrade. Pending claims still awaiting assessment appear in follow-up. Keep the prior file for its full narrative. Resolved and dismissed records drop out on the next run. Unassessed records retain their original scope. A different checkout path, changed target, unrelated baseline or missing source can prevent comparison. Use the same checkout and scope. Earlier reports without history need an identical snapshot or a directly connected comparison to establish continuity.
- Only a verified prior finding can be credited as resolved. The assigned reviewer must pass the assessment for that file and cite the current correction. If other files in the group still fail or have departures, the resolution records the file-specific pass. A candidate for the same assessment in that file prevents this exception. A different snapshot, changed source excerpt and different primary source text are required. For direct successors the patch compares against the previous head. For cumulative diffs and inventories, the report keeps hashes of supplied lines and deletion endpoints from complete excerpts (and retains complete comparison evidence across intermediate incomplete runs). Reused evidence cannot establish a fix. Missing comparison evidence, lines or change ranges prevent credit. Structural summaries of unrelated declarations outside the hunk can be omitted. An older report without source digests must first be reviewed again to establish a baseline. Verification, coverage and resolution are separate from the mechanical decision.
- For existing integrations, `node report.mjs init|queue|build BUNDLE CHECKER_SHA RUN_DIRECTORY [DEPARTURES]` still works. Only `build` accepts a final `--previous FILE`. The launcher prepares `resolutions.json` automatically and validates and binds it before queueing verification. Restore a missing or changed record before resuming or start a new review. Manual integrations can supply this file with the current generation, `previousReportHash` (use `digest` from `scripts/scope.mjs` on the parsed previous report, which sorts object keys recursively before hashing the serialized JSON with SHA-256) and a `resolutions` array as shown in the skill.

Keep the run directory private and outside the project. Its digests detect changed records against trusted inputs. They cannot authenticate the people, checkout, preparation or reports. Treat an interrupted review as unfinished. Resume with the same trusted version, or start a fresh run if the inputs have changed.

### Review diagnostics

The launcher and gate include `requestedBase`, `requestedHead`, `comparison`, `effectiveBase` and `warnings`. The gate also returns `reviewedHead`, `previousReportSupplied` and a nullable `revisionIssue` explaining `stale-or-out-of-scope`. History supplied says nothing about whether that history was expected. An `empty-commit-range` has identical effective endpoints. `no-worktree-source-selected` describes selection after filtering, which can exclude files. Neither warning changes readiness. A skipped review can cover a non-empty tests-only change.

Policy exclusions at selection are informational, including in older bundles. Missing required imports remain limiting. Resume and validate completed runs with their original pinned checker because regenerated report text must match exactly. A new review can import a compatible older bundle.

### Portable PR history

Use this opt-in workflow when reviewing the same PR in fresh checkouts. The trusted caller owns the repository ID (including the host), PR ID, latest PR commits and private predecessor store. Use distinct repository IDs for forks. Never take these values from reviewed code, the review report or a reviewer's recollection.

1. Look up the current predecessor for the repository and PR. For a genuine first run use `none` as the expected hash and omit `--previous`. A missing artifact for an existing predecessor is an error. Recover it before continuing.
2. Add `--repository-id ID --review-id PR` to the launcher at start. For rechecks add `--previous /private/previous/findings.json`. The launcher binds a digest of both IDs into its private preparation, including when importing a bundle. Existing bound bundles require matching IDs. Only full-repository commit comparisons qualify. Each run still needs the gate in the checkout that prepared its bundle.
3. Use fresh PR metadata and the independently stored predecessor digest for the gate. Supply all five expectations together.

```sh
solid-principles-check gate --review "$directory/result/findings.json" \
  --repository-id "$REPOSITORY_ID" --review-id "$PR_ID" \
  --expected-base "$BASE_SHA" --expected-head "$HEAD_SHA" \
  --expected-previous-hash "$PREVIOUS_HASH"
```

4. Keep private audit records separately. Only an explicit `historyEligible: true` provides a `reportHash` to store with this run's findings. This is the canonical report digest used by `--previous`, independent of JSON formatting. Store eligible reviews even when findings, uncertainties or excerpt limits block promotion. Stale comparisons, identity mismatches, incorrect predecessors, invalid runs and incomplete mechanical analyses cannot advance history. Recheck the PR tips and atomically replace the predecessor only if its digest still equals the expected one. Discard a late result if either check fails. Serialize promotion with this update and require a ready gate for the same head. Storage, concurrency control and PR promotion belong to the caller.

For the same trusted PR, changed checkout paths and rebased comparisons can continue history. IDs alone give no resolution credit. A rebase onto a different base that is not the previous head needs a changed head, full-local file evidence on both sides and a new changed line for a correction. A deletion boundary alone cannot demonstrate that the reviewed code changed. If proof is unavailable, keep the finding open and review again with complete evidence. Earlier unlabelled reports remain usable in path-based mode. Finish existing chains in that mode before opting in on new PRs. Mixing labelled and unlabelled history is rejected even with zero findings.
