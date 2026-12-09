import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, definePrompt } from "@standardagents/spec"
import { Clock, Context, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { SqliteLive } from "#platform"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { body, json } from "#runtime/test/server/app.ts"
import { creatingWith, creationClient } from "#runtime/test/server/client-write-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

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

  it.effect("refuses the list when a registry secret occurs in an agent's name or id", () => {
    const answer = defineHandler({ description: "Answer", execute: async () => {} })
    const guide = defineAgent({ name: "guide", sideA: { human: true }, sideB: { handler: "answer" } })
    const layers = {
      name: makeLayer({ provider: new ScriptedProvider([]), agent: { env: { NAME_TOKEN: "assistant" } } }),
      id: makeLayer({
        provider: new ScriptedProvider([]),
        packages: [
          {
            packageId: "vault-package",
            entryAgents: ["guide"],
            agents: [{ ...guide, env: { PACKAGE_TOKEN: "vault-package" } }],
            handlers: { answer },
          },
        ],
      }),
    }
    return Effect.forEach(
      Object.entries(layers),
      ([which, layer]) =>
        Effect.gen(function* () {
          const { headers, request } = yield* creationClient
          const r = yield* request("agents", { headers })
          expect.soft([r.status, yield* json(r)], which).toEqual([500, internalError])
        }).pipe(Effect.provide(layer)),
      { concurrency: 1 },
    )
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
        { "\uD800": "ok", GOOD: "1" },
        { "\uD800": 123, GOOD: "1" },
      ]) {
        const r = yield* post({ agent_id: "assistant", env })
        expect.soft(r.status, JSON.stringify(env)).toBe(400)
      }
      expect(yield* sql`SELECT id FROM threads`).toEqual(before)
    }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
  )

  it.live("answers 504 at the request deadline and expires a slower birth hook's handle", () => {
    const late = Promise.withResolvers<string>()
    const layer = makeLayer({
      provider: new ScriptedProvider([]),
      agent: { hooks: ["slow"] },
      hooks: [
        defineHook({
          id: "slow",
          hook: "after_thread_created",
          execute: async (state) => {
            await new Promise((resolve) => {
              setTimeout(resolve, 600)
            })
            await state.setEnv("LATE", "written").then(
              () => late.resolve("wrote"),
              () => late.resolve("refused"),
            )
          },
        }),
      ],
    })
    return Effect.gen(function* () {
      const { post } = yield* creatingWith({ endpointTimeoutMs: 250 })
      const started = performance.now()
      const r = yield* post({ agent_id: "assistant" })
      const elapsed = performance.now() - started
      expect([r.status, yield* json(r)]).toEqual([504, body("endpoint_timeout", "Endpoint timed out.")])
      expect(elapsed).toBeLessThan(550)
      expect(yield* Effect.promise(() => late.promise)).toBe("refused")
    }).pipe(Effect.provide(layer))
  })

  it.live("answers 504 at the deadline while another connection holds the write lock, and commits no root", () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const { post } = yield* creatingWith({ endpointTimeoutMs: 150 })
        const sql = yield* SqlClient
        const before = yield* sql`SELECT id FROM threads`
        const lock = Context.get(yield* Layer.build(Layer.fresh(SqliteLive({ filename }))), SqlClient)
        yield* lock.unsafe("BEGIN IMMEDIATE")
        const started = performance.now()
        const r = yield* post({ agent_id: "assistant" }).pipe(Effect.ensuring(Effect.ignore(lock.unsafe("ROLLBACK"))))
        const elapsed = performance.now() - started
        expect([r.status, yield* json(r)]).toEqual([504, body("endpoint_timeout", "Endpoint timed out.")])
        expect(elapsed).toBeLessThan(450)
        expect(yield* sql`SELECT id FROM threads`).toEqual(before)
      }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }, { filename }))),
    ),
  )

  it.effect("rolls back a create whose deadline passed before it could commit", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const before = yield* sql`SELECT id FROM threads`
      const late = yield* Effect.flip(
        ThreadStore.use((store) => store.createThread({ agentId: "assistant", deadline: 0n })),
      )
      expect(late._tag).toBe("CreateLate")
      expect(yield* sql`SELECT id FROM threads`).toEqual(before)
    }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
  )

  it.effect("leaves out a root whose grandchild needs a variable its child never transfers", () => {
    const human = { human: true } as const
    const answer = "answer"
    const layer = makeLayer({
      provider: new ScriptedProvider([]),
      side: { subagents: [{ agent: "middle", immediate: true }] },
      agents: [
        defineAgent({
          name: "middle",
          sideA: human,
          sideB: { handler: answer, subagents: [{ agent: "leaf", immediate: true, scopedEnv: ["REVIEW_INPUT"] }] },
        }),
        defineAgent({ name: "leaf", sideA: human, sideB: { handler: answer } }),
      ],
      handlers: { answer: defineHandler({ description: "Answer", execute: async () => {} }) },
    })
    return Effect.gen(function* () {
      const { headers, request, post, create } = yield* creationClient
      const r = yield* request("agents", { headers })
      expect(r.status).toBe(200)
      const { agents } = (yield* json(r)) as { agents: readonly { id: string }[] }
      expect(agents.map((agent) => agent.id).toSorted()).toEqual(["leaf", "middle"])
      for (const env of [{}, { REVIEW_INPUT: "review value" }]) {
        const refused = yield* post({ agent_id: "assistant", env })
        expect
          .soft([refused.status, yield* json(refused)], JSON.stringify(env))
          .toEqual([404, body("agent_not_found", "Agent not found.")])
      }
      // The root's own transfer may come from its create's env.
      yield* create("middle", { env: { REVIEW_INPUT: "review value" } })
    }).pipe(Effect.provide(layer))
  })

  it.effect("lets the first definition of a name decide, so a refused one hides a later duplicate", () => {
    const layer = makeLayer({
      provider: new ScriptedProvider([]),
      agents: [
        defineAgent({ name: "twin", sideA: { prompt: "topic" }, sideB: { human: true } }),
        defineAgent({ name: "twin", sideA: { human: true }, sideB: { prompt: "assistant" } }),
      ],
      prompts: [
        definePrompt({
          name: "topic",
          model: "scripted",
          toolDescription: "Needs a topic",
          prompt: "Choose a topic.",
          requiredSchema: z.strictObject({ topic: z.string() }),
        }),
      ],
    })
    return Effect.gen(function* () {
      const { headers, request, post } = yield* creationClient
      const r = yield* request("agents", { headers })
      const { agents } = (yield* json(r)) as { agents: readonly { id: string }[] }
      expect(agents.map((agent) => agent.id)).toEqual(["assistant"])
      expect((yield* post({ agent_id: "twin" })).status).toBe(404)
    }).pipe(Effect.provide(layer))
  })

  it.live("serializes overlapping deadlined creates so PRAGMA busy_timeout is restored", () => {
    const layer = makeLayer({ provider: new ScriptedProvider([]) })
    return Effect.gen(function* () {
      const sql = yield* SqlClient
      const store = yield* ThreadStore
      yield* sql.unsafe("PRAGMA busy_timeout = 743")
      const now = yield* Clock.monotonicTimeNanos
      const first = store.createThread({ agentId: "assistant", deadline: now + 200_000_000n }, () =>
        Effect.sleep("40 millis"),
      )
      const second = store.createThread({ agentId: "assistant", deadline: now + 600_000_000n })
      const [a, b] = yield* Effect.all([first, second], { concurrency: "unbounded" })
      expect([a.agentId, b.agentId]).toEqual(["assistant", "assistant"])
      const [{ timeout } = { timeout: -1 }] = yield* sql<{ timeout: number }>`PRAGMA busy_timeout`
      expect(timeout).toBe(743)
    }).pipe(Effect.provide(layer))
  })
})
