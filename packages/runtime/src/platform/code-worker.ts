import { parentPort } from "node:worker_threads"
import type { MessagePort } from "node:worker_threads"
import type { CodeExecutionError } from "@standardagents/spec"
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core"
import type { JSPromiseState, QuickJSContext, QuickJSHandle, QuickJSRuntime } from "quickjs-emscripten-core"
import { linkModules } from "#runtime/execution/code-links.ts"
import { decodeReply } from "#runtime/execution/code-marshal.ts"
import { STACK_LIMIT_BYTES } from "#runtime/execution/code-protocol.ts"
import type { RunExecute, RunRequest, WireReply } from "#runtime/execution/code-protocol.ts"
import {
  globalsModule,
  globalsName,
  importModule,
  metaModule,
  metaName,
  moduleGraph,
  resolveModule,
  runnerModule,
  runnerName,
  sanitizeError,
} from "#runtime/execution/code-transform.ts"
import type { ModuleGraph, PreparedModule } from "#runtime/execution/code-transform.ts"
import { openBridge } from "#runtime/platform/code-worker-bridge.ts"
import type { Bridge } from "#runtime/platform/code-worker-bridge.ts"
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

// Runtime section 14.5, run before any user code so it keeps the isolate's own intrinsics. It answers false when the
// entry module has no own export named name. Otherwise it calls a function export with args and this undefined, refuses
// args for any other value before reading its then, and returns a promise that awaits the result until it is not a
// thenable, without calling a callable thenable.
const EXPORTS = String.raw`(() => {
  "use strict"
  const { hasOwn } = Object
  const { apply } = Reflect
  const Refused = TypeError
  const settle = async (candidate) => candidate
  return (namespace, name, args) => {
    if (!hasOwn(namespace, name)) return false
    const candidate = namespace[name]
    if (typeof candidate === "function") return settle(apply(candidate, undefined, args))
    if (args.length > 0) throw new Refused("The export " + name + " is not a function, so it takes no arguments")
    return settle(candidate)
  }
})()`

const load = () => newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-ng-wasmfile-release-sync"))
let engine = await load()

const failed = (message: string): WireReply => ({ status: "error", error: { name: "Error", message } })

const TERMINATED: WireReply = {
  status: "terminated",
  error: { name: "TerminatedError", message: "Execution terminated" },
}

const memoryLimit = (limit: number): WireReply => ({
  status: "memory",
  error: { name: "MemoryLimitError", message: `The sandbox heap exceeded its memory limit of ${limit} bytes` },
})

interface Sandbox {
  readonly ctx: QuickJSContext
  readonly rt: QuickJSRuntime
  readonly limit: number
  readonly ctrl: Int32Array
  readonly port: MessagePort | undefined
  readonly graph: ModuleGraph
  // The modules linked so far by name, the entry's included.
  readonly modules: Map<string, PreparedModule>
  // The error each refused dynamic import threw into the isolate, with the diagnostic of the module that failed to link.
  readonly refused: { readonly thrown: QuickJSHandle; readonly error: CodeExecutionError }[]
  // The lockdown's check for a heap exhaustion. It is absent while the lockdown itself runs.
  exhausted?: QuickJSHandle
  // The export resolution EXPORTS returns.
  exports?: QuickJSHandle
  // The isolate's own Object.is, read before any user code: this QuickJS variant exposes no handle equality.
  same?: QuickJSHandle
  // Rule 16: the run's half of the host bridge, opened before any user code.
  bridge?: Bridge
  // True once the run is interrupted or ended.
  readonly stopped: () => boolean
  // Set when freeing the runtime could corrupt the engine's heap, so the engine is dropped whole instead.
  tainted: boolean
}

const FRAME = /^\s*at (?:(?<fn>.*) \()?(?<filename>.+):(?<line>\d+):(?<column>\d+)\)?$/u
const utf8 = new TextEncoder()

// QuickJS counts a frame's column in UTF-8 bytes: from 0 on the first line, and from the line break on later lines.
const utf16Column = (text: string, line: number, column: number) => {
  const bytes = line === 1 ? column : column - 1
  let used = 0
  let index = 0
  for (const char of text) {
    if (used >= bytes) {
      break
    }
    used += utf8.encode(char).length
    index += char.length
  }
  return index
}

