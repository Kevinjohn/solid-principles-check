# What the SOLID review found in real changes

Seven upstream changes across six JavaScript and TypeScript projects were reviewed in both directions. Each comparison uses the actual parent and fix commits. The reverse diff exposes the previous implementation. It is a reconstruction of the earlier behavior, not a claim that the parent introduced the bug.

The sample deliberately includes state, lifetime and option-handling changes, a contract extension and incomplete projects. Reviewers saw supplied code and the checklist. They did not receive expected outcomes. Separate reviewers covered the two sides. A verifier challenged each submitted candidate. The same reviewer can confirm a correction on the side they assessed. The upstream commits and tests below serve as reference evidence. The review did not execute those projects.

## Results

All 14 initial preparations produced zero active mechanical findings. All 14 reached a review of 12 assessments each. Eight had complete mechanical coverage. Six preserved exit 2. Narrower targets or additional context are follow-ups on the same seven changes. They do not increase the sample size.

| Upstream change | Prior behavior and assessment | Result after the change |
|---|---|---|
| [debug](https://github.com/debug-js/debug/commit/72e7f864bd75fc8353e4dd450de96d9104ba9f35) | D06 was pending until the public extension path and factory lifetime were visible. Repeated extensions register functions that remain reachable until destroyed. Enabling logging visits every entry. | The factory now uses an instance-local override and a getter. |
| [node-gyp](https://github.com/nodejs/node-gyp/commit/2275aa95e2d7e0c4739219ddaad51e0ce0f7f75a) | The first review missed D05. An independent reread traced inherited configuration overwriting a command-line log level. A separate D06 review traced filtering through a shared logger. | The [regression test](https://github.com/nodejs/node-gyp/blob/2275aa95e2d7e0c4739219ddaad51e0ce0f7f75a/test/test-options.js#L107-L125) checks command-line precedence. The shared logger is a different question. |
| [Preact Signals](https://github.com/preactjs/signals/commit/7528bce29fe457ae5bcff740cece8b703a651681) | D06 was pending until the capture, callback and disposal paths were visible. A factory can create a subscribed effect, then throw before installing disposal. The reverse diff anchors on a comment. Executable supporting lines demonstrate an existing failure path. | The catch disposes the effects. The [test](https://github.com/preactjs/signals/blob/7528bce29fe457ae5bcff740cece8b703a651681/packages/core/test/signal.test.tsx#L2758-L2774) checks cleanup once and no later rerun. |
| [UUID](https://github.com/uuidjs/uuid/commit/9dbd1cd4177c43fcaac961a3b16fb2d044c9940a) | Unclear at repository scope. With the source target and state updates visible, D06 traced an explicit future timestamp and sequence influencing a later default call. | Explicit options bypass the shared sequence state. The repository-level comparison remains incomplete because a wrapper imports missing build output. |
| [Express](https://github.com/expressjs/express/commit/0d77305a1adf860220d61f4bfa2015dafb2a7f70) | No L03 finding. The earlier contract listed only two options. The later dotfiles behavior cannot be assumed to have been promised earlier. | No candidate on the expanded forwarding contract either. This is a useful restraint case. |
| [Vue computed getters](https://github.com/vuejs/vue/commit/33e669b22f69a1f9c9147528360fe0bba85534f0) | Missed the lost argument on the uncached path. Flow parse errors and unresolved imports limited analysis. The excerpts did not establish the other invocation path. | The [upstream test](https://github.com/vuejs/vue/blob/33e669b22f69a1f9c9147528360fe0bba85534f0/test/ssr/ssr-string.spec.js#L1079-L1097) supplies the missing behavioral expectation. Both comparisons remain incomplete. |
| [Vue effect scopes](https://github.com/vuejs/vue/commit/800207c473c7d6dfcdc883100a3d443fc5ad2e39) | The full comparison had unresolved imports. The narrower D06 review identified sibling removal during teardown, and a different retention risk after the fix. | Neither finding identifies the [upstream detached-scope regression](https://github.com/vuejs/vue/blob/800207c473c7d6dfcdc883100a3d443fc5ad2e39/test/unit/features/v3/reactivity/effectScope.spec.ts#L283-L292). The first issue stays open. Treat both as review leads, outside the count of confirmed upstream fixes. |

## Following the fixes

The installed workflow credited four specific corrections with exact changed lines and reviewer explanations.

| Assessment | Changed evidence | Why it was credited |
|---|---|---|
| D06, debug | [Getter and override](https://github.com/debug-js/debug/blob/72e7f864bd75fc8353e4dd450de96d9104ba9f35/src/common.js#L118-L132) | The first follow-up remained open. Additional evidence showed the creation and extension paths return without registration and enablement scans patterns. |
| D05, node-gyp | [Saved CLI level](https://github.com/nodejs/node-gyp/blob/2275aa95e2d7e0c4739219ddaad51e0ce0f7f75a/lib/node-gyp.js#L102) and [precedence](https://github.com/nodejs/node-gyp/blob/2275aa95e2d7e0c4739219ddaad51e0ce0f7f75a/lib/node-gyp.js#L164-L167) | The saved explicit option now wins. No credit was claimed for the separate D06 concern. |
| D06, Signals | [Disposal on failure](https://github.com/preactjs/signals/blob/7528bce29fe457ae5bcff740cece8b703a651681/packages/core/src/index.ts#L1103-L1118) | The first follow-up remained open. The second showed the path from disposal through unsubscription. |
| D06, UUID | [Separate generation paths](https://github.com/uuidjs/uuid/blob/9dbd1cd4177c43fcaac961a3b16fb2d044c9940a/src/v7.ts#L20-L36) | Only calls without options update shared state. This correction was credited within the source target. |

## Repeat a comparison

Use a private local checkout with the chosen commit and its parent. In a separate clean checker checkout install dependencies with `pnpm install --frozen-lockfile`. Set `skill` to its absolute `skills/solid-pr-review` directory. From the project, for example, run the following for debug.

```sh
fix=72e7f864bd75fc8353e4dd450de96d9104ba9f35
parent=$(git rev-parse "$fix^")
node "$skill/scripts/workflow.mjs" --diff "$fix..$parent"
```

Follow the [review instructions](../skills/solid-pr-review/SKILL.md) through verification. If the evidence is insufficient, keep the first report. Use the same comparison with an approved `--context` request bound to its snapshot. Save the verified prior `findings.json` privately, then run the forward comparison.

```sh
node "$skill/scripts/workflow.mjs" --diff "$parent..$fix" --previous "$prior"
```

The following ranges identify the additional evidence used. Line numbers are inclusive in the corresponding head snapshot. Each request stays within the normal limits. Use the same target on both sides.

| Project | Target and ranges |
|---|---|
| debug | Repository. Prior `src/common.js` 57-69, 117-150, 155-160, 177-186, 257-262 and `src/node.js` 233-239. Fixed `src/common.js` 7-32, 59-66, 108-139, 148-173, 200-216. |
| node-gyp | Repository. Both sides `lib/node-gyp.js` 96-110 and 125-164. Separate logger investigation on the prior side used 97-105, 139-165, 175-181, 199-202 and `lib/log.js` 75-101, 138-166. |
| Signals | Repository. Both sides `packages/core/src/index.ts` 897-912, 968-986, 1060-1078, 1098-1136. Follow-up prior request used 826-837, 901-921, 925-938, 948-977, 1060-1076, 1098-1122. Fixed follow-up used 826-837, 897-921, 948-976, 1060-1076, 1098-1131. |
| UUID | `--target src`. Prior `src/v7.ts` 38-48, 94-133, 134-150. Fixed 10-49, 50-89. |
| Vue effect scopes | `--target src/v3/reactivity`. Both sides `src/v3/reactivity/effectScope.ts` 38-77, 78-108. |

These cases demonstrate the advisory workflow, including mistakes and uncertainty. They cannot establish a precision or recall rate for the twelve assessments. Independent reviewers can disagree. Mandatory enforcement needs separate evidence for the mechanical checks.
