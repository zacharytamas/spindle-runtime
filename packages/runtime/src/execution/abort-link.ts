import { Clock, Context, Duration, Effect, Exit, Fiber } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { sleepUntil } from "#runtime/execution/deadline.ts"
import type { ThreadDeleting } from "#runtime/store/database.ts"
import { HandleExpired, ThreadTerminated } from "#runtime/store/model.ts"
import type { Chain, FlowEnded, ThreadNotFound } from "#runtime/store/model.ts"
import type { RunStore } from "#runtime/store/RunStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Design note rules C24 and C29: the work a crossing starts on another thread lives no longer than the flows of its
// chain, and each of those flows waits for it.

// How often this process reads what other processes committed: the supervisor's control poll, and a guard's (T2).
export const CONTROL_POLL = Duration.millis(250)

export const chainExpired = (chain: Chain) =>
  someIndex(chain, (link) => link.origin.kind === "handle" && link.origin.expired())

// Rule C43: whether the caller's chain has ended, decided from memory. A link whose flow was aborted or terminated is not
// ended here, because rules C29 and C31 give the code still awaiting the run its aborted or terminated outcome.
export const callerEnded = (chain: Chain) =>
  someIndex(
    chain,
    (link) => link.origin.kind === "handle" && link.origin.expired() && link.run?.signal.aborted !== true,
  )

// Rule C42: the deadline of the span the current fiber's work runs in. Synchronous user code, such as a Zod default
// factory, runs to completion inside it, so the runtime reads the clock when it returns, before it runs more.
export const SpanDeadline = Context.Reference<bigint | undefined>("spindle/SpanDeadline", {
  defaultValue: () => undefined,
})

export const pastSpan = Effect.gen(function* () {
  const deadline = yield* SpanDeadline
  if (deadline === undefined) {
    return
  }
  const clock = yield* Clock.Clock
  if ((yield* clock.monotonicTimeNanos) >= deadline) {
    return yield* new HandleExpired()
  }
})

const runsOf = (chain: Chain) => chain.flatMap((link) => (link.run ? [link.run] : []))

// Rule C24: the call is pending on every flow of its chain from the call itself, so none of them settles before it
// returns, even when its code did not await it. The release is idempotent.
export const pendingOn = (chain: Chain, operation: string) => {
  const releases = runsOf(chain).map((run) => run.track(operation))
  return () => {
    for (const release of releases.splice(0)) {
      release()
    }
  }
}

// Rule C29: an abort of any flow of the chain, whatever caused it, calls abort once. Returns the unlink.
export const onChainAbort = (chain: Chain, abort: () => void) => {
  const signals = runsOf(chain).map((run) => run.signal)
  let fired = false
  const listener = () => {
    if (fired) {
      return
    }
    fired = true
    abort()
  }
  const unlink = () => {
    for (const signal of signals) {
      signal.removeEventListener("abort", listener)
    }
  }
  if (someIndex(signals, (signal) => signal.aborted)) {
    listener()
    return unlink
  }
  for (const signal of signals) {
    signal.addEventListener("abort", listener, { once: true })
  }
  return unlink
}

// M4-5 fix round 2, F6: the signal a call hands to code it awaits, owned by the call's scope. It aborts with the caller's
// signal, with that signal's reason, and when the call is interrupted, at a deadline or a flow's abort. The scope's end
// removes the one listener it adds to the caller's signal, so a signal the caller reuses holds nothing of an ended call.
export const joinedSignal = (caller: AbortSignal | undefined) =>
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => {
        const controller = new AbortController()
        const forward = () => controller.abort(caller?.reason)
        if (caller?.aborted) {
          forward()
        } else {
          caller?.addEventListener("abort", forward, { once: true })
        }
        return { controller, forward }
      }),
      ({ controller, forward }, exit) =>
        Effect.sync(() => {
          caller?.removeEventListener("abort", forward)
          if (Exit.hasInterrupts(exit)) {
            controller.abort()
          }
        }),
    ),
    ({ controller }) => controller.signal,
  )

// Fix round 1, S2: the terminations this process commits, by thread, which end the target hooks that they govern. Fix
// round 2, T1: a notice names its database, by the store that committed it, and its thread, so it ends only the guards
// of that durable thread. Another store on the same file is reached by the guard's poll instead (T2).
type Database = RunStore["Service"]
const terminations = new WeakMap<Database, Map<string, Set<(terminated: ThreadTerminated) => void>>>()

export const announceTerminated = (database: Database, threadId: string, at: number) => {
  const ends = terminations.get(database)?.get(threadId) ?? []
  for (const end of [...ends]) {
    end(new ThreadTerminated({ threadId, terminated: at }))
  }
}