// Code execution design note rule 14: keeps the frames of modules the caller wrote, at the lines and columns the caller
// wrote, and drops the rest. The first one kept places the error.
const trace = (sandbox: Sandbox, stack: string) => {
  const frames: string[] = []
  let first: { filename: string; line: number; column: number } | undefined
  for (const frame of stack.split("\n")) {
    const { fn, filename = "", line = "0", column = "0" } = FRAME.exec(frame)?.groups ?? {}
    const module = sandbox.modules.get(filename)
    const text = module?.code.split("\n")[Number(line) - 1]
    const at =
      text === undefined ? undefined : module?.locate(Number(line), utf16Column(text, Number(line), Number(column)))
    if (at) {
      first ??= { filename, ...at }
      frames.push(`    at ${fn ?? "<anonymous>"} (${filename}:${at.line}:${at.column})`)
    }
  }
  return first && { stack: frames.join("\n"), ...first }
}

// Before any user code runs, the static lockdown script can fail only from termination or the heap limit.
// When the heap already exceeds a tiny limit, QuickJS cannot allocate the InternalError object and throws null.
const engineOutOfMemory = (dumped: unknown) =>
  dumped === null ||
  (typeof dumped === "object" &&
    Reflect.get(dumped, "name") === "InternalError" &&
    Reflect.get(dumped, "message") === "out of memory")

// Bun can exhaust the host stack inside WASM before QuickJS hits its own stack limit. The host throws
// RangeError and unwinds past QuickJS cleanup. Never re-enter that engine, even to release a handle.
// A guest RangeError arrives as a QuickJS handle and still follows normal disposal.
const engineInterrupted = (error: unknown) => error instanceof WebAssembly.RuntimeError || error instanceof RangeError

// Dispose the handle only while its engine remains usable.
const withHandle = <A>(sandbox: Sandbox, handle: QuickJSHandle, body: (handle: QuickJSHandle) => A): A => {
  let result: A
  try {
    result = body(handle)
  } catch (error) {
    if (engineInterrupted(error)) {
      sandbox.tainted = true
    } else if (!sandbox.tainted) {
      handle.dispose()
    }
    throw error
  }
  if (!sandbox.tainted) {
    handle.dispose()
  }
  return result
}

const outOfMemory = (sandbox: Sandbox, handle: QuickJSHandle, dumped: unknown) => {
  const { ctx, exhausted } = sandbox
  if (exhausted === undefined) {
    return engineOutOfMemory(dumped)
  }
  const checked = ctx.callFunction(exhausted, ctx.undefined, handle)
  if (checked.error) {
    return withHandle(sandbox, checked.error, () => false)
  }
  return withHandle(sandbox, checked.value, (value) => ctx.dump(value) === true)
}

// Rule 12: a module that failed to link carries its own diagnostic, wherever the error its import threw ends up.
const isSame = (sandbox: Sandbox, left: QuickJSHandle, right: QuickJSHandle) => {
  const { ctx, same } = sandbox
  if (same === undefined) {
    return false
  }
  const compared = ctx.callFunction(same, ctx.undefined, left, right)
  if (compared.error) {
    return withHandle(sandbox, compared.error, () => false)
  }
  return withHandle(sandbox, compared.value, (value) => ctx.dump(value) === true)
}

const refusedImport = (sandbox: Sandbox, handle: QuickJSHandle) =>
  sandbox.refused.find(({ thrown }) => isSame(sandbox, thrown, handle))?.error

// Rule 7: the limit is raised a little before the error is read, so reading it never fails for want of heap.
const failure = (sandbox: Sandbox, handle: QuickJSHandle): WireReply =>
  withHandle(sandbox, handle, () => {
    const { ctx, rt, limit } = sandbox
    rt.setMemoryLimit(limit + INSPECTION_HEADROOM_BYTES)
    const refused = refusedImport(sandbox, handle)
    if (refused) {
      return { status: "error", error: refused }
    }
    let dumped: unknown
    let memory = false
    try {
      dumped = ctx.dump(handle)
      memory = outOfMemory(sandbox, handle, dumped)
    } catch (error) {
      if (engineInterrupted(error)) {
        throw error
      }
      dumped = { name: "Error", message: describeCause(error) }
    }
    if (memory) {
      return memoryLimit(limit)
    }
    const read = (key: string): unknown =>
      typeof dumped === "object" && dumped !== null ? Reflect.get(dumped, key) : undefined
    const name = read("name")
    const stack = read("stack")
    const error: CodeExecutionError = {
      name: typeof name === "string" ? name : "Error",
      message: describeCause(dumped),
      ...(typeof stack === "string" && trace(sandbox, stack)),
    }
    return { status: "error", error }
  })

