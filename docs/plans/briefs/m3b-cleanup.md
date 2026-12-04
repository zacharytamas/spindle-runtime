# M3b cleanup · Stored references name real files, and a queued agent switch survives a setup error

**Base.** `main` at `e09a182f`.

**Spec.** The spec text is in `~/Development/github.com/standardagents/spec/content/0.2.0`. Read it alongside `@standardagents/spec` 0.45.13.

**Scope.** Rule 4 of `docs/plans/milestones.md` gives each milestone one cleanup pull request when it closes. This is M3b's, and it is small on purpose. It takes the one partial statement M3b can still close, plus item 1 of the follow-up list, because that item loses queued work. The lead decided the rest of the follow-up list stays open. M3b-6, relayed handles, is a separate pull request.

**Who does what.**
- **Failing tests first:** GPT-6.2 Astra.
- **Build:** Claude Opus 5.5, until the tests pass.
- **Reading review:** Astra, at the code-ready head.

Rule 4 decides what blocks.

## Rules every agent follows

These are word for word the rules in M3b-3's brief (`docs/plans/briefs/m3b-3.md`, "Rules every agent follows"):
- clean room, and no Grok;
- Effect v4;
- the platform folder;
- imports;
- the trust boundary;
- structure;
- light checks;
- no process left behind;
- commits.

Rules specific to this pull request:
- **Do not stage** `pnpm-lock.yaml`, `pnpm-workspace.yaml`, or anything under `.claude/`. They are the operator's local edits.
- **Hotspots.** Give `thread-state.ts` and `assemble.ts` no new responsibility.

## D1 · A stored reference names a file in the writer's tree

`specification:threads/messages:fabe486e` (Messages section 1.2, MUST) says: "An attachment is a file in the thread's file system that a message references."

Today rule 20 of `docs/design/thread-files.md` stores a reference that names no pending file exactly as a tool or hook wrote it, with no check. This PR replaces that last sentence of rule 20:

- **The check.** When a message or a queue entry commits, every reference it adds must name a file, not a directory, in the writing thread's tree. The check runs inside the commit's transaction, after `before_create_message`, in `pendingFiles` in `store/FileStore.ts`. Both `MessageStore` and `RunStore.admit` already call that function.
- **The facts.** The store rewrites the reference's `id`, `size`, `mimeType`, `width` and `height` from the file's row, as rule 20 already does for a pending file. `name` and `description` stay as written.
- **The refusal.** A reference that names a missing path or a directory is refused with `FileRefused`, and its message names the path. Each caller already handles that error:
  - a tool result becomes an error result under rule 21;
  - `queueMessage` rejects under rule 23;
  - any other write rejects with the error.
- **Already stored is left alone.** A reference already stored on the message being updated passes unchanged, even when its file has since been moved or deleted (rule 25). Only references the write adds or changes are checked.
- **Edit the note.** Change rule 20 in `docs/design/thread-files.md` to say this, and change the ledger entry to `covered`.

## D2 · A queued agent entry is taken only after its scope is prepared

In `execution/step.ts`, `dispatch` consumes a queued `runAgent` entry before it calls `prepareAgentScope`. If setup then fails, the entry is gone, and the switch it asked for never happens. This was already true on `main` (#73 review, finding 6).

- **The fix.** Prepare the scope first, from the head entry's `agentName`, and consume the entry only after preparation succeeds.
- **When setup fails.** The run settles as a setup error does today. The entry stays queued and behaves like any other entry that a failed run leaves behind: the next admission or recovery takes it. A setup failure must not start a new run by itself, so it cannot loop.
- **What stays the same.** When setup succeeds, the order, `recordTaken`, and the uninterruptible consume do not change.

## Tests (Astra, written first)

- **D1:**
  - A tool result, a `before_create_message` hook, a same-thread `queueMessage`, and `injectMessage` each add a reference to a missing path, and each is refused with that caller's outcome.
  - A directory path is refused.
  - A reference with stale facts is stored with the file's facts.
  - An `updateMessage` that keeps a reference to a file deleted since then succeeds.
  - A test that today invents a reference to a file that does not exist is fixed in its setup, not in what it asserts. Each such change gets a line in the PR description.
- **D2:**
  - A `runAgent` whose target agent fails setup leaves the entry queued, and the run fails with `fatal_error`.
  - A second admission after the registry is fixed takes the entry and runs the target agent.
  - No new run starts without that second admission.

## Files

- **Source:** `store/FileStore.ts`, `execution/step.ts`, and only where a caller's refusal path needs it, `execution/messages.ts` or `execution/tools.ts`.
- **Tests:** test files under `packages/runtime/test/`.
- **Docs and ledger:**
  - `docs/design/thread-files.md`, rule 20;
  - `packages/conformance/ledger.json`, the `fabe486e` entry only;
  - in `docs/plans/milestones.md`, remove follow-up item 1 and the cleanup's `fabe486e` bullet.

**Checks:** `pnpm check`, `bun --bun run check` and `pnpm fallow` once, before the push.
