# Thread files and attachments (M3a) plan

**Closed.** This plan records how its milestone was run. Its boxes may not be current. `docs/plans/milestones.md` says where the work stands, and `docs/plans/history.md` says what the milestone cost.

M3a gives every Spindle thread a durable file tree, so tools and hooks can write, read, stream, move, and search files through `ThreadState`, and a tool's new file reaches storage instead of being dropped. A model that accepts images receives recent image attachments as image content. Agent authors and anyone who points Spindle at a vision model see the change.

The rule the program enforces is `docs/design/thread-files.md`. A file write joins the transaction of the message or queue entry that names it, and nothing reaches a provider or a path that the note does not allow.

The pull requests run in order. M3a-1 builds the file store and the `ThreadState` file methods. M3a-2 stores attachments that are new files. M3a-3 sends images in requests.

## How to read this

One box is one unit of work. Every box names the evidence that checks it. A nested box is a sub-step of the box above it. Check a box only when its evidence exists, a file, a log line, a transcript, a test run, or a SHA. The body is a how-to. The appendices explain and record.

The program runs `playbooks/autopilot-stack.md` from the poteto-mode skill, because the work is sequenced and the operator lands every pull request. Rule 3 of `docs/plans/milestones.md` keeps the stack one link deep. Each code pull request starts from `main` after the one before it lands. All three stop at stack-ready for the operator.

Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

## Program checklist

### Arm the program

- [ ] State the protocol and this plan to the operator, then stop. Start execution only on the operator's explicit go.
- [ ] Read these at program start. Re-read them at every tick.
  - [ ] `git show origin/main:docs/plans/m3a-thread-files.md` and `git show origin/main:docs/design/thread-files.md`, after the design pull request lands.
  - [ ] `~/.agents/skills/poteto-mode/playbooks/autopilot-stack.md` and `~/.agents/skills/poteto-mode/playbooks/autopilot-full.md`.
  - [ ] `~/.agents/skills/swarm/SKILL.md`.
  - [ ] `~/.claude/plugins/marketplaces/cursor-plugins/cursor-team-kit/skills/control-cli/SKILL.md`.
  - [ ] `~/.agents/skills/poteto-mode/playbooks/opening-a-pr.md` and `~/.agents/skills/poteto-mode/playbooks/shipping.md`.
  - [ ] `~/.agents/skills/benchmark-checklist/SKILL.md`, before any perf box.
- [ ] On the operator's go, arm the audit tick as `/loop 1h` with the tick prompt below. Never leave the cadence to memory.
- [ ] Use this tick prompt, verbatim. "Re-read the execution playbook. Audit the operation against it and fix drift in this tick. Probe every active lane and judge progress by side effects only. Stand down a stuck lane and dispatch its replacement now. Then post a short status message to the operator in chat only when the audit found a tracked change that no earlier status message reported, such as a PR opened, a code-ready head, a round launched or closed, a verdict, a stack-ready link, a stuck agent and the action taken, a blocker added or cleared, or a decision only the operator can make. Name every such change and nothing else. Do not repeat a table, the merged list, or an unchanged blocker. If the audit found none, end the turn with no reply text."
- [ ] On the operator's hold or stand-down, send every owner a zero-writes order at once.

### Spawn owners

- [ ] Spawn one owner per pull request with the full lifecycle the execution playbook names. Claude Opus 5.5 builds. GPT-6.2 Astra commits the failing tests first and reads the build afterwards. Each pull request body names both.
- [ ] Commit each owner's brief under `docs/plans/briefs/` before its build starts. The brief names the modules the pull request may touch, the shared state it may change, and a cap of 60 lines per function. It carries the clean-room rule, the Effect v4 rule, the platform-folder rule, the light-check rule, and the rule that no process is left behind.
- [ ] Follow this dependency graph. Each pull request branches from `main` after its parent lands.
  - [ ] M3a-1 is first, after the design pull request lands.
  - [ ] M3a-2 after M3a-1.
  - [ ] M3a-3 after M3a-2. It needs only M3a-1's store, but it edits `assemble.ts` and `tools.ts` beside M3a-2.
- [ ] Hold the file boundaries. Each pull request touches only the paths its **Files.** block lists, plus tests.
- [ ] Hold the review gate. No pull request changes an interaction, so none waits for a screenshot review. The operator still lands each one.

### PR mechanics, for every PR

- [ ] Resolve the forge once. Default to `gh`. If `command -v origin` succeeds and Origin can resolve the repository, use `origin pr` for every PR operation. Record any fallback to `gh`. Never require `gt`.
- [ ] Open the PR ready, never draft, per **Opening a PR**, with `gh pr create --base main`.
- [ ] Iterate on one test file. Run the full `pnpm check` and `bun --bun run check` once before the PR-facing push, plus `pnpm fallow`. Push with hooks on.
- [ ] A curated statement added to `requirements.extra.json` refreshes `requirements.json` with `node scripts/spec-requirements.mjs --refresh` in the same commit. The ledger changes only for the statements the pull request names.
- [ ] Run `/deslop` before each commit and `/no-comments` before review.
- [ ] Triage every bot comment per `references/bugbot-triage.md` from the poteto-mode skill.
- [ ] Rebase onto current `main` before the code-ready report. Keep that merge base in fix rounds. Rebase again only at merge prep, on a `git merge-tree` conflict with `main`, or on a CI failure that comes from a change on `main`.