// Runtime sections 14.5 and 14.7: runs every job the isolate has queued and reads the promise. While it is pending the
// run waits for the host to settle a promise it gave or to call into the sandbox, until its caller terminates it.
// QuickJS-NG can corrupt its heap freeing a runtime that holds an unsettled async module graph, so a run terminated while
// waiting taints the engine and settles as undefined.
const settled = (sandbox: Sandbox, promise: QuickJSHandle): JSPromiseState | undefined => {
  for (;;) {
    const jobs = sandbox.rt.executePendingJobs()
    if (jobs.error) {
      return { type: "rejected", error: jobs.error }
    }
    const state = sandbox.ctx.getPromiseState(promise)
    if (state.type !== "pending") {
      return state
    }
    if (sandbox.stopped() || sandbox.bridge === undefined) {
      sandbox.tainted = true
      return undefined
    }
    sandbox.bridge.wait()
  }
}

const IN_MODULE = /in module '(?<specifier>[^']*)'/u

// Rule 12: anything QuickJS refused while linking, such as an ambiguous export *, names the module in its message.
const linkFailure = (sandbox: Sandbox, handle: QuickJSHandle): WireReply => {
  const reply = failure(sandbox, handle)
  if (reply.status !== "error") {
    return reply
  }
  const specifier = IN_MODULE.exec(reply.error.message)?.groups?.specifier
  return { status: "link_error", error: { ...reply.error, ...(specifier !== undefined && { specifier }) } }
}

const loadModule = (sandbox: Sandbox, name: string) => {
  const { graph } = sandbox
  const ready = sandbox.modules.get(name)
  if (ready) {
    return ready.code
  }
  const source = Object.hasOwn(graph.modules, name) ? graph.modules[name] : undefined
  if (source === undefined) {
    return { error: new Error(`Cannot find module '${name}'`) }
  }
  const linked = linkModules(graph, name, source, sandbox.modules)
  if (!(linked instanceof Map)) {
    const clean = sanitizeError(linked)
    const thrown = sandbox.ctx.newError({ name: clean.name, message: clean.message })
    sandbox.refused.push({ thrown, error: clean })
    return { error: thrown.dup() }
  }
  for (const [path, prepared] of linked) {
    sandbox.modules.set(path, prepared)
  }
  return linked.get(name)?.code ?? { error: new Error(`Cannot find module '${name}'`) }
}

// Rule 12: the generated modules live under the run's prefix, and every other name is a module graph path.
const installLoader = (sandbox: Sandbox, carrier: string) => {
  const { graph } = sandbox
  const imports = `${graph.prefix}import/`
  sandbox.rt.setModuleLoader(
    (name) => {
      if (name === metaName(graph)) {
        return metaModule(graph, carrier)
      }
      if (name === globalsName(graph)) {
        return globalsModule(graph)
      }
      return name.startsWith(imports)
        ? importModule(graph, Number(name.slice(imports.length)))
        : loadModule(sandbox, name)
    },
    (base, requested) =>
      resolveModule(graph, base, requested) ?? { error: new Error(`Cannot find module '${requested}'`) },
  )
}

// The meta module deletes the carrier when it runs, before any module the caller wrote.
const started = (sandbox: Sandbox, carrier: string) =>
  withHandle(
    sandbox,
    sandbox.ctx.getProp(sandbox.ctx.global, carrier),
    (flag) => sandbox.ctx.typeof(flag) === "undefined",
  )

const missingExport = (sandbox: Sandbox, name: string): WireReply => ({
  status: "link_error",
  error: {
    name: "SyntaxError",
    message: `The entry module does not provide an export named '${name}'`,
    filename: sandbox.graph.filename,
  },
})

// Rule 15: the final value, encoded without functions or promises since the isolate goes with the run.
const readResult = (sandbox: Sandbox, value: QuickJSHandle): WireReply => {
  const encoded = sandbox.bridge?.encode(value)
  if (encoded === undefined) {
    return failed("The run has no bridge")
  }
  return "thrown" in encoded ? failure(sandbox, encoded.thrown) : { status: "success", result: encoded }
}

