# M3b-4b · Values and immediate children

**Base.** `main` at `c8824748` (after M3b-4a merged as #67).

**Spec.** The spec text is at `~/Development/github.com/standardagents/spec/content/0.2.0`. Read it with `@standardagents/spec` 0.45.13.

**Rules this PR builds.**
- From `docs/design/subagents.md`:
  - sections 10 and 13 (rules 46 to 49 and 61 to 64);
  - section 16, items 4 and 5;
  - the remaining 10 M3b-4 statements in section 18, plus closing `34e53437` (`not-implemented`), `021cec7c` (`deferred`), and keeping the 5 bootstrap statements in M4.
- From `docs/design/thread-ownership.md`: decision 6 for an immediate child (and decision 7's at-least-once scope).
- From `docs/plans/m3b-subagents.md`: M3b-4 lanes 5 to 7 and 9, lane 10's `--cut immediate` and `--cut immediate-start`, and the `setEnv` part of the perf rule.

**Who does what.**
- **Failing tests first:** GPT-6.2 Astra.
- **Build:** Claude Opus 5.5, until they pass.
- **Reading review:** Astra, about 30 minutes, at the code-ready head.

M3b-4 already had its one pre-test pass from Astra at `d5583827` (`/tmp/m3b-4-brief-review/review.md`, findings 1, 4, 5 and 7). Rule 4 of `docs/plans/milestones.md` decides what blocks.

## Rules every agent follows

These come word for word from M3b-3's brief (`docs/plans/briefs/m3b-3.md`, "Rules every agent follows"):
- clean room, and no Grok;
- Effect v4;
- the platform folder;
- imports;
- the trust boundary;
- structure (no new or edited function over 60 lines; functions already over 60 lines grow by at most one call);
- light checks;
- no process left behind;
- commits.

Two of them matter most here:
- **Hotspots.** Add no new responsibility to `execution/thread-state.ts` or `execution/assemble.ts`. `thread-state.ts:650` delegates `setEnv` propagation in one call to `scoped-env.ts`, and `assemble.ts:147` checks transferred names in one call to `scoped-env.ts`.
- **No committed artifacts.** Perf, lanes and the review summary go in the PR description (milestones rule 8).

## Files

**Create.**
- `src/store/migrations/0015_env_transfer.ts`. Adds `transfer INTEGER NOT NULL DEFAULT 0 CHECK (transfer IN (0, 1))` to `thread_env`. No new index: `threads_by_parent` covers the `setEnv` walk.
- `src/execution/scoped-env.ts`. Holds:
  - parent transfer resolution (`lookupEnv` value + effective display type together) and `SubagentEnvRequired`;
  - non-promoted transfer redaction set for create fields;
  - per-`Registry` scoped-declaration index built outside the write lock;
  - delegated `setEnv` propagation call for `thread-state.ts`;
  - transferred-name interpolation refusal for `assemble.ts`.
- `src/execution/immediate.ts`. Holds the recursive transaction-local immediate-spawn primitive (ancestor-cycle guard, side-A then side-B order, one `spawn_group_id` per parent, `nameEnv`/`descriptionEnv` promotion, no queue entry) and the post-commit wake + `after_subagent_created` runner.

**Edit, with thin wiring.**
- Store:
  - `store/sqlite.ts` (register `0015_env_transfer`);
  - `store/model.ts` (`ThreadEnv.transfer: boolean`);
  - `store/schema.ts` (`ThreadEnvRow`, `threadEnvColumns`, `toThreadEnv`);
  - `store/ThreadStore.ts` (`createThread` transaction hook for immediate spawning; `setEnv` single-transaction descendant walk with scoped-declarer pruning, unresolved-graph check, sticky `transfer` preservation/propagation, and pre-commit origin recheck);
  - `store/SubagentStore.ts` (transaction-local child insert primitive supporting `spawn_group_id`, transferred `thread_env` rows, and an optional first-entry policy; call immediate spawn inside the fresh-child branch of `create` before its final fence; include `row.transfer` in `classifiedAt`).
- Execution:
  - `execution/env.ts` (`Secrets.transferred: Set<string>`, `learnRow` classifies `row.transfer` while keeping display `type` separate, `lookupEnv` returns `{ value, type, secret, transfer, fromInstance }`);
  - `execution/relationships.ts` (remove `deferredOption`, `hasImmediate`, `immediateRefusal`);
  - `execution/subagents.ts` (resolve `scopedEnv`, handle `SubagentEnvRequired` -> `error_code: "subagent_env_required"` / `error_data: { missing }`, include non-promoted transfer values in child-row redaction, wake all new immediate descendants after commit);
  - `execution/trigger.ts` (remove immediate refusal; run recursive immediate spawn inside `createThread`'s transaction; run root `after_thread_created`, then root `after_subagent_created` for direct immediate children, and wake all immediate descendants after commit);
  - `execution/child-start.ts` (after child's `after_thread_created`, observe `after_subagent_created` for the child's direct immediate children before `markInitialized`);
  - `execution/thread-state.ts` (one call at `:650` delegating `setEnv`);
  - `execution/assemble.ts` (one call at `:147` checking transferred names before the `validated` shortcut);
  - `execution/handoff.ts` and `execution/prepare-sides.ts` (preserve `secrets.transferred` across handoffs and nested prompts).
- Registry validation:
  - `registry/definition.ts` (add `"subagent_immediate_cycle"` to `IssueCode`);
  - `registry/check-definition.ts` (collect namespace-resolved immediate edges from both sides, including optional and hidden);
  - `registry/validate.ts` (emit `"subagent_immediate_cycle"` error for agent self-cycles and multi-node cycles).
- Probes, fixtures and conformance:
  - `scripts/store-probe.ts`: add `--cut immediate` and `--cut immediate-start` to `subagent-kill-mid-copy`, and add `set-env-bench` (or extend `copy-bench`) for `setEnv` on 10 and 100 live descendants;
  - `packages/conformance/fixtures/subagents/`: add `scopedEnv` on `work_notes` and `home_notes`, a `notes` prompt naming a transferred `text` value, a `notes` tool declaring `WORK_ID` with `scoped: true`, and `hub` with an `immediate` object-form child that has its own immediate child, each with an `after_thread_created` hook recording its thread id;
  - empty `packages/conformance/fixtures/subagents-deferred/`;
  - create `packages/conformance/fixtures/subagents-invalid/` with an immediate cycle;
  - `DIVERGENCES.md`, `requirements.extra.json`, `requirements.json`, `ledger.json`.

**Tests.**
- `test/execution/subagent-values.test.ts`
- `test/execution/immediate-spawn.test.ts`

## Decisions (two-way doors, recorded in the trail)

- **D4 · Verbatim transfer, single promotion rule** (decided before the split). A transferred `scopedEnv` row is written verbatim with its effective display type and `transfer = 1`. It is exempt from rule 17's blanket redaction, and becomes a secret of the child under rule 47. Only `nameEnv` (into `thread_name`) and `descriptionEnv` (into registry `description`) promote a value to display on that relationship. Ordinary create fields (`creation_arguments`, `title`, non-promoted `description`, non-promoted `thread_name`, `firstMessage`) also redact resolved non-promoted `scopedEnv` values so a parent `text` value does not leak via `subagents` or initial text.
- **D6 · Substring redaction floor for transferred values (option a).** Carry `transfer` through migration `0015`, `ThreadEnv`, `schema.ts`, `learnRow`, `lookupEnv` and `classifiedAt`, keeping display `type` (`envType`) separate from disclosure policy.
  - Direct `{ type: 'env', property }` prompt interpolation refuses **every** transferred variable regardless of length, including empty (`""`), whitespace-only, and short (< 8 code points) values.
  - Substring redaction across tool results, final requests, observed requests, CLI dumps, traces, logs, upward writes and wait repair keeps the 8-code-point non-whitespace floor of `docs/design/secrets.md` §1.3 (rule 21), so short values like `"us"` or `"1"` or whitespace never corrupt prose, UUIDs or JSON. Record this floor for transferred values in `DIVERGENCES.md`.
- **D7 · Scoped-declaration graph for `setEnv`.** A descendant's graph comes from its *current* `threads.agent_id` (not birth agent): both sides -> prompt -> `{ type: 'include' }` prompts, `prompt.tools` function tools and prompt tools, and `tool.uses` function tools and prompt tools, namespace-resolved with a visited set (built-in lifecycle tool names in `uses` declare no scoped variables). Handoff targets (agent tools), subagent relationships, and unlisted dynamic `invokeTool` targets are separate boundaries; a handoff takes effect once it updates `threads.agent_id`.
  - Build a per-`Registry` declaration index outside the SQLite write lock.
  - Inside one transaction, write T first (resolving T's `type` and `transfer` once), then walk live descendants (`terminated_at IS NULL`) starting at T's children (T's own `scoped: true` does not block T's descendants), pruning terminated and scoped branches.
  - A missing agent or an unresolved required edge on any reached live descendant rolls back the entire write with an explanatory error.
  - Recheck T's origin immediately before commit.
  - Preserve `transfer = 1` on conflict (`max(thread_env.transfer, excluded.transfer)`), and propagate T's resulting `transfer` mark to written descendants so `setEnv` never strips transfer protection.
- **D8 · Durable data under the trust boundary.** In-process code is trusted (`AGENTS.md`). Permitted durable storage holding raw transferred values: the child's own `thread_env` row, canonical history written by `injectMessage`, deliberate own-thread KV/file writes, and handoff arguments written by trusted code (`threads.arguments`). Outgoing model-facing sinks (prompt interpolation, tool-result persistence after hooks, final request after history hooks, observed requests, CLI dumps, traces, logger/errors, upward writes, wait repair) enforce the disclosure policy.

## Contracts (from Astra's pre-test pass and the probes)

- **R1 · Transfer lookup and display promotion.** Resolve value and effective display type together in one `lookupEnv` call (`thread_env` > `agent.env` > `toolEntry.env` > `prompt.env` > `instanceEnv`). Union `relationship.scopedEnv` and `immediate.scopedEnv` (deduplicated, declaration order). Collect all missing names before failing with `error_code: "subagent_env_required"` and `error_data: { missing }` and zero partial rows. `nameEnv` and `descriptionEnv` promote only into `thread_name` and registry `description` on that relationship (falling back to `relationship.name` and redacted `descriptionOf` when unset); if the same name is also in `scopedEnv`, it still transfers with `transfer = 1`.
- **R2 · One recursive immediate-spawn primitive.** Local to the creation transaction: inserts child thread (`arguments: '{}'`, `creation_arguments: '{}'`, `initialized_at: null`), registry row (with `spawn_group_id`), transferred `thread_env` rows, and **no queue entry**. Invoked inside `trigger.createThread`'s transaction and inside the fresh-child branch of `SubagentStore.create` before its final origin fence. Seed each child's transfers before evaluating its own `optional` flags, hints, and immediate relationships. Enumerate side A then side B in declaration order, counting hidden and handler-owned relationships. Allocate one `spawn_group_id` per parent. Guard recursion with an ancestor-agent set for callers skipping validation. Continuations, handoffs and restarts never respawn. After commit: wake every new immediate descendant ID; root runs `after_thread_created` then `after_subagent_created` for its direct immediate children outside the write lock; each child runs its own `after_thread_created` then `after_subagent_created` for its direct immediate children in `child-start.ts` before `markInitialized`.
- **R3 · Transferred interpolation check before the argument shortcut.** Check transferred names (both `secrets.transferred` and fresh `secrets.threadEnv`) before `validated && Object.hasOwn(validated, part.property)` at `assemble.ts:147`. Covers top-level prompts, includes, nested prompts, handoff preflight, and argument-name collisions. Preserve `secrets.transferred` across handoffs and nested prompt preparation. Learn marked values on fresh reads too, including a relayed `env()` into the caller's live set (rule C18).
- **R4 · Immediate-cycle validation and "once" scope.** Collect namespace-resolved immediate edges from both sides (including optional and hidden) in `check-definition.ts`, emit `subagent_immediate_cycle` error in `validate.ts` (self-cycles and multi-node cycles), and add it to `IssueCode`. Manual back-edges and shared acyclic diamond targets validate and create cleanly. Scope "once" for `after_thread_created` to normal creation and `--cut immediate-start` (post-commit, pre-claim); decision 7 permits replay if a process dies after the hook and before `markInitialized`.

## Invariants (each needs a test)

1. **`scopedEnv` transfer and `subagent_env_required`** (rules 46, 49, D4, R1). A fresh connection reads the exact transferred value, effective display type and `transfer = 1` mark for the union of applicable lists. Missing names return `subagent_env_required` with the complete `missing` list and zero partial subtree. Parent KV rows and unrelated env keys are not copied.
2. **Transferred value stays out of models** (rule 47, D4, D6, D8, R3). A tool reads the raw marked `text` value (`>= 8` non-whitespace code points), its stored result is redacted, and a subsequent dispatched provider request, observed request, CLI dump/trace, logger error, upward write and wait repair omit the sentinel. Separately, direct prompt interpolation fails before dispatch for any transferred value (including short/empty/whitespace, argument-name collision, include, nested prompt and handoff preflight). Only designated `nameEnv`/`descriptionEnv` appear in the two display fields; non-promoted transfer values are redacted from ordinary create fields.
3. **`setEnv` propagation and scoped boundary** (rule 48, D7). One committed update changes T and each eligible live descendant to T's resolved value and type. A descendant whose current `threads.agent_id` declares the name `scoped: true` (including after a handoff) and everything below it keep their own values; T's own `scoped: true` still propagates to T's children; a terminated branch keeps its prior rows; an unrelated name crosses the scoped boundary. A missing agent, unresolved required edge, or late origin expiry rolls back the entire transaction. Existing `transfer = 1` rows stay marked, and a marked source propagates `transfer = 1`.
4. **Recursive immediate spawning in one transaction** (rules 61 to 63, R2). Root creation and manual `subagent_create` spawn the complete enabled recursive immediate tree (side A then side B, hidden and handler-owned included) before the owner's `after_thread_created` runs, with correct parents, one `spawn_group_id` per parent, `nameEnv`/`descriptionEnv`, transfers seeded before child evaluation, and zero initial queue entries. `after_subagent_created` fires for each direct immediate child with a hook-scoped handle. Continuations, handoffs and restarts do not respawn. Failure or kill before commit leaves zero rows from the attempted subtree.
5. **Immediate start obligation and crash recovery** (ownership decisions 6 and 7, R2, R4). With an empty queue, every immediate child and grandchild has one durable `after_thread_created` effect, a non-null `initialized_at`, and zero turns before quiet return, both after normal creation and after a kill between commit and claim. Reopening the tree again leaves the count at one.
6. **Immediate-cycle check and controls** (rule 64, R4). The real CLI (`spindle validate --json`) exits non-zero and names the qualified members of an immediate self-cycle and multi-node cycle with `subagent_immediate_cycle`. A manual back-edge and a shared acyclic diamond target validate and create cleanly. Library `createThread`/`subagent_create` without `validate` also refuses an immediate cycle cleanly with zero rows.

## Tests you may change

- **Deferred-options test (`packages/runtime/test/execution/subagent-tools.test.ts:288`):** retire it; `scopedEnv` and `immediate` were its last two deferred options.
- **Migration upgrade test (`packages/runtime/test/store/thread-env.test.ts:97`):** expect the 5th column `["transfer", "INTEGER", 1, 0]` after `0015_env_transfer`. Keep its upgrade, `STRICT`, `WITHOUT ROWID`, `CHECK` and FK assertions intact.

## Ledger and divergences

- **Settle** the 10 remaining section 18 M3b-4 statements (`infrastructure:runtime:aa3bc01f`, `d58efebf`, `d9092106`, `d93cf063`, `eb83472c`, `f89eb38a`, `specification:subagents:149f2374`, `bf140dbe`, `specification:threads:318dc3fd`, and upgrade `specification:threads:4e919532` from `partial` to `covered`), plus any keyword-free statements found while reading. Keep `specification:threads/messages:fabe486e` `partial`.
- **Keep/close the rest of section 18:** keep the 5 bootstrap statements (`infrastructure:runtime:100eb1d6`, `875c2e22`, `c36ba9d1`, `specification:subagents:1c066041`, `c300b4f1`) `planned` for M4; mark `specification:subagents:34e53437` `not-implemented`; mark `infrastructure:runtime:021cec7c` `deferred`.
- **Record** in `DIVERGENCES.md`: note section 16 items 4 (`subagent_immediate_cycle`) and 5 (`subagent_env_required` without a bootstrap request id until M4), and D6 (8-code-point non-whitespace substring redaction floor for transferred values).

## Probes (done at `d5583827`; numbers go in the PR description)

- **`setEnv` walk.** Walking 1000 live descendants in one transaction holds the write lock for 3 to 5 ms as a single `INSERT … SELECT` and 7 to 10 ms as a loop. `threads_by_parent` covers the walk, so migration `0015` adds no index.
