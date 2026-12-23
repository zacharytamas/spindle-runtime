# Open work

Keep the original IDs so review discussions remain searchable. Remove an item when a test, a documented limit, or an explicit decision settles it.

The [conformance ledger](../packages/conformance/ledger.json) owns requirement status. See [DIVERGENCES.md](../packages/conformance/DIVERGENCES.md) for interpretations and limits. Revisit the Users requirements when the Users page leaves Draft. In the ledger, `later` tracks that dependency. A partial entry with `none` has no scheduled milestone. Its reason identifies the missing capability, upstream change, or spec conflict.

The [subagent design](design/subagents.md#17-scope) records optional features outside current scope, including idle child archival and the immediate bootstrap model pass. Historical context lives in the [milestone reviews](https://github.com/zacharytamas/spindle-runtime/blob/a6e51b2a9303c7a63b9f6da262f2740ddb6b50c4/docs/plans/milestones.md#follow-up-list), [M1 reports](https://github.com/zacharytamas/spindle-runtime/blob/a6e51b2a9303c7a63b9f6da262f2740ddb6b50c4/docs/plans/trail/m1-followups.md) and [ownership audit](https://github.com/zacharytamas/spindle-runtime/blob/a6e51b2a9303c7a63b9f6da262f2740ddb6b50c4/docs/plans/trail/m1-6-audit-c.md#follow-ups).

## Engineering plan

Fix the host exit before Git after a worker kill, which builds on it. Then take M3b-3 and M7-11, because both can change what a person receives. M5-1, chat under backpressure and provider cancellation are independent. The remaining items have no scheduled work.

### Interactive invocations

- **Host exit during a blocked turn.** If the host dies while a tool blocks synchronously, the [worker](../packages/runtime/src/platform/invocation-worker.ts) cannot run its IPC disconnect handler. On Node and Bun the child survived the deadline and retries returned `in_progress`. Test a process lifetime guard that works while the event loop is blocked. Kill the host after admission and verify the child exits and a retry reports `outcome_unknown` without repeating the tool.
- **Git after a worker kill.** The [code reviewer](../packages/code-reviewer/src/subprocess.ts) stops a Git command at its own 120 second limit. If the host kills the worker first, for example under `spindle mcp --timeout 60`, the Git command keeps running until it exits by itself, as it did before that limit existed. Settle it by having the host kill the worker's process tree, or by running Git without blocking the worker so its disconnect handler can stop Git. Test it by killing the worker while Git blocks on a FIFO `.gitignore`, and verify that no Git process survives.
- **Reused worker PID.** [Answer recovery](../packages/runtime/src/invocation/answer.ts) checks a remote owner's PID. If another process inherits that number, the accepted round can stay `in_progress` without an expiry. Simulate reuse with an unrelated live process. Verify that recovery distinguishes it from the original worker, sets the loss expiry once and never resends the answers.

### Redaction

- **M7-11. Bound the context retained across a rotation.** With `abcdefgh` and `efghijklmn` classified, push `abcdefghijk`, add `bcdefghijkXY`, then push `XY tail`. The [stream](../packages/runtime/src/execution/chunk-redactor.ts) emits `[redacted]ijkXY tail`. Batch under the final rules emits `[redacted] tail`. A newly learned assignment name can also exceed the retained prefix, and a short value split across a release can lose its original whitespace. Add these cases to the [rotation tests](../packages/runtime/test/execution/stream-rotation.test.ts). Define how much original text the stream keeps, rescan held text with that context, and verify the memory bound on long inputs. Already delivered bytes cannot be recalled.
- **M7-4. Preserve word boundaries for late subscribers.** A connection joining at `foc|us` can mask `us` even though the stored record says `focus`. Seed the replay scanner with the preceding code point without sending earlier text. Test two subscribers joining on opposite sides of the split, including an astral letter and a real standalone `us`.

### Chat and delivery

- **M3b-3. Show the question the human is answering** (#66). [Admission](../packages/runtime/src/cli/human-answer.ts) checks the child's session, due side and last message sequence. [The query](../packages/runtime/src/store/SubagentStore.ts) misses edits that keep the sequence. Select the question by the role opposite the human, redact it with the child's definitions, and compare its identity and content again in the admission transaction. Test a human on each side, a child-only secret and a peer editing the question while the terminal waits. On a mismatch, ask again without admitting the stale answer.
- **Chat under backpressure.** On Node and Bun, pipe a 2 MiB scripted reply from `spindle chat`, stop reading after the first bytes and send SIGINT. The stop notice appears only after stdout drains. Let [the chat loop](../packages/runtime/src/cli/chat-handler.ts) handle interrupts while one transcript write is pending. Verify stop and abort before resuming the reader, then check transcript order, cleanup and the closed-pipe exit. Preserve the remote poll's existing wait for acknowledgement after `flush`.
- **M5-1. Deliver committed rows before a later synchronous event** (#122). [The hub](../packages/runtime/src/server/hub.ts) can process a queued `state.emit` before draining earlier rows from `temp.frames`. Pause the drain, commit a row, emit an event and commit another row. Capture the last committed sequence at emission and drain through that point before delivery. Check the resulting order for an existing connection and one joining during the pause. Rolled-back rows must stay invisible.

### Store and configuration

- **M4-19. Retire stale tree classifications.** [Sealed classifications](../packages/runtime/src/store/classified.ts) grow with every distinct admission and can mask obsolete values forever. First identify what queued work, active claims, stored settings and replay still need. Then prune only values with no remaining source. Test a rotation with an old entry still pending, takeover after restart and a second rotation after the queue drains. Preserve redaction through recovery and show that the envelope stops growing when sources expire.

### Test suite

- **Segfault on Node 24.** A Vitest worker exited with SIGSEGV while it ran the [type generation tests](../packages/runtime/test/registry/typegen.test.ts), on Node 24.22.3 ([December 17](https://github.com/zacharytamas/spindle-runtime/actions/runs/50121126450)) and 24.24.0 ([December 23](https://github.com/zacharytamas/spindle-runtime/actions/runs/51369210759)). Both runs were on Linux in CI. Those tests start and terminate a `worker_threads` Worker for [each load](../packages/runtime/src/platform/typegen-host.ts), which is the suspected cause. The file passed 18 runs in a row on Node 24.24.0 on macOS. Reproduce it on Linux with a core dump, then report it to Node or change how the Worker ends.

### Provider and CLI work

- **Provider cancellation.** Keep [cooperative cancellation](design/thread-ownership.md#execution-ownership) so a stuck provider cannot block a thread indefinitely. Add regression tests alongside [iterator cleanup](../packages/runtime/test/execution/call.test.ts). Pause `stream()` and the first `next()` separately, abort, and verify that a second send can finish, the provider receives the signal and the late reply stays out of history.
- **Tool limits.** Change [`--tool-timeout`](../packages/runtime/src/cli/shared.ts) to accept decimal seconds and one limit per scope. Document the compatibility change for hexadecimal values and repeated general limits. Test fractional values, duplicate general and named limits, and a named limit overriding the general one.