### Verdict and merge, for every PR

- [ ] One full review runs once, at the code-ready head, per `~/.agents/skills/swarm/SKILL.md`. One gates lane. The ten live lanes from the PR's **Verify, live** block. The perf lane from its **Verify, perf** block. Two or more audit lanes, each with its own focus, that read the diff and the receipts and distrust the PR body. The root audits the receipts in the stack-ready report before the verdict.
- [ ] Rule 4 of `docs/plans/milestones.md` decides what blocks. A blocking finding gets a fix round, and the recheck after it confirms only the fixed findings and reruns the gates. Every other finding is a note that the lead lists in chat. After two fix rounds the PR goes to the operator. Rule 6 gates performance on one guard only, that a step's cost must not grow with thread length, so the perf lane passes when its receipts exist, every number is reported, and that guard holds. A new head gets a fresh recheck, except for results that stay valid under the patch-id rule in `playbooks/shipping.md`.
- [ ] The owner reports stack-ready at the verified head. The operator squash-merges it with the head SHA pinned. A head whose patch id changed after the verdict goes back to a verifier first.

### Boot recipe, for every live lane

Each live lane runs in its own `/tmp` worktree at the PR head and drives the CLI through `control-cli` from `cursor-team-kit`.

- [ ] `git fetch origin <head-branch> && git worktree add /tmp/swarm-<pr-id>/worker-<n>/repo <head SHA>`.
- [ ] `pnpm install --frozen-lockfile && pnpm build` in that worktree. Lanes that compare with trunk add a second worktree at `origin/main` and build it the same way.
- [ ] Deliver input only through `node packages/runtime/dist/cli/main.js` and `bun packages/runtime/dist/cli/main.js` with `--script` (the scripted provider the CLI tests use), `node --conditions=spindle-source packages/runtime/scripts/store-probe.ts`, and, from M3a-3 on, `packages/runtime/scripts/recording-endpoint.ts`. Read state only through `sqlite3 -readonly` on the lane's `--db` file, `--dump-requests` output, and the recording endpoint's log.
- [ ] Save every terminal transcript to `/tmp/swarm-<pr-id>/worker-<n>/<slug>.txt` and return the paths with the report. Remove the worktrees and kill every process the lane started before it reports.

## The file store and the `ThreadState` file methods (M3a-1)

**Depends on.** The design pull request.

**Record kept.** #53 merged without its live-lane transcripts, its perf numbers beyond the 100 MiB write, or its three verdicts in the repo. The boxes left open below have no evidence to check them against. `docs/plans/trail/m3a.tsv` records the gap. The SHAs below are #53's commits before the squash.

**Files.**

