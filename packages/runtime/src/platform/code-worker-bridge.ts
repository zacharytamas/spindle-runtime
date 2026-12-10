import { receiveMessageOnPort } from "node:worker_threads"
import type { MessagePort } from "node:worker_threads"
import type { QuickJSContext, QuickJSDeferredPromise, QuickJSHandle } from "quickjs-emscripten-core"
import { SANDBOX_CODEC } from "#runtime/execution/code-codec-guest.ts"
import { MAX_TRANSFER_NODES } from "#runtime/execution/code-protocol.ts"
import type {
  BridgeError,
  HostMessage,
  LogLevel,
  RunRequest,
  Transfer,
  WorkerMessage,
} from "#runtime/execution/code-protocol.ts"
import { describeCause } from "#runtime/untrusted.ts"

type Settlement = { readonly value: Transfer } | { readonly error: BridgeError }
type Outcome = { readonly value: QuickJSHandle; readonly error?: undefined } | { readonly error: QuickJSHandle }

const CODEC_KEYS = [
  "encode",
  "decode",
  "error",
  "watchPromises",
  "hostFunction",
  "report",
  "console",
  "invoke",
  "carrier",
] as const
type Codec = Record<(typeof CODEC_KEYS)[number], QuickJSHandle>

const LEVELS = new Set<string>(["log", "info", "warn", "error", "debug"])
const SERIALIZATION: BridgeError = { name: "SerializationError", message: "The value cannot be transferred" }

// Code execution design note rule 16: the Worker's half of one run's bridge. It turns transfers into sandbox values and
// back through the sandbox codec, calls the host and waits for its reply, and settles the promises the host gave.
export interface Bridge {
  // The object the meta module reads: the decoded globals with report and console, and the decoded imports.
  readonly carrier: (request: RunRequest) => Outcome
  readonly decode: (transfer: Transfer | undefined) => Outcome
  // A sandbox value as a transfer, or the error the sandbox codec threw.
  readonly encode: (handle: QuickJSHandle) => Transfer | { readonly thrown: QuickJSHandle }
  // Waits until the host sends something, then delivers each host promise settlement it sent.
  readonly wait: () => void
  readonly dispose: () => void
}

interface BridgeOptions {
  readonly ctx: QuickJSContext
  readonly ctrl: Int32Array
  readonly port: MessagePort | undefined
  // True once the run is interrupted or its isolate is being disposed.
  readonly stopped: () => boolean
}

// The handles a sandbox call needs for the duration of the call, disposed together.
const scoped = <A>(handles: QuickJSHandle[], body: () => A): A => {
  try {
    return body()
  } finally {
    for (const handle of handles) {
      if (handle.alive) {
        handle.dispose()
      }
    }
  }
}

