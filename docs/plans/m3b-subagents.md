# Subagents (M3b) plan

M3b lets a declared relationship spawn a child thread. The parent gets a registry and three lifecycle tools, a child's session closes and reports to its parent, a blocking call waits for that report, files and values cross between threads, and a child's required parent hooks run on its parent. Agent authors who compose agents, and anyone who runs `spindle run`, `spindle send`, or `spindle chat` on such an agent, see the change.

The rules the program enforces are `docs/design/subagents.md` and the "Decisions for M3b" section of `docs/design/thread-ownership.md`. A child is an ordinary thread with its own flow. A session has one disposition per settlement. Runtime traffic carries a durable wake on its queue entry. Every write that crosses a thread boundary is fenced on its chain of origins.

The pull requests run in order. M3b-1 builds sessions, spawn, the registry, the durable wake, and the command that waits for its tree. M3b-2 delivers a child's session close and its secrets-safe text to the parent. M3b-3 adds blocking waits, abort, terminate, recovery, and the CLI's human answer. M3b-4 copies files and values across threads and spawns immediate children. M3b-5 composes parent hooks.

## How to read this

One box is one unit of work. Every box names the evidence that checks it. A nested box is a sub-step of the box above it. Check a box only when its evidence exists, a file, a log line, a transcript, a test run, or a SHA. The body is a how-to. The appendices explain and record.

The program runs `playbooks/autopilot-stack.md` from the poteto-mode skill, because the work is sequenced and the operator lands every pull request. Rule 3 of `docs/plans/milestones.md` keeps the stack one link deep. Each code pull request starts from `main` after the one before it lands. All five stop at stack-ready for the operator.

The plan cites rules by number, as the note numbers them at `f9e5bdc`. "Note rule N" is rule N of `docs/design/subagents.md`, which runs from 1 to 64, and "note section N" is its section N. Sessions are section 2, lifecycle tools section 4, `ThreadState` across threads section 6, blocking waits section 7, child to parent section 8, secrets section 9, values section 10, files section 11, parent hooks section 12, immediate spawning section 13, failure modes section 14, operator decisions section 15, divergences section 16, what is not in M3b section 17, and the ledger mapping section 18. "Ownership decision N" is decision N of the "Decisions for M3b" section of `docs/design/thread-ownership.md`. The note was revised twice after cross-family review and may be revised once more. When a revision renumbers or changes a rule, update the citation in this file and in the brief that quotes it, and leave the boxes as they are.

Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

## Program checklist

### Arm the program

- [ ] State the protocol and this plan to the operator, then stop. Start execution only on the operator's explicit go. The evidence is the chat message and the operator's reply.
- [ ] Read these at program start. Re-read them at every tick. The evidence is a trail row per tick.
  - [ ] `git show origin/main:docs/plans/m3b-subagents.md`, `git show origin/main:docs/design/subagents.md`, and `git show origin/main:docs/design/thread-ownership.md`, after the design pull request lands. The evidence is the trail row.
  - [ ] `~/.agents/skills/poteto-mode/playbooks/autopilot-stack.md` and `~/.agents/skills/poteto-mode/playbooks/autopilot-full.md`. The evidence is the trail row.
  - [ ] `~/.agents/skills/swarm/SKILL.md`. The evidence is the trail row.
  - [ ] `~/.claude/plugins/marketplaces/cursor-plugins/cursor-team-kit/skills/control-cli/SKILL.md`. The evidence is the trail row.
  - [ ] `~/.agents/skills/poteto-mode/playbooks/opening-a-pr.md` and `~/.agents/skills/poteto-mode/playbooks/shipping.md`. The evidence is the trail row.
  - [ ] `~/.agents/skills/benchmark-checklist/SKILL.md`, before any perf box. The evidence is the trail row.
- [ ] On the operator's go, arm the audit tick as `/loop 1h` with the tick prompt below. Never leave the cadence to memory. The evidence is the loop's first firing.
- [ ] Use this tick prompt, verbatim. "Re-read the execution playbook. Audit the operation against it and fix drift in this tick. Probe every active lane and judge progress by side effects only. Stand down a stuck lane and dispatch its replacement now. Then post a short status message to the operator in chat only when the audit found a tracked change that no earlier status message reported, such as a PR opened, a code-ready head, a round launched or closed, a verdict, a stack-ready link, a stuck agent and the action taken, a blocker added or cleared, or a decision only the operator can make. Name every such change and nothing else. Do not repeat a table, the merged list, or an unchanged blocker. If the audit found none, end the turn with no reply text." The evidence is the loop's prompt text.
- [ ] On the operator's hold or stand-down, send every owner a zero-writes order at once. The evidence is each owner's acknowledgement.

### Spawn owners

- [ ] Spawn one owner per pull request with the full lifecycle the execution playbook names. Claude Opus 5.5 builds. GPT-6.2 Astra commits the failing tests first, from the spec text, and does the one full review at the code-ready head. Each pull request body names both, and says so when a review could not run on GPT-6.2 Astra. The evidence is the pull request body.
- [ ] Commit each owner's brief as `docs/plans/briefs/m3b-<n>.md` before its build starts. The brief names the modules the pull request may touch, the shared state it may change, and a cap of 60 lines per function. It carries the clean-room rule, the Effect v4 rule, the platform-folder rule, the light-check rule, and the rule that no process is left behind. It quotes the note rules its pull request builds, by section and rule number, and the rows of note section 14 that its tests cover. The evidence is the brief's commit.
- [ ] Follow this dependency graph. Each pull request branches from `main` after its parent lands. The evidence is each branch's merge base.
  - [ ] M3b-1 is first, after the design pull request lands. The evidence is its merge base.
  - [ ] M3b-2 after M3b-1. It needs the session disposition of note rule 1 and the durable wake of ownership decision 6. The evidence is its merge base.
  - [ ] M3b-3 after M3b-2. A blocking create in `implicit` mode also leaves the queued message that M3b-2 writes (note rule 38), and a wait is answered in the closing transaction that M3b-2 extends. The evidence is its merge base.
  - [ ] M3b-4 after M3b-3. Note rule 33 copies result attachments into the wait rows that M3b-3 adds. The evidence is its merge base.
  - [ ] M3b-5 after M3b-4. It needs only M3b-1's relationship evaluation, but it edits `hooks.ts` and the ledger beside the others. The evidence is its merge base.
- [ ] Hold the file boundaries. Each pull request touches only the paths its **Files.** block lists, plus tests. The evidence is `git diff --stat` against the merge base.
- [ ] Hold the review gate. M3b-1 changes when `spindle run`, `spindle send`, and `spindle chat` return, and M3b-3 makes them ask for a human's answer. Both wait for the operator's review of their transcripts, a screenshot, and a video. The other three change no interaction. The operator lands every one. The evidence is the operator's reply in chat.

### PR mechanics, for every PR

- [ ] Resolve the forge once. Default to `gh`. If `command -v origin` succeeds and Origin can resolve the repository, use `origin pr` for every PR operation. Record any fallback to `gh`. Never require `gt`. The evidence is a trail row.
- [ ] Open the PR ready, never draft, per **Opening a PR**, with `gh pr create --base main`. The evidence is the PR URL.
- [ ] Iterate on one test file. Run the full `pnpm check` and `bun --bun run check` once before the PR-facing push, plus `pnpm fallow`. Push with hooks on. The evidence is the local run counts.
- [ ] A curated statement added to `requirements.extra.json` refreshes `requirements.json` with `node scripts/spec-requirements.mjs --refresh` in the same commit. The ledger changes only for the statements the pull request names. One test backs at most 8 statement ids. The evidence is `ledger ok`.
- [ ] Run `/deslop` before each commit and `/no-comments` before review. The evidence is the trail row.
- [ ] Triage every bot comment per `references/bugbot-triage.md` from the poteto-mode skill. The evidence is every thread answered.
- [ ] Rebase onto current `main` before the code-ready report. Keep that merge base in fix rounds. Rebase again only at merge prep, on a `git merge-tree` conflict with `main`, or on a CI failure that comes from a change on `main`. The evidence is the merge base in the code-ready report.

### Verdict and merge, for every PR

- [ ] One full review runs once, at the code-ready head, per `~/.agents/skills/swarm/SKILL.md`, led by GPT-6.2 Astra. One gates lane. The ten live lanes from the PR's **Verify, live** block. The perf lane from its **Verify, perf** block. Two or more audit lanes, each with its own focus, that read the diff and the receipts and distrust the PR body. The root audits the receipts in the stack-ready report before the verdict. The evidence is the review file under `docs/plans/trail/reviews/`.
- [ ] Rule 4 of `docs/plans/milestones.md` decides what blocks. A blocking finding gets a fix round, and the recheck after it confirms only the fixed findings and reruns the gates. Every other finding is a note that the lead lists in chat. After two fix rounds the PR goes to the operator. Rule 6 gates performance on one guard only, that a step's cost must not grow with thread length, so the perf lane passes when its receipts exist, every number is reported, and that guard holds. A new head gets a fresh recheck, except for results that stay valid under the patch-id rule in `playbooks/shipping.md`. The evidence is the recheck file.
- [ ] The owner reports stack-ready at the verified head. The operator squash-merges it with the head SHA pinned. A head whose patch id changed after the verdict goes back to a verifier first. The evidence is the merge SHA.

### Boot recipe, for every live lane

Each live lane runs in its own `/tmp` worktree at the PR head and drives the CLI through `control-cli` from `cursor-team-kit`. Every lane runs on Node and on Bun, and passes only when both runtimes pass. Every lane bounds each command with a timeout, because a parent and a child that keep messaging each other run until Ctrl-C (note section 14, last row).

- [ ] `git fetch origin <head-branch> && git worktree add /tmp/swarm-<pr-id>/worker-<n>/repo <head SHA>`. The evidence is `git -C <worktree> rev-parse HEAD`.
- [ ] `pnpm install --frozen-lockfile && pnpm build` in that worktree. Lanes that compare with trunk add a second worktree at `origin/main` and build it the same way. The evidence is the build log.
- [ ] Deliver input only through `node packages/runtime/dist/cli/main.js` and `bun packages/runtime/dist/cli/main.js` with `--script` and `--db`, and through `packages/runtime/scripts/store-probe.ts`, `step-probe.ts`, `queue-probe.ts`, `hook-probe.ts`, and `recording-endpoint.ts`. Run every probe as `node --conditions=spindle-source` or `bun --conditions=spindle-source`, because a source file resolves `#platform` and `#runtime` to `dist` without it. The evidence is the transcript.
- [ ] Read state only through `sqlite3 -readonly` on the lane's `--db` file, `--dump-requests` output, and the recording endpoint's log. A lane that checks for a secret queries every column of the rows it names and never greps the database file, because SQLite can hold a committed value in the WAL or split it across pages. The evidence is the transcript.
- [ ] Save every terminal transcript to `/tmp/swarm-<pr-id>/worker-<n>/<slug>-<runtime>.txt` and return the paths with the report. Remove the worktrees and kill every process the lane started, children of a second terminal included, before it reports. The evidence is the report's path list and an empty `pgrep -f swarm-<pr-id>`.

