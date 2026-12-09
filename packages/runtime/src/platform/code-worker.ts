import { parentPort } from "node:worker_threads"
import type { CodeExecutionError } from "@standardagents/spec"
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core"
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime } from "quickjs-emscripten-core"
import { STACK_LIMIT_BYTES } from "#runtime/execution/code-protocol.ts"
import type { RunReply, RunRequest } from "#runtime/execution/code-protocol.ts"
import { prepareSource } from "#runtime/execution/code-transform.ts"
import { describeCause } from "#runtime/untrusted.ts"

// Reading a failed run's error may need a little heap, so the limit is raised this much once the user code has stopped.
const INSPECTION_HEADROOM_BYTES = 1024 * 1024

// Code execution design note rule 4: run before any user code, in the fresh context. The host capabilities QuickJS adds
// go, every route to the Function constructor throws, and structuredClone is a plain-JavaScript copy.
// InternalError is removed from globalThis so user code cannot construct one directly, and the check requires an Error
// instance (Error.isError) with InternalError.prototype and an own "out of memory" data property. Because
// quickjs-emscripten-core exposes no separate C OOM flag, a guest that catches another engine InternalError (such as
// "string too long") and overwrites its own message property cannot be distinguished without a custom C allocator.
const LOCKDOWN = String.raw`(() => {
  "use strict"
  const exhausted = InternalError.prototype
  for (const name of ["eval", "SharedArrayBuffer", "Atomics", "DOMException", "performance", "WebAssembly",
    "InternalError"]) {
    delete globalThis[name]
  }
  const intrinsic = Function.prototype
  const blocked = function Function() { throw new TypeError("Dynamic code generation is disabled in sandbox") }
  blocked.prototype = intrinsic
  const lock = { value: blocked, writable: false, configurable: false, enumerable: false }
  Object.defineProperty(globalThis, "Function", lock)
  for (const fn of [function () {}, async function () {}, function* () {}, async function* () {}]) {
    Object.defineProperty(Object.getPrototypeOf(fn), "constructor", lock)
  }
  const refuse = (value) => { throw new TypeError("The value " + typeof value + " could not be cloned") }
  const { isError } = Error
  const { isArray } = Array
  const { create, defineProperty, getOwnPropertyDescriptor, getPrototypeOf, hasOwn, keys } = Object
  const own = (out, key, value) =>
    defineProperty(out, key, { value, writable: true, enumerable: true, configurable: true })
  const hidden = (out, key, value) =>
    defineProperty(out, key, { value, writable: true, enumerable: false, configurable: true })
  const errorTypes = new Map([Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError,
    AggregateError].map((type) => [type.name, type]))
  // A wrapper's own valueOf reads its primitive and throws for any other object, so it checks the wrapper as well.
  const boxes = [Number, String, Boolean, BigInt].map((type) => type.prototype.valueOf)
  const unbox = (value) => {
    for (const valueOf of boxes) {
      try { return { primitive: valueOf.call(value) } } catch {}
    }
    return undefined
  }
  const views = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
    Float32Array, Float64Array, BigInt64Array, BigUint64Array]
  const shaped = (value, seen) => {
    if (value instanceof Date) return new Date(value.getTime())
    if (value instanceof RegExp) return new RegExp(value.source, value.flags)
    if (value instanceof ArrayBuffer) return value.slice(0)
    const boxed = unbox(value)
    if (boxed) return Object(boxed.primitive)
    if (value instanceof DataView) return new DataView(copy(value.buffer, seen), value.byteOffset, value.byteLength)
    const view = views.find((type) => value instanceof type)
    if (view) return new view(copy(value.buffer, seen), value.byteOffset, value.length)
    return undefined
  }
  const copy = (value, seen) => {
    if (typeof value === "function" || typeof value === "symbol") refuse(value)
    if (typeof value !== "object" || value === null) return value
    if (seen.has(value)) return seen.get(value)
    const simple = shaped(value, seen)
    if (simple !== undefined) { seen.set(value, simple); return simple }
    if (value instanceof Map) {
      const out = new Map(); seen.set(value, out)
      for (const [k, v] of value) out.set(copy(k, seen), copy(v, seen))
      return out
    }
    if (value instanceof Set) {
      const out = new Set(); seen.set(value, out)
      for (const v of value) out.add(copy(v, seen))
      return out
    }
    if (value instanceof Promise || value instanceof WeakMap || value instanceof WeakSet || value instanceof WeakRef) {
      refuse(value)
    }
    if (value instanceof Error) return copyError(value, seen)
    const out = isArray(value) ? new Array(value.length) : getPrototypeOf(value) === null ? create(null) : {}
    seen.set(value, out)
    for (const key of keys(value)) own(out, key, copy(value[key], seen))
    return out
  }
  const copyError = (value, seen) => {
    const type = errorTypes.get(value.name) ?? Error
    const out = type === AggregateError ? new AggregateError([]) : new type()
    seen.set(value, out)
    if (hasOwn(value, "message")) hidden(out, "message", String(value.message))
    if (typeof value.stack === "string") hidden(out, "stack", value.stack)
    if (hasOwn(value, "cause")) hidden(out, "cause", copy(value.cause, seen))
    if (type === AggregateError && hasOwn(value, "errors")) hidden(out, "errors", copy(value.errors, seen))
    return out
  }
  Object.defineProperty(globalThis, "structuredClone", {
    value: function structuredClone(value) { return copy(value, new Map()) },
    writable: true, configurable: true, enumerable: false,
  })
  return (error) => {
    try {
      return isError(error) && getPrototypeOf(error) === exhausted &&
        getOwnPropertyDescriptor(error, "message")?.value === "out of memory"
    } catch {
      return false
    }
  }
})()`

