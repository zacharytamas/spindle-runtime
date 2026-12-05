import { Effect, Exit, Fiber } from "effect"
import { type Chain, HandleExpired } from "#runtime/store/model.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Design note rules C24 and C29: the work a crossing starts on another thread lives no longer than the flows of its
// chain, and each of those flows waits for it.

const runsOf = (chain: Chain) => chain.flatMap((link) => (link.run ? [link.run] : []))

// Rule C24: the call is pending on every flow of its chain from the call itself, so none of them settles before it
// returns, even when its code did not await it. The release is idempotent.
export const pendingOn = (chain: Chain, operation: string) => {
  const releases = runsOf(chain).map((run) => run.track(operation))
  return () => {
    for (const release of releases.splice(0)) release()
  }
}

// Rule C29: an abort of any flow of the chain, whatever caused it, calls abort once. Returns the unlink.
export const onChainAbort = (chain: Chain, abort: () => void) => {
  const signals = runsOf(chain).map((run) => run.signal)
  let fired = false
  const listener = () => {
    if (fired) return
    fired = true
    abort()
  }
  const unlink = () => {
    for (const signal of signals) signal.removeEventListener("abort", listener)
  }
  if (someIndex(signals, (signal) => signal.aborted)) {
    listener()
    return unlink
  }
  for (const signal of signals) signal.addEventListener("abort", listener, { once: true })
  return unlink
}

// Rules C23 and C38: target code that runs inside the caller's call is interrupted when a flow of the chain aborts. The
// call then rejects with HandleExpired, unless its own commit already committed, when it resolves with what that commit
// stored. The work is awaited after its interruption, so a commit in progress has finished when committed is read.
export const untilChainAbort = <A, E, R>(
  chain: Chain,
  work: Effect.Effect<A, E, R>,
  committed: () => A | undefined,
) => {
  if (runsOf(chain).length === 0) return work
  return Effect.gen(function* () {
    let aborted = false
    const fiber = yield* Effect.forkChild(work, { startImmediately: true })
    const unlink = onChainAbort(chain, () => {
      aborted = true
      fiber.interruptUnsafe()
    })
    const exit = yield* Effect.ensuring(Fiber.await(fiber), Effect.sync(unlink))
    if (Exit.isSuccess(exit) || !aborted || !Exit.hasInterrupts(exit)) return yield* exit
    const stored = committed()
    return stored === undefined ? yield* new HandleExpired() : stored
  })
}