- [x] Create `packages/runtime/src/store/migrations/0012_files.ts`, `packages/runtime/src/store/file-path.ts`, `packages/runtime/src/store/FileStore.ts`, and `packages/runtime/src/execution/thread-files.ts`. Evidence: `aba37d2`, `f78aae5`, merged as `2a17b68`.
- [x] Edit `packages/runtime/src/store/sqlite.ts`, `packages/runtime/src/store/database.ts`, `packages/runtime/src/store/model.ts`, `packages/runtime/src/store/schema.ts`, `packages/runtime/src/execution/thread-state.ts`, and `packages/runtime/scripts/store-probe.ts`. Evidence: `aba37d2`, `f78aae5`, `bef559c`.
- [x] Create `packages/conformance/fixtures/files/`, an agent whose tools call each file method from their arguments. Evidence: `e125043`.
- [x] Edit `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, and `packages/conformance/ledger.json`. Evidence: `f6d6fff`, `fd26ee9`.

**Build.**

- [x] Astra commits failing tests first for every rule in design note sections 3 and 4, and failure modes 1, 3, 4, 7, 8, and 10. Store tests use `test/store/contract-fixtures.ts`. Method tests drive `ThreadState` from a tool and from a handle at rest. Evidence: `ee22d79`.
- [x] Add migration `0012_files` with `files` and `file_chunks` as design note section 1 defines them, and register it in `store/sqlite.ts`. Evidence: `aba37d2`.
- [x] Write `store/file-path.ts` as pure functions for parsing, `parent`, `name`, the length limits, and the glob matcher. Evidence: `aba37d2`.
- [x] Write `FileStore` with fenced writes that check `authorize` first and last, deferred read transactions, the cross-thread content-id cleanup, and the 256 MiB transaction limit. Export the helper that writes a pending file inside a caller's transaction, for M3a-2. Evidence: `aba37d2`, `1abda9c`.
- [x] Add `FileStore` to the `Stores` union and replace the fourteen `unavailableAsync` file entries in `thread-state.ts` with `execution/thread-files.ts`. The member inventory in `test/execution/thread-state.test.ts` stays as it is, because the methods remain public. Evidence: `f78aae5`.
- [x] Add `store-probe` lanes `files-roundtrip`, `files-kill-mid-write`, `files-cross-runtime`, and `files-fence`, and a `files-bench` perf command. Evidence: `bef559c`.
- [x] Record design note section 10 items 1, 3, 4, 5, 7, and 8 in `DIVERGENCES.md`. Settle `specification:threads/filesystem:d68feaee`, `d3e6aa89`, `8d80337e`, and `108c7bf5` as `covered` and `a77524c1` as `not-testable`. Advance `specification:threads:a22d57c1`. Move the 15 statements in the note's M3b list to `M3b`. Add and cover note section 11 items 1 to 8. Evidence: `f6d6fff`.
- [ ] Astra's 30-minute reading review checks the fence on every write, path escapes, content-id cleanup across threads, stream behavior after a replace, and that every query names `thread_id`.

**You see.**

- [ ] A tool in the `files` fixture that calls `state.writeFile('/notes/a.txt', 'hello', 'text/plain')` stores a result that carries the returned `FileRecord`, with `path` `/notes/a.txt`, `size` 5, and `storage` `sqlite`. On `main` the same call stores "ThreadState.writeFile is not available in this version of Spindle. It arrives with M3."

**Verify, unit.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [x] `packages/runtime/test/store/files.test.ts` gains the store contract for sections 1, 3, and 4. Run `pnpm vitest run packages/runtime/test/store/files.test.ts`. Evidence: CI on `8921374`, merged as `2a17b68`.
- [x] `packages/runtime/test/execution/thread-files.test.ts` gains every method rule from a tool and from a handle at rest. Run `pnpm vitest run packages/runtime/test/execution/thread-files.test.ts`. Evidence: CI on `8921374`, merged as `2a17b68`.
- [x] The full gate passes. Run `pnpm check`, `bun --bun run check`, and `pnpm fallow`. Evidence: CI on `8921374`, merged as `2a17b68`.

**Verify, live.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked. Ten lanes on `proxied/gpt-6.2-astra:xhigh` at the PR head, per the boot recipe.

- [ ] Lane 1. Regression lane against trunk. Run `spindle run` on the `files` fixture with `--db` and a script that calls `writeFile` then `readFile`, at trunk and at head. Save `regression-trunk-head.txt`. Pass when the trunk transcript shows the "It arrives with M3" refusal and the head transcript shows the record and the same five bytes read back.
- [ ] Lane 2. `node --conditions=spindle-source packages/runtime/scripts/store-probe.ts files-roundtrip` writes 3 files in one process and reads and streams them in a second. Save `roundtrip-node.txt`. Pass when every sha256 printed by the reader equals the writer's.
- [ ] Lane 3. Lane 2 under `bun --conditions=spindle-source`. Save `roundtrip-bun.txt`. Pass when every sha256 printed by the reader equals the writer's.
- [ ] Lane 4. `store-probe files-kill-mid-write --rounds 20` sends SIGKILL during a 100 MiB write, on a database that `files-write` seeded first. Save `kill-mid-write.txt`. Pass when every round leaves the database-wide file and chunk counts unchanged, no orphan chunk, `integrity_check` returning `ok`, and every seeded file reading back with the same sha256.
- [ ] Lane 5. `store-probe files-cross-runtime` writes on Node and reads on Bun, then the reverse. Save `cross-runtime.txt`. Pass when both directions report equal bytes and equal records.
- [ ] Lane 6. A fixture tool builds `/a/b/c.txt` and `/a/d.txt`, then calls `moveFile('/a', '/x/y')` and `renameFile('/x/y', 'z')`. Save `move-subtree.txt`. Pass when `readdirFile('/x/z')` lists `b` and `d.txt`, `statFile('/x/z').name` is `z`, and `statFile('/a')` is `null`.
- [ ] Lane 7. A fixture tool calls `writeFile` with `../x`, `/a/./b`, a path holding NUL, and a 4097-byte path, and `renameFile` with `a/b`. Save `path-escapes.txt`. Pass when each call is refused with an error that names the path rule and `sqlite3` shows no new `files` row.
- [ ] Lane 8. `store-probe files-fence` writes from a flow after another holder took the thread over. Save `fence.txt`. Pass when the write fails with `FlowEnded` and no row changes. Every `store-probe` and `step-probe` command in this plan runs with `--conditions=spindle-source`, because a source file resolves `#platform` and `#runtime` to `dist` without it.
- [ ] Lane 9. A fixture tool writes a 5 MiB file, opens `readFileStream`, reads two chunks, replaces the file, and reads again. Save `stream-replace.txt`. Pass when the first two chunks report `index` 0 and 1 with `totalChunks` 5 and the third read throws the "changed while it was being read" error.
- [ ] Lane 10. A fixture tool calls `findFiles('**/*.json')`, `grepFiles('err(or)?')`, and `getFileStats()` over a seeded tree that includes a dotfile and a binary file. Save `search.txt`. Pass when the paths, line numbers, and counts equal the expected list written in the fixture's README, on Node and on Bun.

**Verify, perf.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [ ] Metric. Median time per step of `step-probe` with no file activity, at trunk and head. Median write and read time of a 100 MiB file at head, which trunk cannot do.
- [ ] Probe. `node --conditions=spindle-source packages/runtime/scripts/step-probe.ts interleaved --rounds 3` in each worktree, alternating trunk and head, and `store-probe files-bench --rounds 3` at head on Node and on Bun, each with `--conditions=spindle-source`.
- [ ] Baseline. Record the trunk step median first.
- [ ] Rule. Reported, not gated, per rule 6 of `docs/plans/milestones.md`. The targets are a head step median within the spread of three trunk rounds, and a 100 MiB write under 2 seconds and read under 200 ms on both runtimes, against the note's measured 315 to 410 ms and 21 to 22 ms. The lane passes when every number is recorded.

