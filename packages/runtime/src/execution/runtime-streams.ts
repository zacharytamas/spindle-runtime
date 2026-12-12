import type {
  RuntimeByteStream,
  RuntimeStreamErrorCode,
  RuntimeStreamResult,
  RuntimeStreams,
} from "@standardagents/spec"
import { Clock, Effect, Function, Latch, Predicate } from "effect"
import { unrefTimer } from "#platform"
import { onChainAbort } from "#runtime/execution/abort-link.ts"
import type { Callback } from "#runtime/execution/callback.ts"
import { sleepUntil } from "#runtime/execution/deadline.ts"
import type { Quiescing } from "#runtime/execution/deletion.ts"
import { isPlain } from "#runtime/execution/redact.ts"
import type { Chain, Thread } from "#runtime/store/model.ts"
import { describeCause, someIndex } from "#runtime/untrusted.ts"

// M7 design note rule 23 and DIVERGENCES.md: the open deadline of a request that names none.
const DEFAULT_OPEN_TIMEOUT_MS = 30_000
// setTimeout fires at once for a delay above 2^31 - 1 ms, so a longer deadline waits this long.
const MAX_TIMER_MS = 2_147_483_647
// M7-7 and DIVERGENCES.md: how long a supervisor's shutdown waits for the host's work in flight, a Spindle policy, in
// nanoseconds on the monotonic clock.
const SHUTDOWN_GRACE_NS = 5_000_000_000n
const CODES: ReadonlySet<unknown> = new Set(["unsupported", "unavailable", "refused", "timeout"])
const DELETING = "The thread is being deleted"
const DELETED = "The thread was deleted"
const TERMINATED = "The thread was terminated"
const SHUTTING_DOWN = "Spindle is shutting down"
const HOST_ENDED = "The execution host ended the stream"
const WITHHELD = "The execution host ended the stream with a reason this handle may not see"

// M7 design note rules 21 and 22: what Spindle hands the execution host, which owns authorization. capability and
// metadata are the caller's, passed on as they came.
export interface RuntimeStreamHostOpenRequest {
  readonly threadId: string
  readonly owner: string | null
  readonly capability: string
  readonly metadata?: Record<string, unknown>
  readonly timeoutMs: number
  // Aborts when the open times out or is fenced, so the host can stop opening.
  readonly signal: AbortSignal
}

export interface RuntimeStreamHostStream {
  readonly ok: true
  readonly readable: ReadableStream<Uint8Array>
  readonly writable: WritableStream<Uint8Array>
  // Called once when the stream ends, whatever ended it.
  readonly close?: (reason?: string) => void
  // Registers a listener for the host's disconnect and returns its unsubscribe.
  readonly onDisconnect?: (listener: (reason?: string) => void) => () => void
}

export type RuntimeStreamHostOpenResult =
  | RuntimeStreamHostStream
  | { readonly ok: false; readonly error: string; readonly code?: RuntimeStreamErrorCode }

export interface RuntimeStreamHost {
  readonly open: (request: RuntimeStreamHostOpenRequest) => Promise<RuntimeStreamHostOpenResult>
}

interface Entry {
  readonly end: (reason: string) => void
  readonly freed: Latch.Latch
  // Lets the process exit while the entry still waits on the host, once shutdown has stopped waiting for it.
  readonly unhold: () => void
}

// Rule 23: a supervisor's pending opens and open streams by thread, which a deletion, a termination, and the
// supervisor's closing end. Nothing here is written to the store.
export interface RuntimeStreamRegistry extends Quiescing {
  readonly host: RuntimeStreamHost
  // Registers a pending open or an open stream under its thread. The result frees it, and a second call does nothing.
  readonly track: (threadId: string, end: (reason: string) => void, unhold?: () => void) => () => void
  // Why an open on the thread must not start, from what this process knows.
  readonly refusal: (threadId: string) => string | undefined
  // Why an open on the thread must not start, from the store, whichever handle or process asks.
  readonly stored: (threadId: string) => Promise<string | undefined>
  // Marks the threads as deleting and ends their opens and streams at once.
  readonly fence: (threadIds: Iterable<string>) => void
  readonly end: (threadIds: Iterable<string>, reason: string) => void
  readonly forget: (threadIds: readonly string[]) => void
  // M7-7: refuses every later open and ends every open and stream at once, which starts the shutdown's grace period.
  readonly close: Effect.Effect<void>
  // Closes, then waits for the host's work in flight until the grace period ends. Host code may still be running after
  // that, and a stream it returns late is disposed when it does. M7 cleanup fix round 1: the grace period ends at one
  // monotonic deadline, and after it a pending open's deadline no longer keeps the process alive.
  readonly dispose: Effect.Effect<void>
}

