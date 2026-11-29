# Thread files and attachments (M3a)

Written on 2026-11-29, from `main` at `d7155ef`. The scope comes from `docs/plans/milestones.md`, and the design rules come from `docs/design/thread-files.md`.

M3a closes when the 8 statements that section 11 of the design note settles are out of `planned`, the 15 attachment-copying statements carry milestone `M3b` with a reason that names the child thread, and every partial statement that section 11 lists has been updated.

## How to read this

- A box is checked only when the thing it names is true on `main`.
- The seven rules of `docs/plans/milestones.md` apply. The ones that shape this plan are short stacks, tests before the build, a structure bar in every brief, and review depth by risk.
- The three code pull requests run in order, and each starts from `main` after the one before it lands. M3a-2 and M3a-3 both need M3a-1's store. M3a-3 does not need M3a-2, but the two change `assemble.ts` and `tools.ts` near each other, so they do not run side by side.

## Program checklist

### Order and limits

- [ ] At most three pull requests are open at a time. The design pull request lands first. Each code pull request is based on `main` and starts when the one before it has landed.
- [ ] Only M3a-1 adds a SQLite migration. Before writing it, the builder checks `packages/runtime/src/store/migrations/` on `main` and takes the next number, `0012` at the time of writing.
- [ ] A pull request that lands after another is rebased onto `main` by its owner or by the root. `ledger.json`, `DIVERGENCES.md`, `thread-state.ts`, and `assemble.ts` are the shared merge points.

### Roles

- [ ] Claude Opus 5.5 builds. GPT-6.2 Astra writes the failing tests that come before each build and reads what the risk of the change calls for. Each pull request names both, so the roles stay checkable.
- [ ] The Astra writer commits failing tests first, from `docs/design/thread-files.md` and the spec text. The Opus builder implements until they pass, and records in the pull request the reason for any test it changes.
- [ ] Every brief is committed under `docs/plans/briefs/` before its build starts. Each names the modules the pull request may touch, the shared state it may change, and a cap of 60 lines per function.
- [ ] Every brief carries the clean-room rule, the Effect v4 rule, the platform-folder rule, the light-check rule, and the rule that no process is left behind.

### Checks, for every pull request

- [ ] One test file while iterating. The full `pnpm check` and `bun --bun run check` once at the end.
- [ ] `pnpm fallow` reports no issue.
- [ ] A pull request that adds a curated statement to `requirements.extra.json` refreshes `requirements.json` with `node scripts/spec-requirements.mjs --refresh` in the same commit.
- [ ] The ledger changes only for the statements the pull request names.
- [ ] An independent verifier, which did not write the code, passes the exact head before merge. A new head gets a new verdict.
- [ ] Bot threads are read against the head, answered, and resolved before the root reports the pull request ready.

## The file store and the `ThreadState` file methods (M3a-1)

**Dependency.** The design pull request.

**Review depth.** High risk, because it adds durable state and a migration. Astra writes failing tests first, and a 30-minute Astra reading review follows the build.

