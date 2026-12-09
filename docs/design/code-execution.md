**Status.** Drafted for milestone M6 on 2026-12-09, following the engine comparison prototype across Node 22.22.3, Node 24.10.0, and Bun 1.4.5 and the operator's approval of QuickJS-NG WASM. It reads `main` at `9778d6a3`, Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` 0.45.13, and `effect` 4.1.5. It settles the M6 items of `docs/plans/milestones.md`: `ThreadState.runCode` (Code Execution and Runtime §14) and `specification:tools:3a5a790d`. Section 8 records the operator's decision and this note's two-way-door decisions. `docs/plans/m6-code-execution.md` is the build plan.

# Code execution (`ThreadState.runCode`)

M6 lets tools, hooks, endpoints, and embedded callers run untrusted JavaScript or TypeScript source inside an isolated ECMAScript sandbox via `ThreadState.runCode(source, options?)`.

Two principles frame every section:

- Source passed to `runCode` is untrusted and adversarial (`docs/design/user-code-at-the-edge.md`, "Trust boundary").
- The sandbox has zero ambient capabilities. Every value, module, and callable enters explicitly through `options`, never via `ThreadState` implicitly.

## 1. Data model and runtime state

`runCode` has zero SQLite tables and zero migrations. It mutates no thread state on its own; any persistence happens through bridged functions that the caller explicitly supplies.

Kept in memory, bounded by active calls and pool limits (server rule 24):

- **A lazy Worker pool** behind `#platform`: up to **4** warm idle `node:worker_threads` Workers (`.unref()`ed so CLI commands and tests exit without waiting), plus ephemeral overflow Workers up to **32** concurrent active isolates so nested `runCode` calls inside bridged callbacks or concurrent suspended async bridges cannot deadlock the pool. Disposing the supervisor or process terminates every pooled Worker.
- **Per-call Worker state** (destroyed on exit): one fresh `QuickJSRuntime` and `QuickJSContext`, an **8-byte** host-only `SharedArrayBuffer` (`Int32Array(2)`), paired `MessageChannel` ports (synchronous reply port + async settlement port), and per-run proxy tables mapping bridged host functions, bridged host promises, and re-entrant sandbox callbacks.
- **Per-call host handle state**: `running` boolean, append-only `reports` snapshot array, captured `logs` array (capped at **1,000** entries), termination flag and reason, active `AbortController` + unlinked abort listeners, and pending host call tracking.

## 2. Trust boundary, engine, and isolation

1. **Untrusted adversarial boundary.** Hardening applies at this boundary against infinite loops, catastrophic regex backtracking, prototype pollution, getter/Proxy traps inside the sandbox, deeply nested or cyclic graphs, `__proto__` object keys, and host-path probing (`docs/design/user-code-at-the-edge.md`). Never relax isolation based on inspecting `source`.
2. **Engine and fresh isolate per call.** Spindle uses QuickJS-NG compiled to WebAssembly (`quickjs-emscripten-core@0.32.0` + `@jitl/quickjs-ng-wasmfile-release-sync@0.32.0`, MIT). Every `runCode` call instantiates a fresh `QuickJSRuntime` and `QuickJSContext` and disposes both in `finally` when the run settles (`infrastructure:runtime:0b96b66a`, `02abbde9`). Each isolate constructs its own intrinsic prototypes; mutating `Object.prototype`, `Array.prototype`, or any built-in inside one run has zero effect on the host or subsequent runs (`a9ebea0f`).
3. **Platform boundary and lazy Worker pool.** All `node:worker_threads` imports and runtime globals live exclusively under `packages/runtime/src/platform/` (`code-worker.ts` and `code-worker-host.ts`) and are exposed through `#platform` (`Platform.ts`, `shared.ts`, `node.ts`, `bun.ts`) via a `lazyCodeWorker` helper matching `lazySqlite` and `lazyHttpServer`. Core commands that never invoke `runCode` load zero WASM and spawn zero Workers. Shared wire protocol types live in `execution/code-protocol.ts` so core runtime modules never import `#runtime/platform/**`.
   - `code-worker-host.ts` resolves the Worker entrypoint via `import.meta.resolve("#runtime/platform/code-worker.ts")` (no relative path; resolves to `.ts` under `--conditions=spindle-source` and `dist/.../*.js` when built).
   - When spawning `.ts` on Node under source conditions, pass explicit `execArgv: ["--conditions=spindle-source"]` and strip `-e`, `--eval`, `-p`, `--print`, and `--input-type` flags (preventing Node 22 `ERR_INPUT_TYPE_NOT_ALLOWED`). When spawning built `.js`, pass `execArgv: []`.
   - A warm Worker reuses the cached WASM module (`0.43–0.55 ms` warm p50 measured in prototype) while creating a brand-new `QuickJSRuntime` per call. Up to **4** idle Workers stay cached and `.unref()`ed; requests when all 4 are busy spawn ephemeral overflow Workers (destroyed immediately on completion) up to **32** concurrent isolates, rejecting further concurrency only once all 32 slots are occupied.