const endEach = (entries: Iterable<Entry>, reason: string) => {
  const waits: Effect.Effect<void>[] = []
  for (const entry of [...entries]) {
    waits.push(entry.freed.await)
    entry.end(reason)
  }
  return waits
}

const waitAll = (waits: readonly Effect.Effect<void>[]) =>
  Effect.all(waits, { concurrency: "unbounded", discard: true })

const trackIn =
  (live: Map<string, Set<Entry>>) =>
  (threadId: string, end: (reason: string) => void, unhold: () => void = Function.constVoid) => {
    const entry: Entry = { end, freed: Latch.makeUnsafe(), unhold }
    const entries = live.get(threadId) ?? new Set<Entry>()
    live.set(threadId, entries.add(entry))
    return () => {
      entries.delete(entry)
      if (entries.size === 0 && live.get(threadId) === entries) {
        live.delete(threadId)
      }
      entry.freed.openUnsafe()
    }
  }

// What admission reads of a thread from the store. undefined means it has no row.
export type StoredThread = Pick<Thread, "terminated" | "deletingAt" | "purgedAt"> | undefined

// Fix round 1, finding 2: a handle made before its thread was terminated, marked, or purged still reaches open, so the
// store's answer refuses it. A thread that cannot be read is refused too.
const storedRefusal = (thread: StoredThread) => {
  if (thread === undefined || thread.purgedAt !== null) {
    return DELETED
  }
  if (thread.deletingAt !== null) {
    return DELETING
  }
  return thread.terminated === null ? undefined : TERMINATED
}

export const makeRuntimeStreams = (
  host: RuntimeStreamHost,
  read: (threadId: string) => Promise<StoredThread>,
): RuntimeStreamRegistry => {
  // When the grace period of the supervisor's shutdown ends, on the monotonic clock, set as it starts, and what it waits
  // for.
  let deadline: bigint | undefined
  let ending: readonly Effect.Effect<void>[] = []
  const live = new Map<string, Set<Entry>>()
  const deleting = new Set<string>()
  const endThreads = (threadIds: Iterable<string>, reason: string) =>
    [...threadIds].flatMap((threadId) => endEach(live.get(threadId) ?? [], reason))
  const fence = (threadIds: Iterable<string>) => {
    const ids = [...threadIds]
    for (const threadId of ids) {
      deleting.add(threadId)
    }
    return endThreads(ids, DELETING)
  }
  // Fenced before anything ends, so an open that the host's cleanup starts is refused.
  const close = Effect.flatMap(Clock.monotonicTimeNanos, (now) =>
    Effect.sync(() => {
      if (deadline === undefined) {
        deadline = now + SHUTDOWN_GRACE_NS
        ending = endThreads([...live.keys()], SHUTTING_DOWN)
      }
      return deadline
    }),
  )
  return {
    host,
    track: trackIn(live),
    refusal: (threadId) => {
      if (deadline !== undefined) {
        return SHUTTING_DOWN
      }
      return deleting.has(threadId) ? DELETING : undefined
    },
    stored: (threadId) => read(threadId).then(storedRefusal, (error: unknown) => describeCause(error)),
    fence: (threadIds) => {
      fence(threadIds)
    },
    end: (threadIds, reason) => {
      endThreads(threadIds, reason)
    },
    forget: (threadIds) => {
      for (const threadId of threadIds) {
        deleting.delete(threadId)
      }
    },
    quiesce: (threadIds) => Effect.suspend(() => waitAll(fence(threadIds))),
    close: Effect.asVoid(close),
    // The race's fibers are interruptible, so the grace period ends the wait inside an uninterruptible finalizer too.
    dispose: Effect.gen(function* () {
      const until = yield* close
      yield* Effect.raceFirst(waitAll(ending), sleepUntil(until))
      for (const entries of live.values()) {
        for (const entry of entries) {
          entry.unhold()
        }
      }
    }),
  }
}