**Modules it may touch.** `packages/runtime/src/store/migrations/0012_files.ts` (new), `packages/runtime/src/store/file-path.ts` (new), `packages/runtime/src/store/FileStore.ts` (new), `packages/runtime/src/store/sqlite.ts`, `packages/runtime/src/store/database.ts`, `packages/runtime/src/store/model.ts`, `packages/runtime/src/store/schema.ts`, `packages/runtime/src/execution/thread-files.ts` (new), `packages/runtime/src/execution/thread-state.ts`, `packages/runtime/scripts/store-probe.ts`, `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, `packages/conformance/ledger.json`, and tests.

**Shared state it may change.** New SQLite tables `files` and `file_chunks`, and the `Stores` union, which gains `FileStore`.

**Ledger.** Settles `specification:threads/filesystem:d68feaee`, `d3e6aa89`, `8d80337e`, and `108c7bf5` as `covered`, and `a77524c1` as `not-testable`. Advances `specification:threads:a22d57c1`. Moves the 15 statements in the design note's M3b list to `M3b`. Adds design note section 11 items 1 to 8 to `requirements.extra.json` and covers them.

- [ ] Astra commits failing tests first for every rule in design note sections 3 and 4 and failure modes 1, 3, 4, 7, 8, and 9. Store tests use the fixtures in `test/store/contract-fixtures.ts`, and method tests drive `ThreadState` from a tool and from a handle at rest.
- [ ] Add migration `0012_files` with `files` and `file_chunks` as design note section 1 defines them, and register it in `store/sqlite.ts`.
- [ ] Write `store/file-path.ts` as pure functions for parsing, `parent`, `name`, and the glob matcher. Nothing in it imports Effect services.
- [ ] Write `FileStore` with fenced writes through `authorize` and reads through the gate `readEnv` uses. The content-id cleanup runs in every transaction that drops a reference. The row helpers that write a file and its chunks are exported for M3a-2's transactions.
- [ ] Replace the fourteen `unavailableAsync` file entries in `thread-state.ts` with `execution/thread-files.ts`, and remove each method from the `methods` list in `test/execution/thread-state.test.ts`.
- [ ] Add `store-probe` lanes `files-roundtrip` (write in one process, read and stream in a second), `files-kill-mid-write` (SIGKILL inside a write of 100 MiB, after which a new process finds no row and no chunk), and `files-cross-runtime` (write on Node and read on Bun, then the reverse).
- [ ] Record design note section 10 items 1, 3, 4, 5, 7, and 8 in `DIVERGENCES.md`.
- [ ] The Astra reading review checks the fence on every write, path escapes, content-id cleanup, stream behavior after a replace, and that every query names `thread_id`.

**Live check.** The three new `store-probe` lanes pass on Node and on Bun.

**Perf check.** `store-probe bench-interleaved` and `step-probe interleaved` at `main` and at the head, reported in the pull request. A step that stores no file runs no new statement, so a step that slows by more than the noise of three interleaved rounds is a finding.

## Attachments that are new files (M3a-2)

**Dependency.** M3a-1.

**Review depth.** High risk, because it changes the transaction that stores a tool result and the queue entry. Astra writes failing tests first, and a 30-minute Astra reading review follows the build.

**Modules it may touch.** `packages/runtime/src/execution/tools.ts`, `packages/runtime/src/execution/tool-lifecycle.ts`, `packages/runtime/src/execution/messages.ts`, `packages/runtime/src/execution/hooks.ts`, `packages/runtime/src/execution/thread-state.ts`, `packages/runtime/src/execution/prompt-tool.ts`, `packages/runtime/src/store/MessageStore.ts`, `packages/runtime/src/store/RunStore.ts`, `packages/runtime/src/store/FileStore.ts`, `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, `packages/conformance/ledger.json`, and tests.

**Shared state it may change.** Rows in `files` and `file_chunks` written inside the transactions of `MessageStore.insertMessage` and of the queue insert. No migration.

**Ledger.** Closes `specification:hooks:8e371f2b` and `specification:threads:b7c8285e`. Keeps `specification:prompts:949d0585` covered with its test updated for rule 23. Adds design note section 11 item 9.

- [ ] Astra commits failing tests first for design note rules 19 to 24 and failure mode 2. The tests check what the store holds after a run, including a hook that drops a new file, which must leave no file row.
- [ ] Change `storedResult` to return the message and its pending files, and pass the pending files through `commitMessage` to `MessageStore.insertMessage`, which writes those the final attachments still name.
- [ ] Let `queuedMessage` accept `ToolAttachment` entries and write them in the queue insert's transaction.
- [ ] Resolve `initAttachmentsProperty` paths through `FileStore`, and delete the synthesized `application/octet-stream` fallback and its divergence entry.
- [ ] Delete the dropped-file note in `storedResult` and the M3 refusal in `queuedMessage`. Update design note section 10 items 2, 9, and 10 in `DIVERGENCES.md`.
- [ ] The Astra reading review checks that a crash cannot leave a result without its file or a file without its result, and that a hook's final attachments decide what is written.

