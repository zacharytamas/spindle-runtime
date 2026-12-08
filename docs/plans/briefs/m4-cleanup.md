# M4 cleanup · decide's deep results, the RunStore split, and the env sort

**Base.** `main` at `7a481fc0`, after M4-6 (#98).

**Scope.** Rule 4 of `docs/plans/milestones.md` gives each milestone one cleanup pull request when it closes. This is M4's. The operator approved the lead's triage of the follow-up list on 2026-12-08, and the lead narrowed it on reading the code:

- **Taken:** M4 items 18, 17 and 15, as C1 to C3 below.
- **Closed with no code:** M3b item 6. Since R1 of the relayed-handles work, a close's implicit entry references only the copies that `closeFiles` in `execution/crossing-files.ts` makes in the parent's tree, in the same transaction. A refused copy copies nothing, and the close's text names every attachment. So every reference the entry adds names a file that exists.
- **Left on the list:** M3b item 1. The M3b-5 recheck kept it as a note. It needs a nested tool that stalls past its deadline and a broken relationship in an unvalidated registry. It fails closed, ending the outer run with `fatal_error`, and loses, misstates and leaks nothing. Routing it to the nested prompt's tool error would leave the pending call's result unstored.
- **Everything else** stays on the list with the reason the close records.

**Who does what.**

- **Build:** Claude Opus 5.5.
  - C1 gets a failing test first.
  - C2 and C3 change no behavior, so the existing suite is their test.
- **Audit:** GPT-6.2 Astra, at the code-ready head. The audit is report-only.

Rule 4 decides what blocks.

## Rules every agent follows

- **Clean room.** Never install `@standardagents/builder`. Never open a file of any proprietary `@standardagents` package other than `@standardagents/spec`.
- **Effect v4.** Read the declarations under `node_modules/effect` before you write a call.
- **Platform and imports.** These follow `CLAUDE.md`.
- **Do not stage** `pnpm-lock.yaml`, `pnpm-workspace.yaml`, or anything under `.claude/`. They are the operator's local edits.
- **Commits.** Never use `git commit -a`. Make granular commits.
- **Running tools.** Do not run `pnpm <script>`. Run the tools directly.
- **Hotspots.** Give `thread-state.ts` and `assemble.ts` no new responsibility.

## C1 · A decision result nested too deeply fails as `DecisionFailed`

Follow-up M4-18 (#95, final check):

- **The defect.** `plainJson` in `execution/decide-receipt.ts` copies a provider's result recursively, with no depth limit. A result nested deeply enough overflows the stack. `decide` then rejects with a raw `RangeError` defect. It should reject with `DecisionFailed`.
- **The fix.** Give the copy a depth limit. A result nested past it is not plain JSON data, so it takes the existing path: `DecisionFailed` with "The decision provider returned a value that is not plain JSON data".
  - **The limit.** Choose a limit well above any real answer and well below a stack overflow on both runtimes. A decision's answers sit two or three levels deep. Name the limit in the comment beside the constant.
- **The screen.** `screen` and the schema decode then run on a copy whose depth is bounded, so they need no change of their own. Confirm this.
- **The test.** It must fail before the fix, on Node and on Bun. A provider returns a result nested past the limit. `decide` rejects with `DecisionFailed` and that message, not a defect, and the handle's next decision runs. Put it beside the other receipt tests in `test/execution/decide-result.test.ts`.

## C2 · Move the tree queries and claims out of `RunStore.ts`

Follow-up M4-17 (#93, quality review):

- **The problem.** `RunStore.ts` is 1,060 lines, and `makeRunStore` is about 580 of them.
- **The move.** Move the tree queries and the claim builders into one module under `store/`, in the style of `store/effects.ts` and `store/env-requests.ts`. The tree queries are `rootFacts`, `treeRoot`, `holdTrees`, `cascade`, and the busy and quiet snapshots. The claim builders are `claiming` and the claim members `makeRunStore` builds from it.
- **What stays.** `makeRunStore` spreads the moved members back into the service, as it already spreads `effectRows`.
- **The result.** The move is behavior-preserving. It changes no SQL, no transaction boundary, no `unyielding` wrapper, no span name, and no member of the `RunStore` service. `RunStore.ts` ends under 1,000 lines.
- **If a member resists.** A member may not move cleanly, for example because it closes over state that `makeRunStore` owns. If so, leave it in place and name it in the pull request, rather than threading new parameters through.
- **Checks.** `test/store/scheduling.test.ts` lists every store operation for its scheduler-yield check. It must still pass unchanged.

## C3 · The secret classification read does not sort

Follow-up M4-15 (#88, quality review):

- **The claim.** `envRows` in `store/sealed.ts` ends with `ORDER BY name`. Secret classification reads it through `envRowsAt` in `SubagentStore.ts`, and the follow-up says that read sorts in a temporary B-tree it never uses.
- **Check first.** Run `EXPLAIN QUERY PLAN` on both forms of the query, with a name and without.
  - **If neither plan uses a temporary B-tree,** the index already gives the order. Change no code, and say so in the pull request, so the close can mark the item false.
  - **If either plan uses one,** keep the order only where a caller needs it, which is `listEnv` and `getEnv` in `ThreadStore.ts`. Do it without a new option on `envRows` if the code allows. A caller that needs the order can sort its few rows itself.

## Checks

Run every step of `pnpm check` directly, then the Bun suite:

- **Ignored files:** `! git ls-files -ci --exclude-standard | grep .`
- **Lint:** `node_modules/.bin/biome check`
- **Type check:** `node_modules/.bin/effect-tsgo tsc --noEmit -p tsconfig.json`. A warning fails it.
- **Node suite:** `node_modules/.bin/vitest run --reporter=json --outputFile.json=node_modules/.cache/spindle/vitest.json`
- **Spec requirements:** `node scripts/spec-requirements.mjs --check`
- **Ledger:** `node packages/conformance/src/ledger.ts node_modules/.cache/spindle/vitest.json`
- **Dead code:** `DO_NOT_TRACK=1 FALLOW_TELEMETRY_DISABLED=1 FALLOW_UPDATE_CHECK=off node_modules/.bin/fallow dead-code`
- **Bun suite:** `bun --bun node_modules/vitest/vitest.mjs run`

No ledger entry changes.