4. **`globalThis` lockdown.** Keep QuickJS default intrinsics when creating the runtime—never pass `{ intrinsics: { Eval: false } }`, which disables `ctx.evalCode` itself (`TypeError: eval is not supported`) for both global and module scripts. Instead, before any user module links or evaluates, execute an internal lockdown script inside the fresh context:
   - Delete `eval`, `SharedArrayBuffer`, `Atomics`, `DOMException`, and `performance` from `globalThis`.
   - Redefine `globalThis.Function` and the `.constructor` property on `Function.prototype`, `AsyncFunction.prototype`, `GeneratorFunction.prototype`, and `AsyncGeneratorFunction.prototype` (`writable: false`, `configurable: false`) as throwing stubs raising `TypeError` (`Dynamic code generation is disabled in sandbox`).
   - Install a pure-JS `structuredClone` intrinsic on `globalThis` preserving cycles, typed arrays, `Map`, `Set`, `Date`, `RegExp`, and rejecting non-cloneables with `TypeError`.
   - Keep standard ECMAScript intrinsics, `Date.now()`, `Math.random()`, `Promise`, `queueMicrotask`, `undefined`, `NaN`, and `Infinity`. No host capabilities (`process`, `Buffer`, `Bun`, `require`, `fetch`, `console`, `setTimeout`, `setInterval`, `WebAssembly`, etc.) exist on `globalThis` (`6247b82f`, `24ef6b3c`, `21fdd674`, `d8957155`, `5ca4defd`).
5. **QuickJS `Lifetime` disposal safety.** QuickJS-NG WASM builds with `-sASSERTIONS`, aborting inside `JS_FreeRuntime` if any `QuickJSHandle` leaks (`list_empty(&rt->gc_obj_list)` or `free_zero_refcount`). Every handle allocation uses deterministic `try/finally` disposal. Cycle tables (`seenPairs`) hold `handle.dup()` copies disposed in the root `finally`. Asynchronous promise factories and `QuickJSDeferredPromise` settlers check `Atomics.load(ctrl, 0) !== 0` and a per-deferred `{ deferred, settled }` guard before calling `ctx.newPromise()` or resolving/rejecting after an interrupt. Running inside a Worker further isolates the host server process from any unexpected WASM abort.

## 3. Options, resource limits, and termination