## Spawn children, keep their registry, and wait for the tree (M3b-1)

**Depends on.** The design pull request.

**Files.**

- [ ] Create `packages/runtime/src/store/migrations/0013_subagents.ts`, `packages/runtime/src/store/SubagentStore.ts`, and `packages/runtime/src/execution/subagents.ts`. The evidence is the commit that adds each.
- [ ] Edit `packages/runtime/src/store/sqlite.ts`, `packages/runtime/src/store/database.ts`, `packages/runtime/src/store/model.ts`, `packages/runtime/src/store/schema.ts`, `packages/runtime/src/store/MessageStore.ts`, `packages/runtime/src/store/ThreadStore.ts`, and `packages/runtime/src/store/RunStore.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/src/execution/turn.ts`, `packages/runtime/src/execution/tools.ts`, `packages/runtime/src/execution/thread-state.ts`, `packages/runtime/src/execution/ThreadSupervisor.ts`, `packages/runtime/src/execution/drain.ts`, `packages/runtime/src/execution/direct.ts`, `packages/runtime/src/execution/handoff.ts`, `packages/runtime/src/execution/assemble.ts`, `packages/runtime/src/execution/hooks.ts`, `packages/runtime/src/execution/env.ts`, and `packages/runtime/src/execution/trigger.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/src/cli/run.ts`, `packages/runtime/src/cli/send.ts`, `packages/runtime/src/cli/chat.ts`, and `packages/runtime/src/cli/shared.ts` for ownership decision 5 without its human-answer part. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/src/registry/check-definition.ts` and `packages/runtime/src/registry/definition.ts` for the reserved-name code. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/scripts/queue-probe.ts` to add `subagents --thread <id>`, which prints the registry from a handle at rest, and `--script <file>` on its commands, which today run the configured provider. Edit `packages/runtime/scripts/store-probe.ts` to add `subagent-kill-mid-create --rounds <n> --cut <before-commit | after-commit | after-claim>` and its helper `create-hold`. Edit `packages/runtime/scripts/step-probe.ts` to add `--children <n>`, which seeds n registry rows and child threads before the timer, and `quiet-race --rounds <n>`, which loops a child's wake entry against the quiet check. The evidence is each command's usage text.
- [ ] Create `packages/conformance/fixtures/subagents/` with a `README.md` that maps each script to its lane. The parent agent `lead` declares on its prompt side A `researcher` (plain), `work_notes` and `home_notes` (two aliases of `notes`, `work_notes` with `maxInstances: 1`), `asker` (a child whose side A hands off to a human side B by `stop_on_response`), `auditor` (`parentCommunication: 'explicit'`), `watcher` (`hidden: true`), and `helper` (`optional: 'HELPER_ON'`). The agent `relay` declares `researcher` on a handler-backed side B. `researcher` has a side A `requiredSchema` with a required `topic`, `initUserMessageProperty: 'topic'`, `initAgentNameProperty: 'label'`, a side B prompt with no `requiredSchema` that interpolates `topic`, and a handoff tool that adds a `phase` key. Tools call `getChildThread`, `getParentThread`, `children`, and the relayed handle's methods from their arguments. The evidence is `spindle validate --dir packages/conformance/fixtures/subagents` with no issue.
- [ ] Create `packages/conformance/fixtures/subagents-deferred/` with one relationship each for `blocking`, `scopedEnv`, `initAttachmentsProperty`, and `immediate`. The evidence is the README's M3b-1 table.
- [ ] Edit `packages/runtime/src/providers/script.ts` only when the scripting choice in **Build.** keys responses by agent. The evidence is the trail row and its commit.
- [ ] Create `packages/conformance/fixtures/subagents-invalid/` with a relationship named `subagents` and one aliased `subagent_create`. The evidence is `spindle validate` printing `subagent_relationship_reserved_name` twice.
- [ ] Edit `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, and `packages/conformance/ledger.json`. The evidence is `pnpm check` reporting `ledger ok`.

**Build.**

- [ ] Run Appendix A items 1 and 2's probes before the build and record their numbers in the trail. The evidence is a trail row with the medians and the race count.
- [ ] Run `~/.agents/skills/how/SKILL.md` over the claim, the drain, settlement, and the CLI's return, and run `~/.agents/skills/interrogate/SKILL.md` over note section 2 and ownership decisions 5 to 7, before the tests. Record each answer in the trail. The evidence is the trail rows.
- [ ] Settle with the lead how a lane scripts a parent and its children, before any fixture script is written. `--script` answers every model call of a process from one ordered list, so concurrent parent and child runs race for its responses. The choices are a list written for one forced interleaving, or responses keyed by agent in `providers/script.ts`. The evidence is a trail row with the choice and its reason.
- [ ] GPT-6.2 Astra commits failing tests first, from the spec text, for note rules 1 to 4, 6 to 15, and 17 to 30, ownership decisions 1, 5 without its human-answer part, 6, and 7, and the rows of note section 14 that name the enum, a missing name or argument, sibling creates, an origin that ends before commit, a process that dies after commit or after a claim, and a hook that expires under a relayed tool. The evidence is a commit whose test run fails on Node and on Bun before the build.
- [ ] Add migration `0013_subagents` with the `subagents` table keyed by `reference`, without `parent_id`, `created_at`, or `initial_arguments`, an index on `threads.parent_id`, the `threads` columns `creation_arguments`, `session_id`, `session_due`, `initialized_at`, and `start_failed_at`, the integer `queue.wake` column, and the nullable `messages.subagent_id` column, as note section 1 defines them. Register it in `store/sqlite.ts`. The evidence is its commit and `sqlite3 -readonly <db> .schema`.
- [ ] Write the one disposition function of note rule 1 in `RunStore.ts`. The `session_turns` reset reads it. Open a session in the delivering transaction (note rule 2), write `session_due` on a pause (note rule 3), and clear `session_id` and `session_due` on a close (note rule 4). A run that takes no entry and no turn never pauses the session and closes it only through a session-terminal action. The close's waits and delivery arrive in M3b-3 and M3b-2. The evidence is its commit.
- [ ] Write `SubagentStore` with the registry insert, the read-time derivations and the status order of note section 1, the cap count and insert in one transaction fenced on the parent's origin (note rule 15), and the reads by parent and by reference. The evidence is its commit.
- [ ] Project the eight `subagent_*` message fields from the registry row that `messages.subagent_id` names. Accept a `before_create_message` hook's `subagent_id` only when it is null or a child of this thread, fail the hook otherwise, and ignore its values for the eight projections (note rule 24). The evidence is its commit.
- [ ] Add the runtime lifecycle tool to `Callable` in `turn.ts`, computed per request from the parent's current flags and not stored in the prompt's prepared tool map (note rule 9). Offer `subagents`, `subagent_create`, and `subagent_message` after the prompt's own tools when the side has a model-visible relationship. Reach them from `invokeTool` and `queueTool` on a side that declares a relationship. Filter every result and every `enum` by the caller's view (note rules 10 to 14). The evidence is its commit.
- [ ] Write the create transaction of note rule 17, with the child's first queue entry carrying `wake`, the `after_subagent_created` call of note rule 19, and the result of note rule 20. Validate `arguments` against the child's side A `requiredSchema` with the `subagent_arguments_required` error and its `error_data` paths (note rule 13), and refuse past the cap with `subagent_max_instances` (note rule 15). The evidence is its commit.
- [ ] Refuse, per note rule 20, a create through a relationship that declares `blocking` or `scopedEnv`, a create whose relationship names `initAttachmentsProperty`, a `subagent_message` with a non-empty `attachments`, and the creation of a thread whose agent has an enabled `immediate` relationship. Each error names M3b-3 or M3b-4, the pull request that builds it. The evidence is its commit.
- [ ] Build the durable wake of ownership decision 6. A settlement that leaves an entry with `wake` pending claims the thread again after commit. The admitting process claims the target after commit. A supervisor that opens any thread of a tree claims, at its first control poll, every thread of that tree with a pending `wake` entry and no live holder. The evidence is its commit.
- [ ] Build initialization before the first entry, per ownership decision 7. A child's first run calls `after_thread_created`, writes `initialized_at` in a fenced transaction, and only then takes an entry. The evidence is its commit.
- [ ] Replace the `children`, `getChildThread`, and `getParentThread` stubs in `thread-state.ts` with note rules 25 to 28. A relayed handle carries its chain of origins, and every write by it or by work it runs in its own call commits only while each origin is valid. An admission ends the chain (note rule 27). The member inventory in `test/execution/thread-state.test.ts` stays as it is. The evidence is its commit.
- [ ] Give a child its two argument objects, per note rules 29 and 30. `ThreadState.arguments` reads `creation_arguments`. A side prompt's `requiredSchema` validates `threads.arguments` alone, and a nested prompt tool validates its own inputs. A handoff inside a child replaces `threads.arguments` with its own arguments. Both sides of a child render with the keys of `creation_arguments`, then the validated keys of `threads.arguments` that it lacks, so creation keys win. The evidence is its commit.
- [ ] Make `spindle run`, `spindle send`, and `spindle chat` return only when the supervisor is quiet, meaning no live execution in this process and no pending `wake` entry in the addressed thread's tree, per ownership decision 5. Apply Ctrl-C to every live execution in its three steps. The human-answer part lands in M3b-3. The evidence is its commit.
- [ ] Add the `subagent_relationship_reserved_name` definition check of note rule 6. The evidence is its commit.
- [ ] Record note section 16 items 1, 7, 8, and 10 in `DIVERGENCES.md`. Settle the 31 statements that note section 18 lists for M3b-1. Read the Subagents page and Runtime sections 7, 8, and 10 for statements without a keyword that M3b-1 covers, and add them to `requirements.extra.json`. The evidence is the ledger commit and `ledger ok`.
- [ ] GPT-6.2 Astra's 30-minute reading review checks that every registry query reads `threads.parent_id`, that the cap cannot be passed by two sibling calls, that no path but the disposition function decides a close, that no relayed write commits after an origin in its chain ends, that a hidden relationship never reaches a model's tool list or result, and that the quiet check cannot return while a `wake` entry in the tree is pending. The evidence is the review file under `docs/plans/trail/reviews/`.

**You see.**

- [ ] `spindle run lead -m go --db <file>` with a script whose `lead` step calls `subagent_create` with `{ "agent": "researcher", "name": "r1", "arguments": { "topic": "tides" } }` stores a tool result `{ "reference": "<uuid>", "relationship": "researcher", "status": "running" }`, prints the child's first reply, and returns only after the child rests. `sqlite3` shows a `threads` row whose `parent_id` is the lead thread, whose `thread_name` is `r1`, and whose `initialized_at` is set. On `main` the same call stores an error tool result, creates no thread, and the command returns when the lead settles. The evidence is lane 1's transcripts.

**Verify, unit.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] `packages/runtime/test/store/subagents.test.ts` gains the registry contract, each step of the status order of note section 1, `awaiting_human` after a `stop_on_response` handoff to a human side, and the cap transaction. Run `pnpm vitest run packages/runtime/test/store/subagents.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/execution/sessions.test.ts` gains note rules 1 to 4, including a direct tool and a hook at rest on a parked child that end with `fatal_error` or `execution_lost` and leave `session_id` and `session_due` unchanged. Run `pnpm vitest run packages/runtime/test/execution/sessions.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/execution/subagent-tools.test.ts` gains note rules 6 to 15 and 17 to 24 from a model call and from code, a hidden child absent from a model's `subagents` result and present in code's, a throwing `after_subagent_created`, and each refusal of note rule 20. Run `pnpm vitest run packages/runtime/test/execution/subagent-tools.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/execution/thread-state-tree.test.ts` gains note rules 25 to 30, including a relayed tool refused after its parent hook expires and a relayed `queueMessage` that a later flow takes. Run `pnpm vitest run packages/runtime/test/execution/thread-state-tree.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/execution/wake.test.ts` gains ownership decisions 6 and 7, including a second process that SIGKILLs after a claim and before the first take, and a later process that starts the child from its `wake` entry and runs `after_thread_created` before the take. Run `pnpm vitest run packages/runtime/test/execution/wake.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/cli/run-tree.test.ts` gains ownership decision 5 without its human-answer part, under `:memory:` and `--db` and Ctrl-C applied to every live execution in its three steps. Run `pnpm vitest run packages/runtime/test/cli/run-tree.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/registry/validate.test.ts` gains the reserved names. Run `pnpm vitest run packages/runtime/test/registry/validate.test.ts`. The evidence is the run.
- [ ] The full gate passes. Run `pnpm check`, `bun --bun run check`, and `pnpm fallow`. The evidence is CI at the head and the local run counts.

**Verify, live.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked. Ten lanes on `proxied/gpt-6.2-astra:xhigh` at the PR head, per the boot recipe.

- [ ] Lane 1. Regression lane against trunk. Run the **You see** scenario at trunk and at head. Save `regression-trunk-head.txt`. Pass when trunk stores an error result, creates no `threads` row, and returns when the lead settles, and head stores the result of the **You see** box, one registry row, a child that took its first entry after `initialized_at` was set, and returns only after the child rests with no thread reading `execution_lost`.
- [ ] Lane 2. Create, message, and list. One script creates `researcher`, calls `subagent_message` on the returned reference, then calls `subagents`, with an `after_subagent_created` hook that writes the child's reference to the lead's key-value store. Save `create-message-list.txt`. Pass when the child holds a `user` message with the parent's content and `metadata.forwarded_from` set to the lead's id, the `subagents` result lists one entry with the reference, relationship, `agent`, `name` `r1`, a derived `status`, `statusText` `null`, `initialArguments`, and `createdAt`, and the lead's key-value store holds the reference.
- [ ] Lane 3. Create refusals. One step issues two `subagent_create` calls for `work_notes`, then scripts call `subagent_create` with an `agent` outside the enum, an empty `name`, and arguments without `topic`. Then `queue-probe terminate` ends the first child and another create runs. Save `create-refusals.txt`. Pass when exactly one sibling creates a child, the other's `error_code` is `subagent_max_instances` and its text names the cap of 1 and the existing reference and suggests `subagent_message`, the third refusal's `error_code` is `subagent_arguments_required` with `topic` in `error_data.missing`, no refused call adds a `threads` or `subagents` row, and the create after the terminate succeeds.
- [ ] Lane 4. The command waits for its tree. Run a lead that creates `researcher` with a slow script and ends its turn, under `:memory:` and under `--db`, at trunk and at head. Repeat in `spindle chat lead`. Then repeat under `--db` and send one SIGINT through `control-cli` while the child runs. Save `wait-tree.txt`. Pass when head prints the child's reply before it returns and trunk returns at once, chat shows the child's run before its next prompt, and the SIGINT asks every live execution to stop after its current operation, each settling and no thread left `running`.
- [ ] Lane 5. Two argument objects. Create `researcher` with `topic` `tides` and `label` `Tidal` in one process, then `spindle send --db <file> <child> -m more --dump-requests` in a second, then let the child call its handoff tool. Save `arguments.txt`. Pass when the child's first queued message is `tides`, its `thread_name` is `Tidal`, side B's request interpolates `tides` without a schema of its own, `creation_arguments` is unchanged after the handoff, `threads.arguments` holds only the handoff's `phase`, a later request still interpolates `tides`, and a tool reading `state.arguments` after the handoff prints the creation arguments.
- [ ] Lane 6. Hidden and optional. Dump the first request of `lead` with `HELPER_ON` unset, then with `HELPER_ON=yes`. A script calls `subagent_create` for `watcher`, `queue-probe invoke-tool --tool subagent_create` creates `watcher` from code, then a script calls `subagents` and `queue-probe invoke-tool --tool subagents` lists from code. Save `hidden-optional.txt`. Pass when the enum lacks `watcher` both times and lacks `helper` only without the flag, the model call for `watcher` is refused and creates nothing, the code call creates a child, the model's `subagents` result omits the `watcher` child, and code's result lists it.
- [ ] Lane 7. Relayed handles and their chain. Fixture tools call `getChildThread` on the child and on an unrelated thread and `getParentThread` from the child and from the root, write through each handle, and try `stopSession` through a relayed handle. A lead hook then starts a child direct tool through `invokeTool` that writes after a delay longer than the hook's life, and queues a message on the child through the same handle. Save `relayed-handles.txt`. Pass when the unrelated reference and the root's parent return `null`, the child's handle has `execution` `null`, a queued message lands on the target thread, `stopSession` is refused, the delayed write is refused with no row written, and the queued message is taken by the child's later run.
- [ ] Lane 8. Sessions and status. Create `asker` and let its side A hand off to its human side B by `stop_on_response`. Read `subagents` from code. Then run `queue-probe invoke-tool --thread <child>` with a direct tool that throws a fatal error, and read again. Then answer with `spindle send --db <file> <child> -m yes` until the child stops its session. Save `sessions.txt`. Pass when the first read shows `awaiting_human` with `session_id` set and `session_due` `b`, the second read shows the same `session_id`, `session_due`, and `awaiting_human` after the fatal direct tool, and after the stop `session_id` and `session_due` are null and the status reads `idle`.
- [ ] Lane 9. SIGKILL around a create. `store-probe subagent-kill-mid-create --rounds 21` cycles the cuts `before-commit`, `after-commit`, and `after-claim`. After each round, `spindle send --db <file> <lead> -m tick` opens the tree in a new process. Save `kill-mid-create.txt`. Pass when a `before-commit` round leaves no child and no registry row, every other round leaves both, the new process takes the child's first entry exactly once, `initialized_at` is set before that take, no pending `wake` entry remains when it returns, and `PRAGMA integrity_check` returns `ok`.
- [ ] Lane 10. Reserved names and deferred options. Run `spindle validate --dir packages/conformance/fixtures/subagents-invalid --json` at trunk and at head. Then call `subagent_create` on each relationship of `subagents-deferred`, `subagent_message` with one attachment, and `spindle run` on its agent with an `immediate` relationship. Save `reserved-deferred.txt`. Pass when head reports `subagent_relationship_reserved_name` for `subagents` and `subagent_create` and exits non-zero, each deferred call fails with an error naming M3b-3 or M3b-4, and no refused call adds a `threads`, `subagents`, or `queue` row.

**Verify, perf.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] Metric. Median time of one parent step with no lifecycle call at seed 0 and seed 5000, at trunk and head. At head only, the median time of one parent step with no lifecycle call and of one step that calls `subagents`, at 0, 100, and 1000 children, and the median time from the last child's rest to the command's return. The evidence is `docs/plans/media/m3b-1/perf.txt`.
- [ ] Probe. `step-probe run --steps 1 --seed 0` and `--seed 5000` five times each, interleaved between trunk and head, on Node and on Bun. Then `step-probe run --steps 1 --children <n>` at head for each n. The evidence is `docs/plans/media/m3b-1/perf.txt`.
- [ ] Baseline. Record trunk's single-step medians at seed 0 and at seed 5000 first, on each runtime. The evidence is the first block of `perf.txt`.
- [ ] Rule. Gated on the guard rule 6 keeps. Head's seed 5000 median divided by its seed 0 median may not exceed trunk's ratio by more than the spread of trunk's five rounds. The children medians and the return latency are reported, not gated. A step with no lifecycle call should stay flat from 0 to 1000 children, and a `subagents` call grows with its own output, so the report states both slopes. The evidence is the verdict line in `perf.txt`.

**Review gate.** The operator reviews before merge. `spindle run`, `spindle send`, and `spindle chat` now give the prompt back when the tree is quiet instead of when the addressed thread settles, and the playbook gates a pull request that changes what a user sees a command do.

- [ ] Copy the lane 1 and lane 4 transcripts into `docs/plans/media/m3b-1/review-*.txt`, and save a terminal screenshot of lane 4's head run as `docs/plans/media/m3b-1/review-wait.png`. The evidence is the files.
- [ ] Record a 30 to 60 second video of lane 4 at trunk and at head in a lane terminal. Save it as `docs/plans/media/m3b-1/review.mp4`. The evidence is the file.
- [ ] Post the transcripts, the screenshot, and the video in chat. Stop at stack-ready and wait for the operator. The evidence is the chat message.

**Merge.**

- [ ] Root's clean verdict at the exact head SHA. The evidence is the review file.
- [ ] Bot triage done. The evidence is every thread answered and resolved.
- [ ] Rebased onto current `main` after the verdict, patch id unchanged. The evidence is `git patch-id` before and after.
- [ ] The owner reports stack-ready. The operator squash-merges with the head SHA pinned. The evidence is the merge SHA.

## Deliver a child's session close to its parent (M3b-2)

**Depends on.** M3b-1.

**Files.**

- [ ] Edit `packages/runtime/src/execution/subagents.ts`, `packages/runtime/src/execution/thread-state.ts`, `packages/runtime/src/execution/Execution.ts`, `packages/runtime/src/execution/ThreadSupervisor.ts`, `packages/runtime/src/execution/response.ts`, `packages/runtime/src/execution/prompt-tool.ts`, and `packages/runtime/src/execution/redact.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/src/store/RunStore.ts`, `packages/runtime/src/store/SubagentStore.ts`, and `packages/runtime/src/store/MessageStore.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/scripts/store-probe.ts` to add `subagent-kill-mid-close --rounds <n>` and its helper `close-hold`. The evidence is its usage text.
- [ ] Edit `packages/conformance/fixtures/subagents/` to add a child that ends its session through a `stopTool`, one that fails it, one that ends at `max_session_turns`, one that throws a step error, one that calls `notifyParent`, `setStatus`, and `stopSession` with each option, one with a `sessionStatus` binding, one whose result, error, notification, and label hold a secret only the child knows, and a side B relationship on `relay`. The evidence is the README's M3b-2 table.
- [ ] Edit `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, and `packages/conformance/ledger.json`. The evidence is `ledger ok`.