// rule 16: the Worker side of the bridge. Every handle it creates is disposed by dispose.
export const openBridge = ({ ctx, ctrl, port, stopped }: BridgeOptions): Bridge | { readonly error: QuickJSHandle } => {
  const evaluated = ctx.evalCode(SANDBOX_CODEC, "<lockdown>")
  if (evaluated.error) {
    return { error: evaluated.error }
  }
  const codec = Object.fromEntries(CODEC_KEYS.map((key) => [key, ctx.getProp(evaluated.value, key)])) as Codec
  evaluated.value.dispose()
  const kept: QuickJSHandle[] = Object.values(codec)
  const proxies = new Map<number, QuickJSHandle>()
  const deferreds = new Map<number, QuickJSDeferredPromise>()
  const callbacks = new Map<number, QuickJSHandle>()
  const replies = new Map<number, HostMessage>()
  const settlements: Extract<HostMessage, { type: "async_settled" }>[] = []
  let calls = 0
  let nextCallback = 0

  const post = (message: WorkerMessage) => port?.postMessage(message)

  const errorHandle = ({ name, message }: BridgeError): QuickJSHandle => {
    const texts = [ctx.newString(name), ctx.newString(message)]
    return scoped(texts, () => {
      const made = ctx.callFunction(codec.error, ctx.undefined, ...texts)
      if (made.error) {
        made.error.dispose()
        return ctx.newError({ name, message })
      }
      return made.value
    })
  }

  const dumpError = (handle: QuickJSHandle): BridgeError => {
    try {
      const dumped: unknown = ctx.dump(handle)
      const name = typeof dumped === "object" && dumped !== null ? Reflect.get(dumped, "name") : undefined
      return { name: typeof name === "string" ? name : "Error", message: describeCause(dumped) }
    } catch (error) {
      return { name: "Error", message: describeCause(error) }
    }
  }

  const prop = <A>(handle: QuickJSHandle, key: number | string, read: (item: QuickJSHandle) => A): A => {
    const item = ctx.getProp(handle, key)
    try {
      return read(item)
    } finally {
      item.dispose()
    }
  }

  // Reads each element of a sandbox array the codec built.
  const items = <A>(list: QuickJSHandle, read: (item: QuickJSHandle) => A): A[] => {
    // ctx.getLength reads through a heap view that goes stale once WebAssembly memory grows, so length is read as a
    // property.
    const length = prop(list, "length", (item) => (ctx.typeof(item) === "number" ? ctx.getNumber(item) : 0))
    if (length > MAX_TRANSFER_NODES + 1) {
      throw new RangeError("The codec returned too many items")
    }
    return Array.from({ length }, (_, index) => {
      const item = ctx.getProp(list, index)
      try {
        return read(item)
      } finally {
        item.dispose()
      }
    })
  }

  // An encoded [json, buffers, functions, promises] list as a transfer. Functions and promises are registered only
  // once reading the entire transfer succeeds, so a failed transfer never strands a promise or leaks a callback.
  const readTransfer = (triple: QuickJSHandle): Transfer => {
    const json = prop(triple, 0, (item) => (ctx.typeof(item) === "string" ? ctx.getString(item) : undefined))
    if (json === undefined) {
      throw new TypeError("The codec returned no JSON")
    }
    const buffers = prop(triple, 1, (list) =>
      items(list, (item) => {
        const bytes = ctx.getArrayBuffer(item)
        try {
          return new Uint8Array(bytes.value).buffer
        } finally {
          bytes.dispose()
        }
      }),
    )
    const fnHandles = prop(triple, 2, (list) => items(list, (item) => item.dup()))
    let promises: number[]
    try {
      promises = prop(triple, 3, (list) => {
        const length = prop(list, "length", (item) => (ctx.typeof(item) === "number" ? ctx.getNumber(item) : 0))
        if (length > MAX_TRANSFER_NODES + 1) {
          throw new RangeError("The codec returned too many items")
        }
        if (length === 0) {
          return []
        }
        const watched = ctx.callFunction(codec.watchPromises, ctx.undefined, list, native.promised)
        if (watched.error) {
          watched.error.dispose()
          throw new Error("The codec failed to watch transferred promises")
        }
        try {
          return items(watched.value, (item) => {
            if (ctx.typeof(item) !== "number") {
              throw new TypeError("The codec returned a malformed promise id")
            }
            return ctx.getNumber(item)
          })
        } finally {
          watched.value.dispose()
        }
      })
    } catch (error) {
      for (const handle of fnHandles) {
        handle.dispose()
      }
      throw error
    }
    const fns = fnHandles.map((handle) => {
      const id = nextCallback++
      callbacks.set(id, handle)
      return id
    })
    return { json, buffers, fns, promises }
  }

  const deferredFor = (id: number) => {
    const known = deferreds.get(id)
    if (known) {
      return known
    }
    const deferred = ctx.newPromise()
    deferreds.set(id, deferred)
    return deferred
  }

  const callHost = (idHandle: QuickJSHandle, triple: QuickJSHandle) => {
    let args: Transfer
    try {
      args = readTransfer(triple)
    } catch {
      return { error: errorHandle(SERIALIZATION) }
    }
    const callId = calls++
    post({ type: "call_host", callId, fn: ctx.getNumber(idHandle), args })
    return answer(waitFor(callId))
  }

  const proxy = (id: number) => {
    const known = proxies.get(id)
    if (known) {
      return known
    }
    const number = ctx.newNumber(id)
    const made = scoped([number], () => ctx.callFunction(codec.hostFunction, ctx.undefined, native.call, number))
    if (made.error) {
      made.error.dispose()
      return ctx.undefined
    }
    proxies.set(id, made.value)
    return made.value
  }

  const list = (handles: readonly QuickJSHandle[]) => {
    const array = ctx.newArray()
    for (const [index, handle] of handles.entries()) {
      ctx.setProp(array, index, handle)
    }
    return array
  }

  const decode = (transfer: Transfer | undefined): Outcome => {
    if (transfer === undefined) {
      return { value: ctx.undefined }
    }
    const buffers = transfer.buffers.map((buffer) => ctx.newArrayBuffer(buffer))
    const json = ctx.newString(transfer.json)
    const lists = [
      list(buffers),
      list(transfer.fns.map(proxy)),
      list(transfer.promises.map((id) => deferredFor(id).handle)),
    ]
    return scoped([...buffers, json, ...lists], () => ctx.callFunction(codec.decode, ctx.undefined, json, ...lists))
  }

  // A reply as what the sandbox call returns or throws.
  const answer = (reply: HostMessage | undefined) => {
    switch (reply?.type) {
      case "sync_ok": {
        return decode(reply.value)
      }
      case "sync_err": {
        return { error: errorHandle(reply.error) }
      }
      case "async_pending": {
        return { value: deferredFor(reply.promise).handle.dup() }
      }
      default: {
        return { error: ctx.newError({ name: "TerminatedError", message: "Execution terminated" }) }
      }
    }
  }

  // A call a termination interrupts answers nothing: the host expires it when the run settles.
  const invoke = ({ cbCallId, fn, args }: Extract<HostMessage, { type: "invoke_sandbox_fn" }>) => {
    const target = callbacks.get(fn)
    if (stopped()) {
      return
    }
    const decoded = decode(args)
    if (decoded.error) {
      post({ type: "cb_settled", cbCallId, error: dumpError(decoded.error) })
      decoded.error.dispose()
      return
    }
    const id = ctx.newNumber(cbCallId)
    const called = scoped([decoded.value, id], () =>
      target === undefined
        ? { error: errorHandle({ name: "HandleExpired", message: "The sandbox function is gone" }) }
        : ctx.callFunction(codec.invoke, ctx.undefined, native.settled, id, target, decoded.value),
    )
    if (called.error === undefined) {
      called.value.dispose()
      return
    }
    if (!stopped()) {
      post({ type: "cb_settled", cbCallId, error: dumpError(called.error) })
    }
    called.error.dispose()
  }

  const route = (message: HostMessage) => {
    if (message.type === "invoke_sandbox_fn") {
      invoke(message)
    } else if (message.type === "async_settled") {
      settlements.push(message)
    } else {
      replies.set(message.callId, message)
    }
  }

  // Samples the wake sequence before draining, so a message posted after the drain changes it and Atomics.wait returns.
  const pump = () => {
    const seq = Atomics.load(ctrl, 1)
    let drained = false
    for (let received = port && receiveMessageOnPort(port); received; received = port && receiveMessageOnPort(port)) {
      drained = true
      route(received.message as HostMessage)
    }
    if (!drained && !stopped()) {
      Atomics.wait(ctrl, 1, seq)
    }
  }

  const waitFor = (callId: number) => {
    for (;;) {
      const reply = replies.get(callId)
      if (reply !== undefined) {
        replies.delete(callId)
        return reply
      }
      if (stopped()) {
        return undefined
      }
      pump()
    }
  }

  const settle = (message: Extract<HostMessage, { type: "async_settled" }>) => {
    const deferred = deferredFor(message.promise)
    const outcome = "error" in message ? { error: errorHandle(message.error) } : decode(message.value)
    if (outcome.error) {
      deferred.reject(outcome.error)
      outcome.error.dispose()
    } else {
      deferred.resolve(outcome.value)
      outcome.value.dispose()
    }
  }

  const reportNative = (triple: QuickJSHandle) => {
    let value: Transfer
    try {
      value = readTransfer(triple)
    } catch {
      return { error: errorHandle(SERIALIZATION) }
    }
    const callId = calls++
    post({ type: "report", callId, value })
    const reply = waitFor(callId)
    return reply?.type === "sync_ok" ? undefined : answer(reply)
  }

  const logNative = (levelHandle: QuickJSHandle, encoded: QuickJSHandle) => {
    const level = ctx.typeof(levelHandle) === "string" ? ctx.getString(levelHandle) : ""
    try {
      if (LEVELS.has(level)) {
        post({ type: "console", level: level as LogLevel, args: items(encoded, readTransfer), timestamp: Date.now() })
      }
    } catch {
      // A log the codec could not hand over is dropped, as one past the limits is.
    }
  }

  // What the codec settled a callback or a promise with: an encoded value, or a [name, message] pair.
  const settlement = (ok: QuickJSHandle, payload: QuickJSHandle): Settlement => {
    if (ctx.typeof(ok) !== "boolean" || ctx.dump(ok) !== true) {
      const [name, message] = [0, 1].map((key) => prop(payload, key, (item) => describeCause(ctx.dump(item))))
      return { error: { name: name ?? "Error", message: message ?? "" } }
    }
    try {
      return { value: readTransfer(payload) }
    } catch {
      return { error: SERIALIZATION }
    }
  }

  const settledNative = (idHandle: QuickJSHandle, ok: QuickJSHandle, payload: QuickJSHandle) => {
    post({ type: "cb_settled", cbCallId: ctx.getNumber(idHandle), ...settlement(ok, payload) })
  }

  // Rule 16: a sandbox promise the host holds settles there through sb_promise_settled.
  const promisedNative = (idHandle: QuickJSHandle, ok: QuickJSHandle, payload: QuickJSHandle) => {
    post({ type: "sb_promise_settled", promise: ctx.getNumber(idHandle), ...settlement(ok, payload) })
  }

  const native = {
    call: ctx.newFunction("call", callHost),
    report: ctx.newFunction("report", reportNative),
    log: ctx.newFunction("log", logNative),
    settled: ctx.newFunction("settled", settledNative),
    promised: ctx.newFunction("promised", promisedNative),
  }
  kept.push(...Object.values(native))

  const wrap = (maker: QuickJSHandle, inner: QuickJSHandle): Outcome => ctx.callFunction(maker, ctx.undefined, inner)

  const carrier = (request: RunRequest): Outcome => {
    const parts = [
      decode(request.globals?.values),
      decode(request.imports?.values),
      request.report ? wrap(codec.report, native.report) : { value: ctx.undefined },
      request.console ? wrap(codec.console, native.log) : { value: ctx.undefined },
    ]
    const owned = parts.flatMap((part) => (part.error ? [part.error] : [part.value]))
    return scoped(owned, () => {
      const failed = parts.find((part) => part.error)
      if (failed?.error) {
        return { error: failed.error.dup() }
      }
      return ctx.callFunction(
        codec.carrier,
        ctx.undefined,
        ...parts.map((part) => (part.error ? ctx.undefined : part.value)),
      )
    })
  }

  return {
    carrier,
    decode,
    encode: (handle) => {
      const encoded = ctx.callFunction(codec.encode, ctx.undefined, handle, ctx.false)
      if (encoded.error) {
        return { thrown: encoded.error }
      }
      try {
        return readTransfer(encoded.value)
      } catch {
        return { thrown: errorHandle(SERIALIZATION) }
      } finally {
        encoded.value.dispose()
      }
    },
    wait: () => {
      if (settlements.length === 0) {
        pump()
      }
      for (let message = settlements.shift(); message !== undefined && !stopped(); message = settlements.shift()) {
        try {
          settle(message)
        } catch {
          // Settling fails only when the run is interrupted or out of heap, which ends the run.
        }
      }
    },
    dispose: () => {
      for (const handle of [...kept, ...proxies.values(), ...callbacks.values()]) {
        if (handle.alive) {
          handle.dispose()
        }
      }
      for (const deferred of deferreds.values()) {
        deferred.dispose()
      }
    },
  }
}
