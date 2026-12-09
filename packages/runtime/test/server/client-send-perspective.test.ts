import { describe, expect, it } from "@effect/vitest"
import { defineModel, definePrompt } from "@standardagents/spec"
import { Effect } from "effect"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { until } from "#runtime/test/cli/processes.ts"
import { delivered, receipt, sendClient } from "#runtime/test/server/client-send-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

describe("client message perspective", () => {
  for (const [role, side] of [
    ["user", "A"],
    ["assistant", "B"],
    ["system", "A"],
  ] as const) {
    it.live(`starts side ${side} for role ${role} on a two-prompt thread`, () => {
      const finish = gate()
      const provider = (side: string) =>
        new ScriptedProvider([
          async () => {
            await finish.opened
            return { text: `${side} answered` }
          },
        ])
      const a = provider("A")
      const b = provider("B")
      return Effect.gen(function* () {
        const app = yield* sendClient
        const content = `message from client as ${role}`
        try {
          // An idle thread's first client send must return while its resulting model turn is still blocked.
          const response = yield* app.post({ role, content }).pipe(Effect.timeout("3 seconds"))
          const id = yield* receipt(response)
          expect(yield* delivered(app.id, id)).toMatchObject({ role, content })
          yield* until(
            "either side to receive the client turn",
            Effect.sync(() => a.requests.length + b.requests.length > 0),
          )
          expect([a.requests.length, b.requests.length]).toEqual(side === "A" ? [1, 0] : [0, 1])
        } finally {
          finish.release()
        }
      }).pipe(
        Effect.provide(
          makeLayer({
            provider: a,
            models: [defineModel({ name: "peer", model: "peer", provider: b.factory })],
            prompts: [definePrompt({ name: "peer", prompt: "Reply", model: "peer", toolDescription: "Peer" })],
            agent: {
              sideA: { prompt: "assistant", stopOnResponse: true },
              sideB: { prompt: "peer", stopOnResponse: true },
            },
          }),
        ),
      )
    })
  }
})