**Build.**

- [ ] GPT-6.2 Astra commits failing tests first for note rules 5, 21 to 23 as they apply to delivery, 38 to 45, the lost-child part of ownership decision 4, and the note section 14 rows on a lost child, a terminated parent, and a child's secret crossing upward. The tests read what the parent's queue and messages hold after the child settles. The evidence is a commit whose test run fails before the build.
- [ ] Compute a close's outcome and result per note rule 5, from the disposition function of note rule 1. The evidence is its commit.
- [ ] Write rule 38's table in the settlement transaction of the closing child, per note rule 39. A cell that queues writes one parent entry with `wake` set, in the perspective of note rule 22, with `subagent_id` and `metadata.subagent_id` per note rule 23. A cell that queues nothing writes no entry. A terminated parent drops the entry and the close commits. Until M3b-4, a result with attachments degrades as note rule 39 says, with a note naming each attachment. The evidence is its commit.
- [ ] Make recovery of a lost child settle it `failed` with `execution_lost` and write its delivery in the same transaction, per ownership decision 4. The evidence is its commit.
- [ ] Replace the `notifyParent` and `setStatus` stubs with note rules 40 and 41, write a `sessionStatus` binding's argument the same way, and make `stopSession` write `status_text`, the notification, and the close in one settlement transaction, per note rule 42. The evidence is its commit.
- [ ] Redact every text that leaves a child with the child's secrets before it is admitted to the parent, per note rules 43 to 45, then let the parent's own redaction apply. The evidence is its commit.
- [ ] Record note section 16 item 9. Settle the 17 statements that note section 18 lists for M3b-2, and add the keyword-free statements found while reading. The evidence is the ledger commit and `ledger ok`.
- [ ] GPT-6.2 Astra's 30-minute reading review checks that no settlement path delivers without the disposition function, that a crash cannot deliver twice or lose a delivery, that an `explicit` close writes no entry, and that no secret only the child knows reaches the parent's rows. The evidence is the review file.