**Live check.** `spindle run` against a fake chat completions endpoint, with a fixture tool that returns a 2 MiB `ToolAttachment` and `--db` on a file. A second `spindle` process reads the thread back, and the stored reference's path holds the same bytes. Run once on Node and once on Bun.

**Perf check.** `step-probe interleaved` at `main` and at the head, reported. A step whose tool returns no file must stay within the noise of three interleaved rounds.

## Images in requests (M3a-3)

**Dependency.** M3a-1.

**Review depth.** Medium risk, because it reads a network-facing request shape. Astra writes failing tests first, and a 30-minute Astra reading review follows the build.

**Modules it may touch.** `packages/runtime/src/execution/assemble.ts`, `packages/runtime/src/execution/llm-history.ts`, `packages/runtime/src/execution/step.ts`, `packages/runtime/src/providers/openai-compatible.ts`, `packages/runtime/src/store/FileStore.ts`, `packages/runtime/src/cli/shared.ts`, `packages/runtime/src/cli/run.ts`, `packages/conformance/DIVERGENCES.md`, `packages/conformance/requirements.extra.json`, `packages/conformance/requirements.json`, `packages/conformance/ledger.json`, and tests.

**Shared state it may change.** None. Assembly reads `files` and `file_chunks` only.

**Ledger.** Settles `infrastructure:runtime:a3bd2fbf`, `specification:prompts:49f402d9`, and `specification:prompts:aac9da80` as `covered`. Closes `specification:prompts:149b9d7b` and `infrastructure:runtime:244b7d29`. Advances `specification:models:57723af5`. Adds design note section 11 item 10.

- [ ] Astra commits failing tests first for design note rules 25 to 31. The tests check what reaches the provider, using `ScriptedProvider` for assembly and a fake chat completions endpoint for the wire shape of rule 28.
- [ ] Build the image selection of rule 25 in `assemble.ts`, reading bytes in one `FileStore` query per assembly.
- [ ] Send a tool result's image parts in a following `user` message in `openai-compatible.ts`, in place of `[image content]`.
- [ ] Print image data as `<N bytes>` under `--dump-requests`.
- [ ] Record design note section 10 item 6 in `DIVERGENCES.md`.
- [ ] The Astra reading review checks that a model without `supportsImages` never receives image bytes, that a moved or replaced file falls back to a description, and that no request carries more than `recentImageThreshold` messages' images.

**Live check.** `spindle run` against a fake chat completions endpoint that records each request on arrival, with a model that sets `supportsImages: true`, a tool that returns a PNG, and `recentImageThreshold: 1`. The first request after the tool carries the image in a `user` message after the tool message. A request two messages later carries the description only. The same run with `supportsImages` unset carries descriptions only. Run once on Node and once on Bun.

**Perf check.** `step-probe run --seed 0` and `--seed 5000` at the head, with one stored image in the seeded history. The time per step must not grow with the seed beyond the noise of three rounds.

## Close the program

- [ ] Every statement that design note section 11 settles is out of `planned`, and the 15 copying statements carry `M3b`.
- [ ] Every partial statement that design note section 11 lists names its remaining milestone, or is `covered`.
- [ ] `docs/plans/milestones.md` records what M3a cost, in pull requests and in days, against this plan's three.

## Not in M3a

- Copying files between a parent thread and a child thread, and the 15 statements that describe it, owned by M3b.
- Deleting a thread's files with the thread, owned by M5's delete route.
- Storing a client's upload and serving `GET .../fs/{path}`, owned by M5.
- Thumbnails, file content parts other than images, and image decoding.
- At-rest encryption of file bytes, which waits for the same key boundary as `thread_env`.