**Review gate.** None. The pull request changes no interaction.

**Merge.**

- [ ] Root's clean verdict at the exact head SHA.
- [ ] Bot triage done.
- [ ] Rebased onto current `main` after the verdict, patch id unchanged.
- [x] The owner reports stack-ready. The operator squash-merges with the head SHA pinned. Evidence: squash-merged as `2a17b68` with head `8921374`.

## Store attachments that are new files (M3a-2)

**Depends on.** M3a-1.

**Files.**

- [x] Edit `packages/runtime/src/execution/tools.ts`, `packages/runtime/src/execution/tool-lifecycle.ts`, `packages/runtime/src/execution/messages.ts`, `packages/runtime/src/execution/hooks.ts`, `packages/runtime/src/execution/thread-state.ts`, `packages/runtime/src/execution/prompt-tool.ts`, `packages/runtime/src/execution/handoff.ts`, `packages/runtime/src/execution/step.ts`, and `packages/runtime/src/execution/ThreadSupervisor.ts`. Evidence: `git diff 2a17b68 4195a1d`. `hooks.ts` needed no change, and `Execution.ts` gained the handoff's `attachments` field.
- [x] Edit `packages/runtime/src/store/MessageStore.ts`, `packages/runtime/src/store/RunStore.ts`, and `packages/runtime/src/store/FileStore.ts`. Evidence: `8f28728`, `0200e97`, `b6cfd48`.
- [x] Edit `packages/conformance/fixtures/files/` to add tools that return attachments, a secret, and a handoff entry with `initAttachmentsProperty`. Evidence: `92a78b5`.
- [x] Edit `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, and `packages/conformance/ledger.json`. Evidence: `30482c6`.

**Build.**

- [x] Astra commits failing tests first for design note rules 19 to 25 and failure modes 2, 9, and 11. The tests check what the store holds after a run, including a hook that drops a new file and a hook that rewrites a reference's size. Evidence: `75444c2`.
- [x] Change `storedResult` to return the message and its pending files. Pass them through `commitMessage` to `MessageStore.insertMessage`, which writes those the final attachments name and rewrites their file facts. Evidence: `8f28728`.
- [x] Extend the retry in `tool-lifecycle.ts` to store a result without its files when a file write is refused, per rule 21. Evidence: `bc5cad7`, `da1ad94`.
- [x] Let `queuedMessage` accept `ToolAttachment` entries, and pass pending files from `ThreadSupervisor.admit` to `RunStore.admit`, which writes them in the queue insert's transaction. Evidence: `0200e97`, `8fee77e`, `4195a1d`.
- [x] Resolve `initAttachmentsProperty` through `FileStore` for nested prompts and for handoffs, resolving before `setAgent` in `handoff.ts` and carrying the references to `step.ts`. Delete the synthesized `application/octet-stream` fallback. Evidence: `86f1275`.
- [x] Delete the dropped-file note in `storedResult` and the M3 refusal in `queuedMessage`. Record design note section 10 items 2, 9, 10, and 11. Close `specification:hooks:8e371f2b` and `specification:threads:b7c8285e`, update the test of `specification:prompts:949d0585`, and add and cover note section 11 item 9. Evidence: `30482c6`.
- [ ] Astra's 30-minute reading review checks that no crash leaves a result without its file or a file without its result, that hooks cannot change file facts, and that a refused handoff leaves the owner unchanged.

**You see.**

- [x] A tool that returns a 2 MiB `ToolAttachment` named `chart.png` stores a tool result whose attachment is `{ type: 'file', path: '/attachments/<uuid>', name: 'chart.png', mimeType: 'image/png', size: 2097152 }`, and `state.readFile` on that path returns the same bytes. On `main` the result carries "Spindle dropped the new file chart.png". Evidence: `docs/plans/media/m3a-2/regression-trunk-head.txt`.

**Verify, unit.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [x] `packages/runtime/test/execution/new-attachments.test.ts` gains rules 19 to 25. Run `pnpm vitest run packages/runtime/test/execution/new-attachments.test.ts`. Evidence: CI at `4195a1d`, and `pnpm check` at `b6cfd48`.
- [x] `packages/runtime/test/execution/prompt-tools.test.ts` and `packages/runtime/test/execution/handoff-tools.test.ts` gain the missing-path cases of rule 24. Run both files with `pnpm vitest run`. Evidence: CI at `4195a1d`.
- [x] The full gate passes. Run `pnpm check`, `bun --bun run check`, and `pnpm fallow`. Evidence: `pnpm check`, `bun --bun run check`, and `pnpm fallow` at the final head, 1119 tests on each runtime.

**Verify, live.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked. Ten lanes on `proxied/gpt-6.2-astra:xhigh` at the PR head, per the boot recipe.

- [x] Lane 1. Regression lane against trunk. Run `spindle run --script` with `--db`, with a tool that returns a 2 MiB `ToolAttachment`, at trunk and at head, then read the thread from a second process. Save `regression-trunk-head.txt`. Pass when trunk stores the dropped-file note and head stores the reference and returns bytes whose sha256 equals the tool's. Evidence: `docs/plans/media/m3a-2/regression-trunk-head.txt`, Node and Bun.
- [x] Lane 2. Lane 1's head run under Bun. Save `attachment-bun.txt`. Pass when the sha256 matches and the reference has the decoded size. Evidence: `docs/plans/media/m3a-2/attachment-bun.txt`, Node and Bun.
- [x] Lane 3. A `before_create_message` hook removes the attachment. Save `hook-drops.txt`. Pass when the stored result has no attachment and `sqlite3` shows no row under `/attachments`. Evidence: `docs/plans/media/m3a-2/hook-drops.txt`, Node and Bun.
- [x] Lane 4. A `before_create_message` hook sets the reference's `size` to 1 and `name` to `renamed.png`. Save `hook-rewrites.txt`. Pass when the stored reference has the true size and the name `renamed.png`. Evidence: `docs/plans/media/m3a-2/hook-rewrites.txt`, Node and Bun.
- [x] Lane 5. A tool returns an attachment whose data is not base64. Save `bad-base64.txt`. Pass when the stored result is an error whose text names the file, and no file row exists. Evidence: `docs/plans/media/m3a-2/bad-base64.txt`, Node and Bun.
- [x] Lane 6. A fixture tool first writes a file at `/attachments`, then a second tool returns an attachment. Save `attachments-is-file.txt`. Pass when the second result is stored as an error without files and the run continues to its next step. Evidence: `docs/plans/media/m3a-2/attachments-is-file.txt`, Node and Bun.
- [x] Lane 7. A tool calls `queueMessage` with a new file. Save `queue-new-file.txt`. Pass when `sqlite3` shows a queue payload with a reference and no base64, and the delivered message reads back the same bytes. Evidence: `docs/plans/media/m3a-2/queue-new-file.txt`, Node and Bun.
- [x] Lane 8. A tool returns an attachment whose name contains the fixture's secret. Save `secret-name.txt`. Pass when the stored name shows `[redacted]`, the path is `/attachments/<uuid>`, and a query through SQLite (`node:sqlite` read-only) of every column of the run's `messages`, `files`, and `queue` rows, file metadata included, returns no value that contains the secret. A `grep` of the database file proves nothing, because SQLite can hold a committed value in the WAL or split it across pages. Evidence: `docs/plans/media/m3a-2/secret-name.txt`, Node and Bun.
- [x] Lane 9. A handoff entry's `initAttachmentsProperty` names a missing path. Save `handoff-missing.txt`. Pass when the handoff call stores an error that names the path and `threads.agent_id` is unchanged. Evidence: `docs/plans/media/m3a-2/handoff-missing.txt`, Node and Bun.
- [x] Lane 10. SIGKILL the CLI while it stores a result with a 100 MiB attachment, over 10 rounds. Save `kill-mid-result.txt`. Pass when every round's next process finds neither the result message nor any new file row. Evidence: `docs/plans/media/m3a-2/kill-mid-result.txt`, Node and Bun.

**Verify, perf.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [x] Metric. Median time per step of `step-probe` with no attachments, at trunk and head. Time to store a tool result with a 10 MiB attachment at head, which trunk cannot do. Evidence: `docs/plans/media/m3a-2/perf.txt`.
- [x] Probe. `step-probe interleaved --rounds 3` alternating trunk and head, and a 10 MiB attachment run of the `files` fixture timed three times at head on Node and on Bun. Evidence: `docs/plans/media/m3a-2/perf.txt`.
- [x] Baseline. Record the trunk step median first. Evidence: `docs/plans/media/m3a-2/perf.txt`.
- [x] Rule. Reported, not gated, per rule 6 of `docs/plans/milestones.md`. The targets are a head step median within the spread of three trunk rounds, and the 10 MiB result stored in under 300 ms on both runtimes. The lane passes when every number is recorded. Evidence: `docs/plans/media/m3a-2/perf.txt`.

**Review gate.** None. The pull request changes no interaction.

**Merge.**

- [x] Root's clean verdict at the exact head SHA. Evidence: `docs/plans/trail/reviews/pr-55.md` sections 2 and 5.
- [x] Bot triage done. Evidence: both Codex threads answered and resolved on 2026-12-01.
- [x] Rebased onto current `main` after the verdict, patch id unchanged. Evidence: the branch sits on `2a17b68`, still the tip of `main` on 2026-12-01.
- [x] The owner reports stack-ready. The operator squash-merges with the head SHA pinned. Evidence: squash-merged as `e1f2ed6` at head `c7c73d2`, after GPT-6.2 Astra's PASS at that head.

## Send images in requests (M3a-3)

**Depends on.** M3a-2.

**Files.**

- [x] Edit `packages/runtime/src/execution/assemble.ts`, `packages/runtime/src/execution/llm-history.ts`, `packages/runtime/src/execution/step.ts`, `packages/runtime/src/execution/ThreadSupervisor.ts` (an optional `attachments` field on `send`), and `packages/runtime/src/store/FileStore.ts`. Evidence: `git diff e1f2ed6..a4ee49c`. `step.ts` needed no change.
- [x] Edit `packages/runtime/src/providers/openai-compatible.ts`, `packages/runtime/src/cli/shared.ts`, and `packages/runtime/src/cli/run.ts`. Evidence: `git diff e1f2ed6..a4ee49c`. `run.ts` needed no change, because it prints through `requestText`.
- [x] Edit `packages/runtime/scripts/step-probe.ts` to add `--image`, which attaches a stored PNG to the timed incoming message, and `packages/conformance/fixtures/files/` to add a vision model. Create `packages/runtime/scripts/recording-endpoint.ts` and list it in `.fallowrc.json` beside the other probes. Evidence: `ac86f75`, `dccc8fa`, `96475c7`.
- [x] Edit `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, and `packages/conformance/ledger.json`. Evidence: `8fb476f`, `b81f6d6`.