**You see.**

- [ ] `spindle run lead -m go --db <file>` with a script where a `researcher` child calls its stop tool with `done` prints the lead's next turn before it returns. The lead thread holds a silent message whose content is `Subagent (reference: <uuid>) has returned the following result:`, a blank line, and `done`, with `subagent_id` and `metadata.subagent_id` set. On `main` the lead thread gains nothing. The evidence is lane 1's transcripts.

**Verify, unit.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] `packages/runtime/test/execution/subagent-delivery.test.ts` gains note rules 5, 38, and 39 for every row of the table in both modes, each pausing settlement writing nothing, an `explicit` close leaving no `wake` entry and no parent run, a terminated parent, and a lost child's recovery. Run `pnpm vitest run packages/runtime/test/execution/subagent-delivery.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/execution/subagent-escalation.test.ts` gains note rules 40 to 42 on a child and on a root. Run `pnpm vitest run packages/runtime/test/execution/subagent-escalation.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/execution/subagent-secrets.test.ts` gains note rules 43 to 45 with a secret only the child knows in a result, an error text, a notification, and `status_text`. Run `pnpm vitest run packages/runtime/test/execution/subagent-secrets.test.ts`. The evidence is the run on Node and on Bun.
- [ ] The full gate passes. Run `pnpm check`, `bun --bun run check`, and `pnpm fallow`. The evidence is CI at the head and the local run counts.

**Verify, live.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked. Ten lanes on `proxied/gpt-6.2-astra:xhigh` at the PR head, per the boot recipe.

- [ ] Lane 1. Regression lane against trunk. Run the **You see** scenario at trunk and at head. Save `regression-trunk-head.txt`. Pass when trunk's lead thread gains no message after the child closes, and head's gains the result entry and one more lead turn before the command returns.
- [ ] Lane 2. Perspective. Run the close once through `lead`, whose relationship is on side A, and once through `relay`, whose relationship is on side B. Save `perspective.txt`. Pass when the first entry has role `user` and the second role `assistant`.
- [ ] Lane 3. An `explicit` child wakes nothing. Create `auditor`, let the lead end its turn, and let `auditor` close its session. Save `explicit.txt`. Pass when the child settles with its closing reason, `sqlite3` shows no `queue` row and no new message on the lead thread, the lead's `runs` gain no row after its own settlement, and the command returns once the child rests.
- [ ] Lane 4. Each close row. One child fails its session through its stop tool, one throws a step error, one ends at `max_session_turns`, and one stops at `awaiting_human`. Save `close-rows.txt`. Pass when the first two lead entries start `Subagent (reference: <uuid>) failed:` and carry the failure text, the third carries the text of the child's last side A message as a result, and the parked child writes nothing.
- [ ] Lane 5. `notifyParent`. A child calls `notifyParent('halfway')`, then `notifyParent('')`. A root thread calls `notifyParent('x')`. Save `notify-parent.txt`. Pass when the lead holds one silent `halfway` message with `metadata.subagent_id`, its queue entry had `wake` set, the empty call is rejected, the root queues nothing, and the child's `session_id` is unchanged.
- [ ] Lane 6. `setStatus` and `sessionStatus`. A child calls `setStatus('indexing')`, then a `sessionStatus` tool with `half done`, then the lead calls `subagents`. Save `set-status.txt`. Pass when `status_text` reads `half done`, `statusText` in the tool result matches, `status` is still derived from the child's row, and a root's `setStatus` writes nothing.
- [ ] Lane 7. `stopSession` options. A child calls `stopSession({ result: 'r', notifyParent: 'n', status: 's' })`. Save `stop-session.txt`. Pass when `status_text` is `s`, the lead gains exactly one entry with content `n`, no entry carries `r`, and the child's `session_id` is null.
- [ ] Lane 8. A later process delivers. Leave a child idle in a file database, end every process, then run `spindle send --db <file> <child> -m finish` in a new process. Then terminate the lead with `queue-probe terminate` and finish a second child. Save `wake-parent.txt`. Pass when the new process runs the lead's turn after the child closes and before it returns, and the second child's settlement commits while the terminated lead gains no row.
- [ ] Lane 9. Secrets only the child knows. The secret fixture child calls `notifyParent` with its secret, sets its label to it, and closes once with a result holding it and once by a step error whose text holds it. Save `secret-result.txt`. Pass when the lead's entries and `status_text` show `[redacted]`, and a `sqlite3 -readonly` query of every column of the lead's `messages`, `queue`, and `subagents` rows returns no value that contains the secret.
- [ ] Lane 10. SIGKILL during a child's session close. `store-probe subagent-kill-mid-close --rounds 20` kills the child's process inside its settlement transaction, then runs `spindle status` of the child and a `spindle send` to the lead. Save `kill-mid-close.txt`. Pass when each round leaves either the child closed and exactly one lead entry, or the child recovered `failed` with `execution_lost` and exactly one failure entry written by the recovery, and never two entries.

**Verify, perf.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] Metric. Median time of one parent step at seed 0 and seed 5000, at trunk and head. At head only, median time of a child's closing step with implicit delivery when the parent holds 0 and 5000 messages, and of one parent step at 0 and 1000 children. The evidence is `docs/plans/media/m3b-2/perf.txt`.
- [ ] Probe. `step-probe run --steps 1` at both seeds, five times each, interleaved between trunk and head, on Node and on Bun. Then a `step-probe` run of the closing child with `--seed` applied to the parent and with `--children <n>`. The evidence is `perf.txt`.
- [ ] Baseline. Record trunk's single-step medians at both seeds first, on each runtime. The evidence is the first block of `perf.txt`.
- [ ] Rule. Gated on the thread-length guard, as M3b-1's rule states it. The closing step's medians at the two parent sizes and the parent step at the two children counts are reported, not gated, with their slopes. The evidence is the verdict line in `perf.txt`.

**Review gate.** None. M3b-2 is not review-gated.

**Merge.**

- [ ] Root's clean verdict at the exact head SHA. The evidence is the review file.
- [ ] Bot triage done. The evidence is every thread answered and resolved.
- [ ] Rebased onto current `main` after the verdict, patch id unchanged. The evidence is `git patch-id` before and after.
- [ ] The owner reports stack-ready. The operator squash-merges with the head SHA pinned. The evidence is the merge SHA.

## Wait on blocking children and own the tree's lifetime (M3b-3)

**Depends on.** M3b-2.

**Files.**