// Runtime section 14.5 through EXPORTS, then the settled value as the result.
const resolveExport = (sandbox: Sandbox, namespace: QuickJSHandle, execute: RunExecute): WireReply => {
  const { ctx, bridge } = sandbox
  const args =
    execute.args === undefined || bridge === undefined ? { value: ctx.newArray() } : bridge.decode(execute.args)
  if (args.error) {
    return failure(sandbox, args.error)
  }
  const called = withHandle(sandbox, args.value, (argList) =>
    withHandle(sandbox, ctx.newString(execute.fn), (fn) =>
      ctx.callFunction(sandbox.exports ?? ctx.undefined, ctx.undefined, namespace, fn, argList),
    ),
  )
  if (called.error) {
    return failure(sandbox, called.error)
  }
  return withHandle(sandbox, called.value, (promise) => {
    if (ctx.typeof(promise) === "boolean") {
      return missingExport(sandbox, execute.fn)
    }
    const state = settled(sandbox, promise)
    if (state === undefined) {
      return TERMINATED
    }
    if (state.type === "rejected") {
      return failure(sandbox, state.error)
    }
    if (state.type === "pending") {
      return TERMINATED
    }
    const read = (value: QuickJSHandle) => readResult(sandbox, value)
    return state.notAPromise ? read(state.value) : withHandle(sandbox, state.value, read)
  })
}

// Rule 13: the entry module's namespace, read from the runner's once its graph, top-level await included, has evaluated.
const settleModule = (sandbox: Sandbox, evaluated: QuickJSHandle, execute: RunExecute): WireReply =>
  withHandle(sandbox, evaluated, () => {
    const state = settled(sandbox, evaluated)
    if (state === undefined) {
      return TERMINATED
    }
    if (state.type === "rejected") {
      return failure(sandbox, state.error)
    }
    if (state.type === "pending") {
      return TERMINATED
    }
    const readNamespace = (fulfilled: QuickJSHandle) =>
      withHandle(sandbox, sandbox.ctx.getProp(fulfilled, "namespace"), (namespace) =>
        resolveExport(sandbox, namespace, execute),
      )
    return state.notAPromise ? readNamespace(state.value) : withHandle(sandbox, state.value, readNamespace)
  })

// Rules 4, 16, and 17: the lockdown, the export resolution, and the bridge, then the carrier of the run's globals and
// imports, which the meta module reads and deletes before any module the caller wrote runs.
const prepare = (sandbox: Sandbox, request: RunRequest): QuickJSHandle | WireReply => {
  const { ctx } = sandbox
  const locked = ctx.evalCode(LOCKDOWN, "<lockdown>")
  if (locked.error) {
    return failure(sandbox, locked.error)
  }
  sandbox.exhausted = locked.value
  const exported = ctx.evalCode(EXPORTS, "<lockdown>")
  if (exported.error) {
    return failure(sandbox, exported.error)
  }
  sandbox.exports = exported.value
  const same = ctx.evalCode("Object.is", "<lockdown>")
  if (same.error) {
    return failure(sandbox, same.error)
  }
  sandbox.same = same.value
  const bridge = openBridge({ ctx, ctrl: sandbox.ctrl, port: sandbox.port, stopped: sandbox.stopped })
  if ("error" in bridge) {
    return failure(sandbox, bridge.error)
  }
  sandbox.bridge = bridge
  const carried = bridge.carrier(request)
  return carried.error ? failure(sandbox, carried.error) : carried.value
}

const evaluate = (sandbox: Sandbox, request: RunRequest): WireReply => {
  const { ctx } = sandbox
  const prepared = prepare(sandbox, request)
  if ("status" in prepared) {
    return prepared
  }
  const carrier = `${sandbox.graph.prefix}evaluating`
  installLoader(sandbox, carrier)
  withHandle(sandbox, prepared, (carried) => ctx.setProp(ctx.global, carrier, carried))
  const evaluated = ctx.evalCode(runnerModule(sandbox.graph), runnerName(sandbox.graph), { type: "module" })
  if (evaluated.error) {
    return started(sandbox, carrier) ? failure(sandbox, evaluated.error) : linkFailure(sandbox, evaluated.error)
  }
  return settleModule(sandbox, evaluated.value, request.execute ?? DEFAULT_EXECUTE)
}