6. **Synchronous admission, option validation, and `CodeExecution` handle.** `state.runCode(source, options)` validates synchronously at call time before returning a `CodeExecution` handle:
   - Run the handle lifetime check (`check()` on local handles, `gateNow()` on relayed handles via `relayed-gate.ts`) first, throwing `HookExpired`, `HandleExpired`, or `ExecutionEnded` synchronously if expired.
   - Reject non-string `source`, non-plain-object `options`, or any unknown own key on `options` (Code Execution §3: allowed keys are `execute`, `imports`, `modules`, `globals`, `language`, `memoryLimitBytes`, `filename`, `report`) with `InvalidArguments`.
   - Validate field shapes with `InvalidArguments`:
     - `language`: omitted or `'typescript' | 'javascript'`.
     - `memoryLimitBytes`: omitted or positive safe integer (`Number.isSafeInteger(n) && n > 0`).
     - `filename`: omitted or non-empty string without `\0` or backslash; defaults to `'<runCode>'`.
     - `execute`: omitted or plain object (`fn` omitted or non-empty string defaulting to `'default'`, `args` omitted or array defaulting to `[]`, no unknown keys).
     - `imports`: omitted or plain object of non-empty bare specifiers (neither relative `./` / `../`, rooted `/`, URL scheme `scheme:`, backslash, nor reserved internal prefix `__spindle_`) to plain objects of exports.
     - `modules`: omitted or plain object whose keys are canonical root-relative specifiers beginning with `'./'` (normalized without empty/`.`/`..` segments, backslashes, `\0`, or colliding with normalized `filename`) and whose values are strings.
     - `globals`: omitted or plain object whose keys are valid JavaScript identifiers (rejecting `__spindle_*` and keywords), conflicting with `options.report` (`InvalidArguments`) when both `options.report` and own key `'report'` in `globals` are supplied.
     - `report`: omitted or function.
   - Marshal host values in `options.globals`, `options.imports`, and `options.execute.args` into transfer IR synchronously at call time (Rule 15), throwing `SerializationError` immediately on non-transferable values and snapshotting caller inputs before user code runs.
   - Return a `CodeExecution` object implementing `PromiseLike<CodeExecutionResult>` that never rejects after admission (run errors settle into `CodeExecutionResult.status`). `handle.running` returns `true` until right before the result settles, `handle.reports` returns a readonly shallow array copy of emitted reports so far, and `handle.terminate(reason?)` cancels the run.
7. **Memory limit and call-stack cap (§14.4).**
   - `memoryLimitBytes` defaults to **64 MiB** (`67_108_864` bytes, matching Code Execution §10.3).
   - The platform ceiling is **256 MiB** (`268_435_456` bytes). When a caller requests a value above 256 MiB, Spindle **clamps** to `268_435_456` (Runtime §14.4 option (a)).
   - Exceeding the effective limit settles with `status: 'memory'`, `error: { name: 'MemoryLimitError', message }` naming the effective limit in bytes (`4d0f7ec5`, `b87bff5e`). Peak heap from `runtime.computeMemoryUsage()` populates `CodeExecutionResult.memoryUsedBytes` (when measurable).
   - Each runtime sets a **1 MiB** (`1_048_576` bytes) C call-stack cap (`runtime.setMaxStackSize`) so unbounded recursion throws a trap-able `InternalError` (`status: 'error'`) instead of overflowing WASM stack frames.
8. **Termination and no silent timeout (§14.4).**
   - Spindle **MUST NOT** impose a silent wall-clock timeout on `runCode` (`bd5bf2a9`). Long-running valid code runs until completion or caller cancellation.
   - Each dispatched run shares an **8-byte** host-only `SharedArrayBuffer` (`ctrl = new Int32Array(sab)`): `ctrl[0]` holds the interrupt flag (`0` = running, `1` = terminated); `ctrl[1]` holds the synchronous bridge reply sequence counter.
   - QuickJS `runtime.setInterruptHandler` polls `Atomics.load(ctrl, 0) !== 0`, interrupting both tight synchronous loops and catastrophic backtracking inside QuickJS `libregexp` in ~1–2 ms (`a847c733`, `71c95571`, well under the 50 ms SHOULD bound).
   - `handle.terminate(reason?)` is idempotent (first call before settlement sets the winning reason; calls after settlement are no-ops): sets `Atomics.store(ctrl, 0, 1)`, bumps `ctrl[1]` with `Atomics.add` + `Atomics.notify(ctrl, 1)` to unblock any pending `Atomics.wait`, aborts the run's host-call `AbortController`, posts `{ type: "terminate" }`, and schedules a **250 ms** `.unref()`ed hard-kill timer (`a2cceddd` safety backstop). If WASM fails to unwind within 250 ms, the host calls `worker.terminate()`, removes the dead Worker from the pool, and settles `status: 'terminated'`.
   - Once `terminate()` runs before settlement (including before dispatch), termination takes precedence over concurrent runtime errors or late results: `status: 'terminated'`, `error: { name: 'TerminatedError', message: reason ?? 'Execution terminated' }`.
