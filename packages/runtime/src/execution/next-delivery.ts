import { Effect } from "effect"
import type { Execution } from "#runtime/execution/Execution.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// M4-3b fix round 1, F1: the one read of a run's next queued entry. A peer may admit the entry while this run is already
// running, and its admission sealed its classifications on the tree's root in the same transaction. So the tree's
// classifications join every set the run redacts with before the entry's delivery, hooks or tool dispatch see it. A
// handoff copies its set, so each agent scope and a pending transfer get them as well as the run's own set.
export const nextDelivery = (threadId: string, run: Execution) =>
  Effect.gen(function* nextDelivery() {
    const entry = yield* (yield* RunStore).nextQueued(threadId, run)
    if (entry === undefined) {
      return undefined
    }
    const values = yield* (yield* ThreadStore).classified(threadId)
    const scopes = [...run.turns.agents.values()].map((scope) => scope.secrets.values)
    for (const set of [run.secrets, run.turns.handoff?.secrets.values, ...scopes]) {
      for (const value of values) {
        set?.add(value)
      }
    }
    return entry
  })