- [ ] Create `packages/runtime/src/store/migrations/0014_subagent_waits.ts`. The evidence is its commit.
- [ ] Edit `packages/runtime/src/execution/subagents.ts`, `packages/runtime/src/execution/ThreadSupervisor.ts`, `packages/runtime/src/execution/Execution.ts`, `packages/runtime/src/execution/tools.ts`, `packages/runtime/src/execution/callback.ts`, and `packages/runtime/src/execution/thread-state.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/src/store/RunStore.ts`, `packages/runtime/src/store/SubagentStore.ts`, `packages/runtime/src/store/ThreadStore.ts`, and `packages/runtime/src/store/sqlite.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/src/cli/run.ts`, `packages/runtime/src/cli/send.ts`, `packages/runtime/src/cli/chat.ts`, and `packages/runtime/src/cli/shared.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/scripts/store-probe.ts` to add `subagent-kill-mid-wait --rounds <n> --cut <waiting | answered>`, and `packages/runtime/scripts/step-probe.ts` to add a `blocking` command that times a blocking create round trip. The evidence is each usage text.
- [ ] Edit `packages/conformance/fixtures/subagents/` to add `reviewer` (`blocking: true`, `maxInstances: 1`) on `lead` and on `relay`'s handler side B, `approver` (blocking, side A hands off to a human side B by `stop_on_response`), `signer` (blocking, with a human side A), a blocking child that stops at `max_total_steps`, a blocking child that pauses once and then closes, and a three-level tree for the cascade. Remove `blocking` from `subagents-deferred`. The evidence is the README's M3b-3 table.
- [ ] Edit `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, and `packages/conformance/ledger.json`. The evidence is `ledger ok`.

**Build.**

- [ ] Run `~/.agents/skills/how/SKILL.md` over the abort, terminate, and recovery paths, and run `~/.agents/skills/interrogate/SKILL.md` over note section 7 and ownership decisions 2 to 5, before the tests. Record each answer in the trail. The evidence is the trail rows.
- [ ] Run Appendix A items 3 and 5's probes before the build. The evidence is a trail row with the result.
- [ ] GPT-6.2 Astra commits failing tests first for note rules 4's wait part, 16, and 31 to 37, ownership decisions 2 to 4 and the human-answer part of 5, and the note section 14 rows on concurrent continuations, a continuation behind a closing session, a parent that dies after its answer, a stalled child, and a child that awaits a human. The evidence is a commit whose test run fails before the build.
- [ ] Add migration `0014_subagent_waits` with the table of note section 1, keyed by `wait_id`, with `child`, `origin`, `entry_seq`, `session_id`, `outcome`, `result`, and `attachments`. The evidence is its commit and `sqlite3 -readonly <db> .schema subagent_waits`.
- [ ] Admit a blocking create's message and insert its wait row in one transaction fenced on the caller's origin (note rule 31). Bind the wait to the child's session in the transaction that takes `entry_seq` (note rule 32). Answer every wait bound to a closing session in the close's transaction (note rule 33). Lift the `blocking` refusal of note rule 20. The evidence is its commit.
- [ ] Observe the wait from SQLite, woken by the supervisor's tick and by an in-process signal (note rule 34). Delete the wait row in the transaction that stores the call's result, or in a fenced transaction before a handler's or hook's `invokeTool` returns (note rule 35). End it without an answer only on the condition of note rule 36. Exempt it from the tool time limit (note rule 37). The evidence is its commit.
- [ ] Build create-or-continue per note rule 16. Validate the new `arguments` and do not store them. The evidence is its commit.
- [ ] Count a blocking lifecycle call as a callback pending from the call (ownership decision 5). Delete the flow's waits and abort its waited-on local children on abort (decision 2). Cascade terminate in one transaction (decision 3). In recovery of a lost parent, write a committed answer as the call's result and the unknown-outcome error for every other open call, and delete the flow's waits in the same transaction (decision 4). The evidence is its commit.
- [ ] Make the CLI ask for a parked descendant's human answer per ownership decision 5. Ask when the only live work is a wait on such a descendant, and again for each one before a quiet tree returns. Send the answer as `user` for a human side B and as `assistant` for a human side A. Print the `spindle send` line once without a terminal under `--db`. Under `:memory:` without a terminal, abort and exit 1 when a wait holds the tree, and print the ending line when the tree is quiet. Do the same in `spindle chat` between its own inputs. The evidence is its commit.
- [ ] Record note section 16 items 2 and 3. Settle the 4 statements that note section 18 lists for M3b-3, and add the keyword-free statements found while reading. The evidence is the ledger commit and `ledger ok`.
- [ ] GPT-6.2 Astra's 30-minute reading review checks that no wait is shared by two invocations, that no close answers a wait whose entry it did not take, that no path leaves a wait row without a reader, that recovery never replaces a committed answer, that a terminate reaches every descendant in one transaction, and that the CLI sends a human's answer in that side's perspective. The evidence is the review file.

**You see.**

- [ ] `spindle run lead --db <file>` with a script that calls `subagent_create` for `reviewer` prints the child's reply, then the lead's tool result holding the child's session result, then the lead's final text, and returns only after the whole tree rests. On `main` the call is refused with an error naming M3b-3. The evidence is lane 1's transcripts.

**Verify, unit.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] `packages/runtime/test/execution/subagent-blocking.test.ts` gains note rules 16 and 31 to 37, including two concurrent handler `invokeTool` continuations of one singleton that each receive their own session's answer, a continuation admitted behind a paused session that keeps its wait until the child takes its entry, an approval-gate handoff to a human by `stop_on_response` that keeps its wait while the child reads `awaiting_human`, a fatal direct tool on that parked child that leaves the wait holding, and a lost child that answers the wait. Run `pnpm vitest run packages/runtime/test/execution/subagent-blocking.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/execution/tree-ownership.test.ts` gains ownership decisions 2 to 4, including a parent that dies after the child answered and whose recovery writes the answer instead of the unknown-outcome error, and a child in a second process. Run `pnpm vitest run packages/runtime/test/execution/tree-ownership.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/cli/run-human.test.ts` gains the human-answer part of ownership decision 5 with a terminal and without one, under `--db` and under `:memory:`, for a human side A answered as `assistant` and a human side B answered as `user`. Run `pnpm vitest run packages/runtime/test/cli/run-human.test.ts`. The evidence is the run on Node and on Bun.
- [ ] The full gate passes. Run `pnpm check`, `bun --bun run check`, and `pnpm fallow`. The evidence is CI at the head and the local run counts.

**Verify, live.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked. Ten lanes on `proxied/gpt-6.2-astra:xhigh` at the PR head, per the boot recipe.

- [ ] Lane 1. Regression lane against trunk. Run the **You see** scenario at trunk and at head. Save `regression-trunk-head.txt`. Pass when trunk refuses the create with an error naming M3b-3, and head's tool result is the session result, the lead also holds the queued result message of note rule 38, and `subagent_waits` is empty after the call returns.
- [ ] Lane 2. Create-or-continue. Call `subagent_create` for `reviewer` twice in one run with different `arguments`. Save `create-or-continue.txt`. Pass when one child thread exists, it holds both messages, the second call returns the second session's result, and the child's `creation_arguments` and `threads.arguments` hold the first arguments.
- [ ] Lane 3. Concurrent continuations. `relay`'s handler calls `invokeTool('subagent_create')` for its `reviewer` twice without awaiting the first. Save `concurrent-continue.txt`. Pass when `subagent_waits` holds two rows with different `wait_id` and `entry_seq` while both wait, each call returns the result of the session that took its own entry, and both rows are gone afterwards.
- [ ] Lane 4. Early end and a continuation behind a pause. Create the blocking child that stops at `max_total_steps`, then the child that pauses once, and continue it while its paused session is open. Save `early-end.txt`. Pass when the first call returns an error that names the child's state and says it stays addressable with `subagent_message`, and the continuation returns the answer of the session that took its entry and no early error.
- [ ] Lane 5. An approval gate answered from a second process. Run `spindle run lead --db <file>` without a terminal on a script that creates `approver`, whose side A hands off to a human by `stop_on_response`. Read `queue-probe subagents --thread <lead>` while it waits. Then run `spindle send --db <file> <reference> -m approve` in a second terminal. Save `approval-gate.txt`. Pass when the read shows `awaiting_human`, the first terminal prints `child <reference> (approver) awaits a human. Answer with: spindle send --db <file> <reference> -m '<answer>'` exactly once, the lead's tool result holds the approver's result, and both commands exit 0.
- [ ] Lane 6. The command asks on its terminal. Run `spindle run lead --db <file>` in a terminal through `control-cli` on a script that creates `signer`, then `approver`, and type an answer at each prompt. Save `terminal-answer.txt`. Pass when each prompt reads `child <reference> (<relationship>) awaits a human:`, `signer`'s answer is stored with role `assistant`, `approver`'s with role `user`, and the lead's tool results hold each child's result.
- [ ] Lane 7. An in-memory tree. Run the lane 5 script under `:memory:` without a terminal, then a script that creates `asker` without blocking and ends. Save `memory-human.txt`. Pass when the first run aborts the tree and exits 1 printing `child <reference> awaits a human, and an in-memory thread cannot be answered from another process. Run with --db <file>.`, and the second prints `child <reference> awaits a human. The in-memory thread ends with this command.` and exits 0.
- [ ] Lane 8. Ctrl-C with a blocking child. Send two SIGINTs through `control-cli` while the lead waits on `reviewer`, which runs in the same process. The first asks for a stop, which a pending blocking call outlives, and the second aborts. Save `ctrl-c.txt`. Pass when the child's run settles `idle` with an abort reason, `subagent_waits` holds no row for the lead's flow, the lead's call holds an error result, and the command exits without a third Ctrl-C.
- [ ] Lane 9. Terminate cascade. Build the three-level tree with one running grandchild and one blocking wait, then `queue-probe terminate --thread <root>`. Save `terminate-cascade.txt`. Pass when every descendant's `terminated_at` equals the root's, the running grandchild settles `idle` `aborted`, the waiting call ends with an error that says the child was terminated, and `subagents` reads `terminated` for each child.
- [ ] Lane 10. SIGKILL during a blocking wait. `store-probe subagent-kill-mid-wait --rounds 10` alternates the cut `waiting`, which kills the lead's process while it waits, and the cut `answered`, which kills it after the child's close commits the answer and before the lead stores it. Each round then opens the lead with `spindle send` and finishes any open child. Save `kill-mid-wait.txt`. Pass when a `waiting` round stores the unknown-outcome error, deletes the wait, and later delivers the child's close as one queued message, and an `answered` round stores the child's result as the call's result and no unknown-outcome error.

**Verify, perf.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] Metric. Median time of one parent step at seed 0 and seed 5000, at trunk and head. At head only, the median round trip of a blocking create whose child closes in one step, with the child in the same process and in a second process, and at 0 and 1000 earlier children. The evidence is `docs/plans/media/m3b-3/perf.txt`.
- [ ] Probe. `step-probe run --steps 1` at both seeds, five times each, interleaved between trunk and head, on Node and on Bun. Then `step-probe blocking` five times per setup at head. The evidence is `perf.txt`.
- [ ] Baseline. Record trunk's single-step medians at both seeds first, on each runtime. The evidence is the first block of `perf.txt`.
- [ ] Rule. Gated on the thread-length guard, as M3b-1's rule states it. The round trips are reported, not gated. The report compares the cross-process median with the 250 ms tick of note rule 34. The evidence is the verdict line in `perf.txt`.

**Review gate.** The operator reviews before merge, because `spindle run`, `spindle send`, and `spindle chat` now ask for a human's answer and print new lines.

- [ ] Copy the lane 5, 6, 7, and 8 transcripts into `docs/plans/media/m3b-3/review-*.txt`, and save a terminal screenshot of lane 6's prompt as `docs/plans/media/m3b-3/review-prompt.png`. The evidence is the files.
- [ ] Record a 30 to 60 second video of lanes 6 and 8 in a lane terminal. Save it as `docs/plans/media/m3b-3/review.mp4`. The evidence is the file.
- [ ] Post the transcripts, the screenshot, and the video in chat. Stop at stack-ready and wait for the operator. The evidence is the chat message.

**Merge.**

- [ ] Root's clean verdict at the exact head SHA. The evidence is the review file.
- [ ] Bot triage done. The evidence is every thread answered and resolved.
- [ ] Rebased onto current `main` after the verdict, patch id unchanged. The evidence is `git patch-id` before and after.
- [ ] The owner reports stack-ready. The operator squash-merges with the head SHA pinned. The evidence is the merge SHA.

## Copy files and values across threads and spawn immediate children (M3b-4)

**Depends on.** M3b-3.

**Files.**

- [ ] Create `packages/runtime/src/store/migrations/0015_env_transfer.ts` for the `transfer` mark of note rule 46. The evidence is its commit.
- [ ] Edit `packages/runtime/src/execution/subagents.ts`, `packages/runtime/src/execution/thread-state.ts`, `packages/runtime/src/execution/thread-files.ts`, `packages/runtime/src/execution/env.ts`, `packages/runtime/src/execution/assemble.ts`, `packages/runtime/src/execution/redact.ts`, and `packages/runtime/src/execution/trigger.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/src/store/FileStore.ts`, `packages/runtime/src/store/SubagentStore.ts`, `packages/runtime/src/store/ThreadStore.ts`, `packages/runtime/src/store/RunStore.ts`, `packages/runtime/src/store/MessageStore.ts`, and `packages/runtime/src/store/sqlite.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/src/registry/check-definition.ts` and `packages/runtime/src/registry/definition.ts` for `subagent_immediate_cycle`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/scripts/store-probe.ts` to add `subagent-kill-mid-copy --rounds <n> [--cut copy | immediate]` and a `copy-bench` perf command. The evidence is the usage text.
- [ ] Edit `packages/conformance/fixtures/subagents/` to add `scopedEnv` on `work_notes` and `home_notes`, a `notes` prompt that names a transferred `text` value, a `notes` tool that declares `WORK_ID` with `scoped: true`, `initAttachmentsProperty` on `researcher`, a stop tool with `attachmentsProperty`, a child whose attachment name and media type hold a secret only it knows, and an agent `hub` with an `immediate` object-form relationship whose child has its own immediate relationship. Empty `subagents-deferred`. Edit `packages/conformance/fixtures/subagents-invalid/` to add an immediate cycle. The evidence is the README's M3b-4 table and `spindle validate` on both.
- [ ] Edit `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, and `packages/conformance/ledger.json`. The evidence is `ledger ok`.

**Build.**

- [ ] GPT-6.2 Astra commits failing tests first for note rules 46 to 53 and 61 to 64, the attachment part of note rule 43, the attachment part of note rule 39, and the note section 14 rows on a replaced result attachment, a transferred `text` value in a prompt, `setEnv` at a terminated descendant and at a scoped declarer, and an immediate cycle. The tests count `file_chunks` rows before and after each copy. The evidence is a commit whose test run fails before the build.
- [ ] Copy named files into the target's `/attachments/<uuid>` by `content_id` in the write's own transaction, at every crossing of note rule 50, checking the version an `AttachmentRef` names (note rule 51), keeping the fields of note rule 52, and refusing per note rule 53. Inside a close, degrade per note rule 39. Lift the attachment refusals of note rule 20. The evidence is its commit.
- [ ] Redact a copied attachment's name and metadata with the child's secrets when it crosses upward, and replace its media type with `application/octet-stream` when it holds one, per note rules 43 and 52. The evidence is its commit.
- [ ] Transfer `scopedEnv` values and types with the `transfer` mark per note rule 46, with `subagent_env_required` for a name that does not resolve. Refuse a transferred value in prompt interpolation whatever its type, per note rule 47. Lift the `scopedEnv` refusal of note rule 20. The evidence is its commit.
- [ ] Propagate `setEnv` to live descendants in one transaction, stopping at a descendant whose agent graph declares the name scoped, per note rule 48. The evidence is its commit.
- [ ] Spawn immediate relationships at thread creation, before `after_thread_created`, with one `spawn_group_id`, the object form's `nameEnv` and `descriptionEnv`, and recursion in one transaction, per note rules 61 to 63. Lift the `immediate` refusal of note rule 20. The evidence is its commit.
- [ ] Add the `subagent_immediate_cycle` definition check of note rule 64. The evidence is its commit.
- [ ] Record note section 16 items 4 and 5. Settle the 27 statements that note section 18 lists for M3b-4. Move the 5 bootstrap statements to M4, mark `specification:subagents:34e53437` `not-implemented` with a reason, and keep `infrastructure:runtime:021cec7c` deferred with the M2b encryption statements. Add the keyword-free statements found while reading. The evidence is the ledger commit and `ledger ok`.
- [ ] GPT-6.2 Astra's 30-minute reading review checks that no copy writes a chunk, that deleting a source file keeps content a copy still names, that a degraded close still commits, that no transferred value reaches a model outside `nameEnv` and `descriptionEnv`, that a terminated descendant and everything below a scoped declarer gain no value, and that no secret only a child knows reaches a parent's `files` row. The evidence is the review file.

**You see.**

- [ ] `subagent_create` for `researcher` with an argument naming `/notes/brief.txt` in the lead's tree gives the child a first message with an attachment at `/attachments/<uuid>` in the child's tree, whose bytes read back equal, while `file_chunks` gains no row. On `main` the create is refused with an error naming M3b-4. The evidence is lane 1's transcripts.

**Verify, unit.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] `packages/runtime/test/execution/subagent-files.test.ts` gains note rules 50 to 53 at each crossing, a replaced result attachment that degrades the delivery while the close commits, and a child-only secret in a copied attachment's name and media type. Run `pnpm vitest run packages/runtime/test/execution/subagent-files.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/execution/subagent-values.test.ts` gains note rules 46 to 49, including a transferred `text` value refused in prompt interpolation and a `setEnv` walk that stops at a scoped declarer. Run `pnpm vitest run packages/runtime/test/execution/subagent-values.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/execution/immediate-spawn.test.ts` gains note rules 61 to 64. Run `pnpm vitest run packages/runtime/test/execution/immediate-spawn.test.ts`. The evidence is the run on Node and on Bun.
- [ ] The full gate passes. Run `pnpm check`, `bun --bun run check`, and `pnpm fallow`. The evidence is CI at the head and the local run counts.

**Verify, live.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked. Ten lanes on `proxied/gpt-6.2-astra:xhigh` at the PR head, per the boot recipe.

- [ ] Lane 1. Regression lane against trunk. Run the **You see** scenario at trunk and at head. Save `regression-trunk-head.txt`. Pass when trunk refuses the create with an error naming M3b-4, and head's child message names a child-local path whose sha256 equals the lead file's, with the `file_chunks` count unchanged.
- [ ] Lane 2. Copies at every crossing. The lead sends `subagent_message` with a 10 MiB attachment, a tool calls `queueMessage` with an attachment through `getChildThread`, and a blocking `reviewer` closes with a stop tool whose `attachmentsProperty` names a child file. Save `copy-crossings.txt`. Pass when each target holds a new `files` row with the source's `content_id`, `name`, `mime_type`, and `size`, the completion entry and the lead's tool result name lead-local paths, the bytes read back equal, and `file_chunks` gains no row.
- [ ] Lane 3. Refused copies. `subagent_message` names a missing path, then a directory, then an `AttachmentRef` whose path now holds another version. Save `copy-refused.txt`. Pass when each call fails with an error that names the path, and neither thread gains a `files`, `messages`, or `queue` row.
- [ ] Lane 4. A replaced result attachment. A child names an attachment by its `AttachmentRef`, replaces that file, then closes with it as a result attachment. Save `degraded-close.txt`. Pass when the child's `session_id` is null, the lead's entry carries the outcome, the result text, and a note naming the attachment, and the lead's tree gains no `files` row.
- [ ] Lane 5. `scopedEnv` transfer. Create `work_notes` with `WORK_ID` set on the lead, then with it unset. Save `scoped-env.txt`. Pass when the child's `thread_env` holds the value, type, and `transfer` mark, the unset run fails with `subagent_env_required` naming `WORK_ID` and creates nothing, and the lead's key-value rows are not copied.
- [ ] Lane 6. A transferred value stays out of prompts. Run the `notes` child whose prompt names a transferred `text` value with `--dump-requests`, then a `notes` tool that reads it with `env()`. Save `transfer-prompt.txt`. Pass when the prompt render is refused naming the variable, no dumped request carries the value, and the tool's result shows it read the value.
- [ ] Lane 7. `setEnv` stops at a scoped declarer. Build a lead with a plain child and its grandchild, a terminated child, and a `notes` child that declares `WORK_ID` scoped with its own grandchild. Call `setEnv('WORK_ID', 'v2')` and `setEnv('MODE', 'fast')` on the lead. Save `set-env-propagation.txt`. Pass when the plain child and its grandchild read `v2` and `fast`, the terminated child gains no row, and the `notes` child and its grandchild keep their own `WORK_ID` while both read `fast`.
- [ ] Lane 8. A child-only secret in an attachment. The secret fixture child closes with a result attachment whose name and media type hold its secret. Save `secret-attachment.txt`. Pass when the lead's new `files` row has a redacted name and `mime_type` `application/octet-stream`, and a `sqlite3 -readonly` query of every column of the lead's `files`, `messages`, and `queue` rows returns no value that contains the secret.
- [ ] Lane 9. Immediate spawning and its refusal. Run `spindle run hub -m go --db <file>` with an `after_thread_created` hook that records `children`. Then run `spindle validate --dir packages/conformance/fixtures/subagents-invalid --json` at trunk and at head. Save `immediate.txt`. Pass when the immediate child exists before the hook runs, holds no message and no queue row, takes its `thread_name` from `nameEnv` and its registry `description` from `descriptionEnv`, shares one `spawn_group_id` with its siblings, its own immediate child names it as parent, and head reports `subagent_immediate_cycle` naming each agent of the cycle and exits non-zero.
- [ ] Lane 10. SIGKILL during a copy or an immediate spawn. `store-probe subagent-kill-mid-copy --rounds 20` alternates `--cut copy`, which kills a create that copies a 100 MiB attachment before its commit, and `--cut immediate`, which kills `hub`'s creation before its commit. Save `kill-mid-copy.txt`. Pass when each `copy` round leaves no child thread, no registry row, and no new `files` row, the lead's file still reads back with its sha256, each `immediate` round leaves no `hub` thread, no child, and no grandchild, and `PRAGMA integrity_check` returns `ok`.

**Verify, perf.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] Metric. Median time of one parent step at seed 0 and seed 5000, at trunk and head. At head only, the median time to copy a 1 MiB and a 100 MiB attachment to a child, and the median time of `setEnv` on a root with 10 and 100 live descendants. The evidence is `docs/plans/media/m3b-4/perf.txt`.
- [ ] Probe. `step-probe run --steps 1` at both seeds, five times each, interleaved between trunk and head, on Node and on Bun. Then `store-probe copy-bench --rounds 5` at head. The evidence is `perf.txt`.
- [ ] Baseline. Record trunk's single-step medians at both seeds first, on each runtime. The evidence is the first block of `perf.txt`.
- [ ] Rule. Gated on the thread-length guard, as M3b-1's rule states it. The copy medians are reported, with the target that a 100 MiB copy takes no longer than a 1 MiB copy within the spread of five rounds, because it writes no chunk. The `setEnv` medians are reported with their slope. The evidence is the verdict line in `perf.txt`.

**Review gate.** None. M3b-4 is not review-gated.

**Merge.**

- [ ] Root's clean verdict at the exact head SHA. The evidence is the review file.
- [ ] Bot triage done. The evidence is every thread answered and resolved.
- [ ] Rebased onto current `main` after the verdict, patch id unchanged. The evidence is `git patch-id` before and after.
- [ ] The owner reports stack-ready. The operator squash-merges with the head SHA pinned. The evidence is the merge SHA.

## Run a child's required hooks on its parent (M3b-5)

**Depends on.** M3b-4.

**Files.**

- [ ] Edit `packages/runtime/src/execution/hooks.ts`, `packages/runtime/src/execution/subagents.ts`, and `packages/runtime/src/execution/turn.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/src/registry/resolve.ts`, `packages/runtime/src/registry/load-packages.ts`, and `packages/runtime/src/registry/check-definition.ts`. The evidence is `git diff` against the merge base.
- [ ] Edit `packages/runtime/scripts/step-probe.ts` to add `--parent-hooks <n>`, which gives the bench parent n relationships whose children require a no-op hook at each position. The evidence is the usage text.
- [ ] Edit `packages/conformance/fixtures/subagents/` to add a packed package under `agents/packed/` whose entry agent `gate` declares `parentHooks` with a `before_parent` hook, an `after_parent` hook, and one without `stage`, a hook that records its `source` and its position into the parent's key-value store, two aliases of `gate` on `lead`, a second package whose required hook throws at load, an unpacked child with `parentHooks`, a handoff on the lead's prompt whose agent declares `parentHooks`, a hidden relationship that requires a hook, and a grandchild with `parentHooks`. The evidence is the README's M3b-5 table.
- [ ] Edit `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, and `packages/conformance/ledger.json`. The evidence is `ledger ok`.