9. **Result envelope and exact status codes.** `durationMs` measures wall-clock milliseconds from `runCode()` invocation to handle settlement. `result` is present (including explicit `undefined` via `{ status: 'success', result: undefined, ... }`) iff `status === 'success'`; `error` is present iff `status !== 'success'`. `reports` and `logs` are always arrays. Exact status union: `'success' | 'error' | 'memory' | 'terminated' | 'link_error'` (`d6754022`).

## 4. TypeScript erasure, module graph, and export resolution

10. **TypeScript erasure (§14.6, §7).** When `options.language` is `'typescript'` (default), entry source and every `options.modules` entry pass through `amaro@1.3.0` `transformSync(code, { mode: "transform" })` (MIT, pure WASM SWC).
    - Erase-only: `tsconfig.json` is never read; type errors are ignored; `import type`, `export type`, `interface`, `enum`, `namespace`, `satisfies`, `as`, generics, and constructor parameter properties all run (`576d49ca`, `c15410d8`).
    - Line numbers remain **1:1** without source maps (`mode: "transform"` pads erased spans on their original lines).
    - When `options.language === 'javascript'`, skip TypeScript erasure.
11. **`import.meta.url` rewrite (§14.2).** Using `amaro.tokenize`, scan every module source for genuine `import.meta` token sequences (`keyword("import")`, `punctuator(".")`, `identifier("meta")`) outside comments, string literals, regex literals, template literal text, and member expressions like `obj.import.meta`, replacing each match inline on the same line with `Object.freeze({url:${JSON.stringify(syntheticUrl)}})`. Entry uses `"sandbox:<filename>"` (default `"sandbox:<runCode>"`); `options.modules` entries use `"sandbox:./..."`. Host filesystem paths are never exposed (`15c880a1`).
12. **Module graph and resolution (§14.2, §3.2–3.3).**
    - Generate a fresh per-run 128-bit ASCII random nonce prefix `__spindle_<32hex>/` (never `\0`, which QuickJS C FFI strings truncate). Reject any user import specifying `__spindle_` with `link_error`.
    - **Bare specifiers** (`foo`, `@scope/bar`) resolve **exclusively** against `options.imports`. Each entry builds a synthetic ES module (`export { __e0 as <name> }`, `export { __d as default }` when own key `'default'` exists) initialized with a frozen copy of its host-provided exports (`37675589`, `a7ee273b`, `432ac56a`). Unknown bare specifiers and missing named exports settle with `status: 'link_error'`.
    - **Relative specifiers** (`./...`, `../...`) resolve POSIX-style from the importing module's virtual directory (`./` for default `<runCode>`, or normalized `filename`'s directory for entry; module key's directory for `options.modules` entries) strictly inside the virtual graph root (`c7c7ea94`, `3078901f`). Escaping the root (`../outside.js`) or naming an absent key settles with `status: 'link_error'` (`357abc64`, `37675589`). Cyclic `options.modules` imports link normally.
    - **URL specifiers** (`https://...`, `file:...`, `data:...`, `node:...`) and **absolute paths** (`/abs.js`) fail static linkage with `status: 'link_error'` (`21fdd674`, `d8957155`).
    - **Dynamic `import(spec)`**: resolves through the exact same normalizer (`options.imports` or `options.modules`), returning a rejecting `Promise` on unknown/URL/escaped specifiers (not calling any host loader, FS, or network).
