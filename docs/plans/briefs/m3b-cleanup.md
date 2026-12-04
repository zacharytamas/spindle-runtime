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

## Fix round 1 (after the reading review of `094512d9`)

Astra's reading review found five blocking findings. Codex left one P1 thread that is the same as finding 2. Each rule below is written as a definition, not as a list of cases. Each fix gets a failing test first. Astra's probes in `/private/tmp/spindle-pr76-read.78FVorJr/packages/runtime/test/execution/review-*.test.ts` are the starting point.

- **F1 · An entry leaves the queue only after everything that can refuse it has succeeded.** For a `runAgent` entry, that means the agent scope and the selected side's setup, provider setup included. A failure at any of those steps leaves the entry queued, as D2 says. (Finding 1.)
- **F2 · What gets stored is what gets checked.** The secret-path check reads the canonical path that will be persisted, not the path the writer typed. Every fact taken from a file row is redacted with the writer's live secret set before it is stored. This holds on every path that stores a reference: tool and hook writes, human admission, `queueMessage`, and delivery. (Finding 2 and the Codex thread, and finding 3.)
- **F3 · Rule 25's exemption is counted per occurrence.** Each reference already stored on the message or queue row exempts at most one identical reference. Any other reference is new and is checked. (Finding 4.)
- **F4 · One commit rule for a child's result.** Live completion and crash recovery store the same message for the same committed wait and the same hook output. Both compare against the committed wait in the same way, and both send added or changed references through D1's check. Recovery never inserts a reference that bypasses that check. (Finding 5.)
  - **Decided in the fix.** D1 exempts only references already stored on the message being written, and a wait's answer is not that message. So every reference of the answer is new on the tool result, and both sides check it. When the parent's hook deletes the copy, both store live completion's outcome: an error that keeps the child's text, drops the reference, and says why under rule 21.

## Fix round 2, the last under rule 4 (after the recheck of `f4651820`)

The recheck confirmed F1, F3 and the deleted-copy case of F4. It also found three cases where a store write checks or redacts with too small a secret set:
- a retained handle whose set is stale (recheck item 2);
- a human send whose settings inherit their secrets from the supervisor's defaults (item 3);
- recovery, which rebuilds its set from thread rows alone and so misses instance values (item 5). Before round 1, recovery kept the safe MIME type, so this one is a regression.

One rule covers all three.

- **F5 · A store write checks and redacts with the full set at commit.** The full set is the union of:
  - the writer's live set;
  - every value the thread has classified, read in the commit's transaction, the way crossings already read it with `classifiedAt`;
  - the instance values;
  - the secrets of the effective settings, the supervisor's defaults included.

  Human admission, handle and tool `queueMessage`, delivery, message writes and recovery all reach `pendingFiles` with this set. Recovery builds the same set the live path would.

**Declined: recheck item 6.** Two stored references, A and B, name the same file. A hook classifies both labels, deletes the file, and returns `[A, A]`. After redaction this is indistinguishable from returning `[A, B]`, which rule 25 allows. Two references to that file were stored before, and the same two are stored after, with the same redacted labels. No data is wrong, lost or leaked, so this is a note.