**Build.**

- [x] Astra commits failing tests first for design note rules 26 to 32. Assembly tests read what reaches `ScriptedProvider`. Wire tests in `openai-compatible.test.ts` read the bodies its injected `fetch` receives, including two sibling calls where the first returns an image. Evidence: `4c0f46d`, 35 cases, 27 failing before the build on Node and Bun.
- [x] Add `packages/runtime/scripts/recording-endpoint.ts`, a chat completions server that replays a script and appends each request body to a log on arrival, for the live lanes. Evidence: `ac86f75`.
- [x] Build rule 26's selection in `assemble.ts`, with the single join of rule 30, and skip the query when no reference is eligible. Evidence: `429975c`, `a88922f`, and fix round 1 `785c1a3`, `a4ee49c`.
- [x] Carry a tool result's image parts in `llm-history.ts` without losing its error envelope, and move them in `assemble.ts` into one labelled `user` message after the group's last result, after the last hook and before the final check. The interrogate pass on 2026-12-01 moved this out of `openai-compatible.ts` (brief section 13). Evidence: `a69fd2a`, and fix round 1 `2f9029b`, `08a489b`.
- [x] Print image data as `<N bytes>` under `--dump-requests`. Evidence: `12963e6`, and fix round 1 `d782a4d`.
- [x] Record design note section 10 item 6. Settle `specification:prompts:aac9da80` as `covered`, and `infrastructure:runtime:a3bd2fbf` and `specification:prompts:49f402d9` as `partial` with a reason that names assistant-perspective images. Close `specification:prompts:149b9d7b` and `infrastructure:runtime:244b7d29`, advance `specification:models:57723af5`, and add and cover note section 11 item 10. Evidence: `8fb476f`, `b81f6d6`. `ledger ok, 984 requirements, 483 covered, 36 partial`.
- [x] Astra's 30-minute reading review checks that a model without `supportsImages` never receives converted image bytes, that a replaced file falls back to a description, and that no message sits between a call and its results. Evidence: the full audit at `80e171c` on GPT-6.2 Astra confirmed all three and found six other defects, fixed in round 1 (`8dc8679..a4ee49c`). Recheck 1 confirmed four and left two, fixed in round 2 (`0f2ae5b..9b1e941`). Recheck 2 confirmed one and found a regression in the dump fix, fixed by the root in `e4cf4ea..d4150f3` without a further recheck, because rule 4 hands the PR to the operator after two rounds.