13. **Event loop, top-level `await`, and export resolution (§14.5, §14.7).**
    - Each isolate runs its own microtask queue (`Promise`, `await`, `queueMicrotask`) and supports top-level `await` across modules (`5ca4defd`, `571a34a2`).
    - After the entry module's top-level evaluation promise fulfills, resolve `options.execute` strictly in order (`5f7d550e`):
      1. Read own property `execute.fn` (default `'default'`) from `module.namespace` (`2f6d9aa3`). If absent from the namespace, settle with `status: 'link_error'` (`41113299`).
      2. If `typeof candidate === 'function'`, call `candidate(...executeArgs)` inside the sandbox (`this === undefined`); the return value becomes the candidate (`f1ebba0a`). Otherwise, if `execute.args` is non-empty, settle with `status: 'error'` (`41113299`, `d9cd8ba5`).
      3. While the candidate is an object or function with a callable `then` property (checked safely for interrupts and throws), `await` it repeatedly until non-thenable (`0a02fc48`). Uncaught synchronous throws or rejected promises settle with `status: 'error'`.
      4. Marshal the final value into `CodeExecutionResult.result` (`befa1891`).
14. **Diagnostics and stack sanitation.**
    - Syntax errors from `amaro` or QuickJS (`link_error`) extract **1-based** `line`, `column`, and caller `filename` (`ce4e09ef`), plus `specifier` when resolution or export lookup fails.
    - Runtime errors (`error`) extract `{ name, message, stack }` inside the sandbox, scrubbing any `__spindle_<nonce>/` internal frames and keeping only user module filenames (`<runCode>` or normalized `./...`). Host stack frames never enter `CodeExecutionError` or enter the sandbox when bridged calls reject.

## 5. Bidirectional marshaling, host bridge, globals, `report`, and `console`

15. **Structured-clone IR and `SerializationError` (§14.3, §3.5).** Values cross the host/Worker/QuickJS boundaries through a typed IR tagged by graph node ID so cycles and shared references round-trip faithfully without shared memory (`66f327d6`, `7bb2e9b6`):
    - **Supported:** `string`, `number` (preserving `NaN`, `±Infinity`, `-0`), `boolean`, `null`, `undefined`, `bigint` (`c6e2208e`); plain objects (`Object.prototype` or `null` prototype); arrays (preserving sparseness); `Map`; `Set`; `Date`; `RegExp`; `ArrayBuffer`; `DataView`; all integer/float `TypedArray`s (cloned bytes, preserving `byteOffset` and `byteLength`); `Promise` (bridged async resolution); `Function` (live callable proxy in calls/globals/imports).
    - **Rejected with `SerializationError`:** host or sandbox class instances, `Error` data values, `WeakMap`, `WeakRef`, `FinalizationRegistry`, `SharedArrayBuffer`, `Symbol`, and `Function` when appearing inside final `CodeExecutionResult.result` or `options.report` (`e64ada3a`). Reading hostile getters/Proxies during sandbox extraction runs inside guarded QuickJS calls; host-side IR decoding constructs objects via `Object.defineProperty` so `"__proto__"` keys become harmless own data properties and never pollute prototypes.
    - **Bounds:** Traversal enforces a max depth of **256** and **100,000** nodes per transfer, throwing `SerializationError` if exceeded.
16. **Synchronous + asynchronous host bridge over `Atomics.wait` and `MessageChannel` (§14.3).**
    - **Host calls (`this === undefined`, `5c46f75f`):** Calling a bridged host function inside QuickJS posts `{ type: "call", callId, fnId, args }` on `reqPort` and blocks *only the Worker* in `Atomics.wait(ctrl, 1, seq)` (leaving the main Spindle HTTP/WS event loop completely responsive). On the main thread, `fn(...args)` runs with `this === undefined`.
      - If it returns synchronously or throws synchronously: main thread posts `{ kind: "sync_ok" | "sync_err", ... }` on `repPort`, atomically increments `ctrl[1]`, and calls `Atomics.notify(ctrl, 1)`. Worker drains `receiveMessageOnPort(repPort)` and returns/throws synchronously in QuickJS—supporting synchronous bridges like `report(x)` or helper functions without `await`.
      - If it returns a `Promise`/thenable: main thread immediately posts `{ kind: "async_pending", asyncId }` on `repPort` + `Atomics.notify`, so Worker constructs and returns a `QuickJSDeferredPromise` (`93c019a9`). Concurrent `Promise.all([hostFn1(), hostFn2()])` executes in parallel; when each Promise settles, main thread sends `{ type: "async_settled", asyncId, ... }` on the async port and Worker resolves/rejects the deferred.
    - **Host `Promise` values:** A `Promise` passed inside `options.globals`, `options.imports`, `execute.args`, or return values crosses as `{ kind: "promise", asyncId }`, turning into a native QuickJS `Promise` driven by the same async settlement channel.
    - **Re-entrant sandbox callbacks (`sbFnId`):** A sandbox `Function` passed in call arguments becomes an `async (...args) => Promise<unknown>` host proxy. Calling it sends `{ kind: "invoke_sandbox_fn", ... }` handled by the Worker both inside its `Atomics.wait` loop (while awaiting a sync host call) and in its async drain loop (while awaiting async operations). Proxy invocations made after the run settles reject with `HandleExpired` / run-settled error so no dangling reference executes into a disposed isolate.
    - **Error sanitation:** Thrown host values convert via `describeCause` to `{ name, message }` only; host stack frames never leave the host (`docs/design/client-api.md` rule 10, Code Execution §4.2).
