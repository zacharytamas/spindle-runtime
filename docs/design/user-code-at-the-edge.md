# User code at the edge

A tool owes its caller a result. A hook owes the operation it decorates a chance to finish. Read what a callback returned while failure can still be attributed to that callback. Keep the last accepted value, refuse an optional write, or record a tool error according to who owns the operation. A handler owns a turn, so its exception belongs to that turn.

## Trust boundary

Spindle separates code inside the runtime process from callers outside it.

- **In-process code is trusted and bug-tolerant.** Definitions, tools, hooks, and handlers run in the same JavaScript process. Handle accidental failures such as thrown errors, timeouts, malformed return shapes, expired handles, and leaked secrets in normal string and JSON output. Do **not** build defensive cloning of definitions, getter or proxy traps, or hostile-JS armor against in-process code.
- **External boundaries are untrusted and adversarial.** Callers crossing HTTP or WebSocket endpoints, streams, or sandboxed `runCode` are untrusted. Adversarial hardening belongs at these boundaries, not inside in-process calls.
- **External output split (operator, 2026-12-05).** The runtime redacts everything it writes itself, including Client API reads, stream frames, and runtime errors. A package endpoint's `Response` is the package's own trusted output and passes through unchanged, just as a tool's outbound request does. A package that returns thread data can use `publicMessages`, which applies the runtime's projection. [Server rules 12 to 15](server.md) hold the details.

Reviewers apply this boundary. Hostile-JS tricks from in-process user code, such as throwing getters, proxies, or prototype mutation, are not merge blockers.

## While a definition loads

Definition files execute in the CLI process. They may import modules and await initialization. Each file and each packed definition loader has 30 seconds to settle. `--load-timeout` sets the limit in seconds for `validate`, `run`, `send`, and `chat`.

Spindle reports a failed or timed-out load and continues checking the other definitions. A call to `process.exit`, an uncaught exception, or an unhandled rejection during loading also counts as an error. Spindle listens through one more event-loop turn after loading, then restores `process.exit` and removes its listeners. A load error makes validation fail and prevents a run from starting.

The guard covers loading only. It catches mistakes such as a script that exits when it finishes. A definition that calls `process.exit` from a getter, which Spindle reads later while checking the definition, still ends the command. A timeout ends the wait, but code that blocks the JavaScript thread still blocks the command, and work scheduled by a definition may outlive the load.

## Callback lifetime

A handle expires when its callback returns, rejects, times out, or is aborted. A write must still be authorized when it commits. A timeout ends the runtime's wait, and cannot undo outside actions or interrupt synchronous JavaScript.

The default hook limit is 30 seconds. Tools have no default limit. See [inherited deadlines](secrets.md#5-inherited-deadline) and [thread ownership](thread-ownership.md) for nested calls and settlement.

## Failure levels

Line references use the [pinned specification](../../packages/conformance/spec.lock.json). H refers to Hooks, R to Runtime, T to Tools, and Th to Threads.

**One call.** For a model-issued call, Spindle rejects missing required tool variables, malformed arguments, schema failures, and unknown or unoffered names before execution. It persists an error with the original call ID and name, then runs the next sibling. Valid schema transforms affect execution arguments, while stored arguments describe the model's call. Direct `invokeTool` returns a result to its caller without inserting a model-call row. A supplied `uses` list restricts it, including an empty list. Hooks and at-rest handles can [invoke tools directly](sides-and-turns.md). (T44, T152 to T155, R88 to R92.)

**One hook.** Spindle selects one whole list, either the nonempty prompt list or the agent list. At rest, including for the inbound human write, it uses the agent list and `null` execution. Hooks are deduplicated by resolved definition and chained in first-listed order. A failed transformer contributes no replacement, and observers cannot revise an event through their return value. A successful `after_system_message` hook can return any string (including empty) or keep its input by returning `null` or `undefined`. In `after_tool_call_success` and `after_tool_call_failure`, only `null` keeps the result without supplying a replacement. The original tool status selects that branch once. `before_store_tool_result` runs next, followed by create hooks, and `tool_call_done` sees the stored result. A started call abandoned during streaming gets one `tool_call_done` error and no execution or result row. (H70 to H96, H212 to H215, H381 to H392, H400 to H421, H430 to H443.)

**One write.** A failed before hook rejects an injection or update with `HookFailed`. An insertion collision on an injection raises `MessageIdTaken`. After hooks run after commit, so their failure cannot undo the row. A hook's successful nested write also survives failure of its enclosing operation. Ordinary promise-returning state methods reject bad parameters, missing required resources, and storage errors, and return `null` or empty collections for optional absence. (Th600 to Th609.)

**Essential writes.** The loop needs the persisted human input to start, the model response to establish which calls exist, and one answer per call before advancing. Each commits separately. A hook can edit the proposed record, but cannot veto those three writes. Role, call list, and the result's call ID stay fixed. A hook can supply a safe unique message ID and a non-negative safe-integer timestamp, except that a Client API send keeps its reserved ID. Spindle checks a replacement ID before handing it to the next hook. If another write takes that ID before insertion, Spindle retries insertion once with a fresh UUID, keeping later accepted edits without running hooks again. A storage failure or interruption can still prevent commit. (R40 to R52, R88 to R92, H320 to H335.)

**One step or run.** A failed provider attempt stores no model response and executes none of its proposed tools. Eligible failures retry within the step budget (two retries by default). Exhaustion or a non-retryable provider error ends the run with `step_error`. Ordinary typed store errors in the loop also end the run. An invalid definition, an unsupported tool class at setup, a known secret in final system text, or an unexpected defect can end the run with `fatal_error`. An interrupt propagates and signals the execution's abort controller. Earlier commits survive. None of these is evidence that a completed external action can safely run again.

## Related contracts

- [Message invariants](message-invariants.md) describe which fields a hook can change and when a write commits.
- [Sides and turns](sides-and-turns.md) covers handlers and direct tool calls.
- [Server](server.md) covers endpoint output and scheduled effects.
- [Code execution](code-execution.md) describes the separate sandbox for untrusted source.
