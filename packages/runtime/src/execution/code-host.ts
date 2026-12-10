import type { CodeExecutionResult } from "@standardagents/spec"
import { Function } from "effect"
import { decode, encode, transferBytes } from "#runtime/execution/code-marshal.ts"
import type { Bridged, Bridges } from "#runtime/execution/code-marshal.ts"
import {
  MAX_LOG_BYTES,
  MAX_LOGS,
  MAX_PENDING_BRIDGES,
  MAX_REPORT_BYTES,
  MAX_REPORTS,
} from "#runtime/execution/code-protocol.ts"
import type {
  BridgeError,
  CodeWorkerRun,
  HostMessage,
  Transfer,
  WorkerMessage,
} from "#runtime/execution/code-protocol.ts"
import { HandleExpired, SerializationError } from "#runtime/store/model.ts"
import { describeCause, everyIndex } from "#runtime/untrusted.ts"

type Log = CodeExecutionResult["logs"][number]
type Message<T extends WorkerMessage["type"]> = Extract<WorkerMessage, { type: T }>

// Code execution design note rule 16: the host half of one run's bridge.
export interface HostBridge {
  // Gives the host functions and promises in an admitted value their ids.
  readonly bridges: Bridges
  readonly reports: readonly unknown[]
  readonly logs: readonly Log[]
  // Starts watching the promises admission found, with the run's report sink.
  readonly start: (sink: ((value: unknown) => unknown) | undefined) => void
  // Sends what was queued before the Worker took the run, then sends directly.
  readonly attach: (run: CodeWorkerRun) => void
  readonly receive: (message: WorkerMessage) => void
  // Rule 8: once a termination is asked for, each pending callback and sandbox promise rejects with HandleExpired, and a
  // later answer from the sandbox or a later call is ignored or expired, so one the termination interrupts never sees
  // its error.
  readonly expire: () => void
  // Rule 8: fences the run. Nothing more is sent, and each pending callback and sandbox promise rejects with
  // HandleExpired.
  readonly close: () => void
}

const errorName = (error: unknown) => {
  try {
    const name: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "name") : undefined
    return typeof name === "string" ? name : "Error"
  } catch {
    return "Error"
  }
}

// Rule 16: a thrown host value crosses as its name and message, without a stack.
const bridgeError = (error: unknown): BridgeError => ({ name: errorName(error), message: describeCause(error) })

const hostError = ({ name, message }: BridgeError) => {
  if (name === "SerializationError") {
    return new SerializationError({ message })
  }
  const error = new Error(message)
  error.name = name
  return error
}

const thenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  typeof Reflect.get(value, "then") === "function"

const overflow = () => new RangeError(`More than ${MAX_PENDING_BRIDGES} bridge calls are pending`)

type Resolvers = ReturnType<typeof Promise.withResolvers<unknown>>

