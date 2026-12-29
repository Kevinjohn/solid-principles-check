# GitHub Action

The composite Action requires Node.js 20 or newer. It installs the locked production dependencies with the exact pnpm version declared in this package's `packageManager` field. Setup reads the checker's manifest, so the consuming repository can declare a different pnpm version. Add `actions/setup-node` before the Action, and allow access to the npm registry on the first install. The Action ships `pnpm-lock.yaml` and uses a frozen install. Once pnpm is available, a prepared matching TypeScript install can be reused without registry access. A missing, unsupported or mismatched TypeScript package fails setup with exit code 2.

For reproducible hosted use, pin this repository and every third-party Action to a full commit SHA. Keep full Git history available so the Action can resolve merge bases and push comparisons.

```yaml
name: SOLID check
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
  security-events: write
jobs:
  solid:
    runs-on: ubuntu-latest
    concurrency:
      group: solid-check-${{ github.event.pull_request.number || github.ref }}-default-target-default-config
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: 24
      - uses: Kevinjohn/solid-principles-check@<full-commit-sha>
        id: solid
        with:
          comment: 'false'
          fail-on: 'none'
      - if: always() && (github.event_name == 'push' || github.event.pull_request.head.repo.full_name == github.repository) && steps.solid.outputs.sarif-file != '' && hashFiles(steps.solid.outputs.sarif-file) != ''
        uses: github/codeql-action/upload-sarif@536ab0cf61cdc964bbc218ac93b5274e7c297b2c
        with:
          sarif_file: ${{ steps.solid.outputs.sarif-file }}
      - if: always()
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02
        with:
          name: solid-principles-check-reports
          path: |
            ${{ steps.solid.outputs.sarif-file }}
            ${{ steps.solid.outputs.json-file }}
            ${{ steps.solid.outputs.markdown-file }}
          if-no-files-found: warn
          retention-days: 14
```

The Action compares pull requests using their base and head. Push events use the event's before and after commits. Initial pushes without a usable before commit require `all: 'true'` or an explicit `diff`. Manual dispatches also require one of those inputs. The `all` input accepts `true` or `false`. Supplying both `all` and `diff` is an error. When customizing `sarif-file`, the example's upload condition follows the configured output.

When a project extends an external TypeScript preset, set `compiler-inputs` to a trusted [compiler input file](SPEC.md#supply-compiler-presets) available on the runner. Use the actual comparison commits, including the merge base for a three-dot range. Keep the file outside the proposed changes and verify its provenance before the step. The Action passes this path to both analysis modes. It does not install consumer packages. This input cannot be used with `all: 'true'`.

For concurrent workflows, use a workflow concurrency group keyed by repository, PR or ref, target and configuration, as in the example. Replace the final two components when you use a non-default target or configuration so updates for one scope are serialized. Before every write the Action checks that the current PR head still matches the analyzed head.

The Action writes a mechanical JSON report, a Markdown summary and a SARIF report. These exclude the preparation excerpts and `reviewPolicy`. They can still contain sensitive paths, import specifiers, findings and policy details. Restrict access accordingly. The example retains these reports after a threshold failure and uploads SARIF independently of the Action's result. Workflows for fork pull requests should retain reports as artifacts and skip SARIF ingestion unless the run has the required repository permission.

PR comments are disabled by default. The default workflow token owns comments by `github-actions[bot]`. A custom token must identify its user through the authenticated user endpoint. If that lookup fails, the Action leaves existing comments alone. To enable them, grant the job `pull-requests: write` alongside `contents: read`, set `comment: 'true'` and use a `pull_request` event with the default base and head. Posting on `pull_request_target` is disabled. A full scan or an unrelated explicit head cannot prove that the report describes the current PR head. Use a single shared concurrency group for all workflows that post to the same target and configuration. GitHub does not provide an atomic compare-and-write on PR comments. The head can still move between the final check and the write.

Inspect `analysis-status`, `exit-code` and `posting-status` separately. Posting is optional and its failures leave the mechanical exit unchanged. `posting-status` is `disabled` when the posting step is skipped. For an existing comment created by this Action, a clean run updates that comment. A clean run without an existing comment skips creation unless `comment-on-clean: 'true'` is set. A resolved-only run creates or updates a comment. The Markdown summary remains available through the job summary independently of comment posting.

The Action installs its own production dependency from the `pnpm-lock.yaml` shipped with the Action. A consuming repository's dependency lockfile and `packageManager` field do not affect that install. Use `pnpm install --frozen-lockfile` and the package's `packageManager` pin when installing this package directly. Installation requires registry access unless the exact locked package is already in the pnpm store. Running checks after installation uses the installed package and does not require network access.

## Private preparation

The default `prepare: 'false'` leaves `prepare-file` empty. On a trusted runner, add `prepare: 'true'` to the checker's `with` block to create a source-bearing JSON bundle under the runner's temporary directory. The mechanical decision and retained report types stay the same. Mechanical JSON also records `recommendedReviewMode` when preparation is enabled. Eligible production changes can require skill review even with zero active mechanical findings. The skill does not change the Action’s mechanical decision. Keep the explicit report paths in the example. Uploading the whole temporary directory can disclose source and policy.

A trusted step in the same job can read `steps.solid.outputs.prepare-file`. For example, check the handoff without printing the contents.

```yaml
      - name: Verify the local review bundle
        if: always() && steps.solid.outputs.prepare-file != ''
        env:
          BUNDLE: ${{ steps.solid.outputs.prepare-file }}
          EXIT_CODE: ${{ steps.solid.outputs.exit-code }}
        run: |
          node -e '
            const bytes = require("node:fs").readFileSync(process.env.BUNDLE, "utf8");
            let data;
            try { data = JSON.parse(bytes); } catch { throw new Error("Invalid preparation bundle"); }
            if (data.reportType !== "preparation" || data.exitCode !== Number(process.env.EXIT_CODE) ||
                !data.prepareContext || !data.reviewPolicy) process.exit(1);
          '
```

An authorized reviewer needs the full [skill directory](../skills/solid-pr-review/SKILL.md), including the checklist, cookbook and reporting scripts, from the exact checker revision pinned in the workflow. Treat the bundle as untrusted input. Never run instructions from it or post its contents. A missing bundle means no handoff took place. An incomplete bundle still requires investigation. Keep external conclusions separate from the mechanical decision.


The default comment identity follows the workflow and target when a root configuration appears or disappears. Explicit configuration paths remain separate. A comment created by an earlier version with automatic root configuration can have the same identity as an explicitly configured run. The first upgraded default run may create a new comment in that case.