// What ends a pending open or an open stream besides its registry: each callback whose lifetime bounds the handle that
// opened it, the chain it was reached through, and the execution it belongs to. One that has already ended calls end at
// once. Returns the unlink.
export interface StreamOwner {
  readonly threadId: string
  readonly owner: string | null
  readonly deleting?: boolean | undefined
  readonly callbacks: readonly (Callback | undefined)[]
  readonly signal?: AbortSignal | undefined
  readonly chain?: Chain | undefined
  // Fix round 1, finding 1: set on a relayed handle. It fails when a host's reason would show a value classified on the
  // crossing.
  readonly screen?: ((text: string) => Promise<void>) | undefined
}

const linkOwner = (owner: StreamOwner, end: (reason: string) => void) => {
  const unlinks: (() => void)[] = []
  for (const callback of owner.callbacks) {
    if (callback) {
      unlinks.push(callback.onEnd(() => end("The call that opened this stream ended")))
    }
  }
  if (owner.chain) {
    unlinks.push(onChainAbort(owner.chain, () => end("A run this call was reached through was aborted")))
  }
  const { signal } = owner
  const abort = () => end("The execution that opened this stream was aborted")
  if (signal?.aborted) {
    abort()
  } else if (signal) {
    signal.addEventListener("abort", abort, { once: true })
    unlinks.push(() => signal.removeEventListener("abort", abort))
  }
  return () => {
    for (const unlink of unlinks.splice(0)) {
      unlink()
    }
  }
}

const reasonOf = (cause: unknown, fallback: string) => (cause === undefined ? fallback : describeCause(cause))

// Each call is the host's code, so one that throws or rejects stops none of the others.
const quietly = (call: () => unknown) => {
  try {
    void Promise.resolve(call()).catch(Function.constVoid)
  } catch {
    // The host's cleanup failed. The stream has settled, and nothing waits for the cleanup's answer.
  }
}

const dispose = (hosted: RuntimeStreamHostStream, reason: string) => {
  quietly(() => hosted.readable.cancel(reason))
  quietly(() => hosted.writable.abort(reason))
  quietly(() => hosted.close?.(reason))
}

interface Outcome {
  ok: boolean
  error?: string
}

interface Sides {
  read?: ReadableStreamDefaultController<Uint8Array>
  write?: WritableStreamDefaultController | undefined
  outcome?: Outcome
  readDone?: true
  writeDone?: true
  // The caller's read in flight. The host's EOF closes the readable after it, so the chunk it carries arrives first.
  reading: Promise<void>
  // The write or close in flight on the host. The stream leaves its registry only once that settles.
  writing: Promise<void>
}

// Fix round 1, finding 1: what closed tells a relayed caller of a host's reason, once the crossing's screen passed it. A
// screen that refuses or fails withholds it.
const screenedOutcome = (screen: (text: string) => Promise<void>, error: string): Promise<Outcome> =>
  Promise.resolve()
    .then(() => screen(error))
    .then(
      () => ({ ok: false, error }),
      () => ({ ok: false, error: WITHHELD }),
    )

// Where a failure's text came from. A host's text crosses a relayed handle only through screenedOutcome.
type Source = "host" | "own"

// Fix round 1, finding 6: a reader taken before getWriter throws is released, so the host's readable can be cancelled.
const lock = (hosted: RuntimeStreamHostStream) => {
  const reader = hosted.readable.getReader()
  try {
    return { reader, writer: hosted.writable.getWriter() }
  } catch (error) {
    reader.releaseLock()
    throw error
  }
}