export const openHostBridge = (): HostBridge => {
  const fns: unknown[] = []
  const fnIds = new Map<unknown, number>()
  const promiseIds = new Map<unknown, number>()
  const unwatched: [Promise<unknown>, number][] = []
  const reports: unknown[] = []
  const logs: Log[] = []
  const callbacks = new Map<number, (...args: unknown[]) => Promise<unknown>>()
  const calls = new Map<number, Resolvers>()
  // Rule 16: each sandbox promise the host holds, by its id, and the resolvers of those still pending.
  const sandboxPromises = new Map<number, Promise<unknown>>()
  const unsettled = new Map<number, Resolvers>()
  const outbox: HostMessage[] = []
  let sink: ((value: unknown) => unknown) | undefined
  let run: CodeWorkerRun | undefined
  let closed = false
  let expired = false
  let started = false
  let pending = 0
  let promises = 0
  let invocations = 0
  let reportBytes = 0
  let logBytes = 0

  const post = (message: HostMessage) => {
    if (closed) {
      return
    }
    if (run === undefined) {
      outbox.push(message)
    } else {
      run.post(message)
    }
  }

  const bridges: Bridges = {
    fn: (value) => {
      const known = fnIds.get(value)
      if (known !== undefined) {
        return known
      }
      fnIds.set(value, fns.length)
      return fns.push(value) - 1
    },
    promise: (value) => {
      const known = promiseIds.get(value)
      if (known !== undefined) {
        return known
      }
      // Rule 15: a promise a value carries is a pending bridge as an async host call is.
      if (pending + unwatched.length >= MAX_PENDING_BRIDGES) {
        throw overflow()
      }
      const id = promises++
      promiseIds.set(value, id)
      unwatched.push([value, id])
      return id
    },
  }

  // Rule 16: a host promise settles in the sandbox through async_settled. Once the run settled, nothing is sent.
  const watch = async (promise: PromiseLike<unknown>, id: number) => {
    let settled: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown }
    try {
      settled = { ok: true, value: await promise }
    } catch (error) {
      settled = { ok: false, error }
    } finally {
      pending--
    }
    if (closed) {
      return
    }
    const outcome = settled.ok ? send(settled.value) : { error: bridgeError(settled.error) }
    post({ type: "async_settled", promise: id, ...outcome })
  }

  const watchNew = () => {
    if (started) {
      for (const [promise, id] of unwatched.splice(0)) {
        pending++
        void watch(promise, id)
      }
    }
  }

  // Encodes a host value for the sandbox, its functions and promises bridged. A value that fails to encode leaves no id
  // behind, so a later value with the same promise registers and watches it afresh.
  const send = (value: unknown): { readonly value: Transfer } | { readonly error: BridgeError } => {
    const fnStart = fns.length
    const promiseStart = unwatched.length
    try {
      const transfer = encode(value, bridges)
      watchNew()
      return { value: transfer }
    } catch (error) {
      for (const fn of fns.splice(fnStart)) {
        fnIds.delete(fn)
      }
      for (const [promise] of unwatched.splice(promiseStart)) {
        promiseIds.delete(promise)
      }
      return { error: bridgeError(error) }
    }
  }

  const callback = (id: number) => {
    const known = callbacks.get(id)
    if (known !== undefined) {
      return known
    }
    // Rule 16: a sandbox function always answers the host with a promise.
    const invoke = async (...args: unknown[]): Promise<unknown> => {
      if (expired) {
        throw new HandleExpired()
      }
      if (pending >= MAX_PENDING_BRIDGES) {
        throw overflow()
      }
      pending++
      const sent = send(args)
      if ("error" in sent) {
        pending--
        throw hostError(sent.error)
      }
      if (expired) {
        pending--
        throw new HandleExpired()
      }
      const cbCallId = invocations++
      const call = Promise.withResolvers<unknown>()
      calls.set(cbCallId, call)
      post({ type: "invoke_sandbox_fn", cbCallId, fn: id, args: sent.value })
      return call.promise
    }
    callbacks.set(id, invoke)
    return invoke
  }

  // Rule 16: a sandbox promise is a pending bridge until it settles, and expires with the run.
  const sandboxPromise = (id: number) => {
    const known = sandboxPromises.get(id)
    if (known !== undefined) {
      return known
    }
    const deferred = Promise.withResolvers<unknown>()
    // A host that never reads the promise must not see its rejection as unhandled.
    void deferred.promise.catch(Function.constVoid)
    sandboxPromises.set(id, deferred.promise)
    if (expired) {
      deferred.reject(new HandleExpired())
    } else if (pending >= MAX_PENDING_BRIDGES) {
      deferred.reject(overflow())
    } else {
      pending++
      unsettled.set(id, deferred)
    }
    return deferred.promise
  }

  const sandboxValues: Bridged = { fn: callback, promise: sandboxPromise }

  const settleWith = (deferred: Resolvers, message: { readonly value: Transfer } | { readonly error: BridgeError }) => {
    if ("error" in message) {
      deferred.reject(hostError(message.error))
      return
    }
    try {
      deferred.resolve(decode(message.value, sandboxValues))
    } catch (error) {
      deferred.reject(error)
    }
  }

  const reply = (callId: number, value: unknown) => {
    if (thenable(value)) {
      if (pending >= MAX_PENDING_BRIDGES) {
        void Promise.resolve(value).then(Function.constVoid, Function.constVoid)
        post({ type: "sync_err", callId, error: bridgeError(overflow()) })
        return
      }
      pending++
      const id = promises++
      post({ type: "async_pending", callId, promise: id })
      void watch(value, id)
      return
    }
    const sent = send(value)
    post("error" in sent ? { type: "sync_err", callId, ...sent } : { type: "sync_ok", callId, value: sent.value })
  }

  // Rule 16: calls a host function with this undefined and the decoded arguments.
  const onCall = ({ callId, fn, args }: Message<"call_host">) => {
    let value: unknown
    try {
      const target = fns[fn]
      const list = decode(args, sandboxValues)
      if (typeof target !== "function" || !Array.isArray(list)) {
        throw new TypeError("The sandbox called something that is not a host function")
      }
      value = Reflect.apply(target, undefined, list)
      reply(callId, value)
    } catch (error) {
      post({ type: "sync_err", callId, error: bridgeError(error) })
    }
  }

  // Rule 18: snapshot #1 is retained before the sink sees snapshot #2, so nothing the sink does reaches the record.
  const onReport = ({ callId, value }: Message<"report">) => {
    const size = transferBytes(value)
    if (reports.length >= MAX_REPORTS || reportBytes + size > MAX_REPORT_BYTES) {
      const limit = new RangeError(`A run retains at most ${MAX_REPORTS} reports and ${MAX_REPORT_BYTES} bytes of them`)
      post({ type: "sync_err", callId, error: bridgeError(limit) })
      return
    }
    try {
      const snapshot = decode(value)
      const delivered = decode(value)
      reports.push(snapshot)
      reportBytes += size
      const returned = sink?.(delivered)
      if (thenable(returned)) {
        void Promise.resolve(returned).then(Function.constVoid, Function.constVoid)
      }
      post({ type: "sync_ok", callId, value: encode(undefined) })
    } catch (error) {
      post({ type: "sync_err", callId, error: bridgeError(error) })
    }
  }

  // Rule 18: a log past either limit is dropped without a word to the sandbox. Each part holds consecutive arguments.
  const onConsole = ({ level, args, timestamp }: Message<"console">) => {
    const size = args.reduce((total, arg) => total + transferBytes(arg), 0)
    if (logs.length >= MAX_LOGS || logBytes + size > MAX_LOG_BYTES) {
      return
    }
    try {
      const parts = args.map((arg) => decode(arg))
      if (!everyIndex(parts, Array.isArray)) {
        return
      }
      logs.push({ level, args: parts.flat(), timestamp })
      logBytes += size
    } catch {
      // A log the host cannot decode is dropped as one past the limits is.
    }
  }

  const onSettled = (message: Message<"cb_settled">) => {
    const call = calls.get(message.cbCallId)
    if (call === undefined) {
      return
    }
    calls.delete(message.cbCallId)
    pending--
    settleWith(call, message)
  }

  const onPromiseSettled = (message: Message<"sb_promise_settled">) => {
    const deferred = unsettled.get(message.promise)
    if (deferred === undefined) {
      return
    }
    unsettled.delete(message.promise)
    pending--
    settleWith(deferred, message)
  }

  const expire = () => {
    expired = true
    const pendingResolvers = [...calls.values(), ...unsettled.values()]
    pending -= pendingResolvers.length
    calls.clear()
    unsettled.clear()
    for (const deferred of pendingResolvers) {
      deferred.reject(new HandleExpired())
    }
  }

  return {
    bridges,
    reports,
    logs,
    start: (reportSink) => {
      sink = reportSink
      started = true
      watchNew()
    },
    attach: (worker) => {
      run = worker
      for (const message of outbox.splice(0)) {
        post(message)
      }
    },
    receive: (message) => {
      if (closed) {
        return
      }
      if (message.type === "call_host") {
        onCall(message)
      } else if (message.type === "report") {
        onReport(message)
      } else if (message.type === "console") {
        onConsole(message)
      } else if (message.type === "cb_settled") {
        onSettled(message)
      } else if (message.type === "sb_promise_settled") {
        onPromiseSettled(message)
      }
    },
    expire,
    close: () => {
      closed = true
      outbox.length = 0
      unwatched.length = 0
      fns.length = 0
      fnIds.clear()
      promiseIds.clear()
      callbacks.clear()
      sandboxPromises.clear()
      sink = undefined
      run = undefined
      expire()
    },
  }
}