**You see.**

- [x] With a model that sets `supportsImages: true`, the request after a tool returns a PNG carries the tool message's text, then a `user` message whose content holds `{ "type": "image_url", "image_url": { "url": "data:image/png;base64,..." } }`. On `main` the tool message carries `[image content]` or the attachment description. Evidence: `docs/plans/media/m3a-3/r1-a4ee49c/regression-trunk-head-node.txt` and `-bun.txt`.

**Verify, unit.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [x] `packages/runtime/test/execution/image-context.test.ts` gains rules 26 to 31. Run `pnpm vitest run packages/runtime/test/execution/image-context.test.ts`. Evidence: `pnpm check` and `bun --bun run check` at `a4ee49c`, 1163 tests on each runtime.
- [x] `packages/runtime/test/providers/openai-compatible.test.ts` gains the wire shape of rule 29. Run `pnpm vitest run packages/runtime/test/providers/openai-compatible.test.ts`. Evidence: as above.
- [x] The full gate passes. Run `pnpm check`, `bun --bun run check`, and `pnpm fallow`. Evidence: `pnpm check`, `bun --bun run check`, and `pnpm fallow` pass at `a4ee49c`.

**Verify, live.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked. Ten lanes on `proxied/gpt-6.2-astra:xhigh` at the PR head, per the boot recipe.