const load = () => newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-ng-wasmfile-release-sync"))
let engine = await load()

const failed = (message: string): RunReply => ({ status: "error", error: { name: "Error", message } })

const memoryLimit = (limit: number): RunReply => ({
  status: "memory",
  error: { name: "MemoryLimitError", message: `The sandbox heap exceeded its memory limit of ${limit} bytes` },
})

interface Sandbox {
  readonly ctx: QuickJSContext
  readonly rt: QuickJSRuntime
  readonly limit: number
  // The lockdown's check for a heap exhaustion. It is absent while the lockdown itself runs.
  exhausted?: QuickJSHandle
}

// Before any user code runs, the static lockdown script can fail only from termination or the heap limit.
// When the heap already exceeds a tiny limit, QuickJS cannot allocate the InternalError object and throws null.
const engineOutOfMemory = (dumped: unknown) =>
  dumped === null ||
  (typeof dumped === "object" &&
    Reflect.get(dumped, "name") === "InternalError" &&
    Reflect.get(dumped, "message") === "out of memory")

const outOfMemory = (sandbox: Sandbox, handle: QuickJSHandle, dumped: unknown) => {
  const { ctx, exhausted } = sandbox
  if (exhausted === undefined) {
    return engineOutOfMemory(dumped)
  }
  const checked = ctx.callFunction(exhausted, ctx.undefined, handle)
  if (checked.error) {
    checked.error.dispose()
    return false
  }
  try {
    return ctx.dump(checked.value) === true
  } finally {
    checked.value.dispose()
  }
}

// Rule 7: the limit is raised a little before the error is read, so reading it never fails for want of heap.
const failure = (sandbox: Sandbox, handle: QuickJSHandle): RunReply => {
  const { ctx, rt, limit } = sandbox
  rt.setMemoryLimit(limit + INSPECTION_HEADROOM_BYTES)
  let dumped: unknown
  let memory = false
  try {
    dumped = ctx.dump(handle)
    memory = outOfMemory(sandbox, handle, dumped)
  } catch (error) {
    dumped = { name: "Error", message: describeCause(error) }
  } finally {
    handle.dispose()
  }
  if (memory) {
    return memoryLimit(limit)
  }
  const name = typeof dumped === "object" && dumped !== null ? Reflect.get(dumped, "name") : undefined
  const error: CodeExecutionError = {
    name: typeof name === "string" ? name : "Error",
    message: describeCause(dumped),
  }
  return { status: "error", error }
}

