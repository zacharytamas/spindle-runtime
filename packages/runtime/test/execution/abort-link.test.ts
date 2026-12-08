import { expect, it } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { untilChainAbort } from "#runtime/execution/abort-link.ts"
import { external } from "#runtime/store/model.ts"
import type { Chain } from "#runtime/store/model.ts"

const chainOf = (signal: AbortSignal): Chain => [
  { threadId: "caller", origin: external, run: { signal, track: () => () => {} } },
]

// Rule C38: a commit that is under way when a flow of the chain aborts finishes, and the call resolves with what it stored.
for (const commits of [true, false]) {
  it.effect(`C38: an abort ${commits ? "during" : "before"} the own commit ${commits ? "resolves" : "rejects"}`, () => {
    const controller = new AbortController()
    return Effect.gen(function* () {
      let committed: string | undefined
      const commit = Effect.uninterruptible(
        Effect.andThen(
          Effect.sleep("10 millis"),
          Effect.sync(() => (committed = "stored")),
        ),
      )
      const work = commits ? Effect.andThen(commit, Effect.never) : Effect.andThen(Effect.never, commit)
      const fiber = yield* Effect.forkChild(
        untilChainAbort(chainOf(controller.signal), work, () => committed),
        {
          startImmediately: true,
        },
      )
      controller.abort()
      // A commit under way holds the call open until it finishes.
      for (let turn = 0; turn < 10; turn++) {
        yield* Effect.yieldNow
      }
      expect(fiber.pollUnsafe() === undefined).toBe(commits)
      yield* TestClock.adjust("10 millis")
      const outcome = yield* Effect.match(Fiber.join(fiber), {
        onFailure: (error) => error._tag,
        onSuccess: (value) => value,
      })
      expect({ outcome, committed }).toEqual(
        commits ? { outcome: "stored", committed: "stored" } : { outcome: "HandleExpired" },
      )
    })
  })
}
