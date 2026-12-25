# Open work

Keep the original IDs so review discussions remain searchable. Remove an item when a test, a documented limit, or an explicit decision settles it.

The [conformance ledger](../packages/conformance/ledger.json) owns requirement status. See [DIVERGENCES.md](../packages/conformance/DIVERGENCES.md) for interpretations and limits. Revisit the Users requirements when the Users page leaves Draft. In the ledger, `later` tracks that dependency. A partial entry with `none` has no scheduled milestone. Its reason identifies the missing capability, upstream change, or spec conflict.

The [subagent design](design/subagents.md#17-scope) records optional features outside current scope, including idle child archival and the immediate bootstrap model pass. Historical context lives in the [milestone reviews](https://github.com/zacharytamas/spindle-runtime/blob/a6e51b2a9303c7a63b9f6da262f2740ddb6b50c4/docs/plans/milestones.md#follow-up-list), [M1 reports](https://github.com/zacharytamas/spindle-runtime/blob/a6e51b2a9303c7a63b9f6da262f2740ddb6b50c4/docs/plans/trail/m1-followups.md) and [ownership audit](https://github.com/zacharytamas/spindle-runtime/blob/a6e51b2a9303c7a63b9f6da262f2740ddb6b50c4/docs/plans/trail/m1-6-audit-c.md#follow-ups).

## Engineering plan

The remaining items have no scheduled work.

### Redaction

- **M7-12. Bound whitespace held for a whole short value.** While a reply is only whitespace, or a short transferred value with whitespace around it, the [stream](../packages/runtime/src/execution/chunk-redactor.ts) holds all of it, because the finished text could be exactly that value. A provider that sends 8 MiB of spaces makes the stream hold 8 MiB. Decide how much whitespace to hold and what to release after it, then test the bound and a value that follows it.
- **M7-4. Preserve word boundaries for late subscribers.** A connection joining at `foc|us` can mask `us` even though the stored record says `focus`. Seed the replay scanner with the preceding code point without sending earlier text. Test two subscribers joining on opposite sides of the split, including an astral letter and a real standalone `us`.

### Store and configuration

- **M4-19. Retire stale tree classifications.** [Sealed classifications](../packages/runtime/src/store/classified.ts) grow with every distinct admission and can mask obsolete values forever. First identify what queued work, active claims, stored settings and replay still need. Then prune only values with no remaining source. Test a rotation with an old entry still pending, takeover after restart and a second rotation after the queue drains. Preserve redaction through recovery and show that the envelope stops growing when sources expire.

### Test suite

- **Worker crash on Node 24.** A Vitest worker exited with SIGSEGV while it ran the [type generation tests](../packages/runtime/test/registry/typegen.test.ts), on Node 24.22.3 ([December 17](https://github.com/zacharytamas/spindle-runtime/actions/runs/50121126450)) and 24.24.0 ([December 23](https://github.com/zacharytamas/spindle-runtime/actions/runs/51369210759)). It exited with SIGTRAP on 24.24.0 on [December 24](https://github.com/zacharytamas/spindle-runtime/actions/runs/51685177828). All three runs were on Linux in CI. Those tests start and terminate a `worker_threads` Worker for [each load](../packages/runtime/src/platform/typegen-host.ts), which is the suspected cause. The file passed 18 runs in a row on Node 24.24.0 on macOS. Reproduce it on Linux with a core dump, then report it to Node or change how the Worker ends.
- **Tarball validation test hung once.** `spindle validate > rejects a local tarball dependency until its contents are bundled` in the [validate tests](../packages/runtime/test/cli/validate.test.ts) hit its 20-second limit on Node 24 in CI on [December 25](https://github.com/zacharytamas/spindle-runtime/actions/runs/51840991388). It takes about 2 seconds in the other jobs. The test runs `npm pack` twice and loads the package twice, and the log does not show which one stopped responding. If it happens again, log the start and end of each step to find it.

### Provider and CLI work

- **Tool limits.** Change [`--tool-timeout`](../packages/runtime/src/cli/shared.ts) to accept decimal seconds and one limit per scope. Document the compatibility change for hexadecimal values and repeated general limits. Test fractional values, duplicate general and named limits, and a named limit overriding the general one.