17. **Module-scope `options.globals` (`7e1edb2b`, `bda84728`).**
    - Build a synthetic module `__spindle_<nonce>/globals` preloaded alongside `options.imports/*` via an ephemeral `globalThis` bootstrap carrier that deletes itself before any user module links. `globalThis` retains zero `options.globals` keys (`Object.keys(globalThis)` unaffected).
    - Scan each module's transformed JS tokens (`amaro.tokenize`) at brace depth `0` to collect top-level declared/imported bindings (`var`/`let`/`const` incl. array/object destructuring, `function`/`async function`/`function*`, `class`, `import` bindings). Append `\nimport { <unshadowedNames> } from "__spindle_<nonce>/globals";\n` to entry and every `options.modules` module. Omitting locally declared names lets user code shadow a global with top-level `const`, `function`, or `import` (preventing ES module duplicate-declaration syntax errors) while keeping every user line number intact.
18. **Built-in `report` bridge and capturing `console` (`1f5aaa2b`).**
    - **`options.report`:** When supplied, inject `__spindle_<nonce>/globals` binding `report` at module scope (absent from `globalThis`; omitted in any module that declares its own `report`). Calls marshal the argument via structured clone (throwing `SerializationError` on non-transferables/functions), push a deep copy to `handle.reports`, and invoke `options.report(copy)` through the synchronous bridge.
    - **Capturing `console`:** Whenever own key `'console'` is absent from `options.globals`, inject a frozen module-scope `console` with methods `log`, `info`, `warn`, `error`, and `debug` (not on `globalThis`). Each call captures `{ level, args, timestamp: Date.now() }` up to **1,000 entries** (dropping excess entries once full to bound memory), marshaling transferable values and falling back to safe descriptive strings for non-transferable arguments. When `options.globals` supplies `console`, `logs` stays `[]` and the caller's `console` runs instead.

## 6. Lifecycle integration with `ThreadState`

19. **Thin `execution/thread-state.ts` wiring and abort propagation (`8e291e08`).**
    - `execution/thread-state.ts` delegates `runCode` in one line to `execution/code-execution.ts`, preserving the hotspot rule (`AGENTS.md`, `execution/thread-state.ts` takes no new logic). `execution/relayed-gate.ts` already gates `runCode` synchronously (`gateNow()`).
    - Connect every active cancellation source to `handle.terminate(...)` and unlink all listeners on settlement:
      - `state.execution?.abortSignal` (fires on `POST /stop`, `DELETE /threads/{id}`, run cancellation, supervisor shutdown);
      - `state.callback?.signal` (endpoint disconnect and request deadline, server rule 6);
      - hook/callback expiry (`Callback` / `HookCall`) when an in-flight call's deadline elapses;
      - `onChainAbort(authority.chain)` for relayed handles (`getChildThread` / `getParentThread`, subagents rule C29).
    - If any source is already expired/aborted at invocation, expired handles reject synchronously with `HookExpired` / `HandleExpired` / `ExecutionEnded`, and aborted `abortSignal` / chain settles `'terminated'` immediately without running user code. Works both inside executions and at rest (including terminated threads), mutating zero thread storage.
