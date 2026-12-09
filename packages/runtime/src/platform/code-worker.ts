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
const LOCKDOWN = String.raw`(() => {
  "use strict"
  for (const name of ["eval", "SharedArrayBuffer", "Atomics", "DOMException", "performance", "WebAssembly"]) {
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
  const { isArray } = Array
  const { getPrototypeOf, keys } = Object
  const views = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
    Float32Array, Float64Array, BigInt64Array, BigUint64Array]
  const shaped = (value, seen) => {
    if (value instanceof Date) return new Date(value.getTime())
    if (value instanceof RegExp) return new RegExp(value.source, value.flags)
    if (value instanceof ArrayBuffer) return value.slice(0)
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
    const out = isArray(value) ? new Array(value.length) : {}
    seen.set(value, out)
    for (const key of keys(value)) out[key] = copy(value[key], seen)
    return out
  }
  Object.defineProperty(globalThis, "structuredClone", {
    value: function structuredClone(value) { return copy(value, new Map()) },
    writable: true, configurable: true, enumerable: false,
  })
})()`

const load = () => newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-ng-wasmfile-release-sync"))
let engine = await load()

const outOfMemory = (error: unknown) =>
  typeof error === "object" && error !== null && Reflect.get(error, "message") === "out of memory"

const failed = (message: string): RunReply => ({ status: "error", error: { name: "Error", message } })

// Rule 7: the limit is raised a little before the error is read, so reading it never fails for want of heap.
const failure = (ctx: QuickJSContext, rt: QuickJSRuntime, handle: QuickJSHandle, limit: number): RunReply => {
  rt.setMemoryLimit(limit + INSPECTION_HEADROOM_BYTES)
  let dumped: unknown
  try {
    dumped = ctx.dump(handle)
  } catch (error) {
    dumped = { name: "Error", message: describeCause(error) }
  } finally {
    handle.dispose()
  }
  if (outOfMemory(dumped)) {
    const message = `The sandbox heap exceeded its memory limit of ${limit} bytes`
    return { status: "memory", error: { name: "MemoryLimitError", message } }
  }
  const name = typeof dumped === "object" && dumped !== null ? Reflect.get(dumped, "name") : undefined
  const error: CodeExecutionError = {
    name: typeof name === "string" ? name : "Error",
    message: describeCause(dumped),
  }
  return { status: "error", error }
}

// Rule 9: the module's default export, once its jobs have run.
const settleModule = (ctx: QuickJSContext, rt: QuickJSRuntime, namespace: QuickJSHandle, limit: number): RunReply => {
  const jobs = rt.executePendingJobs()
  if (jobs.error) {
    namespace.dispose()
    return failure(ctx, rt, jobs.error, limit)
  }
  const state = ctx.getPromiseState(namespace)
  if (state.type === "pending") {
    namespace.dispose()
    return { status: "error", error: { name: "Error", message: "The module did not finish evaluating" } }
  }
  if (state.type === "rejected") {
    namespace.dispose()
    return failure(ctx, rt, state.error, limit)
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

const evaluate = (ctx: QuickJSContext, rt: QuickJSRuntime, code: string, request: RunRequest): RunReply => {
  const locked = ctx.evalCode(LOCKDOWN, "<lockdown>")
  if (locked.error) {
    return failure(ctx, rt, locked.error, request.memoryLimitBytes)
  }
  locked.value.dispose()
  const evaluated = ctx.evalCode(code, request.filename, { type: "module" })
  if (evaluated.error) {
    return failure(ctx, rt, evaluated.error, request.memoryLimitBytes)
  }
  return settleModule(ctx, rt, evaluated.value, request.memoryLimitBytes)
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
  const rt = engine.newRuntime()
  rt.setInterruptHandler(() => disposed || Atomics.load(ctrl, 0) !== 0)
  rt.setMemoryLimit(request.memoryLimitBytes)
  rt.setMaxStackSize(STACK_LIMIT_BYTES)
  const ctx = rt.newContext()
  let reply: RunReply
  try {
    reply = Atomics.load(ctrl, 0) === 0 ? evaluate(ctx, rt, prepared.code, request) : failed("Terminated before start")
  } catch (error) {
    reply = failed(describeCause(error))
  }
  disposed = true
  try {
    ctx.dispose()
    rt.dispose()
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
  port.postMessage(await execute(request))
})