// The handles the host kept, then the context and the runtime.
const free = (rt: QuickJSRuntime | undefined, sandbox: Sandbox | undefined) => {
  rt?.setMemoryLimit(-1)
  const kept = [...(sandbox?.refused.map(({ thrown }) => thrown) ?? []), sandbox?.same, sandbox?.exports]
  for (const handle of [...kept, sandbox?.exhausted]) {
    handle?.dispose()
  }
  sandbox?.bridge?.dispose()
  sandbox?.ctx.dispose()
  rt?.dispose()
}

const DEFAULT_EXECUTE: RunExecute = { fn: "default" }

// Rules 12 and 17: the request's module graph. Linking reads only each import's export names.
const graphOf = (request: RunRequest) => {
  const { filename, language, modules = {} } = request
  const imports = Object.fromEntries(
    Object.entries(request.imports?.names ?? {}).map(([specifier, names]) => [
      specifier,
      Object.fromEntries(names.map((name) => [name, true])),
    ]),
  )
  const globals = [
    ...(request.globals?.names ?? []),
    ...(request.report ? ["report"] : []),
    ...(request.console ? ["console"] : []),
  ]
  return moduleGraph({ filename, language, imports, modules, globals })
}

// Rule 2: a fresh runtime and context for each call, both disposed when it ends. A tainted run, a WebAssembly trap, or a
// disposal that throws replaces the whole engine before the run replies, and a tainted runtime is dropped unfreed.
const execute = async (request: RunRequest): Promise<WireReply> => {
  const ctrl = new Int32Array(request.ctrl)
  const graph = graphOf(request)
  const modules = linkModules(graph, request.filename, request.source, new Map())
  if (!(modules instanceof Map)) {
    return { status: "link_error", error: modules }
  }
  let disposed = false
  let rt: QuickJSRuntime | undefined
  let sandbox: Sandbox | undefined
  let reply: WireReply
  let trapped = false
  try {
    rt = engine.newRuntime()
    rt.setInterruptHandler(() => disposed || Atomics.load(ctrl, 0) !== 0)
    rt.setMaxStackSize(STACK_LIMIT_BYTES)
    const limit = request.memoryLimitBytes
    const port = request.port as MessagePort | undefined
    const stopped = () => disposed || Atomics.load(ctrl, 0) !== 0
    sandbox = { ctx: rt.newContext(), rt, limit, ctrl, port, graph, modules, refused: [], tainted: false, stopped }
    rt.setMemoryLimit(request.memoryLimitBytes)
    reply = Atomics.load(ctrl, 0) === 0 ? evaluate(sandbox, request) : failed("Terminated before start")
  } catch (error) {
    // Heap exhaustion settles through the lockdown's check, so a trap is an engine fault, not a memory limit.
    trapped = engineInterrupted(error)
    reply = failed(describeCause(error))
  }
  disposed = true
  if (trapped || sandbox?.tainted) {
    engine = await load()
    return reply
  }
  try {
    free(rt, sandbox)
  } catch (error) {
    engine = await load()
    // Dispose can only invalidate a run that had succeeded; an existing error/memory/link_error/terminated reply stays intact.
    if (reply.status === "success") {
      return failed(describeCause(error))
    }
  }
  return reply
}

// Rule 14: no reply carries a generated name or a host path.
const sanitized = (reply: WireReply): WireReply =>
  reply.status === "success" ? reply : { status: reply.status, error: sanitizeError(reply.error) }

const replying = async (request: RunRequest) => {
  try {
    return sanitized(await execute(request))
  } catch (error) {
    return sanitized(failed(describeCause(error)))
  }
}

// Rule 16: the reply follows the run's other messages on its port. A request without a port, as a test sends, gets the
// decoded reply on the Worker's own.
const own = parentPort
if (own === null) {
  throw new Error("code-worker.ts runs only as a Worker")
}
own.on("message", async (request: RunRequest) => {
  const reply = await replying(request)
  const channel = request.port as MessagePort | undefined
  if (channel === undefined) {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A Worker port takes no target origin.
    own.postMessage(decodeReply(reply))
  } else {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A MessagePort takes no target origin.
    channel.postMessage({ type: "done", reply })
  }
})
