# Execution Review Rules

## Trust Boundary
- **In-process code (definitions, tools, hooks, handlers) is trusted, bug-tolerant.**
  - Flag missing handling for *accidental* failures: thrown errors, timeouts, malformed return shapes, expired handles, and normal-path secret redaction.
  - **Do not** flag missing defensive cloning, getter/proxy traps, or hostile-JS armor (throwing getters, proxies, prototype tricks) for in-process user code.

## What to Flag
- **Hotspot creep:** New feature logic added directly to `thread-state.ts` or `assemble.ts` instead of dedicated modules under `packages/runtime/src/execution/`.
- **Writer-lock hygiene:** Package code (schema callbacks, factories, hooks, tools, handlers) or live env-provider reads executed while holding a SQLite write transaction.
- **Handle & flow invariants:** Writes bypassing handle expiration/fencing, unbounded nested hook writes, or broken commit ordering / interruption cleanup.
- **Untrusted helpers:** Use `everyIndex`/`someIndex` and `describeCause` from `#runtime/untrusted.ts` where sparse arrays or arbitrary thrown values are handled.