**Build.**

- [ ] GPT-6.2 Astra commits failing tests first for note rules 54 to 60 and the note section 14 row on a required hook that fails to load. The tests read the order and provenance each hook recorded at each position. The evidence is a commit whose test run fails before the build.
- [ ] Compose the child sources of note rule 54 and the order of note rule 55 in `hooks.ts`, beside `selectHooks`, and run every requirement as its own invocation with its own provenance, deduplicating only inside the base set, per note rule 56. The evidence is its commit.
- [ ] Keep the at-rest hooks to the agent's `hooks` per note rule 57, and compose `after_thread_created` from the relationships of both sides, resolved in the creation transaction, per note rule 58. The evidence is its commit.
- [ ] Resolve each requirement in the child's package namespace and fail closed per note rule 59. Apply requirements to direct relationships only, per note rule 60. The evidence is its commit.
- [ ] Record note section 16 item 6. Settle the 17 statements that note section 18 lists for M3b-5, and add the keyword-free statements found while reading. The evidence is the ledger commit and `ledger ok`.
- [ ] GPT-6.2 Astra's 30-minute reading review checks that a disabled relationship's hooks never run, that a hook that cannot load stops the run before its position, that a resolution failure refuses a creation, and that a child hook runs with the parent's `ThreadState` and no more authority. The evidence is the review file.

