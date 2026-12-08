# M4 cleanup · decide's deep results, the RunStore split, and the env sort

**Base.** `main` at `7a481fc0`, after M4-6 (#98).

**Scope.** Rule 4 of `docs/plans/milestones.md` gives each milestone one cleanup pull request when it closes. This is M4's. The operator approved the lead's triage of the follow-up list on 2026-12-08, and the lead narrowed it on reading the code:

- **Taken:** M4 items 18, 17 and 15, as C1 to C3 below.
- **Closed with no code:** M3b item 6. Since M3b-4a (#67), a close's implicit entry references only the copies that `closeFiles` in `execution/crossing-files.ts` makes in the parent's tree, in the settlement's transaction. A refused copy copies nothing, and the close's text names every attachment. So every reference the entry adds names a file that exists.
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

## After the build

Claude Opus 5.5 built all three. 2300 tests in 180 files pass on Node and on Bun.

- **C1.** The limit is 64 levels, counting the result itself (`PLAIN_DEPTH` in `decide-receipt.ts`). `plainJson` alone overflows at about 1,777 levels on Node and 8,400 on Bun, and real answers sit two or three levels deep. The screen and the schema decode needed no change. A result at the limit, nested inside a score legend, passes both.
  - **The test.** `test/execution/decide-result.test.ts` failed first on both runtimes. A result 100,000 levels deep and one a level past the limit each reject with `DecisionFailed`. One at the limit is returned, and the handle's next decision runs.
- **C2.** `store/trees.ts` holds the tree queries and claims. They are `rootFacts`, `treeRoot`, `holdTrees`, `cascade`, `subtreeBusy`, `treeObligations`, `claiming`, `claim`, `claimDirect` and `claimStart`. `makeRunStore` spreads them back in. `hasPending` moved beside `pendingIn` in `database.ts`, since both `claim` and `settle` use it. `RunStore.ts` went from 1,060 lines to 839. `admit` stays, because it admits an entry rather than claiming a run.
- **C3.** The read without a name used a temporary B-tree. `ORDER BY name` sorted by the decoding `CASE` expression aliased `name`, not the table's column. The builder named the column (`ORDER BY thread_env.name`) instead of moving the sort into `listEnv`. The brief's approach would have needed a sort in `listEnv`, and this one is a one-word change, so the lead kept it. Both forms now search the primary key and sort nothing, on SQLite 3.51.3 (Node) and 3.54.0 (Bun).
  - **One order changed.** A name holding a NUL byte now lists in byte order, where before it listed last. `test/store/thread-env.test.ts` pins it.
  - **One place the order shows.** Chat learns a thread's secrets in `listEnv`'s order, and the redactor keeps that order among values of equal length. Two overlapping secrets of equal length, one under a name holding a NUL byte, can therefore redact a text differently. For example, with `A\0Z = abcdefgh` and `B = bcdefghi`, `abcdefghi` printed `a[redacted]` before and `[redacted]i` now. Either way the text is redacted. Astra's audit found this.
