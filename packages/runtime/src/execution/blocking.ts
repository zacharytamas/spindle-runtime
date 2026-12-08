import { Clock, Effect } from "effect"
import { chainExpired } from "#runtime/execution/abort-link.ts"
import { sleepUntil } from "#runtime/execution/deadline.ts"
import type { ToolContext, ToolOutcome } from "#runtime/execution/tools.ts"
import { FlowEnded, HandleExpired, originFlow } from "#runtime/store/model.ts"
import type { Chain } from "#runtime/store/model.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import type { NewWait } from "#runtime/store/SubagentStore.ts"
import { terminatedText } from "#runtime/store/waits.ts"
import type { Answer, WaitSnapshot } from "#runtime/store/waits.ts"

// Design note section 7: the waiting invocation of a blocking subagent_create. The wait row is admitted with the
// child's entry by the store, and answered by the child's settlement. This module observes it.

// Rule 34: an observer sleeps until the supervisor's tick or a local settlement's commit wakes every observer.
const sleepers = new Set<() => void>()
export const wakeWaits = () => {
  for (const wake of [...sleepers]) {
    wake()
  }
}
const nextWake = Effect.callback<void>((resume) => {
  const wake = () => {
    sleepers.delete(wake)
    resume(Effect.void)
  }
  sleepers.add(wake)
  return Effect.sync(() => {
    sleepers.delete(wake)
  })
})

// Ownership decision 5 and review R1: the child of each wait observed in this process, which a command's human ask reads.
// Quality review, finding 6: and the permits that stops gave the wait to start its child, which end with the wait.
const observed = new Map<string, { readonly child: string; readonly permits: (() => void)[] }>()
export const localWaits = (): ReadonlySet<string> => new Set(Array.from(observed.values(), (wait) => wait.child))

// Recheck blocker 2: a wait is local from its commit, before its child is woken, so a stop that arrived while the call
// was in flight still starts that child.
export const watching = <A, E, R>(wait: NewWait, child: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => observed.set(wait.waitId, { child, permits: [] })),
    () => effect,
    () =>
      Effect.sync(() => {
        for (const release of observed.get(wait.waitId)?.permits ?? []) {
          release()
        }
        observed.delete(wait.waitId)
      })
  )

// Quality review, finding 6: a stop gives each wait observed now a permit for its child, which ends when the wait does.
export const permitWaits = (permit: (child: string) => (() => void) | undefined) => {
  for (const wait of observed.values()) {
    const release = permit(wait.child)
    if (release) {
      wait.permits.push(release)
    }
  }
}

// Fix round 3, item 2: whether a wait this process observes on the child still has no answer, read in the caller's
// transaction, so a start claim under the write lock sees an answer that committed before it.
export const awaitedStart = (child: string) =>
  Effect.gen(function* awaitedStart() {
    const store = yield* SubagentStore
    for (const [waitId, { child: observedChild }] of [...observed]) {
      if (observedChild !== child) {
        continue
      }
      const seen = yield* store.waitSnapshot(waitId, child)
      if (seen !== undefined && seen.answer === undefined) {
        return true
      }
    }
    return false
  })

// Fix round 2, T3: the flows a chain's calls wait in, each link's flow and every flow that waits on the link's run,
// which already holds the flows that wait on its own caller, so the set is transitive.
export const chainWaiters = (chain: Chain) =>
  chain.flatMap((link) => [originFlow(link.origin), ...(link.run?.callers ?? [])].filter((flow) => flow !== null))

// Rule 31 and review R2: each invocation makes its own wait, which names the stored call when the call has one.
// Recheck blocker 1: it records the names the parent classifies secret, which a repair reads after the run is gone.
// Design note rule C34: its waiters are the flow the call runs in and every flow of the chain it was reached through.
// Fix round 1, S3: and every flow that waits on the run itself, which an initialization's chain-less context omits.
export const newWait = (context: ToolContext): NewWait => ({
  waitId: crypto.randomUUID(),
  origin: {
    flowId: context.execution.flowId,
    call: context.storedCall,
    waiters: [
      ...new Set([context.execution.flowId, ...chainWaiters(context.chain ?? []), ...context.execution.callers]),
    ],
  },
  secretNames: context.secrets.names,
})

