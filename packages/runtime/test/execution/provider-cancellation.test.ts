import { expect, it } from "@effect/vitest"
import type { ProviderStreamChunk } from "@standardagents/spec"
import { Effect, Fiber } from "effect"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const late = async function* (): AsyncGenerator<ProviderStreamChunk> {
  yield { type: "content-delta", delta: "late reply" }
  yield { type: "finish", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }
}

// Thread ownership, cooperative cancellation: an abort signals the provider and stops waiting for it. The provider here
// ignores the signal and answers only after the next send has finished.
for (const stuck of ["stream()", "the first next()"] as const) {
  it.effect(`an abort does not wait for a provider stuck in ${stuck}, and its late reply never reaches history`, () => {
    const entered = gate()
    const release = gate()
    const answered = gate()
    const signals: (AbortSignal | undefined)[] = []
    const wait = async () => {
      entered.release()
      await release.opened
    }
    class Stuck extends ScriptedProvider {
      override async stream(request: Parameters<ScriptedProvider["stream"]>[0]) {
        signals.push(request.signal)
        if (signals.length > 1) {
          return await super.stream(request)
        }
        if (stuck === "stream()") {
          await wait()
          answered.release()
          return late()
        }
        return (async function* () {
          await wait()
          answered.release()
          yield* late()
        })()
      }
    }
    const provider = new Stuck([{ text: "second reply" }])
    return Effect.gen(function* () {
      const supervisor = yield* ThreadSupervisor
      const { id } = yield* createThread("assistant")
      const first = yield* Effect.forkChild(supervisor.send(id, "first"))
      yield* Effect.promise(() => entered.opened)
      yield* supervisor.abort(id)
      expect((yield* Fiber.join(first)).outcome?.reason).toBe("aborted_by_user")
      expect(signals.map((signal) => signal?.aborted)).toStrictEqual([true])

      expect((yield* supervisor.send(id, "second")).status).toMatchObject({ state: "idle", reason: "stop_on_response" })
      const history = Effect.map(storedMessages(id), ({ messages }) => messages.map((m) => [m.role, m.content]))
      const settled = yield* history
      release.release()
      yield* Effect.promise(() => answered.opened)
      yield* supervisor.awaitQuiet(id)
      expect(yield* history).toStrictEqual(settled)
      expect(settled).toStrictEqual([
        ["user", "first"],
        ["user", "second"],
        ["assistant", "second reply"],
      ])
    }).pipe(Effect.ensuring(Effect.sync(release.release)), Effect.provide(makeLayer({ provider })))
  })
}
