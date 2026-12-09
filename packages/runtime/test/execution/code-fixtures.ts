import type { ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

export const freshState = Effect.flatMap(createThread("assistant"), ({ id }) => stateAtRest(id))

export const withCodeState = <A>(check: (state: ThreadState) => Promise<A>) =>
  Effect.flatMap(freshState, (state) => Effect.promise(() => check(state))).pipe(
    Effect.provide(makeLayer({ provider: new ScriptedProvider([]) })),
  )

// Bound observations of a run that should settle while its owner or the other 32 runs are still live.
// Timing out the observation lets the test release those runs in its finally block.
export const withinSecond = async <A>(pending: PromiseLike<A>): Promise<A> => {
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(() => deadline.reject(new Error("runCode did not settle within one second")), 1000)
  try {
    return await Promise.race([pending, deadline.promise])
  } finally {
    clearTimeout(timer)
  }
}