- [x] Lane 1. Regression lane against trunk. Run `spindle run` against `recording-endpoint.ts` with the vision model and a tool that returns a PNG, at trunk and at head. Save `regression-trunk-head.txt`. Pass when trunk's next request carries no base64 and head's carries the PNG's bytes in a `user` message after the tool message. Evidence: `docs/plans/media/m3a-3/r0-1f1d8bb/regression-trunk-head-*.txt` (trunk and head) and `docs/plans/media/m3a-3/r1-a4ee49c/regression-trunk-head-*.txt` (head after fix round 1), Node and Bun.
- [x] Lane 2. Lane 1's head run under Bun. Save `image-bun.txt`. Pass when the recorded request decodes to the PNG's sha256. Evidence: `docs/plans/media/m3a-3/r0-1f1d8bb/image-bun-*.txt`, and lane 1 on Bun at `a4ee49c`.
- [x] Lane 3. The same run with `supportsImages` unset. Save `no-vision.txt`. Pass when no recorded request contains the PNG's base64, and the request after the tool result carries the attachment description. Evidence: `docs/plans/media/m3a-3/r0-1f1d8bb/no-vision-*.txt`, Node and Bun, at `1f1d8bb`. Not rerun after fix round 1, whose selection change leaves a model without `supportsImages` on the same early return. Test 2 covers it at `a4ee49c`.
- [x] Lane 4. `recentImageThreshold: 1`, then two more user messages. Save `threshold.txt`. Pass when the latest request carries the description only. Evidence: `docs/plans/media/m3a-3/r0-1f1d8bb/threshold-*.txt`, Node and Bun, at `1f1d8bb`. Not rerun after fix round 1. Test 4 covers the window at `a4ee49c`.
- [x] Lane 5. A tool replaces the PNG with different bytes of the same length before the next request. Save `replaced-file.txt`. Pass when the next request carries the description and neither version's bytes. Evidence: `docs/plans/media/m3a-3/r1-a4ee49c/replaced-file-*.txt`, Node and Bun.
- [x] Lane 6. Two sibling calls, the first returning an image. Save `siblings.txt`. Pass when both tool messages come before the `user` message that holds the image. Evidence: `docs/plans/media/m3a-3/r1-a4ee49c/siblings-*.txt`, Node and Bun.
- [x] Lane 7. A tool returns an error with an image attachment. Save `error-image.txt`. Pass when the tool message keeps the error text and the image follows in a `user` message. Evidence: `docs/plans/media/m3a-3/r1-a4ee49c/error-image-*.txt`, Node and Bun.
- [x] Lane 8. Lane 1 with `--dump-requests`. Save `dump-requests.txt`. Pass when the dump shows `<N bytes>` with the true size and no base64 run longer than 64 characters. Evidence: `docs/plans/media/m3a-3/r1-a4ee49c/dump-requests-*.txt`, Node and Bun.
- [x] Lane 9. The `sides` fixture with two prompt sides, where side A's message carries an image. Save `assistant-perspective.txt`. Pass when side A's own request shows the description in its assistant message and side B's request shows the image in a user message. Evidence: `docs/plans/media/m3a-3/r1-a4ee49c/assistant-perspective-*.txt`, Node and Bun, with the `vision_pair` agent of the `files` fixture (brief section 2).
- [x] Lane 10. A `prefilter_llm_history` hook adds an image part with `supportsImages` unset, and puts the fixture's secret in that part's `mediaType`. Save `prefilter-image.txt`. Pass when the recorded request carries the hook's image bytes, so the conversion rules did not filter it, and shows `[redacted]` where the secret was, so the final check still ran. Evidence: `docs/plans/media/m3a-3/r1-a4ee49c/prefilter-image-*.txt`, Node and Bun.

**Verify, perf.** Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.

- [x] Metric. Median time of a single step whose request carries one eligible image, at seed 0 and at seed 5000, at head. Median time of a single step with no image, at seed 0 and at seed 5000, at trunk and at head. Evidence: `docs/plans/media/m3a-3/r1-a4ee49c/perf.txt`.
- [x] Probe. Add `--image` to `step-probe`. It writes one PNG with `FileStore` before the timer starts and attaches its reference to the incoming `go` message that the timed step delivers. `ThreadSupervisor.send` gains an optional `attachments` field for this, passed into the `QueueMessageInput` that it already builds. The seeded history is identical with and without `--image`. Seed 0 has no earlier rows, and seed 5000 alternates user and assistant rows as today. The image therefore sits on the newest message, in the user perspective, at both seeds. On each runtime, run `step-probe run --steps 1 --seed 0` and `--seed 5000` five times each, interleaved across three setups. They are head with `--image`, head without it, and trunk without it. Each image run checks that the recorded request carries the PNG's bytes and fails if it does not. Evidence: `dccc8fa`, and `docs/plans/media/m3a-3/r1-a4ee49c/perf.txt`, every image run `ok`.
- [x] Baseline. Record trunk's single-step medians at seed 0 and at seed 5000 first, on each runtime. Evidence: `docs/plans/media/m3a-3/r1-a4ee49c/perf.txt`.
- [x] Rule. Gated, because this is the guard rule 6 keeps. Head's image median at seed 5000 divided by its image median at seed 0 may not exceed trunk's seed 5000 median divided by its seed 0 median by more than the spread of trunk's five rounds. Head's no-image medians against trunk's at each seed are reported, not gated. Evidence: `docs/plans/media/m3a-3/r1-a4ee49c/perf.txt`. PASS on Node (head ratio minus trunk ratio -0.149, spread 0.454) and Bun (0.094, spread 0.164). The machine was loaded, so the margins are soft. The run at `1f1d8bb` also passed, in `docs/plans/media/m3a-3/r0-1f1d8bb/perf.txt`.

**Review gate.** None. The pull request changes no interaction. Lane 8 records the one changed output, `--dump-requests`.

**Merge.**