// Rule 23: closed settles once. It is ok only after the readable reached EOF and the writable closed, both cleanly. Any
// failure errors both wrappers at once, even under a held lock, cancels and aborts the host's sides, and settles it.
// Fix round 1, findings 3 and 6: the host's EOF and its errors settle it with no read or write waiting on them, and a
// settled stream releases the host's locks. Fix round 1, finding 1: on a screened stream, a host's failure errors the
// wrappers with the runtime's own text, and closed carries the host's text once screened.
const settlement = (hosted: RuntimeStreamHostStream, ended: () => void, screen?: (text: string) => Promise<void>) => {
  const { reader, writer } = lock(hosted)
  const closed = Promise.withResolvers<Outcome>()
  const sides: Sides = { reading: Promise.resolve(), writing: Promise.resolve() }
  const settle = (outcome: Outcome, reason = outcome.error, told: Outcome | Promise<Outcome> = outcome) => {
    sides.outcome = outcome
    closed.resolve(told)
    quietly(() => hosted.close?.(reason))
    quietly(() => reader.releaseLock())
    quietly(() => writer.releaseLock())
    ended()
  }
  const fail = (cause: unknown, fallback: string, source: Source = "own") => {
    if (sides.outcome !== undefined) {
      return
    }
    const error = reasonOf(cause, fallback)
    const told = source === "host" && screen ? screenedOutcome(screen, error) : undefined
    // Marked first, so a host callback that the teardown below reaches finds the stream settled.
    sides.outcome = { ok: false, error: told ? HOST_ENDED : error }
    const failure = new Error(sides.outcome.error)
    sides.read?.error(failure)
    sides.write?.error(failure)
    quietly(() => reader.cancel(error))
    quietly(() => writer.abort(error))
    settle(sides.outcome, error, told)
  }
  const finish = () => {
    if (sides.readDone && sides.writeDone && sides.outcome === undefined) {
      settle({ ok: true })
    }
  }
  const endRead = () => {
    if (sides.readDone === undefined && sides.outcome === undefined) {
      sides.readDone = true
      sides.read?.close()
      finish()
    }
  }
  const watchRead = async () => {
    try {
      await reader.closed
    } catch (error) {
      fail(error, "The execution host's readable failed", "host")
      return
    }
    await sides.reading.catch(Function.constVoid)
    endRead()
  }
  void watchRead()
  void writer.closed.catch((error: unknown) => fail(error, "The execution host's writable failed", "host"))
  return { reader, writer, closed: closed.promise, sides, fail, finish, endRead, screened: screen !== undefined }
}

type Settlement = ReturnType<typeof settlement>

const pullFrom = async (
  { reader, sides, fail, endRead }: Settlement,
  controller: ReadableStreamDefaultController<Uint8Array>,
) => {
  const next = await reader.read().catch((error: unknown) => {
    fail(error, "The execution host's readable failed", "host")
  })
  if (next === undefined || sides.outcome !== undefined) {
    return
  }
  if (next.done) {
    endRead()
  } else if (next.value instanceof Uint8Array) {
    controller.enqueue(next.value)
  } else {
    fail("The execution host sent a chunk that is not a Uint8Array", "")
  }
}

// Bytes reach the caller in the host's order, one host read per caller read.
const readableOf = (link: Settlement) =>
  new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        link.sides.read = controller
      },
      pull: (controller) => {
        link.sides.reading = pullFrom(link, controller)
        return link.sides.reading
      },
      cancel: (reason) => link.fail(reason, "The readable side was cancelled"),
    },
    { highWaterMark: 0 },
  )

// Writes reach the host one at a time, in order. close() half-closes: the host's writable closes and the readable keeps
// delivering. Fix round 1, finding 4: an abort settles the stream at once, even while a write or the half-close waits on
// the host, and a write or close that the host finishes after the stream failed fails too.
const writableOf = ({ writer, sides, fail, finish, screened }: Settlement) => {
  const onHost = (operation: () => Promise<void>, failed: string) => {
    const run = async () => {
      try {
        await operation()
      } catch (error) {
        fail(error, failed, "host")
        // Fix round 1, finding 1: a screened stream's caller gets the stream's failure, never the host's own error.
        throw screened && sides.outcome ? new Error(sides.outcome.error) : error
      }
      if (sides.outcome !== undefined) {
        throw new Error(sides.outcome.error)
      }
    }
    sides.writing = run()
    return sides.writing
  }
  return new WritableStream<Uint8Array>({
    start: (controller) => {
      sides.write = controller
      // Node's and Bun's controllers have the abort signal that their types omit. It aborts as abort() is called. The
      // abort errors the wrapper itself, and Node fails an assertion when the controller is errored inside it.
      const signal: unknown = Reflect.get(controller, "signal")
      const aborted = () => {
        sides.write = undefined
        fail(signal instanceof AbortSignal ? signal.reason : undefined, "The writable side was aborted")
      }
      if (signal instanceof AbortSignal) {
        signal.addEventListener("abort", aborted, { once: true })
      }
    },
    write: (chunk) =>
      onHost(async () => {
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError("A runtime stream's writable takes Uint8Array chunks")
        }
        await writer.write(chunk)
      }, "A write to the execution host failed"),
    close: async () => {
      await onHost(() => writer.close(), "The execution host's writable failed to close")
      sides.writeDone = true
      finish()
    },
    abort: (reason) => fail(reason, "The writable side was aborted"),
  })
}

