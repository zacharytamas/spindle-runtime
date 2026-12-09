import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineModel, definePrompt } from "@standardagents/spec"
import { Effect } from "effect"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { until } from "#runtime/test/cli/processes.ts"
import { credential, open } from "#runtime/test/server/app.ts"
import { delivered, receipt, sendClient, sendLayer } from "#runtime/test/server/client-send-fixtures.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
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
          sendLayer({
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

// Fix round 1, finding 4: a system message is routed and prompts as a user message, so the side a user message would
// leave to the human is left to it for a system message too.
describe("client system messages take the user perspective", () => {
  for (const role of ["user", "system"] as const) {
    it.live(`leaves a ${role} message for the human side A without a model call from side B`, () => {
      const provider = new ScriptedProvider([{ text: "unexpected model call" }])
      return Effect.gen(function* () {
        const app = yield* sendClient
        const id = yield* receipt(yield* app.post({ role, content: `client ${role} message` }))
        expect(yield* delivered(app.id, id)).toMatchObject({ role })
        yield* (yield* ThreadSupervisor).awaitQuiet(app.id)
        expect(provider.requests).toHaveLength(0)
      }).pipe(Effect.provide(sendLayer({ provider, humanOn: "a" })))
    })
  }

  it.live("gives a handler side the same input for system as for user", () => {
    const seen: Record<string, number> = { user: 0, system: 0 }
    const answer = defineHandler({
      description: "Answer",
      execute: async (_state, message) => {
        const role = message.content?.split(" ")[1]
        if (role !== undefined) {
          seen[role] = (seen[role] ?? 0) + 1
        }
      },
    })
    return Effect.gen(function* () {
      const { headers } = yield* credential
      for (const role of ["user", "system"] as const) {
        const app = yield* open({ prefix: "/api" }, "pack/guide")
        const r = yield* app.call("messages", writeBody("POST", { role, content: `client ${role} message` }, headers))
        const id = yield* receipt(r)
        expect(yield* delivered(app.id, id)).toMatchObject({ role })
        yield* (yield* ThreadSupervisor).awaitQuiet(app.id)
      }
      expect(seen.system).toBe(seen.user)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: new ScriptedProvider([]),
          packages: [
            {
              packageId: "pack",
              entryAgents: ["guide"],
              agents: [defineAgent({ name: "guide", sideA: { human: true }, sideB: { handler: "answer" } })],
              handlers: { answer },
            },
          ],
        }),
      ),
    )
  })
})