// Review R6: a stalled child stays reachable, so its end says so and names the child's state.
const stalledText = (child: string, seen: WaitSnapshot) =>
  `The child (reference: ${child}) is ${seen.state} (${seen.reason ?? "none"}) with its session open and nothing left to run in its subtree, so this call has no result. The child can still be reached with subagent_message.`

// Rule 36: an answer wins. An unanswered wait holds until its entry is taken, then while the session its entry joined is
// open and the child's subtree is live. A failed delivery is an answer its quarantine wrote (review R6).
const endOf = (child: string, seen: WaitSnapshot): Answer | undefined => {
  if (seen.answer) {
    return seen.answer
  }
  if (seen.terminated) {
    return { outcome: "failure", result: terminatedText(child) }
  }
  if (seen.bound === null || (seen.session === seen.bound && seen.live)) {
    return undefined
  }
  return { outcome: "failure", result: stalledText(child, seen) }
}

// Review R3: the call ends with its hook, its callback, or any link of the chain it was reached through.
const expired = (context: ToolContext) => context.expired?.() === true || chainExpired(context.chain ?? [])

// Until the next wake, or the call's inherited deadline, when a hook's time limit ends the call (rule 37, review R3). A
// call past a deadline that did not end it waits for the next wake, so the loop never spins.
const pause = (deadline: bigint | undefined) =>
  deadline === undefined
    ? nextWake
    : Effect.flatMap(Clock.monotonicTimeNanos, (now) =>
        now >= deadline ? nextWake : Effect.raceFirst(nextWake, sleepUntil(deadline))
      )

// Rule 34: the wait is read from SQLite, so a child in another process answers it too. An expired call stops observing,
// deletes its own row while its flow still holds the parent, and delivers nothing to the code that started it (R3).
const observe = (context: ToolContext, wait: NewWait, child: string) =>
  Effect.gen(function* observe() {
    const store = yield* SubagentStore
    const { flowId } = wait.origin
    while (true) {
      if (expired(context)) {
        yield* store.acknowledgeWait(wait.waitId, context.thread.id, flowId)
        return yield* new HandleExpired()
      }
      const seen = yield* store.waitSnapshot(wait.waitId, child)
      // Only the flow's settlement or recovery deletes the row of a call that is still waiting.
      if (seen === undefined) {
        return yield* new FlowEnded({ threadId: context.thread.id, flowId, why: "superseded" })
      }
      const answer = endOf(child, seen)
      if (answer) {
        return answer
      }
      yield* pause(context.deadlineNanos)
    }
  })

// R1: the answer's parent-local references reach the call's result, which stores them as any tool's references.
const resultOf = ({ outcome, result, attachments = [] }: Answer): ToolOutcome => {
  const files = attachments.length === 0 ? {} : { attachments: [...attachments] }
  return outcome === "success"
    ? { originalStatus: "success", result: { status: "success", result, ...files } }
    : { originalStatus: "error", result: { status: "error", error: result, ...files } }
}

// Rules 34 to 37 and ownership decision 5: the call is pending in its run from here, so a settlement waits for it, and
// no tool time limit applies. An abort interrupts the observer and leaves the row for the settlement (review R8). A call
// with no stored result acknowledges its row before the answer reaches user code (rule 35, review R3).
export const awaitAnswer = (context: ToolContext, wait: NewWait, child: string) =>
  Effect.gen(function* awaitAnswer() {
    const answer = yield* Effect.acquireUseRelease(
      Effect.sync(() => context.execution.track("tool subagent_create")),
      () => observe(context, wait, child),
      (release) => Effect.sync(release)
    )
    const { flowId, call } = wait.origin
    if (call !== undefined) {
      return resultOf(answer)
    }
    if (!(yield* (yield* SubagentStore).acknowledgeWait(wait.waitId, context.thread.id, flowId))) {
      return yield* new FlowEnded({ threadId: context.thread.id, flowId, why: "superseded" })
    }
    // Review R3: a deadline can pass while the acknowledgement waits for the write lock, and expired code gets nothing.
    if (expired(context)) {
      return yield* new HandleExpired()
    }
    return resultOf(answer)
  })
