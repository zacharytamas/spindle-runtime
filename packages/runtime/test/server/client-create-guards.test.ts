import { describe, expect, it } from "@effect/vitest"
import { defineHook } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { body, json } from "#runtime/test/server/app.ts"
import { creationClient } from "#runtime/test/server/client-write-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const internalError = body("internal_error", "Internal server error.")

describe("client create guards", () => {
  it.effect("projects listed labels with the registry's declared secrets", () => {
    const marker = `label-${crypto.randomUUID()}`
    const layer = makeLayer({
      provider: new ScriptedProvider([]),
      agent: { title: `Title ${marker}`, description: `About ${marker}`, icon: marker, env: { LABEL_TOKEN: marker } },
    })
    return Effect.gen(function* () {
      const { headers, request } = yield* creationClient
      const r = yield* request("agents", { headers })
      expect(r.status).toBe(200)
      expect(yield* json(r)).toMatchObject({
        agents: [{ id: "assistant", title: "Title [redacted]", description: "About [redacted]", icon: "[redacted]" }],
      })
    }).pipe(Effect.provide(layer))
  })

  it.effect("answers 500 when the create's env classifies the new thread's agent_id", () =>
    Effect.gen(function* () {
      const { post } = yield* creationClient
      const r = yield* post({ agent_id: "assistant", env: { NAME_PART: "assistant" } })
      expect([r.status, yield* json(r)]).toEqual([500, internalError])
    }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
  )

  it.effect("answers 500 when a birth hook classifies part of the new threadId", () => {
    const layer = makeLayer({
      provider: new ScriptedProvider([]),
      agent: { hooks: ["classify"] },
      hooks: [
        defineHook({
          id: "classify",
          hook: "after_thread_created",
          execute: async (state) => {
            await state.setEnv("ID_PART", state.threadId.slice(0, 12), { type: "secret" })
          },
        }),
      ],
    })
    return Effect.gen(function* () {
      const { post } = yield* creationClient
      const r = yield* post({ agent_id: "assistant" })
      expect([r.status, yield* json(r)]).toEqual([500, internalError])
    }).pipe(Effect.provide(layer))
  })

  it.effect("refuses an env with a lone-surrogate name, whatever its value, without inserting a root", () =>
    Effect.gen(function* () {
      const { post } = yield* creationClient
      const sql = yield* SqlClient
      const before = yield* sql`SELECT id FROM threads`
      for (const env of [
        { "\ud800": "ok", GOOD: "1" },
        { "\ud800": 123, GOOD: "1" },
      ]) {
        const r = yield* post({ agent_id: "assistant", env })
        expect.soft(r.status, JSON.stringify(env)).toBe(400)
      }
      expect(yield* sql`SELECT id FROM threads`).toEqual(before)
    }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
  )
})
