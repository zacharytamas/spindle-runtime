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

- **Worker crash on Node 26.** Node 26.15.1 on Linux arm64 exited with an illegal instruction in 28 of 60 runs of a script that starts and terminates Workers while they call Node's own `stripTypeScriptTypes`. The script contains no Spindle code. `--no-wasm-code-gc`, which stops the similar Node 24 crash, did not help: 26 of 60 runs still crashed. Run type generation the same way on Node 26, on x64 as well, to learn whether Spindle users can hit it. Then get a native stack and report it to Node.
- **Subagent value test timed out once.** `a blocking singleton continues with an argument equal to the parent's rotated scoped value` in the [subagent value tests](../packages/runtime/test/execution/subagent-values.test.ts) hit its 5-second limit on Node 22.19.0 in CI on [December 30](https://github.com/zacharytamas/spindle-runtime/actions/runs/52665305167/attempts/1). It took 129 to 540 ms in the earlier runs checked. Other tests in that job were slow at the same moment, so a busy runner is the suspected cause. If it happens again, log each `subagent_create` call to find which one waits.
- **Tarball validation test hung once.** `spindle validate > rejects a local tarball dependency until its contents are bundled` in the [validate tests](../packages/runtime/test/cli/validate.test.ts) hit its 20-second limit on Node 24 in CI on [December 25](https://github.com/zacharytamas/spindle-runtime/actions/runs/51840991388). It takes about 2 seconds in the other jobs. The test runs several npm processes one after another, and the log does not show which step stopped responding. If it happens again, log the start and end of each step to find it.

### Provider and CLI work

- **Tool limits.** Change [`--tool-timeout`](../packages/runtime/src/cli/shared.ts) to accept decimal seconds and one limit per scope. Document the compatibility change for hexadecimal values and repeated general limits. Test fractional values, duplicate general and named limits, and a named limit overriding the general one.