**You see.**

- [ ] A `lead` turn with the packed child's relationship records `before_parent`, then the lead's own hook, then `after_parent` at `before_create_message`, and the child hook's recorded `source` is `{ "kind": "child", "relationshipName": "gate", "agentName": "gate", "package": { ... } }`. On `main` only the lead's own hook runs. The evidence is lane 1's transcripts.

**Verify, unit.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] `packages/runtime/test/execution/parent-hooks.test.ts` gains note rules 54 to 60 at each hook position and at rest, including two aliases that require the same hook and each run it with their own provenance. Run `pnpm vitest run packages/runtime/test/execution/parent-hooks.test.ts`. The evidence is the run on Node and on Bun.
- [ ] `packages/runtime/test/registry/validate.test.ts` gains the definition refusals of note rule 59. Run `pnpm vitest run packages/runtime/test/registry/validate.test.ts`. The evidence is the run.
- [ ] The full gate passes. Run `pnpm check`, `bun --bun run check`, and `pnpm fallow`. The evidence is CI at the head and the local run counts.

**Verify, live.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked. Ten lanes on `proxied/gpt-6.2-astra:xhigh` at the PR head, per the boot recipe.

- [ ] Lane 1. Regression lane against trunk. Run the **You see** scenario at trunk and at head. Save `regression-trunk-head.txt`. Pass when trunk records only the lead's hook, and head records `before_parent`, base, `after_parent` in that order.
- [ ] Lane 2. Order across sources. Give the lead two side A relationships and one side B relationship, each requiring hooks at one position. Save `hook-order.txt`. Pass when the recorded order is every `before_parent` hook in side A then side B declaration order, the base set, then every `after_parent` hook in the same order.
- [ ] Lane 3. Missing `stage`. Run the requirement that names no `stage`. Save `default-stage.txt`. Pass when it records after the base set.
- [ ] Lane 4. Handoffs. Run the lead's prompt with the handoff whose agent declares `parentHooks`. Save `handoff-source.txt`. Pass when the handoff's hooks run after every relationship's hooks at the same stage, with `relationshipName` set to the agent's unqualified name.
- [ ] Lane 5. Provenance. Record `source` from the packed child and from the unpacked child. Save `hook-source.txt`. Pass when the packed source carries `kind` `child` and the package's `PackageSignature`, and the unpacked source has no package and resolved its hook in the global namespace.
- [ ] Lane 6. At rest and at creation. `hook-probe inject` on a lead thread at rest, then `spindle run lead -m go --db <file>` on a fresh thread. Save `hooks-at-rest.txt`. Pass when the at-rest injection records only the agent's own hooks, and the new thread's `after_thread_created` records `before_parent`, the agent's hooks, then `after_parent`, from the relationships of both sides.
- [ ] Lane 7. Enabled relationships only. Run with `HELPER_ON` unset, then set it with `setEnv` and take another step, then run with the hidden relationship that requires a hook. Save `enabled-only.txt`. Pass when the optional child's hook is absent before the flag and present at the next step, and the hidden relationship's hook runs.
- [ ] Lane 8. Fail-closed. Run the lead with the package whose required hook throws at load, `spindle validate` a relationship whose requirement names an unresolved or user-scoped hook, and create a child whose `after_thread_created` requirement does not resolve. Save `fail-closed.txt`. Pass when the run settles `failed` with `fatal_error` naming the relationship and the hook before that position runs, the validator refuses the definition, and the create fails with a tool error and no `threads` row.
- [ ] Lane 9. Two aliases of one child. The two aliases of `gate` each require the same hook at one position. Save `hook-aliases.txt`. Pass when the hook records twice, once per alias in declaration order, each with its own `relationshipName` in `source`.
- [ ] Lane 10. Direct relationships only. Run the lead whose child has a child with `parentHooks`. Save `grandchild-hooks.txt`. Pass when the grandchild's hooks run on the child and never on the lead.

**Verify, perf.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] Metric. Median time of one parent step at seed 0 and seed 5000, at trunk and head. At head only, median time of one step with 0, 1, and 10 relationships whose children require a no-op hook at each position. The evidence is `docs/plans/media/m3b-5/perf.txt`.
- [ ] Probe. `step-probe run --steps 1` at both seeds, five times each, interleaved between trunk and head, on Node and on Bun. Then `step-probe run --steps 1 --parent-hooks <n>` at head for each n. The evidence is `perf.txt`.
- [ ] Baseline. Record trunk's single-step medians at both seeds first, on each runtime. The evidence is the first block of `perf.txt`.
- [ ] Rule. Gated on the thread-length guard, as M3b-1's rule states it. The parent-hooks medians are reported, not gated, with their slope per relationship. The evidence is the verdict line in `perf.txt`.

**Review gate.** None. M3b-5 is not review-gated.

**Merge.**

- [ ] Root's clean verdict at the exact head SHA. The evidence is the review file.
- [ ] Bot triage done. The evidence is every thread answered and resolved.
- [ ] Rebased onto current `main` after the verdict, patch id unchanged. The evidence is `git patch-id` before and after.
- [ ] The owner reports stack-ready. The operator squash-merges with the head SHA pinned. The evidence is the merge SHA.

## Close the program

- [ ] Every box above is checked with its evidence. The evidence is this file at the last merge.
- [ ] Every statement that note section 18 assigns to M3b-1 to M3b-5 is out of `planned`. The 5 bootstrap statements carry `M4`, `specification:subagents:34e53437` is `not-implemented`, and `infrastructure:runtime:021cec7c` is deferred. The evidence is a ledger query in the trail.
- [ ] `DIVERGENCES.md` holds the ten items of note section 16. The evidence is the file at the last merge.
- [ ] `docs/plans/milestones.md` records what M3b cost, in pull requests and in days, against this plan's five. The evidence is its commit.
- [ ] Reply to the operator with the report the execution playbook names. The evidence is the chat message.

## Appendix A. Prototype evidence

No prototype ran for M3b. The note's choices rest on Spindle's existing store, the M3a file store, and reading. Each question below is unproven, and the box named beside it runs a probe before its build.

- **Item 1. The cost of deriving status with many children.** Note section 1 derives each registry entry's status from the child's `threads` row at read time, and the `subagents` tool and every `children` snapshot pay it. Nothing has measured it at 1000 children on either runtime. M3b-1's first build box runs a throwaway probe that seeds 1000 registry rows and child threads and times the read and the tool list build.
- **Item 2. The quiet window of ownership decision 5.** The command must not return between a child's commit of a `wake` entry and the take that discharges it, and a takeover at the first control poll must claim only threads of the opened tree. No probe has tried to break either. M3b-1's first build box runs `step-probe quiet-race` against the quiet check.
- **Item 3. A wait answered in another process.** Note rule 34 relies on the supervisor's 250 ms tick to see a `subagent_waits` answer that another process committed. No run has shown that the tick sees it under WAL on both runtimes, or what the waiting tool costs while it polls. M3b-3's build runs a two-process probe before the tests.
- **Item 4. Copy by `content_id`.** `docs/design/thread-files.md` section 1 built content ids for this, and M3a-1 built the cross-thread cleanup. No run has copied a file between threads and then deleted the source. M3b-4's lane 2 and its reading review cover it.
- **Item 5. A cascade terminate in one transaction.** Its cost on a wide or deep tree is unmeasured. M3b-3's build times a terminate of a 3-level tree with 100 descendants before the tests, and the cost on larger trees stays unproven.
- **Item 6. The cost of an authority chain.** Note rule 27 checks every origin of a relayed handle's chain at commit. No run has timed a write through a chain of three handles. M3b-1's lane 7 and its reading review cover correctness, and the cost stays unproven.