20. **Clean shutdown.** Idle Workers stay `.unref()`ed for CLI exit. `ThreadSupervisor` shutdown and `#platform` runtime disposal terminate all pooled and active Workers cleanly.

## 7. Readings and caller-only statements

- **Missing default export (`infrastructure:runtime:41113299` vs §10.2 snippet):** Runtime §14.5 and Code Execution §5.1 explicitly require settling with `status: 'link_error'` when the selected export (`options.execute.fn`, default `'default'`) is missing; the illustrative §10.2 snippet omits `export default` when `execute` is omitted. Spindle follows the normative §14.5 rule (`link_error`).
- **Safety cap (`a2cceddd`):** Spindle applies no wall-clock CPU cap (`bd5bf2a9`), only a 1 MiB call stack cap and a **250 ms** post-`terminate()` hard-kill fallback if WASM fails to unwind after `handle.terminate()`.
- **Caller- and author-addressed statements (7 entries):** `specification:threads/code-execution:8fd2f274`, `41b5c0e4`, `6de9e914`, `b2b8f858`, `2bf0e39c`, and `d5dbd0e2`, plus `specification:tools:3a5a790d`, describe obligations on callers/tool authors (`setTimeout` + `terminate()`, input schemas, avoiding ambient closure leaks, choosing `state.runCode` over `eval`). M6-4 demonstrates idiomatic tool wrappers with `state.runCode`, and the M6-4 audit determines which caller-only entries are `not-testable` versus witnessed by the runtime surface (matching M5's handling of client-side Client API entries).

## 8. Decisions

### Decided by the operator on 2026-12-09

- **QuickJS-NG WASM is the M6 sandbox engine** (`quickjs-emscripten-core@0.32.0` + `@jitl/quickjs-ng-wasmfile-release-sync@0.32.0`), chosen after cross-runtime benchmarking against `psychoscript@0.16.0`, `node:vm`, `isolated-vm`, and `ses` across Node 22.22.3, Node 24.10.0, and Bun 1.4.5. Only QuickJS-NG satisfies fresh isolate creation, byte-level `memoryLimitBytes`, multi-file ES modules, `import.meta.url`, TLA, full structured clone + proxies, and `libregexp` interruption identically across all CI runtimes with zero spec divergences.

### Decided by this note

Each is a two-way door.

- **Pooled `node:worker_threads` Workers + `Atomics` SAB interrupt + synchronous `MessagePort` bridge.** Keeps main HTTP/WS and timers unblocked (`0` stalls vs `300 ms` main-thread stall in tight loops), terminates tight loops and catastrophic regex in ~1–2 ms, and still runs synchronous host callbacks without async conversion. *Undo cost:* medium (contained inside `platform/code-worker*.ts` and `execution/code-execution.ts`). *Reopen if:* Node/Bun drops `Atomics.wait` or latency demands a native in-process fast path for trusted callers.
- **`amaro@1.3.0` (`mode: "transform"`) + `amaro.tokenize` for TS erasure and `import.meta` / top-level-binding inspection.** Pure WASM (zero per-OS native addons), preserves 1:1 line numbers without source maps, emits 1-based `{ line, column }`, and supports all §7 constructs (`enum`, `namespace`, `satisfies`, `import type`). *Undo cost:* low (`execution/code-transform.ts` is isolated). *Reopen if:* TS erasure latency (`0.13 ms` warm) becomes a bottleneck (swap to `oxc-transform` + source-map line remapping).
- **64 MiB default heap (`67_108_864`), 256 MiB ceiling (`268_435_456`) clamped under §14.4(a), 1 MiB stack cap.** Prevents 32-bit WASM linear memory exhaustion (`4 GiB` max address space across pool) while matching Code Execution §10.3 defaults. *Undo cost:* trivial (constants in `code-execution.ts`).
- **Limits:** 4 warm `.unref()`ed Workers; 32 concurrent overflow limit; 250 ms post-`terminate()` hard-kill grace; 1,000 captured `console` entries per run; depth 256 / 100,000 nodes max per structured-clone transfer. *Undo cost:* trivial.