- [ ] Root's clean verdict at the exact head SHA.
- [x] Bot triage done. Evidence: the one Codex thread, answered with `785c1a3` and resolved on 2026-12-01.
- [ ] Rebased onto current `main` after the verdict, patch id unchanged.
- [ ] The owner reports stack-ready. The operator squash-merges with the head SHA pinned.

## Close the program

- [ ] Every box above is checked with its evidence. Not yet: M3a-3's merge boxes wait on the operator, and the arming boxes were never checked in this file.
- [x] Every statement that design note section 11 settles is out of `planned`, and the 15 copying statements carry `M3b` with a reason that names the child thread. Evidence: no ledger entry is `planned` for M3a, and the 15 are `planned` for M3b.
- [x] Every partial statement that design note section 11 lists names its remaining milestone, or is `covered`. Evidence: `specification:threads:a22d57c1` names M4 and M7, `specification:models:57723af5` names M7, and `b96e787` says that no milestone owes the rest of `infrastructure:runtime:a3bd2fbf` and `specification:prompts:49f402d9`, which wait on the package.
- [x] `docs/plans/milestones.md` records what M3a cost, in pull requests and in days, against this plan's three. Evidence: `f75f1af`.
- [ ] Reply to the operator with the report the execution playbook names.

## Appendix A. Prototype evidence

- **SQLite BLOB chunks on both runtimes.** A throwaway probe, `packages/runtime/scripts/blob-probe.ts`, ran twice on 2026-11-29 from `d7155ef` with `node --conditions=spindle-source` and `bun --conditions=spindle-source`, and was deleted after the runs. Its first version checked one byte in every 4096 and the total length, and timed only committed transactions. The second version, whose numbers the note gives, wrote random 64 KiB to 100 MiB files in 256 KiB, 1 MiB, and 4 MiB chunks through `SqliteLive` with `synchronous = FULL`. Every read on Node and on Bun matched the written bytes by sha256. A transaction failed after 50 of 100 chunks and a process killed with SIGKILL after 50 of 100 chunks each left zero rows, and `PRAGMA integrity_check` returned `ok` after the kill. Two runs per runtime, so differences under 2x are noise. Power loss and a full disk stay untested.
- **Glob matching.** `path.posix.matchesGlob` on Node 26.13 and Bun 1.4.5 returned different answers for `a/.h.json` against `**/*.json`, false on Node and true on Bun. That settled design note rule 15.
- **Unproven.** That real chat completions endpoints accept a tool result's images in the following `user` message, rule 29. M3a-3's live lanes use a fake endpoint, so the owner also runs lane 1 once against a real vision endpoint when the operator supplies one, and records the result.
- **Unproven.** The cost of rule 30's join with many stored images. M3a-3's perf box measures one image.

## Appendix B. Alternatives rejected

- **A directory on disk per thread.** It has no home under `:memory:`, needs its own crash recovery against SQLite, and adds `FileSystem` to the services `ThreadState` runs with.
- **One BLOB per file.** It forces a whole file into memory on every read and makes `readFileStream` a copy, not a stream.
- **The attachment name in its path.** Redaction changes the name but not the path, so a secret in a name would reach storage. Review found this.
- **Keeping a file's `id` across a replace.** A reference could then not tell a replaced file from the one it named. Review found this.
- **`path.matchesGlob`.** Node and Bun disagree, and core code may not import `node:path`.
- **An image decoder for thumbnails and dimensions.** It adds a dependency for one method that the package lets return `null`.
- **`file` content parts for every attachment.** No model capability says a model accepts them.
- **Copying files to child threads in M3a.** Nothing would call the copy before M3b.

## Appendix C. Risks

- **The write lock under a large transaction.** M3a-1. A 256 MiB write holds SQLite's lock near a second, by the probe. The owner watches lane 4 and the perf box, and lowers the limit if a write approaches the 5-second `busy_timeout` on either runtime.
- **Pending files through the insert path.** M3a-2. `commitMessage` and `insertMessage` carry the M2b redaction and hook rules, and a new parameter can bypass one. The reading review and lanes 3, 4, and 8 watch this.
- **Handoff ordering.** M3a-2. Resolving references before `setAgent` touches the ownership boundary that M2b-4 settled. The reading review checks it against `docs/design/thread-ownership.md`.
- **Message order in requests.** M3a-3. The extra `user` message must not split a tool group, or providers reject the request and the final check refuses it. Lane 6 watches this.
- **Shared merge points.** Every pull request edits `ledger.json` and `DIVERGENCES.md`, and M3a-2 and M3a-3 edit `assemble.ts` and `tools.ts`. Running them in order keeps conflicts to rebases.

## Appendix D. Links and reading list

- Read `docs/design/thread-files.md`, `docs/design/thread-ownership.md`, `docs/design/secrets.md` section 3, and `docs/design/message-invariants.md` before editing.
- M3a-2 gets `~/.agents/skills/how/SKILL.md` before its build, because it changes two transactions and the handoff path. M3a-3 gets `~/.agents/skills/interrogate/SKILL.md` on rule 29's message order.
- The decision trail follows `~/.agents/skills/show-me-your-work/SKILL.md` and lives in `docs/plans/trail/m3a.tsv`.
- The spec text is pinned in `packages/conformance/spec.lock.json`, and `scripts/spec-requirements.mjs` fetches it.
