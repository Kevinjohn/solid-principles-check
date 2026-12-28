# GitHub Action

The composite Action requires Node.js 20 or newer. It installs the locked production dependencies with the exact pnpm version declared in this package's `packageManager` field. The Action's explicit pin takes precedence over a consumer repository's own `packageManager` field. Add `actions/setup-node` before the Action, and allow access to the npm registry on the first install. The Action ships `pnpm-lock.yaml` and uses a frozen install. A prepared matching install can be reused without registry access. A missing, unsupported or mismatched TypeScript package fails setup with exit code 2.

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
      group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}-default-target-default-config
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@<full-commit-sha>
        with:
          fetch-depth: 0
      - uses: actions/setup-node@<full-commit-sha>
        with:
          node-version: 24
      - uses: Kevinjohn/solid-principles-check@<full-commit-sha>
        id: solid
        with:
          comment: 'false'
          fail-on: error
      - if: always() && hashFiles('solid-principles-check.sarif') != ''
        uses: github/codeql-action/upload-sarif@<full-commit-sha>
        with:
          sarif_file: ${{ steps.solid.outputs.sarif-file }}
      - if: always()
        uses: actions/upload-artifact@<full-commit-sha>
        with:
          name: solid-principles-check-reports
          path: |
            ${{ steps.solid.outputs.sarif-file }}
            ${{ steps.solid.outputs.json-file }}
            ${{ steps.solid.outputs.markdown-file }}
          if-no-files-found: warn
          retention-days: 14
```

The Action compares pull requests using their base and head. Push events use the event's before and after commits. Initial pushes without a usable before commit require `all: 'true'` or an explicit `diff`. Manual dispatches also require one of those inputs. Supplying both `all` and `diff` is an error.

For concurrent workflows, use a workflow concurrency group keyed by repository, PR or ref, target and configuration, as in the example. Replace the final two components when you use a non-default target or configuration so updates for one scope are serialized. Before every write the Action checks that the current PR head still matches the analyzed head.

The Action writes a source-free mechanical JSON report, a Markdown summary, a SARIF report and a separate preparation context. The preparation context can contain source excerpts. Keep it out of ordinary artifacts unless the workflow explicitly needs it and its retention/access policy is appropriate. The example retains machine findings and the summary after a threshold failure, and uploads SARIF independently of the Action's result. It does not retain preparation context.

PR comments are disabled by default. For an existing comment created by this Action, a clean run updates that comment. A clean run without an existing comment skips creation unless `comment-on-clean: 'true'` is set. A resolved-only run creates or updates a comment. The Markdown summary remains available through the job summary independently of comment posting.

The Action installs its own production dependency from the `pnpm-lock.yaml` shipped with the Action. A consuming repository's dependency lockfile and `packageManager` field do not affect that install. Use `pnpm install --frozen-lockfile` and the package's `packageManager` pin when installing this package directly. Installation requires registry access unless the exact locked package is already in the pnpm store. Running checks after installation uses the installed package and does not require network access.
