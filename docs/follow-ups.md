# Open work

Use this list for unresolved decisions and engineering follow-ups. Keep the original IDs so review discussions remain searchable. Remove an item when a test, a documented limit, or an explicit decision settles it.

The [conformance ledger](../packages/conformance/ledger.json) owns requirement status. See [DIVERGENCES.md](../packages/conformance/DIVERGENCES.md) for interpretations and limits. Revisit the Users requirements when the Users page leaves Draft. In the ledger, `later` tracks that dependency. A partial entry with `none` has no scheduled milestone. Its reason identifies the missing capability, upstream change, or spec conflict.

The [subagent design](design/subagents.md#17-scope) records optional features outside current scope, including idle child archival and the immediate bootstrap model pass.

## Decisions

- **Public release.** Choose a release version before publishing. The [runtime package](../packages/runtime/package.json) still declares `0.0.0`.
- **Takeover scope.** Should a command wait for all work its supervisor took over, or only the addressed subtree? [The quiet check](../packages/runtime/src/execution/tree-work.ts) checks the subtree and all local runs. A decision needs a test with two subtrees and outstanding work in only the other one. See [PR #60](https://github.com/zacharytamas/spindle-runtime/pull/60).
- **Direct prompt calls.** Decide whether a hook or an at-rest handle should acquire a durable caller for a nested prompt. The current [caller diagnostic](../packages/conformance/DIVERGENCES.md) prevents an unparented invocation. Any replacement needs to define how history and deletion treat that caller.

### CLI and provider decisions

- **Remote delivery.** When another process handles a queued [send](../packages/runtime/src/cli/run.ts), the owner prints the reply. The waiting sender reports status and prints no reply. Decide whether the sender should also replay the reply. If so, check for duplicate output when ownership changes.
- **Scripted reasoning.** The [script provider](../packages/runtime/src/providers/script.ts) returns scripted reasoning in both `stream` and `generate` even with `reasoning.exclude` enabled. Decide whether scripts should reproduce the supplied response exactly or honor that option.
- **Environment diagnostics.** [Definition defaults precede instance values](design/secrets.md). Decide whether the CLI should explain when a default wins without printing either value.
- **Tool limits.** [The CLI](../packages/runtime/src/cli/shared.ts) accepts hexadecimal seconds and keeps the last general `--tool-timeout`. It rejects duplicate limits for a named tool. Decide whether both forms should follow the same rules.
- **Retry delays.** [HTTP parsing](../packages/runtime/src/providers/http.ts) accepts `0x10` as 16 seconds through `Number`. Decide which numeric spellings to accept. [Provider tests](../packages/runtime/test/providers/openai-compatible.test.ts) deliberately accept fractional seconds.

## Earlier reports to verify

These reports come from the [M1 follow-ups](https://github.com/zacharytamas/spindle-runtime/blob/a6e51b2a9303c7a63b9f6da262f2740ddb6b50c4/docs/plans/trail/m1-followups.md) and the [ownership audit](https://github.com/zacharytamas/spindle-runtime/blob/a6e51b2a9303c7a63b9f6da262f2740ddb6b50c4/docs/plans/trail/m1-6-audit-c.md#follow-ups). The remaining questions need a reproduction before changing behavior.

- **Nested writes.** Start an unawaited `injectMessage` and pause it before its create hook enters. Can the hook start after settlement and perform outside work? The [nested write test](../packages/runtime/test/execution/tool-timeout.test.ts) waits for entry before the tool returns. Also check that a hook past its deadline cannot commit after settlement.
- **Provider cancellation.** Can a new request overlap a cancelled provider whose `stream()` or `next()` ignores the signal? The [iterator cleanup tests](../packages/runtime/test/execution/call.test.ts) cover a stalled `return()` on failure. Check cancellation before the provider returns an iterator and during a pending read.
- **Tool result replacement.** [Result storage](../packages/runtime/src/execution/tool-lifecycle.ts) retries an unreadable result with an error. Count `before_create_message` calls when the first attempt fails during commit. If hooks see both drafts, document when hook authors should expect a second call.
- **Settlement.** Force a database error before a settlement commits. Verify that retrying the transaction settles the run and delivers queued work only once.
- **Chat under backpressure.** Stall the stdout reader during a transcript write and check whether Ctrl-C still works. During a remote wait, check the [poll loop](../packages/runtime/src/cli/chat.ts) with the consumer stalled. It should wait for acknowledgement before issuing another poll.

## Engineering follow-ups

The IDs below come from the [original reviews and triage](https://github.com/zacharytamas/spindle-runtime/blob/a6e51b2a9303c7a63b9f6da262f2740ddb6b50c4/docs/plans/milestones.md#follow-up-list). Some describe test gaps or limits outside supported configurations. Recheck the cited scenario before changing runtime behavior.

### Chat and delivery

- **M3b-3.** In `spindle chat`, a human on side A, or a question that another process revised, can receive a prompt that does not show the question. The fix is to classify with the child's own definitions, check the content at admission, and pick the question by role (#66).
- **M5-1.** In `server/hub.ts`, synchronous `state.emit` flushes from the event queue before the hub fiber drains `temp.frames`. A row committed just before a synchronous `emit` can arrive after that event. Ordering them requires sequence watermarks on captured rows (#122).

### Store and configuration

- **M4-2.** The converted C41 receipt and singleton tests in `relayed-audit-fixes.test.ts` prove one call or admission, but their data do not tell the recipients' policies apart. A recipient-specific marker would test what their titles claim (#87).
- **M4-3.** `marked` in `store/database.ts` wraps only `withTransaction`. A top-level `sql.safe.withTransaction` would open an unmarked transaction, and an `afterCommit` callback still sees the mark. No store uses either route (#87).
- **M4-5.** The four rule-30 witnesses run on `asOpened`, which keeps a SQL client visible, so they passed against the transaction-detection defect. Only `config-snapshot-cli.test.ts` runs on the real `openDatabase` (#87).
- **M4-14.** The probes and their tests open a database in 21 places, each pairing a filename for the key with one for the connection. A probe also opens SQLite before it reads the key, so a refused probe leaves an empty file, and on Bun its error output loses the message. One store fixture in `scripts/store-fixtures.ts` would fix all three (#88).
- **M4-19.** A tree's sealed classifications only grow. A value no source classifies any more stays redacted for that tree, which over-redacts, and the root's envelope grows with every distinct value its admissions carried.
- **M4-20.** A claim adds its tree's classifications to the set its run redacts with. When that set is the supervisor's default printing set, the values join it for the process's life. `serve` passes no default set, and a command's set ends with the command, but an embedder's long-lived supervisor with a default set would grow it, against [server rule 24](design/server.md).
- **M4-23.** A refused bootstrap create's input, written and then removed in its own transaction, can stay in a free page of the database file until SQLite reuses the page or the file is vacuumed. The values are never in a live row.

### Code execution and type generation

- **Compiler configuration.** The witness for `e48717f9` exercises syntax and import rewriting. Add a negative control with a host-only `paths` or `baseUrl` alias to check resolution independently.
- **Typegen worker crash.** On 2026-12-17 the Vitest worker running `packages/runtime/test/registry/typegen.test.ts` exited with SIGSEGV on Node 24 in CI ([run 50121126450](https://github.com/zacharytamas/spindle-runtime/actions/runs/50121126450/job/154543467026), shard 2/2: 146 of 147 files passed, no assertion failed). The PR under test (#192) changed no runtime or type generation code. A crash in that worker again, or a local reproduction with `pnpm exec vitest run packages/runtime/test/registry/typegen.test.ts` on Node 24, would settle whether it is a Node or compiler fault to report upstream.
- **M7-9.** The `tsconfig.json` inclusion check that `spindle types` runs agrees with `tsc` on every case in the real-`tsc` test matrix, but it does not resolve everything `tsc` resolves. A bare `extends` is found by file name and by a package's `tsconfig` field, not through its `exports`, and project `references` are not followed. Spindle checks whether names fold case by looking up the config's path in swapped case, whereas `tsc` checks its own install path, so a project and a `tsc` binary on disks with different case sensitivity can disagree.

### Redaction

- **M7-1.** A transferred value that is also another transferred variable's name, such as `LABEL=ID` with `ID=1`, collides across layers. A layer-C mask of `ID` stops the layer-B anchor, so `ID=1` becomes `[redacted]=1` in both batch and online redaction.
- **M7-2.** A transferred pair is stored as a marker string inside the secret set. An ordinary secret that equals a valid marker string is not redacted and is resealed as a pair. No renderer emits a marker, so nothing reaches this path today. Separating `values` and `transfers`, as rule 19 of [`docs/design/models-and-the-rest.md`](design/models-and-the-rest.md) describes, would remove the collision.
- **M7-3.** Layer C needs the sanitized spelling to be at least two code points. A two-code-point transferred value whose sanitized spelling is one code point (`x` plus DEL) stays visible in prose. [DIVERGENCES.md](../packages/conformance/DIVERGENCES.md) states this floor beside the one-character limit.
- **M7-4.** A connection that registers partway through a message starts its replay redactor with no earlier text. A word split at that point (`foc|us`) can over-redact the `us` half on that connection. The stored record is unaffected.
- **M7-10.** Align overlapping long values in batch and streaming redaction. When long values overlap, the stream can mask the first match while batch masks the longer one, leaving different parts visible. Inserted markers are already excluded from subsequent matches.
- **M7-11.** A rotation can need more released text than the stream keeps. A newly learned name longer than the retained context can lose its assignment anchor, and a short value with whitespace spanning a release can lose its original spacing.

### Runtime streams

- **M7-8.** A deletion or termination committed by another process does not tear down that thread's open runtime streams. `runCode` handles this with a polled recheck. The server's exclusive lease rules this out in supported serving, so it matters only if concurrent configured hosts are supported later.
