import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler } from "@standardagents/spec"
import type { AgentDefinition } from "@standardagents/spec"
import { Effect } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { body, json } from "#runtime/test/server/app.ts"
import { creationClient } from "#runtime/test/server/client-write-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const human = { human: true } as const
const answer = defineHandler({ description: "Answer", execute: async () => {} })

// assistant -> first -> second, which transfers FLAG from first's definition. second's optional relationship to leaf
// needs a variable no scope holds, so the tree can be created only while FLAG, as second's row holds it, is off.
const flagged = (first: string, second?: string) =>
  makeLayer({
    provider: new ScriptedProvider([]),
    side: { subagents: [{ agent: "first", immediate: true }] },
    agents: [
      defineAgent({
        name: "first",
        env: { FLAG: first },
        sideA: human,
        sideB: { handler: "answer", subagents: [{ agent: "second", immediate: true, scopedEnv: ["FLAG"] }] },
      }),
      defineAgent({
        name: "second",
        ...(second !== undefined && { env: { FLAG: second } }),
        sideA: human,
        sideB: {
          handler: "answer",
          subagents: [{ agent: "leaf", immediate: true, optional: "FLAG", scopedEnv: ["UNDECLARED"] }],
        },
      }),
      defineAgent({ name: "leaf", sideA: human, sideB: { handler: "answer" } }),
    ],
    handlers: { answer },
  })

// The listed ids, and the client that read them.
const listed = Effect.gen(function* () {
  const client = yield* creationClient
  const r = yield* client.request("agents", { headers: client.headers })
  expect(r.status).toBe(200)
  const { agents } = (yield* json(r)) as { agents: readonly { id: string }[] }
  return { ids: agents.map((agent) => agent.id).toSorted(), ...client }
})

describe("client creatable set", () => {
  it.effect("lists and creates a root whose transferred flag turns off a branch its child's definition turns on", () =>
    Effect.gen(function* () {
      const { ids, create } = yield* listed
      expect(ids).toEqual(["assistant", "first", "leaf", "second"])
      yield* create("assistant")
    }).pipe(Effect.provide(flagged("false", "true"))),
  )

  it.effect("leaves out a root whose transferred flag turns on a branch that cannot be created", () =>
    Effect.gen(function* () {
      const { ids, post } = yield* listed
      expect(ids).toEqual(["first", "leaf", "second"])
      const r = yield* post({ agent_id: "assistant" })
      expect([r.status, yield* json(r)]).toEqual([404, body("agent_not_found", "Agent not found.")])
    }).pipe(Effect.provide(flagged("true"))),
  )

  it.effect("lets a definition that did not load claim its name, so a later duplicate stays hidden", () => {
    const broken = function twin() {} as unknown as AgentDefinition
    const layer = makeLayer({
      provider: new ScriptedProvider([]),
      agents: [broken, defineAgent({ name: "twin", sideA: human, sideB: { prompt: "assistant" } })],
    })
    return Effect.gen(function* () {
      const { ids, post } = yield* listed
      expect(ids).toEqual(["assistant"])
      expect((yield* post({ agent_id: "twin" })).status).toBe(404)
    }).pipe(Effect.provide(layer))
  })
})