const listen = (hosted: RuntimeStreamHostStream, disconnect: (reason: unknown) => void) => {
  const unsubscribe = hosted.onDisconnect?.(disconnect)
  return typeof unsubscribe === "function" ? unsubscribe : Function.constVoid
}

// Rule 23: an open stream is tracked under its thread, linked to its owner, and listens for its host's disconnect until
// it settles. Each of those ends it at once. Fix round 1, finding 4: it stays tracked until the host's write or close in
// flight settles, so a deletion or shutdown waits for it.
const openStream = (registry: RuntimeStreamRegistry, owner: StreamOwner, hosted: RuntimeStreamHostStream) => {
  const cleanups: (() => void)[] = []
  let settled = false
  const link = settlement(
    hosted,
    () => {
      settled = true
      for (const cleanup of cleanups.splice(0)) {
        quietly(cleanup)
      }
    },
    owner.screen,
  )
  const stream: RuntimeByteStream = {
    readable: readableOf(link),
    writable: writableOf(link),
    closed: link.closed,
    close: (reason) => link.fail(reason, "The stream was closed"),
  }
  const close = (reason: string) => link.fail(reason, reason)
  const add = (cleanup: () => void) => {
    if (settled) {
      quietly(cleanup)
    } else {
      cleanups.push(cleanup)
    }
  }
  const release = registry.track(owner.threadId, close)
  add(() => link.sides.writing.then(release, release))
  add(linkOwner(owner, close))
  try {
    add(listen(hosted, (reason) => link.fail(reason, "The execution host disconnected", "host")))
  } catch (error) {
    link.fail(error, "The execution host's onDisconnect failed", "host")
  }
  return stream
}

const isHostStream = (result: unknown): result is RuntimeStreamHostStream =>
  Predicate.isObject(result) &&
  result["ok"] === true &&
  result["readable"] instanceof ReadableStream &&
  result["writable"] instanceof WritableStream

// A host failure reaches the caller as a failed result. A code outside the spec's four is dropped.
const failureOf = (result: unknown): RuntimeStreamResult => {
  if (!Predicate.isObject(result) || result["ok"] !== false) {
    return { ok: false, code: "unavailable", error: "The execution host answered with neither a stream nor a failure" }
  }
  const { error, code } = result
  return {
    ok: false,
    error: typeof error === "string" ? error : reasonOf(error, "The execution host refused the stream"),
    ...(CODES.has(code) && { code: code as RuntimeStreamErrorCode }),
  }
}

const accept = (registry: RuntimeStreamRegistry, owner: StreamOwner, result: unknown): RuntimeStreamResult => {
  if (!isHostStream(result)) {
    return failureOf(result)
  }
  try {
    return { ok: true, stream: openStream(registry, owner, result) }
  } catch (error) {
    const reason = describeCause(error)
    dispose(result, reason)
    return { ok: false, code: "unavailable", error: reason }
  }
}

interface Admitted {
  readonly ok: true
  readonly capability: string
  readonly metadata: Record<string, unknown> | undefined
  readonly timeoutMs: number
}

const refuse = (error: string) => ({ ok: false, code: "refused", error }) as const

const isRecord = (value: unknown): value is Record<string, unknown> => Predicate.isObject(value) && isPlain(value)

// Rule 22: the request's shape is checked, and capability and metadata are passed on without being read.
const admit = (request: unknown) => {
  if (!isRecord(request)) {
    return refuse("runtimeStreams.open takes a plain object request")
  }
  const { capability, metadata, timeoutMs = DEFAULT_OPEN_TIMEOUT_MS } = request
  if (typeof capability !== "string" || capability === "") {
    return refuse("capability must be a non-empty string")
  }
  if (metadata !== undefined && !isRecord(metadata)) {
    return refuse("metadata must be a plain object")
  }
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return refuse("timeoutMs must be a positive finite number")
  }
  return { ok: true, capability, metadata, timeoutMs } satisfies Admitted
}

