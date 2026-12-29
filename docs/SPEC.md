# Analysis contract and migration

## Identify the code you are running

| Revision | Behavior |
|---|---|
| [Numbered release v0.5.0](https://github.com/Kevinjohn/solid-principles-check/tree/f113040132dccefc8f62f41101af3d0b40b98831) | Included a generic text-based adapter for languages outside TypeScript and JavaScript. |
| [Previous main checkpoint](https://github.com/Kevinjohn/solid-principles-check/tree/ab55fb3b0a40b47679ce45bd156249119b26029e) | The generic adapter was already removed. The moving `v0` tag reached this commit while package metadata still read 0.5.0. |
| This branch | Compares effective findings across snapshots, adds coverage and a versioned preparation bundle, changes exception matching and makes commenting opt-in. The package version is unchanged pending a release decision. |

For a trial, record the exact Git SHA, consumer lockfile and checksum of the installed archive. Pin the Action to the reviewed SHA. A tag, a version printed by the tool or an existing SARIF baseline cannot identify all three revisions.

## Migrate a workflow

1. Save your existing reports and record the old ref. Start with `fail-on: 'none'` and `comment: 'false'`. Fetch full history. Use `check --all` to inventory debt and `check --diff A...B` to review additions.
2. Check both `coverage.unsupportedCodeFiles` and `analysisStatus`. Python, Go, Ruby, Rust, Java, Swift, Kotlin, PHP, C# and other languages outside TS/JS have no built-in mechanical adapter. Keep their language-specific checks in place. External review cannot restore that coverage.
3. Review layer overlaps and paths. Inline `solid-ignore` now covers the next physical line only. Use `solid-ignore-file` only for an intentional file-wide exception. Validate IDs, owner, reason and UTC expiry. A removed or expired exception can make a surviving finding active.
4. Regenerate prepared bundles from the same commit as the checker. A machine report and a source-bearing preparation bundle have different contracts. Human display filters do not filter machine findings. Fingerprints are structured and include occurrence information. Compare old and new baselines before treating a changed fingerprint as new damage.
5. Exercise a clean commit, a known violation, a correction and a missing input before adopting an error threshold. To roll back, restore the saved revision and consumer lockfile, retain the reports, then repeat those checks. Restoring an older release can also restore its former language behavior.

Workflows migrating from the former built-in review command should use `check` for the mechanical gate. Remove obsolete service settings, secrets, workflow inputs and references to its output fields. Run `prepare` separately only when you intend to share selected source with the [portable skill](../skills/solid-pr-review/SKILL.md). The GitHub Action runs the mechanical check.

## Applicability

The [rule reference](RULES.md) and [fixture projects](../tests/project_examples.test.mjs) cover the catalog. A source extension makes a file eligible for analysis. Each rule still needs specific evidence.

| Checks | TypeScript, TSX, MTS and CTS | JavaScript, JSX, MJS and CJS |
|---|---|---|
| S01–S06 | Class state, used concerns, growth, function complexity, dependency counts and module cohesion. S03 needs history for growth. | Same structural checks where the syntax exposes those relationships. Dynamic access and runtime registration can hide connections. |
| O01–O03 | Dispatch growth and shared variants use history. Exhaustiveness needs bound evidence. O02 needs distinct behavior. O03 recognizes selected infrastructure vocabulary. | Literal dispatch, type tests and visible provider branches. Exhaustive typed dispatch and shared variant identity may be unavailable. |
| L01–L02 | Required instance operations and unconditional refusal. L02 needs an actual signature diagnostic, TS2416, exposed by isolating a method-level suppression. | Local class contracts can be visible. Untyped overrides and missing external definitions do not establish signature incompatibility. |
| L03–L05 | L04 warns when a caller branches on a required operation and local concrete implementations disagree on its presence. Unconfirmed guards are advisory and declared optional members are exempt. L03 and L05 use parameter binding and inherited behavior. | Available for resolvable local behavior. Dynamic prototype changes and unavailable types limit the conclusions. |
| I01–I04 | Declared required effects, wide parameters, interface roles and optional-method ratios rely on resolved members and callers. | Class evidence can be available. Ordinary object shapes do not supply declared interface or optional-method information. |
| I05 | Exported positional signatures and control-flow evidence. | Explicit defaults and visible parameters supply some evidence. Unannotated values can remain unknown. |
| D01–D02 | Resolved loads use project emit behavior. D01 requires an eager cycle. D02 uses configured runtime or type-only boundaries. | Literal module loads, re-exports and unshadowed CommonJS calls are eligible. Computed module names are outside the static graph. |
| D03–D06 | Constructor and ambient use, graph instability and module mutation use recognized bindings. | Same evidence requirements. Graph instability is a local fan-out ratio and does not measure historical churn. |

S01 and S06 look for groups connected by recognized fields, imports or calls to local helpers. Stateless functions and isolated singletons can be absent. S02 counts recognized categories of directly used runtime imports. Replacing a package without increasing that count can go unreported. O01 recognizes literal equality chains, including numbers, but excludes enum-member chains. Its typed switch exception requires a bound `satisfies never` or `assertNever` check. O03 needs a recognized selection in a domain or service path and distinct resolved volatile dependencies. Unlisted vendors can be missed.

O03 and D05 use path conventions to skip recognized boundaries. A file outside those paths can still implement a boundary. Both treat every `.jsx` and `.tsx` file as UI, including files inside `src/domain/`. The checker still parses these files and runs other applicable checks. A clean O03 or D05 result cannot establish that these files contain no business logic.

### Interpreting advisory findings

- S03 skips a single literal table. A computed key, initializer call or additional function keeps the module eligible. For an existing S04 finding, a one-line increase with unchanged complexity no longer prompts another review.
- O01 skips recognizable literal classifications of runtime types and local string dispatch that populates a fresh result object. This is a heuristic. A closed protocol can still trigger a prompt. Review the cost of adding a variant before changing a parser.
- I05 observes an export from a module. It cannot establish whether the package exposes that function to consumers.
- D05 recognizes a parameterless settings adapter that fills and returns a fresh object from a fixed list of computed environment keys. It recognizes common global conversions and assumes a single-argument helper called `parseBoolean` converts a setting. Inspect custom behavior in that helper. Moving reads into that adapter can clear the prompt without earning resolution credit. D06 recognizes lazy, argument-free construction of an unshadowed `TextEncoder` with an encoding call in the same function. The snapshot can lack ambient library declarations, so the global name is an assumption. Check custom runtimes and polyfills.
- Terminal and Markdown reports show identical advice once per file and signal ID. Each reported location keeps its own evidence. JSON and SARIF retain separate results. Review any omission notice on a bounded comment.

The checker builds a TypeScript program from the supplied snapshot, using the nearest conventional project config where available. It follows local extended configuration files. Module resolution uses compiler evidence and local package mappings. A bundler plugin, an external declaration package, an arbitrary runtime loader or a generated project-reference output can behave differently. The checker does not run the consumer build. For package target arrays, an inactive or invalid alternative can lead to the next entry. A selected local target with no matching source leaves required coverage incomplete. Successful compiler path aliases take precedence.

### Recover an incomplete comparison

Start with the side, path, reason and any line number in `coverage.omissions`. Inspect each committed input with `git show <sha>:<path>`. For a working tree comparison, also inspect the files on disk. An incomplete base can prevent a comparison even after a fix on the head.

- For a missing TypeScript preset, inspect the selected `tsconfig.json` and its `extends` chain. For reproducible future checks, keep the matching configuration files in the repository and refer to them with relative paths such as `"extends": "./config/web.json"`. Preserve any paths relative to those files. Check the effective compiler options in the consumer before adopting a copied preset. An unrecorded version range cannot establish what an earlier build used.
- For `unresolved-local-import`, inspect the actual specifier. Check filename case, alias mappings and the package entry point. A generated entry point absent from the committed tree can leave the result incomplete even if an installed checkout works.
- If only production code is in scope, choose `--target src` before measuring results. Verify the changed files belong to that scope. A narrower check cannot certify the rest of the repository, and required dependencies can still cross that boundary.

### Supply compiler presets

The checker uses TypeScript 6.0.3. For a comparison of two commits, `check` and `prepare` accept `--compiler-inputs <file>`. The library option is `compilerInputsPath` and the Action input is `compiler-inputs`. Relative file names start at the process working directory. Worktree comparisons and full scans reject this option.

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

The input must be a regular JSON file up to 16 MiB. Keys under `snapshots` are full lowercase commit IDs. File names use forward slashes and start at `node_modules/`. Only `.json` text is accepted. Presets are visible during compiler configuration parsing. They cannot provide application source, change the selected project files or execute a build. A missing required preset on either side keeps the comparison incomplete. Check `coverage.base.compilerInputs` and `coverage.head.compilerInputs` for supplied paths and the SHA-256 digest of `JSON.stringify` on the path-sorted `[path, text]` pairs. These fields describe supplied inputs, including unused files. Diagnostic messages can include rejected option names and values.

### Package boundaries

The resolver uses local workspace exports, package source declarations and supported mappings from generated entries back to checked-in sources. A relative CommonJS directory load may use a declared package entry with a unique TypeScript output mapping or an explicit tshy source mapping. The tool does not evaluate arbitrary build scripts or verify the generated bytes. A relative import of a missing file such as `./index.js` cannot be repaired by a package root export alone.

A relative path with a single `node_modules` segment and a package subpath such as `./node_modules/lib/dist/main.js` is an external dependency. The importer remains in the analysis and `installed-package-import` records the excluded dependency in coverage. This does not verify package installation or runtime loadability. A missing local workspace target or a path that leaves the dependency tree remains subject to local resolution checks.

## Policy and comparison

- The target uses repository-relative paths. Project facts are computed before selecting reported locations. A caller in the target can acquire a problem when a declaration, path alias or dependency outside the target changes. A full scan describes existing evidence. Diffs compare active and excepted occurrences and can report `new`, `worsened`, `reactivated` and `resolved`.
- For explicit ranges, load automatic config and project files from their selected commits. `--config` selects a single file on disk for both sides. A package `solid.config.json` can supply relative ignore patterns, layers and departures. Keep `failOn`, `rules` and `thresholds` at the repository root. Ambiguous assignments within the same layer scope are errors.
- Glob patterns support `*`, `**`, `?` and brace alternatives. Later `!` entries can re-include selected paths. Installed dependencies, build output, several bundles and declarations are excluded by default. Local declaration files may still provide compiler context. Test, generated and minified source are excluded from production checks. Files ending in `.test-d.ts`, `.test-d.mts` or `.test-d.cts` count as tests. TypeScript declaration tests in the top-level `typings/` directory with names ending in `-tests.ts` or `-tests.tsx` count as tests. A production file such as `src/types/blood-tests.ts` remains in scope. Inspect the machine coverage and [defaults](../src/core/config.mjs) to audit a selection.
- Check `coverage.omissions` for generated headers, minified source and excluded tests. The `compositionRoots` list under each side of `coverage` identifies entrypoints and wiring files exempt from S02, S04–S06, O03, I02 and D03–D06. A nested feature file named `store`, `useStore` or `container` does not qualify by name alone. Production dependency cycles and layer boundaries still apply to entrypoints.
- For handwritten source misclassified as generated, minified or an entrypoint, put `// solid-analyze-as-source` on its own first line, after any shebang. This also makes that source eligible for preparation when in scope. It cannot include tests, ignored paths, binary content or files over 2 MiB.
- Anonymous nested callbacks use the containing owner, identifiable callee and argument position for comparisons. The displayed symbol keeps its line number for locating code and matching departures. A second anonymous callback on that line can have a `#2` suffix. Finding IDs for these callbacks change from earlier versions. Recheck stored baselines and symbol-specific departures. Repeated calls in the same position, computed receivers and moves that also edit the body can be ambiguous.
- D01 compares eager loads under the same selection policy. When a new dependency closes a cycle, an exception on an old import cannot cover that new dependency. A component has one reported location. An uncovered new load or a reactivated edge takes precedence over an exempt addition.
- A resolution means a previously active mechanical finding disappeared. The underlying design can still depend on external state. For example, injecting an environment object with a runtime default clears a direct keyed read, and importing a client can replace global fetch. D05 withholds credit for a possible move when a new computed read appears in the same file, a directly imported helper adds a matching read, or a newly imported helper already has one. It can miss a change in how an existing import is used and does not follow chains of helpers.
- D01 compares eager, directed module loads. It uses Git renames first. For a deletion and addition that Git does not pair, D01 also recognizes a unique JS, JSX, TS or TSX module at the same extensionless path, including a move between `name.js` and `name/index.js`. Competing files among those four extensions prevent this inference. Other rules still use physical paths. A different helper with a different name can create new cyclic edges even if the old helper was also cyclic. Review the reported route alongside any `replacedWitnesses`.
- The TypeScript snapshot program emits each file with possible runtime loads in memory, even in a `noEmit` project. This distinguishes erased interface re-exports and inlined const enums from retained imports. The graph describes TypeScript's JavaScript output. Separate bundler transforms and runtime evaluation are outside this check.
- The base is evaluated under its own policy and, if changed, under the head policy. `policyImpacts` separates pre-existing debt affected by policy from changed code. The comparison uses Git rename evidence. Concurrent renames and edits, ambiguous duplicates and entirely rewritten declarations can break identity matching. A deleted finding file or incomplete comparison receives no resolution credit.
- Dependency cycles use directed edges. A reported witness is one closed path through the component. Expanding a component can introduce new cyclic edges while the old loop remains. A changed edge can be the anchor of the diff finding even if the full scan selects another edge.
- Exceptions expire at the UTC instant stated by `expiresAt`. The head evaluation uses the current time. When the base contains expiries, its default evaluation time is the base commit time. Supply `evaluatedAt` and `baseEvaluatedAt` to `checkSolid` to replay a decision.

## Repeated checks

For identical inputs a comparison can reuse the base analysis within the same invocation. The report then contains `analysisReuse: "identical-base-inputs"`. The checker still validates snapshot selection, policy, source contents and coverage. Results are never cached across runs. Where Node supports its module compile cache, the CLI enables it for the checker and TypeScript. Set `NODE_DISABLE_COMPILE_CACHE=1` to disable it. The CLI does not load project source as Node modules.

## Outputs and failure handling

`schemaVersion: "1.0"` identifies the JSON report family. The mechanical CLI report carries `reportType: "mechanical"`. `findings`, `suppressed`, `resolved` and `policyImpacts` are distinct arrays. `coverage` includes omissions by side, stage and reason. On POSIX, literal backslashes in Git filenames are preserved as filename characters. A file over 2 MiB, a required unreadable file, parse failure or missing required local dependency can invalidate analysis. A mixed-language change can be complete for the supported languages while listing unsupported paths. `shouldFail` is the mechanical threshold flag. `exitCode` additionally accounts for missing coverage. Invalid options, configuration and unavailable Git comparisons can stop before a report is available.

`prepare` or `--prepare-out` writes `reportType: "preparation"`, with `prepareContext` and `reviewPolicy`. It includes source. `prepare` exits 0 on successful preparation even when `exitCode` in the bundle is 1. An incomplete required check exits 2. When `check` writes a preparation bundle alongside a mechanical report, its exit follows the mechanical decision. The [skill](../skills/solid-pr-review/SKILL.md) consumes that bundle outside the checker.

The supported package entry is `solid-principles-check`. For example, `await checkSolid({repoRoot, diffSpec: 'main...HEAD', failOn: 'error'})` returns a result without exiting the host process. Pass `includePrepareContext: true` only when the caller can handle source. The CLI excludes that context and policy from ordinary JSON. The exported adapter and rule helpers are implementation interfaces and can change with the structural data model.
