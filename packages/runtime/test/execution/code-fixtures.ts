import type { ThreadState } from "@standardagents/spec"
import { Effect, ManagedRuntime } from "effect"
import { afterAll } from "vitest"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

export const freshState = Effect.flatMap(createThread("assistant"), ({ id }) => stateAtRest(id))

const codeLayer = () => makeLayer({ provider: new ScriptedProvider([]) })
const makeCodeRuntime = () => ManagedRuntime.make(codeLayer())

export const withCodeState = <A>(check: (state: ThreadState) => Promise<A>) =>
  Effect.flatMap(freshState, (state) => Effect.promise(() => check(state))).pipe(Effect.provide(codeLayer()))

/**
 * Shares one warm runCode Worker pool across tests in a file while giving each test a fresh thread.
 */
export const useCodeState = () => {
  let runtime: ReturnType<typeof makeCodeRuntime> | undefined
  const getRuntime = () => {
    if (runtime === undefined) {
      runtime = makeCodeRuntime()
    }
    return runtime
  }
  afterAll(async () => {
    const active = runtime
    runtime = undefined
    if (active !== undefined) {
      await active.dispose()
    }
  })
  return <A>(check: (state: ThreadState) => Promise<A>) =>
    Effect.promise(() =>
      getRuntime().runPromise(Effect.flatMap(freshState, (state) => Effect.promise(() => check(state)))),
    )
}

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