// A host that throws or rejects is unavailable.
const callHost = async (
  registry: RuntimeStreamRegistry,
  owner: StreamOwner,
  admitted: Admitted,
  signal: AbortSignal,
): Promise<unknown> => {
  const { capability, metadata, timeoutMs } = admitted
  try {
    return await registry.host.open({
      threadId: owner.threadId,
      owner: owner.owner,
      capability,
      ...(metadata !== undefined && { metadata }),
      timeoutMs,
      signal,
    })
  } catch (error) {
    return { ok: false, code: "unavailable", error: describeCause(error) }
  }
}

// Fix round 1, finding 5: a callback's deadline passes on its clock with no event, so an open reads it once the host
// answers. Every other end of the owner reaches the open through linkOwner.
const pastDeadline = (owner: StreamOwner) => someIndex(owner.callbacks, (callback) => callback?.pastDeadline === true)

// Rule 23, mirroring runCode's discipline: the open's slot is registered before the store and the host are asked, so a
// fence that comes while they work reaches it. A fence, an ended owner, or the deadline answers the caller at once and
// aborts the host's signal, and a stream the host returns after that is disposed once. The slot is held until the host
// answers or the deadline passes, so a deletion waits for a late stream to be disposed. Fix round 1, findings 2 and 5:
// the store refuses a thread that is gone, marked, or terminated before the host is called, and an answer that came
// after the deadline or the owner's end is late, however the host spent the time.
const pendingOpen = (registry: RuntimeStreamRegistry, owner: StreamOwner, admitted: Admitted) => {
  const started = performance.now()
  const answer = Promise.withResolvers<RuntimeStreamResult>()
  const controller = new AbortController()
  let stopped: string | undefined
  // Unset while linkOwner runs, so an owner that has already ended is unlinked by the settle below.
  let unlink: () => void = Function.constVoid
  const stop = (code: RuntimeStreamErrorCode) => (error: string) => {
    if (stopped === undefined) {
      stopped = error
      controller.abort(error)
      answer.resolve({ ok: false, code, error })
      unlink()
    }
  }
  const timedOut = () => stop("timeout")(`The execution host did not open the stream within ${admitted.timeoutMs} ms`)
  // The deadline frees the slot, which a deletion waits for. It fires after this call returns, once release exists. M7
  // cleanup fix round 1: once shutdown's grace period ends, the timer no longer keeps the process alive.
  const timer = setTimeout(
    () => {
      timedOut()
      release()
    },
    Math.min(admitted.timeoutMs, MAX_TIMER_MS),
  )
  const release = registry.track(owner.threadId, stop("refused"), () => unrefTimer(timer))
  unlink = linkOwner(owner, stop("refused"))
  const settle = (result: unknown) => {
    clearTimeout(timer)
    if (performance.now() - started >= admitted.timeoutMs) {
      timedOut()
    }
    if (pastDeadline(owner)) {
      stop("refused")("The call that opened this stream ended")
    }
    unlink()
    if (stopped !== undefined && isHostStream(result)) {
      dispose(result, stopped)
    } else if (stopped === undefined) {
      answer.resolve(accept(registry, owner, result))
    }
    release()
  }
  const ask = async () => {
    const refused = stopped ?? (await registry.stored(owner.threadId))
    if (refused !== undefined) {
      stop("refused")(refused)
    }
    return stopped === undefined ? callHost(registry, owner, admitted, controller.signal) : undefined
  }
  void ask().then(settle)
  return answer.promise
}

// Rule 22: the handle's lifetime is checked first, then the request, and only then does the host see it. A refused,
// unavailable, or timed-out open allocates no stream.
export const runtimeStreamsOf = (
  registry: RuntimeStreamRegistry,
  check: () => void,
  owner: StreamOwner,
): RuntimeStreams => ({
  open: async (request: unknown) => {
    check()
    const admitted = admit(request)
    if (!admitted.ok) {
      return admitted
    }
    const refused = owner.deleting ? DELETING : registry.refusal(owner.threadId)
    if (refused !== undefined) {
      return refuse(refused)
    }
    return pendingOpen(registry, owner, admitted)
  },
})