## Appendix B. Alternatives rejected

- **A blocking wait that holds until the session closes, read literally.** A child that stops with nothing but a new message able to move it would hold the parent's call and thread indefinitely (note section 15 item 1, note rule 36).
- **A list of reasons that end a blocking wait early.** The first draft listed them, and review found a parked child it missed. Rule 36 derives the end from the bound session and the child's row instead.
- **Wait state on the registry row.** The first draft's `wait_flow` and `wait_call` on the child's row let two concurrent continuations of one singleton share one wait. A row per invocation, bound to the entry it admitted, keeps them apart (note rules 31 and 32).
- **A thread-level wake flag.** A flag on the thread would outlive the entry it stood for after a running parent took that entry, and keep `spindle run` waiting for nothing. The flag lives on the queue entry and is discharged by the take (ownership decision 6).
- **Status from the reason of the last run.** A direct tool on a parked child would replace `awaiting_human`. Status reads the session's disposition (note section 1, note rule 1).
- **Each consumer keeping its own list of closing reasons.** One missed reason drops a delivery or strands a wait. One disposition function decides, and every consumer reads it (note rule 1).
- **Leaving children running when their parent is terminated.** A terminated parent rejects every queued message, so the children could never report (note section 15 item 2).
- **`spindle run` returning when the addressed thread settles.** It cancels running children in `:memory:` and leaves them `execution_lost` in a file database. The earlier plan shipped that until M3b-3. Ownership decision 5 now lands in M3b-1 (note section 15 item 3, note section 18).
- **Shipping `blocking`, `scopedEnv`, attachments, and `immediate` as no-ops before the pull request that builds each.** A user would rely on an operation that does not yet do what it says. Rule 20 refuses each by name instead.
- **One stored `status` field that the last writer wins.** A settlement could erase a label, or a label hide a failure (note section 15 item 4).
- **A registry as a JSON column on the parent.** `maxInstances`, status, and waits need indexed reads under concurrent writers (note section 15, "Decided by this note").
- **Registry columns that copy the child's row.** `parent_id`, `created_at`, and `initial_arguments` on the registry could drift from the child's `threads` row, so they are derived (note section 1).
- **A separate registry id beside the child thread id.** It needs a lookup table and can drift from the thread (note section 1).
- **A per-relationship schema for `subagent_create.arguments`.** One JSON Schema cannot tie `arguments` to the value of `agent` in a form providers accept (note rule 13).
- **Lifecycle tools inside the prompt's prepared tool map.** `turn.ts` prepares that map once per side, so a `setEnv` that enables a relationship would not reach the next request (note rule 9).
- **One argument object on a child.** A handoff would either change `ThreadState.arguments` or validate an object its preflight never saw. Two objects with one reader each avoid both (note rule 29).
- **A relayed handle with only its own origin.** A child tool started by an expired parent hook could keep writing. The chain of origins refuses it (note rule 27).
- **Suppressing the queued message for a blocking `implicit` create.** Subagents section 6.2 queues it whenever the session ends by `sessionStop`, and nothing exempts a blocking caller (note rule 38).
- **Redacting upward text with the parent's secrets only.** The parent cannot redact a value only the child knows (note rule 43).
- **The display type deciding whether a transferred value reaches a model.** A `text` value would reach a prompt. The `transfer` mark decides (note rule 47).
- **Deduplicating a parent hook across aliases.** Each alias carries its own provenance, so each requirement runs as its own invocation (note rule 56).
- **Holding a blocking result in memory.** The child can settle in another process, so the wait reads `subagent_waits` (note rule 34).
- **A bootstrap model pass for immediate spawns, and scoped-variable endpoints before M4.** The first is a MAY, and the second needs M4's server (note section 17).
- **An abort that reaches every running descendant.** A parent's Ctrl-C would reach a long-running watcher child the parent does not own (ownership, "Choices the operator can overrule").

## Appendix C. Risks

- **The note may change once more.** Program-wide. Two cross-family revisions renumbered the note, and a third small revision may follow. The owner re-reads the note at each tick, updates citations here and in the open brief by section and rule number, and asks the lead before building a rule that changed.
- **Cross-family review may not be reachable.** Program-wide. Claude Code's Agent tool cannot reach GPT-6.2 Astra, and the M3a-2 audit ran on Claude Opus 5.5 for that reason. Owners reach GPT-6.2 Astra through T3's `delegate_task` with the codex provider, and a pull request body says so when a review did not run cross-family.
- **The ledger is twice the estimate.** Program-wide. Note section 18 names 103 statements against the 50 that `docs/plans/milestones.md` estimated. M3b-1 settles 31 and M3b-4 settles 27, so those two carry the most ledger work and the 8-ids-per-test limit.
- **Shared merge points.** Program-wide. Every pull request edits `ledger.json` and `DIVERGENCES.md`. `thread-state.ts`, `subagents.ts`, `ThreadSupervisor.ts`, `RunStore.ts`, and `SubagentStore.ts` recur. Running them in order keeps conflicts to rebases.
- **A parent and a child that keep messaging each other.** M3b-1 and M3b-2. Each claimed run has its own step cap, and the durable wake starts the next, so the tree runs until Ctrl-C, abort, or terminate, and `spindle run` does not return (note section 14, last row). A lane script that pings back and forth hangs instead of failing. The boot recipe bounds every command with a timeout, and the owner reads a timed-out lane as a script bug before a runtime bug.
- **M3b-1 is the widest pull request.** M3b-1. It builds sessions, the registry, the lifecycle tools, the relayed chain, two argument objects, the durable wake, initialization, and the CLI's return. The owner asks the lead to split the session and wake work into its own pull request if the build passes 2000 changed lines before its tests pass.
- **One disposition function.** M3b-1 to M3b-3. Any settlement or recovery path that decides a close on its own drops a delivery or strands a wait. M3b-1's sessions test, M3b-2's lane 10, and each reading review watch this.
- **Takeover limited to the tree.** M3b-1. A supervisor claims pending `wake` entries only in the tree it opened. A query that reads the whole database would make one `spindle chat` run unrelated threads. Appendix A item 2 and lane 9 watch this.
- **The two argument objects.** M3b-1. A reader that takes `threads.arguments` where the note says `creation_arguments`, or the reverse, passes every test that never hands off. Lane 5 hands off inside a child.
- **Refusals lifted by the right pull request.** M3b-3 and M3b-4. Rule 20's refusals name the pull request that builds each option. A pull request that forgets to lift one ships a refusal, and one that lifts the wrong one ships a no-op. `subagents-deferred` must be empty after M3b-4.
- **One script per process.** M3b-1 and every later lane. The scripted provider keeps one response list per process, so a parent and a child running at once take responses in whatever order their requests arrive. A lane built on that order passes or fails by timing. M3b-1's scripting box settles the method, and the reviewers rerun any lane whose result changed between runtimes.
- **Sibling creates and the fence.** M3b-1. Note rule 15 depends on two sibling tool calls committing in separate transactions under the parent's fence. Lane 3 and the reading review watch this.
- **The `children` snapshot.** M3b-1. A tool that creates a child and then reads `state.children` in the same handle sees the older list (note rule 25). The divergence records it, and the fixture README warns authors.
- **Result attachments before M3b-4.** M3b-2 and M3b-3. A close with result attachments degrades to text with a note until M3b-4 copies them. A user who sees the note may read it as a missing file. The M3b-2 pull request body names the gap.
- **Cross-process waits.** M3b-3. A tick that misses a committed answer, or a wait deleted in one process while answered in another, would hold or lose a call's result. Lanes 5 and 10, the unit tests, and Appendix A item 3 watch this.
- **An in-memory tree with a parked child.** M3b-3. Under `:memory:` without a terminal, the command aborts the tree and exits 1 when a wait holds it. A script that pipes input to `spindle run` meets that exit. Lane 7 shows both messages, and the review gate shows the operator.
- **A migration per pull request.** M3b-3 and M3b-4. The note names migration `0013` only. This plan adds `0014_subagent_waits` in M3b-3 and `0015_env_transfer` in M3b-4.
- **Values for an immediate spawn.** M3b-4. Note rule 46 resolves `scopedEnv` on the parent at create, and an immediate spawn runs at thread creation, before any `setEnv` on the new parent can run. The owner checks that lane 9's values come from the agent's own sources.
- **Hook order between pages.** M3b-5. Runtime section 7.3.1 and Hooks section 1.3 disagree (note section 16 item 6). A reviewer who reads one page alone will call the order wrong. The pull request body cites the divergence.
- **Fail-closed at run time.** M3b-5. A package can load at definition time and fail later. Lane 8 checks the run-time path and the creation path, not only the validator.

## Appendix D. Links and reading list

- Read `docs/design/subagents.md`, the "Decisions for M3b" section of `docs/design/thread-ownership.md` and its M1-6 decisions 5 to 7 and M1c-4 decision 3, `docs/design/sides-and-turns.md` rule 12, `docs/design/thread-files.md` section 1, `docs/design/secrets.md` section 3, and `docs/design/message-invariants.md` before editing.
- Read the Subagents page, Runtime sections 7, 8, and 10, Threads section 9, and Hooks section 1.3 of the spec text, and the subagent types of `@standardagents/spec`, before writing a test.
- M3b-1 gets `~/.agents/skills/how/SKILL.md` over the claim, the drain, settlement, and the CLI's return, and `~/.agents/skills/interrogate/SKILL.md` over note section 2 and ownership decisions 5 to 7, before its tests. M3b-3 gets `how` over abort, terminate, and recovery, and `interrogate` over note section 7 and ownership decisions 2 to 5, before its tests.
- The decision trail follows `~/.agents/skills/show-me-your-work/SKILL.md` and lives in `docs/plans/trail/m3b.tsv`. Reviews go under `docs/plans/trail/reviews/`, and lane media under `docs/plans/media/m3b-<n>/`.
- The spec text is pinned in `packages/conformance/spec.lock.json`, and `scripts/spec-requirements.mjs` fetches it.
