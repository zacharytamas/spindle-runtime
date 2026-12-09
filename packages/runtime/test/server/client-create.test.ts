import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, definePrompt } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { sendMessage } from "#runtime/execution/trigger.ts"
import { processKey } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { json, unauthorized } from "#runtime/test/server/app.ts"
import { children } from "#runtime/test/server/bootstrap-fixtures.ts"
import { creationClient, invalidTags, limitTags, writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { base64, rawRows, referenceOpen } from "#runtime/test/store/sealed-fixtures.ts"

const human = { human: true } as const
const entry = defineAgent({
  name: "guide",
  title: "Guide",
  icon: "book",
  description: "Shows the way",
  primary: false,
  sideA: human,
  sideB: { handler: "answer" },
})
const hidden = defineAgent({ ...entry, name: "internal" })
const catalog = makeLayer({
  provider: new ScriptedProvider([]),
  agents: [defineAgent({ name: "needs_topic", sideA: { prompt: "topic" }, sideB: human })],
  prompts: [
    definePrompt({
      name: "topic",
      model: "scripted",
      toolDescription: "Needs a topic",
      prompt: "Choose a topic.",
      requiredSchema: z.strictObject({ topic: z.string() }),
    }),
  ],
  packages: [
    {
      packageId: "library",
      entryAgents: ["guide"],
      agents: [entry, hidden],
      handlers: { answer: defineHandler({ description: "Answer", execute: async () => {} }) },
    },
  ],
})
const localRow = {
  id: "assistant",
  name: "assistant",
  title: "assistant",
  description: null,
  icon: null,
  primary: true,
  side_a_backing: "prompt",
  side_b_backing: "human",
}
const packedRow = {
  id: "library/guide",
  name: "guide",
  title: "Guide",
  description: "Shows the way",
  icon: "book",
  primary: false,
  side_a_backing: "human",
  side_b_backing: "handler",
}
const listOf = z.strictObject({ agents: z.array(z.looseObject({ id: z.string() })) })

describe("client agent listing", () => {
  it.effect("requires a bearer header for the list and refuses a URL-only credential", () =>
    Effect.gen(function* () {
      const { key, request } = yield* creationClient
      for (const path of ["agents", `agents?access_token=${key}`]) {
        const r = yield* request(path)
        expect.soft([r.status, yield* json(r)]).toEqual([401, unauthorized])
      }
    }).pipe(Effect.provide(catalog)),
  )

  it.effect("lists exactly the creatable local and packed entries and creates every listed id", () =>
    Effect.gen(function* () {
      const { headers, request, create } = yield* creationClient
      for (const query of ["", "?primary=false", "?primary=TRUE"]) {
        const r = yield* request(`agents${query}`, { headers })
        expect(r.status).toBe(200)
        const { agents } = listOf.parse(yield* json(r))
        expect(agents).toHaveLength(2)
        expect(agents).toEqual(expect.arrayContaining([localRow, packedRow]))
        if (query === "") {
          for (const agent of agents) {
            yield* create(agent.id)
          }
        }
      }
    }).pipe(Effect.provide(catalog)),
  )

  it.effect("primary=true lists only primary entries and leaves non-primary entries creatable", () =>
    Effect.gen(function* () {
      const { headers, request, create } = yield* creationClient
      const r = yield* request("agents?primary=true", { headers })
      expect([r.status, yield* json(r)]).toEqual([200, { agents: [localRow] }])
      yield* create(packedRow.id)
    }).pipe(Effect.provide(catalog)),
  )
})

describe("client thread creation", () => {
  it.effect("requires authentication before decoding the create body", () =>
    Effect.gen(function* () {
      const { request } = yield* creationClient
      for (const data of [{ agent_id: "assistant" }, {}]) {
        const r = yield* request("threads", writeBody("POST", data))
        expect.soft([r.status, yield* json(r)]).toEqual([401, unauthorized])
      }
    }).pipe(Effect.provide(catalog)),
  )

  it.effect("sets the owner from the caller, accepts tags at both limits, and leaves the root idle", () =>
    Effect.gen(function* () {
      const { headers, request, create } = yield* creationClient
      yield* SqlClient.use((sql) => sql`UPDATE api_keys SET scope='owner' WHERE name='operator'`)
      const id = yield* create("assistant", { tags: limitTags, user_id: "key:other", owner: "key:other" })
      const read = yield* request(`threads/${id}`, { headers })
      expect(read.status).toBe(200)
      expect(yield* json(read)).toMatchObject({
        thread: { id, user_id: "key:operator", tags: limitTags, parent: null },
        status: { state: "idle", since: 0, reason: null },
      })
    }).pipe(Effect.provide(catalog)),
  )

  it.effect("seals the request env and transfers it to the immediate child before its creation hook", () => {
    const value = crypto.randomUUID()
    const observed: [string, string | null | undefined][] = []
    const birth = defineHook({
      id: "birth",
      hook: "after_thread_created",
      execute: async (state) => {
        observed.push([state.threadId, await state.env("CREATE_TOKEN")])
      },
    })
    const worker = defineAgent({ name: "worker", sideA: human, sideB: { handler: "answer" }, hooks: ["birth"] })
    const layer = makeLayer({
      provider: new ScriptedProvider([]),
      hooks: [birth],
      agent: { hooks: ["birth"] },
      side: { subagents: [{ agent: "worker", immediate: true, scopedEnv: ["CREATE_TOKEN"] }] },
      agents: [worker],
      handlers: { answer: defineHandler({ description: "Answer", execute: async () => {} }) },
    })
    return Effect.gen(function* () {
      const { create } = yield* creationClient
      const id = yield* create("assistant", { env: { CREATE_TOKEN: value } })
      yield* (yield* ThreadSupervisor).awaitQuiet(id)
      const kids = yield* children(id)
      expect(kids).toHaveLength(1)
      const [child] = kids
      expect.assert(child)
      expect(observed).toEqual([
        [id, value],
        [child.id, value],
      ])
      const store = yield* ThreadStore
      const rows = yield* rawRows(yield* SqlClient)
      expect(rows).toHaveLength(2)
      for (const thread of [id, child.id]) {
        expect(yield* store.getEnv(thread, "CREATE_TOKEN")).toMatchObject({
          value,
          type: "secret",
          transfer: thread !== id,
        })
        const row = rows.find((r) => r.thread_id === thread && r.name === "CREATE_TOKEN")
        expect.assert(row)
        expect(yield* Effect.promise(() => referenceOpen(base64(processKey), thread, row.name, row.payload))).toBe(
          value,
        )
      }
    }).pipe(Effect.provide(layer))
  })

  it.effect(
    "uses startup acceptance and stores and shows raw arguments before rendering a strict transform on send",
    () => {
      let accepting = true
      let checks = 0
      const schema = z
        .strictObject({
          mode: z
            .string()
            .regex(/^input$/u)
            .default("rendered"),
        })
        .refine(() => {
          checks++
          return accepting
        })
      expect(schema.parse({})).toEqual({ mode: "rendered" })
      expect(schema.safeParse({ mode: "rendered" }).success).toBe(false)
      checks = 0
      const births: unknown[] = []
      const provider = new ScriptedProvider([{ text: "done" }])
      const layer = makeLayer({
        provider,
        side: { stopOnResponse: true },
        agent: { hooks: ["capture"] },
        hooks: [
          defineHook({
            id: "capture",
            hook: "after_thread_created",
            execute: async (state) => {
              births.push(state.arguments)
            },
          }),
        ],
        prompt: {
          requiredSchema: schema,
          prompt: [
            { type: "text", content: "Mode=" },
            { type: "env", property: "mode" },
          ],
        },
      })
      return Effect.gen(function* () {
        const { headers, request, create } = yield* creationClient
        accepting = false
        const listed = yield* request("agents", { headers })
        expect([listed.status, yield* json(listed)]).toEqual([200, { agents: [localRow] }])
        const id = yield* create("assistant")
        expect(checks).toBe(1)
        const stored = yield* (yield* ThreadStore).getThread(id)
        expect(stored.arguments).toEqual({})
        expect(stored.tags).toEqual([])
        expect(births).toEqual([{}])
        accepting = true
        const sent = yield* sendMessage(id, "render now")
        expect(sent.status.state).toBe("idle")
        expect(provider.requests.map((r) => r.messages[0])).toEqual([{ role: "system", content: "Mode=rendered" }])
      }).pipe(Effect.provide(layer))
    },
  )

  it.effect("refuses unknown, packed non-entry, and argument-requiring agents on the working create route", () =>
    Effect.gen(function* () {
      const { create, post } = yield* creationClient
      for (const agent_id of ["missing", "library/internal", "needs_topic"]) {
        const r = yield* post({ agent_id })
        expect.soft(r.status, agent_id).toBe(404)
      }
      yield* create("assistant")
    }).pipe(Effect.provide(catalog)),
  )

  it.effect("rejects invalid agent_id, tags, and env without inserting a root", () =>
    Effect.gen(function* () {
      const { post } = yield* creationClient
      const sql = yield* SqlClient
      const before = yield* sql`SELECT id FROM threads`
      for (const [label, body] of [
        ["missing agent_id", {}],
        ["non-string agent_id", { agent_id: 4 }],
        ...invalidTags.map(([label, tags]) => [label, { agent_id: "assistant", tags }]),
        ...[null, [], "value", { NAME: 1 }].map((env) => [JSON.stringify(env), { agent_id: "assistant", env }]),
      ] as const) {
        const r = yield* post(body)
        expect.soft(r.status, String(label)).toBe(400)
      }
      expect(yield* sql`SELECT id FROM threads`).toEqual(before)
    }).pipe(Effect.provide(catalog)),
  )
})
