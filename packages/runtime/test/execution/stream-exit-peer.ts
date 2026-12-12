// M7 cleanup fix round 1: a process whose only work left is an open the execution host never answers. It shuts the
// registry down under a TestClock and prints the open's answer. The open's deadline is ten minutes away, so the process
// exits on its own only when that timer no longer holds it.
import { Console, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { gate } from "#conformance/scenarios/harness.ts"
import { makeRuntimeStreams, runtimeStreamsOf } from "#runtime/execution/runtime-streams.ts"

const entered = gate()
const registry = makeRuntimeStreams(
  {
    open: () => {
      entered.release()
      return Promise.withResolvers<never>().promise
    },
  },
  () => Promise.resolve({ terminated: null, deletingAt: null, purgedAt: null }),
)
const opening = runtimeStreamsOf(registry, () => undefined, { threadId: "thread", owner: null, callbacks: [] }).open({
  capability: "hang",
  timeoutMs: 600_000,
})

Effect.gen(function* () {
  yield* Effect.promise(() => entered.opened)
  const shutdown = yield* Effect.forkChild(Effect.uninterruptible(registry.dispose))
  const answer = yield* Effect.promise(() => opening)
  yield* TestClock.adjust("5 seconds")
  yield* Fiber.join(shutdown)
  yield* Console.log(JSON.stringify(answer))
}).pipe(Effect.provide(TestClock.layer()), Effect.runFork)