const onTerminated = (database: Database, threadId: string, end: (terminated: ThreadTerminated) => void) => {
  const threads = terminations.get(database) ?? new Map<string, Set<(terminated: ThreadTerminated) => void>>()
  terminations.set(database, threads)
  const ends = threads.get(threadId) ?? new Set()
  threads.set(threadId, ends.add(end))
  return () => {
    ends.delete(end)
    if (ends.size === 0 && threads.get(threadId) === ends) {
      threads.delete(threadId)
    }
  }
}

type Ended = HandleExpired | ThreadTerminated | ThreadDeleting | SqlError | ThreadNotFound | FlowEnded

// Fix round 1, S2: a relayed message write's termination condition on its target. A target hook may enter, continue,
// and authorize writes through its own handles only while the condition and the chain hold. Its link joins the hooks'
// chain: it expires in memory once the guard ends, and the fence reads the condition in the store. Each hook's entry
// checks the store (enter), and a termination this process commits ends the guard at once. Ending it interrupts the
// write as an abort of the chain does. Fix round 2, T2: a termination that another process or store commits reaches no
// listener here, so while the write runs the guard reads the store again at each control interval (poll). A read that
// fails decides nothing.
export const targetGuard = (
  database: Database,
  threadId: string,
  terminated: number | null,
  operation: "insert" | "write",
  precheck: Effect.Effect<unknown, Ended>,
) => {
  let ended: Ended | undefined
  let stop: (() => void) | undefined
  const end = (cause: Ended) => {
    ended ??= cause
    stop?.()
  }
  const link: Chain[number] = {
    threadId,
    origin: { kind: "handle", flowId: null, terminated, expired: () => ended !== undefined },
    guards: operation,
  }
  const enter = Effect.catch(precheck, (cause) =>
    Effect.andThen(
      Effect.sync(() => end(cause)),
      Effect.interrupt,
    ),
  )
  const check = Effect.catch(precheck, (cause) =>
    cause._tag === "SqlError" ? Effect.void : Effect.sync(() => end(cause)),
  )
  const poll = Effect.forever(Effect.andThen(Effect.sleep(CONTROL_POLL), check))
  const watch = (interrupt: () => void) => {
    stop = interrupt
    const unlisten = onTerminated(database, threadId, end)
    if (ended !== undefined) {
      interrupt()
    }
    return () => {
      stop = undefined
      unlisten()
    }
  }
  return { link, enter: Effect.asVoid(enter), watch, check, poll, ended: () => ended }
}

export type TargetGuard = ReturnType<typeof targetGuard>

// Rules C23 and C38: target code that runs inside the caller's call is interrupted when a flow of the chain aborts, or
// when its guard ends (S2). The call then rejects with HandleExpired, or with what ended the guard, unless its own commit
// already committed, when it resolves with what that commit stored. The work is awaited after its interruption, so a
// commit in progress has finished when committed is read. Fix round 2, T2: a work that fails reads its guard once more,
// and a guard that has ended decides the failure too, so a hook that throws after a termination is not the receipt.
export const untilChainAbort = <A, E, R>(
  chain: Chain,
  work: Effect.Effect<A, E, R>,
  committed: () => A | undefined,
  guard?: TargetGuard,
  // Rule C42: the work also ends at its call's deadline, as at an abort. An atomic step already entered finishes.
  deadline?: bigint,
) => {
  if (runsOf(chain).length === 0 && guard === undefined && deadline === undefined) {
    return work
  }
  return Effect.gen(function* () {
    let aborted = false
    const fiber = yield* Effect.forkChild(work, { startImmediately: true })
    const abort = () => {
      aborted = true
      fiber.interruptUnsafe()
    }
    const unlink = onChainAbort(chain, abort)
    const unwatch = guard?.watch(() => fiber.interruptUnsafe())
    const polling = guard === undefined ? undefined : yield* Effect.forkChild(guard.poll)
    const timer =
      deadline === undefined
        ? undefined
        : yield* Effect.forkChild(Effect.andThen(sleepUntil(deadline), Effect.sync(abort)))
    const exit = yield* Effect.ensuring(
      Fiber.await(fiber),
      Effect.sync(() => {
        unlink()
        unwatch?.()
        polling?.interruptUnsafe()
        timer?.interruptUnsafe()
      }),
    )
    if (guard !== undefined && !aborted && Exit.isFailure(exit) && guard.ended() === undefined) {
      yield* guard.check
    }
    const cause = aborted ? new HandleExpired() : guard?.ended()
    const decides = aborted ? Exit.hasInterrupts(exit) : cause !== undefined
    if (Exit.isSuccess(exit) || cause === undefined || !decides) {
      return yield* exit
    }
    const stored = committed()
    return stored === undefined ? yield* cause : stored
  })
}