// Rule 9: the module's default export, once its jobs have run.
const settleModule = (sandbox: Sandbox, namespace: QuickJSHandle): RunReply => {
  const { ctx, rt } = sandbox
  const jobs = rt.executePendingJobs()
  if (jobs.error) {
    namespace.dispose()
    return failure(sandbox, jobs.error)
  }
  const state = ctx.getPromiseState(namespace)
  if (state.type === "pending") {
    namespace.dispose()
    return { status: "error", error: { name: "Error", message: "The module did not finish evaluating" } }
  }
  if (state.type === "rejected") {
    namespace.dispose()
    return failure(sandbox, state.error)
  }
  const exports = state.value
  const value = ctx.getProp(exports, "default")
  try {
    return { status: "success", result: ctx.dump(value) }
  } finally {
    value.dispose()
    if (!state.notAPromise) {
      exports.dispose()
    }
    namespace.dispose()
  }
}

const evaluate = (sandbox: Sandbox, code: string, filename: string): RunReply => {
  const locked = sandbox.ctx.evalCode(LOCKDOWN, "<lockdown>")
  if (locked.error) {
    return failure(sandbox, locked.error)
  }
  sandbox.exhausted = locked.value
  const evaluated = sandbox.ctx.evalCode(code, filename, { type: "module" })
  if (evaluated.error) {
    return failure(sandbox, evaluated.error)
  }
  return settleModule(sandbox, evaluated.value)
}

// Rule 2: a fresh runtime and context for each call, both disposed when it ends. A run whose disposal aborts the
// WebAssembly instance replaces the whole engine before it replies.
const execute = async (request: RunRequest): Promise<RunReply> => {
  const ctrl = new Int32Array(request.ctrl)
  const prepared = prepareSource(request.source, request.language, request.filename)
  if (!("code" in prepared)) {
    return { status: "link_error", error: prepared }
  }
  let disposed = false
  let rt: QuickJSRuntime | undefined
  let sandbox: Sandbox | undefined
  let reply: RunReply
  try {
    rt = engine.newRuntime()
    rt.setInterruptHandler(() => disposed || Atomics.load(ctrl, 0) !== 0)
    rt.setMaxStackSize(STACK_LIMIT_BYTES)
    sandbox = { ctx: rt.newContext(), rt, limit: request.memoryLimitBytes }
    rt.setMemoryLimit(request.memoryLimitBytes)
    reply =
      Atomics.load(ctrl, 0) === 0
        ? evaluate(sandbox, prepared.code, request.filename)
        : failed("Terminated before start")
  } catch (error) {
    // Tiny-limit exhaustion settles cleanly via LOCKDOWN without corrupting JS_FreeContext; keep WebAssembly
    // recovery as a safety net in case an allocation failure traps the WASM instance anyway.
    reply =
      error instanceof WebAssembly.RuntimeError ? memoryLimit(request.memoryLimitBytes) : failed(describeCause(error))
  }
  disposed = true
  try {
    rt?.setMemoryLimit(-1)
    sandbox?.exhausted?.dispose()
    sandbox?.ctx.dispose()
    rt?.dispose()
  } catch {
    engine = await load()
  }
  return reply
}

const port = parentPort
if (port === null) {
  throw new Error("code-worker.ts runs only as a Worker")
}
port.on("message", async (request: RunRequest) => {
  try {
    port.postMessage(await execute(request))
  } catch (error) {
    port.postMessage(failed(describeCause(error)))
  }
})
